/**
 * Лента операционных новостей МП для пользователей аккаунта (только tag=ops).
 */

import { query } from '../config/database.js';
import {
  listMarketplaceNews,
  getMarketplaceNewsById,
  markMarketplaceNewsRead,
  markAllMarketplaceNewsRead,
} from '../services/platformMarketplaceNews.service.js';
import { isMissingRelationError } from '../repositories/platform_marketplace_news.repository.pg.js';
import {
  parseMarketplaceNewsSettings,
  allowedSourcesFromSettings,
  MARKETPLACE_NEWS_SOURCES,
} from '../utils/marketplaceNewsSettings.js';

const ALLOWED_SOURCES = new Set(['ozon', 'wildberries', 'yandex', 'all']);
const OPS_TAG = 'ops';

function migrationHint(res) {
  return res.status(400).json({
    ok: false,
    message:
      'Таблицы не созданы. Выполните миграции 230_platform_marketplace_news.sql, 235_platform_marketplace_news_body_reads.sql и 252_users_marketplace_news_settings.sql',
  });
}

function normalizeSource(raw) {
  if (raw == null || raw === '') return null;
  let source = String(raw).trim().toLowerCase();
  if (source === 'wb') source = 'wildberries';
  return source;
}

function isOpsItem(item) {
  return Array.isArray(item?.tags) && item.tags.map((t) => String(t).toLowerCase()).includes(OPS_TAG);
}

async function loadUserNewsSettings(userId) {
  const uid = Number(userId);
  if (!Number.isFinite(uid)) return parseMarketplaceNewsSettings(null);
  try {
    const result = await query(
      `SELECT marketplace_news_settings FROM users WHERE id = $1 LIMIT 1`,
      [uid]
    );
    return parseMarketplaceNewsSettings(result.rows?.[0]?.marketplace_news_settings);
  } catch (err) {
    if (isMissingRelationError(err) || String(err?.code) === '42703') {
      return parseMarketplaceNewsSettings(null);
    }
    throw err;
  }
}

function resolveListSources(requestedSource, settings) {
  const allowed = allowedSourcesFromSettings(settings);
  if (!allowed.length) return { sources: [], empty: true };

  const src = requestedSource === 'all' ? null : requestedSource;
  if (src) {
    if (!allowed.includes(src)) return { sources: [], empty: true };
    return { source: src, empty: false };
  }
  if (allowed.length === MARKETPLACE_NEWS_SOURCES.length) {
    return { source: null, empty: false };
  }
  return { sources: allowed, empty: false };
}

export async function getSettings(req, res, next) {
  try {
    const settings = await loadUserNewsSettings(req.user?.id);
    res.json({ ok: true, data: settings });
  } catch (err) {
    if (isMissingRelationError(err) || String(err?.code) === '42703') return migrationHint(res);
    next(err);
  }
}

export async function updateSettings(req, res, next) {
  try {
    const uid = Number(req.user?.id);
    if (!Number.isFinite(uid)) {
      return res.status(401).json({ ok: false, message: 'Требуется авторизация' });
    }
    const settings = parseMarketplaceNewsSettings(req.body || {});
    await query(`UPDATE users SET marketplace_news_settings = $2::jsonb WHERE id = $1`, [
      uid,
      JSON.stringify(settings),
    ]);
    res.json({ ok: true, data: settings });
  } catch (err) {
    if (isMissingRelationError(err) || String(err?.code) === '42703') return migrationHint(res);
    next(err);
  }
}

export async function listNews(req, res, next) {
  try {
    const source = normalizeSource(req.query?.source);
    if (source && !ALLOWED_SOURCES.has(source)) {
      return res.status(400).json({
        ok: false,
        message: 'source: ozon | wildberries | yandex | all',
      });
    }
    const unreadOnly =
      req.query?.unread === '1' ||
      req.query?.unread === 'true' ||
      req.query?.unreadOnly === '1' ||
      req.query?.unreadOnly === 'true';

    const settings = await loadUserNewsSettings(req.user?.id);
    const resolved = resolveListSources(source, settings);
    if (resolved.empty) {
      return res.json({
        ok: true,
        data: { items: [], total: 0, unreadCount: 0, settings },
      });
    }

    const { rows, total, unreadCount } = await listMarketplaceNews({
      limit: req.query?.limit,
      offset: req.query?.offset,
      source: resolved.source ?? null,
      sources: resolved.sources ?? null,
      tag: OPS_TAG,
      userId: req.user?.id,
      unreadOnly,
    });
    res.json({ ok: true, data: { items: rows, total, unreadCount, settings } });
  } catch (err) {
    if (isMissingRelationError(err)) return migrationHint(res);
    next(err);
  }
}

export async function getNews(req, res, next) {
  try {
    const item = await getMarketplaceNewsById(req.params.id, req.user?.id);
    if (!item || !isOpsItem(item)) {
      return res.status(404).json({ ok: false, message: 'Новость не найдена' });
    }
    const settings = await loadUserNewsSettings(req.user?.id);
    const allowed = allowedSourcesFromSettings(settings);
    if (!allowed.includes(String(item.source || '').toLowerCase())) {
      return res.status(404).json({ ok: false, message: 'Новость не найдена' });
    }
    res.json({ ok: true, data: item });
  } catch (err) {
    if (isMissingRelationError(err)) return migrationHint(res);
    next(err);
  }
}

export async function markRead(req, res, next) {
  try {
    const existing = await getMarketplaceNewsById(req.params.id, req.user?.id);
    if (!existing || !isOpsItem(existing)) {
      return res.status(404).json({ ok: false, message: 'Новость не найдена' });
    }
    const settings = await loadUserNewsSettings(req.user?.id);
    const allowed = allowedSourcesFromSettings(settings);
    if (!allowed.includes(String(existing.source || '').toLowerCase())) {
      return res.status(404).json({ ok: false, message: 'Новость не найдена' });
    }
    const item = await markMarketplaceNewsRead(req.params.id, req.user?.id);
    if (!item) {
      return res.status(404).json({ ok: false, message: 'Новость не найдена' });
    }
    res.json({ ok: true, data: item });
  } catch (err) {
    if (isMissingRelationError(err)) return migrationHint(res);
    next(err);
  }
}

export async function markAllRead(req, res, next) {
  try {
    const source = normalizeSource(req.body?.source ?? req.query?.source);
    if (source && !ALLOWED_SOURCES.has(source)) {
      return res.status(400).json({
        ok: false,
        message: 'source: ozon | wildberries | yandex | all',
      });
    }
    const settings = await loadUserNewsSettings(req.user?.id);
    const resolved = resolveListSources(source, settings);
    if (resolved.empty) {
      return res.json({ ok: true, data: { marked: 0 } });
    }
    if (resolved.sources?.length) {
      let marked = 0;
      for (const src of resolved.sources) {
        const part = await markAllMarketplaceNewsRead(req.user?.id, {
          source: src,
          tag: OPS_TAG,
        });
        marked += Number(part?.marked) || 0;
      }
      return res.json({ ok: true, data: { marked } });
    }
    const result = await markAllMarketplaceNewsRead(req.user?.id, {
      source: resolved.source ?? null,
      tag: OPS_TAG,
    });
    res.json({ ok: true, data: result });
  } catch (err) {
    if (isMissingRelationError(err)) return migrationHint(res);
    next(err);
  }
}

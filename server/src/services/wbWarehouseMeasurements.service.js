/**
 * Замеры склада и удержания за габариты Wildberries.
 * Analytics API, токен категории «Аналитика», 1 запрос в минуту на кабинет.
 * За ночь — одна страница каждого отчёта; следующая страница на следующую ночь.
 */

import crypto from 'crypto';
import logger from '../utils/logger.js';
import { query } from '../config/database.js';
import repositoryFactory from '../config/repository-factory.js';
import integrationsService from './integrations.service.js';

const WB_ANALYTICS_BASE = 'https://seller-analytics-api.wildberries.ru';
const PAGE_LIMIT = 1000;
const WINDOW_DAYS = 120;
const RATE_GAP_MS = 65_000;

const SOURCES = {
  penalty: {
    key: 'wb_penalty',
    path: '/api/analytics/v1/measurement-penalties',
  },
  warehouse: {
    key: 'wb_warehouse',
    path: '/api/analytics/v1/warehouse-measurements',
  },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cmToMm(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 10);
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 24);
}

export function normalizeWbMeasurementReport(row, source) {
  if (!row || typeof row !== 'object') return null;
  const nmId = row.nmId != null ? String(row.nmId).trim() : '';
  const dimId = row.dimId != null ? String(row.dimId).trim() : '';
  const dt = row.dt || row.dtBonus || null;
  const externalId = dimId || (nmId && dt ? `${nmId}:${dt}` : '');
  if (!externalId) return null;
  const lengthMm = cmToMm(row.length);
  const widthMm = cmToMm(row.width);
  const heightMm = cmToMm(row.height);
  if (lengthMm == null && widthMm == null && heightMm == null) return null;
  const photos = Array.isArray(row.photoUrls) ? row.photoUrls : [];
  return {
    source,
    externalId,
    nmId: nmId || null,
    lengthMm,
    widthMm,
    heightMm,
    volumeL: numOrNull(row.volume),
    sellerLengthMm: cmToMm(row.lengthSup),
    sellerWidthMm: cmToMm(row.widthSup),
    sellerHeightMm: cmToMm(row.heightSup),
    sellerVolumeL: numOrNull(row.volumeSup),
    prcOver: numOrNull(row.prcOver),
    penaltyAmount: numOrNull(row.penaltyAmount),
    photoUrls: photos
      .map((u) => String(u || '').trim())
      .filter((u) => /^https:\/\//i.test(u))
      .slice(0, 6),
    measuredAt: (() => {
      if (!dt) return null;
      const d = new Date(dt);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    })(),
    isValid: row.isValid == null ? null : Boolean(row.isValid),
  };
}

async function fetchReportPage(token, path, { dateFrom, dateTo, offset }) {
  const url = new URL(`${WB_ANALYTICS_BASE}${path}`);
  url.searchParams.set('dateFrom', dateFrom);
  url.searchParams.set('dateTo', dateTo);
  url.searchParams.set('limit', String(PAGE_LIMIT));
  url.searchParams.set('offset', String(offset));
  const r = await fetch(url, {
    headers: { Authorization: token, Accept: 'application/json' },
  });
  if (r.status === 429) {
    const err = new Error('WB analytics rate limit');
    err.statusCode = 429;
    throw err;
  }
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    const err = new Error(`WB ${path} ${r.status}: ${text.slice(0, 240)}`);
    err.statusCode = r.status;
    throw err;
  }
  const data = await r.json();
  const reports = Array.isArray(data?.data?.reports) ? data.data.reports : [];
  const total = Number(data?.data?.total);
  return { reports, total: Number.isFinite(total) ? total : reports.length };
}

async function loadSyncState(profileId, hash, source) {
  const res = await query(
    `SELECT next_offset, window_from
       FROM wb_dimension_sync_state
      WHERE profile_id = $1 AND token_hash = $2 AND source = $3`,
    [profileId, hash, source]
  );
  return res.rows?.[0] || null;
}

async function saveSyncState(profileId, hash, source, nextOffset, windowFrom) {
  await query(
    `INSERT INTO wb_dimension_sync_state (profile_id, token_hash, source, next_offset, window_from, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (profile_id, token_hash, source)
     DO UPDATE SET next_offset = EXCLUDED.next_offset,
                   window_from = EXCLUDED.window_from,
                   updated_at = NOW()`,
    [profileId, hash, source, nextOffset, windowFrom]
  );
}

async function productIdsByNm(profileId) {
  // nmId лежит в wb_draft. В product_skus.sku для WB обычно артикул продавца, не nmId.
  const res = await query(
    `SELECT p.id,
            NULLIF(TRIM(p.wb_draft->>'nmId'), '') AS draft_nm,
            NULLIF(TRIM(p.wb_draft->>'nmID'), '') AS draft_nm_alt,
            NULLIF(TRIM(p.wb_draft->>'nm_id'), '') AS draft_nm_snake,
            NULLIF(TRIM(ps.sku), '') AS ps_sku,
            NULLIF(TRIM(ps.marketplace_product_id::text), '') AS mp_id,
            NULLIF(TRIM(ps.mp_extra->>'nm_id'), '') AS extra_nm
       FROM products p
       LEFT JOIN product_skus ps ON ps.product_id = p.id AND ps.marketplace = 'wb'
      WHERE p.profile_id = $1
        AND COALESCE(p.is_archived, false) = false`,
    [profileId]
  );
  const map = new Map();
  for (const row of res.rows || []) {
    const id = Number(row.id);
    for (const raw of [
      row.draft_nm,
      row.draft_nm_alt,
      row.draft_nm_snake,
      row.ps_sku,
      row.mp_id,
      row.extra_nm,
    ]) {
      const key = String(raw || '').trim();
      if (!/^\d+$/.test(key) || map.has(key)) continue;
      map.set(key, id);
    }
  }
  return map;
}

async function upsertFact(profileId, productId, row) {
  await query(
    `INSERT INTO product_mp_dimension_facts (
       profile_id, product_id, marketplace, source, external_id, nm_id,
       length_mm, width_mm, height_mm, volume_l,
       seller_length_mm, seller_width_mm, seller_height_mm, seller_volume_l,
       prc_over, penalty_amount, photo_urls, measured_at, is_valid, updated_at
     ) VALUES (
       $1, $2, 'wb', $3, $4, $5,
       $6, $7, $8, $9,
       $10, $11, $12, $13,
       $14, $15, $16::jsonb, $17, $18, NOW()
     )
     ON CONFLICT (profile_id, marketplace, source, external_id)
     DO UPDATE SET
       product_id = EXCLUDED.product_id,
       nm_id = EXCLUDED.nm_id,
       length_mm = EXCLUDED.length_mm,
       width_mm = EXCLUDED.width_mm,
       height_mm = EXCLUDED.height_mm,
       volume_l = EXCLUDED.volume_l,
       seller_length_mm = EXCLUDED.seller_length_mm,
       seller_width_mm = EXCLUDED.seller_width_mm,
       seller_height_mm = EXCLUDED.seller_height_mm,
       seller_volume_l = EXCLUDED.seller_volume_l,
       prc_over = EXCLUDED.prc_over,
       penalty_amount = EXCLUDED.penalty_amount,
       photo_urls = EXCLUDED.photo_urls,
       measured_at = EXCLUDED.measured_at,
       is_valid = EXCLUDED.is_valid,
       updated_at = NOW()`,
    [
      profileId,
      productId,
      row.source,
      row.externalId,
      row.nmId,
      row.lengthMm,
      row.widthMm,
      row.heightMm,
      row.volumeL,
      row.sellerLengthMm,
      row.sellerWidthMm,
      row.sellerHeightMm,
      row.sellerVolumeL,
      row.prcOver,
      row.penaltyAmount,
      JSON.stringify(row.photoUrls || []),
      row.measuredAt,
      row.isValid,
    ]
  );
}

async function syncSource({ profileId, token, hash, sourceKey, path, byNm, dateTo, freshFrom }) {
  const state = await loadSyncState(profileId, hash, sourceKey);
  const windowFrom = state?.window_from ? new Date(state.window_from).toISOString() : freshFrom;
  const offset = state ? Math.max(0, Number(state.next_offset) || 0) : 0;
  let page;
  try {
    page = await fetchReportPage(token, path, { dateFrom: windowFrom, dateTo, offset });
  } catch (e) {
    if (e?.statusCode === 429) {
      await sleep(RATE_GAP_MS);
      page = await fetchReportPage(token, path, { dateFrom: windowFrom, dateTo, offset });
    } else {
      throw e;
    }
  }
  let stored = 0;
  let unmatched = 0;
  for (const raw of page.reports) {
    const row = normalizeWbMeasurementReport(raw, sourceKey);
    if (!row) continue;
    const productId = row.nmId ? byNm.get(row.nmId) || null : null;
    if (!productId) unmatched += 1;
    await upsertFact(profileId, productId, row);
    stored += 1;
  }
  const consumed = offset + page.reports.length;
  const done = page.reports.length < PAGE_LIMIT || (page.total > 0 && consumed >= page.total);
  await saveSyncState(profileId, hash, sourceKey, done ? 0 : consumed, done ? freshFrom : windowFrom);
  return { stored, unmatched, offset, total: page.total, done };
}

async function wbTokensForProfile(profileId) {
  const orgRepo = repositoryFactory.getOrganizationsRepository();
  const orgs = (await orgRepo.findAll()).filter(
    (o) => Number(o.profile_id ?? o.profileId) === Number(profileId)
  );
  const tokens = new Map();
  const scopes = orgs.length ? orgs.map((o) => o.id) : [null];
  for (const organizationId of scopes) {
    try {
      const cfg = await integrationsService.getMarketplaceConfig('wildberries', {
        profileId,
        organizationId,
      });
      const token = integrationsService._normalizeWbToken(cfg?.api_key ?? cfg?.apiKey);
      if (!token || tokens.has(token)) continue;
      tokens.set(token, organizationId);
    } catch (e) {
      logger.warn('[WB dims] cabinet config failed', {
        profileId,
        organizationId,
        error: e?.message || String(e),
      });
    }
  }
  return [...tokens.keys()];
}

export async function syncWbDimensionFactsForProfile(profileId) {
  const pid = Number(profileId);
  if (!Number.isFinite(pid) || pid < 1) return { ok: false, skipped: true };
  if (!repositoryFactory.isUsingPostgreSQL()) return { ok: false, skipped: true, reason: 'not_pg' };

  const tokens = await wbTokensForProfile(pid);
  if (!tokens.length) return { ok: true, cabinets: 0, stored: 0 };

  const byNm = await productIdsByNm(pid);
  const dateTo = new Date().toISOString();
  const freshFrom = new Date(Date.now() - WINDOW_DAYS * 86400000).toISOString();
  let stored = 0;
  let cabinets = 0;
  const errors = [];

  for (const token of tokens) {
    const hash = tokenHash(token);
    let requests = 0;
    for (const spec of [SOURCES.penalty, SOURCES.warehouse]) {
      if (requests > 0) await sleep(RATE_GAP_MS);
      requests += 1;
      try {
        const out = await syncSource({
          profileId: pid,
          token,
          hash,
          sourceKey: spec.key,
          path: spec.path,
          byNm,
          dateTo,
          freshFrom,
        });
        stored += out.stored;
        logger.info('[WB dims] page', { profileId: pid, source: spec.key, ...out });
      } catch (e) {
        const status = e?.statusCode;
        errors.push(`${spec.key}:${status || e?.message || e}`);
        logger.warn('[WB dims] fetch failed', {
          profileId: pid,
          source: spec.key,
          status: status || null,
          error: e?.message || String(e),
        });
        if (status === 401 || status === 403) break;
      }
    }
    cabinets += 1;
  }

  return { ok: errors.length === 0, cabinets, stored, errors };
}

export default { syncWbDimensionFactsForProfile, normalizeWbMeasurementReport };

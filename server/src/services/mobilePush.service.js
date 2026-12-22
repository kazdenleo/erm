/**
 * Пуш-уведомления мобильного приложения: настройки устройства и рассылка
 * о новых заказах, возвратах и вопросах.
 */

import { query } from '../config/database.js';
import logger from '../utils/logger.js';
import { listMarketplaceReturns } from './marketplaceReturns.service.js';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const INTERVAL_MS = 3 * 60 * 1000;
const FIRST_DELAY_MS = 75 * 1000;

const SQL_NEEDS_REPLY = `(
  (jsonb_array_length(COALESCE(thread_messages, '[]'::jsonb)) > 0 AND (thread_messages->-1->>'role') = 'buyer')
  OR (
    jsonb_array_length(COALESCE(thread_messages, '[]'::jsonb)) = 0
    AND (answer_text IS NULL OR TRIM(COALESCE(answer_text, '')) = '')
  )
)`;

let schemaReady = null;
let watcherStarted = false;
let tickRunning = false;

function ensureSchema() {
  if (!schemaReady) {
    schemaReady = createSchema().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

async function createSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS mobile_user_settings (
      user_id BIGINT PRIMARY KEY,
      settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS mobile_push_devices (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      profile_id BIGINT,
      installation_id TEXT NOT NULL,
      push_token TEXT,
      platform TEXT,
      notify_orders BOOLEAN NOT NULL DEFAULT TRUE,
      notify_returns BOOLEAN NOT NULL DEFAULT TRUE,
      notify_questions BOOLEAN NOT NULL DEFAULT TRUE,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, installation_id)
    )
  `);
  await query(`
    CREATE INDEX IF NOT EXISTS idx_mobile_push_devices_profile
      ON mobile_push_devices (profile_id)
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS mobile_push_state (
      profile_id BIGINT PRIMARY KEY,
      orders_cursor TIMESTAMPTZ,
      questions_cursor TIMESTAMPTZ,
      seen_return_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      returns_seeded BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function flagOn(settings, key) {
  const value = settings?.[key];
  if (value == null || value === '') return true;
  return value === true || value === 1 || value === '1' || value === 'true';
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [key, value] of Object.entries(src)) {
    if (value == null || value === '') continue;
    if (key === 'token' || key === 'server' || key === 'pushToken') continue;
    out[key] = typeof value === 'string' ? value.slice(0, 4000) : value;
  }
  return out;
}

export async function getUserSettings(userId) {
  await ensureSchema();
  const res = await query(`SELECT settings FROM mobile_user_settings WHERE user_id = $1`, [userId]);
  return normalizeSettings(res.rows?.[0]?.settings);
}

export async function saveDevice({ userId, profileId, installationId, pushToken, platform, settings, restore }) {
  await ensureSchema();
  const installation = String(installationId || '').trim();
  if (!installation) {
    const err = new Error('Не указан идентификатор установки');
    err.statusCode = 400;
    throw err;
  }
  const incoming = normalizeSettings(settings);
  const stored = await getUserSettings(userId);
  const hasIncoming = Object.keys(incoming).length > 0;
  const next = restore && !hasIncoming ? stored : { ...stored, ...incoming };
  await query(
    `
    INSERT INTO mobile_user_settings (user_id, settings, updated_at)
    VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP)
    ON CONFLICT (user_id) DO UPDATE
      SET settings = EXCLUDED.settings, updated_at = CURRENT_TIMESTAMP
    `,
    [userId, JSON.stringify(next)]
  );
  const token = pushToken != null && String(pushToken).trim() ? String(pushToken).trim() : null;
  await query(
    `
    INSERT INTO mobile_push_devices (
      user_id, profile_id, installation_id, push_token, platform,
      notify_orders, notify_returns, notify_questions, last_seen_at, updated_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT (user_id, installation_id) DO UPDATE SET
      profile_id = COALESCE(EXCLUDED.profile_id, mobile_push_devices.profile_id),
      push_token = COALESCE(EXCLUDED.push_token, mobile_push_devices.push_token),
      platform = COALESCE(EXCLUDED.platform, mobile_push_devices.platform),
      notify_orders = EXCLUDED.notify_orders,
      notify_returns = EXCLUDED.notify_returns,
      notify_questions = EXCLUDED.notify_questions,
      last_seen_at = CURRENT_TIMESTAMP,
      updated_at = CURRENT_TIMESTAMP
    `,
    [
      userId,
      profileId != null && profileId !== '' ? Number(profileId) : null,
      installation,
      token,
      platform ? String(platform).slice(0, 32) : null,
      flagOn(next, 'notifyOrders'),
      flagOn(next, 'notifyReturns'),
      flagOn(next, 'notifyQuestions'),
    ]
  );
  return { settings: next };
}

function idList(value) {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function plural(n, one, few, many) {
  const n10 = n % 10;
  const n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return one;
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
  return many;
}

async function sendExpoPush(messages) {
  if (!messages.length) return;
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    let json = null;
    try {
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(chunk),
      });
      json = await res.json().catch(() => null);
      if (!res.ok) {
        logger.warn('[MobilePush] Expo push HTTP', res.status);
        continue;
      }
    } catch (error) {
      logger.warn('[MobilePush] Expo push failed', error?.message || error);
      continue;
    }
    const tickets = Array.isArray(json?.data) ? json.data : [];
    for (let t = 0; t < tickets.length; t += 1) {
      const ticket = tickets[t];
      if (ticket?.status === 'error' && ticket?.details?.error === 'DeviceNotRegistered') {
        const token = chunk[t]?.to;
        if (token) {
          await query(`UPDATE mobile_push_devices SET push_token = NULL WHERE push_token = $1`, [token]).catch(() => {});
        }
      }
    }
  }
}

async function countNewOrders(profileId, cursor) {
  const fbs = await query(
    `
      SELECT COUNT(*)::int AS count, MAX(created_at)::text AS newest
      FROM (
        SELECT MIN(o.created_at) AS created_at
        FROM orders o
        WHERE o.profile_id = $1
          AND o.created_at > $2
          AND LOWER(TRIM(COALESCE(o.status, ''))) NOT IN ('cancelled', 'canceled', 'заказ удалён')
        GROUP BY CASE
          WHEN o.order_group_id IS NOT NULL AND TRIM(COALESCE(o.order_group_id, '')) <> ''
            THEN (o.marketplace || '|g|' || o.order_group_id)
          ELSE (o.marketplace || '|o|' || o.order_id)
        END
      ) groups
    `,
    [profileId, cursor]
  );
  let fboCount = 0;
  let fboNewest = null;
  try {
    const fbo = await query(
      `
      SELECT COUNT(*)::int AS count, MAX(ordered_at)::text AS newest
      FROM (
        SELECT MIN(f.ordered_at) AS ordered_at
        FROM marketplace_fbo_orders f
        WHERE f.profile_id = $1
          AND f.ordered_at > $2
          AND COALESCE(f.is_cancelled, false) = false
        GROUP BY f.marketplace, f.order_id
      ) groups
      `,
      [profileId, cursor]
    );
    fboCount = Number(fbo.rows?.[0]?.count || 0);
    fboNewest = fbo.rows?.[0]?.newest || null;
  } catch {
    fboCount = 0;
  }
  const fbsCount = Number(fbs.rows?.[0]?.count || 0);
  const stamps = [fbs.rows?.[0]?.newest, fboNewest].filter(Boolean);
  let newest = null;
  let newestMs = -Infinity;
  for (const stamp of stamps) {
    const ms = new Date(stamp).getTime();
    if (Number.isFinite(ms) && ms >= newestMs) {
      newestMs = ms;
      newest = stamp;
    }
  }
  return { count: fbsCount + fboCount, newest };
}

async function countNewQuestions(profileId, cursor) {
  const res = await query(
    `
    SELECT COUNT(*)::int AS count, MAX(created_at)::text AS newest
    FROM marketplace_questions
    WHERE profile_id = $1
      AND created_at > $2
      AND ${SQL_NEEDS_REPLY}
    `,
    [profileId, cursor]
  );
  return { count: Number(res.rows?.[0]?.count || 0), newest: res.rows?.[0]?.newest || null };
}

export async function clearDevicePushToken({ userId, installationId }) {
  await ensureSchema();
  const installation = String(installationId || '').trim();
  if (!installation) {
    const err = new Error('Не указан идентификатор установки');
    err.statusCode = 400;
    throw err;
  }
  await query(
    `
    UPDATE mobile_push_devices
    SET push_token = NULL, updated_at = CURRENT_TIMESTAMP
    WHERE user_id = $1 AND installation_id = $2
    `,
    [userId, installation]
  );
}

function messageFor(kind, count) {
  if (kind === 'orders') {
    return {
      title: 'Новые заказы',
      body: `${count} ${plural(count, 'новый заказ', 'новых заказа', 'новых заказов')}`,
      channelId: 'orders',
    };
  }
  if (kind === 'questions') {
    return {
      title: 'Новые вопросы',
      body: `${count} ${plural(count, 'новый вопрос', 'новых вопроса', 'новых вопросов')}`,
      channelId: 'questions',
    };
  }
  return {
    title: 'Возвраты с маркетплейса',
    body: `${count} ${plural(count, 'новый возврат ждёт забора', 'новых возврата ждут забора', 'новых возвратов ждут забора')}`,
    channelId: 'returns',
  };
}

async function tickProfile(profileId) {
  const devices = await query(
    `
    SELECT push_token, notify_orders, notify_returns, notify_questions
    FROM mobile_push_devices
    WHERE profile_id = $1 AND push_token IS NOT NULL AND TRIM(push_token) <> ''
    `,
    [profileId]
  );
  const rows = devices.rows || [];
  if (!rows.length) return;
  const want = {
    orders: rows.some((r) => r.notify_orders),
    questions: rows.some((r) => r.notify_questions),
    returns: rows.some((r) => r.notify_returns),
  };
  if (!want.orders && !want.questions && !want.returns) return;

  const stateRes = await query(`SELECT * FROM mobile_push_state WHERE profile_id = $1`, [profileId]);
  let state = stateRes.rows?.[0];
  if (!state) {
    await query(
      `
      INSERT INTO mobile_push_state (profile_id, orders_cursor, questions_cursor, returns_seeded)
      VALUES ($1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, FALSE)
      ON CONFLICT (profile_id) DO NOTHING
      `,
      [profileId]
    );
    return;
  }

  const messages = [];
  const push = (kind, count) => {
    const text = messageFor(kind, count);
    for (const device of rows) {
      const allowed =
        (kind === 'orders' && device.notify_orders) ||
        (kind === 'questions' && device.notify_questions) ||
        (kind === 'returns' && device.notify_returns);
      if (!allowed) continue;
      messages.push({
        to: device.push_token,
        sound: 'default',
        title: text.title,
        body: text.body,
        channelId: text.channelId,
        priority: 'high',
        data: { type: kind },
      });
    }
  };

  if (want.orders && state.orders_cursor) {
    const found = await countNewOrders(profileId, state.orders_cursor);
    if (found.count > 0) push('orders', found.count);
    if (found.newest) {
      await query(
        `UPDATE mobile_push_state SET orders_cursor = $2::timestamptz, updated_at = CURRENT_TIMESTAMP WHERE profile_id = $1`,
        [profileId, found.newest]
      );
    }
  }
  if (want.questions && state.questions_cursor) {
    const found = await countNewQuestions(profileId, state.questions_cursor);
    if (found.count > 0) push('questions', found.count);
    if (found.newest) {
      await query(
        `UPDATE mobile_push_state SET questions_cursor = $2::timestamptz, updated_at = CURRENT_TIMESTAMP WHERE profile_id = $1`,
        [profileId, found.newest]
      );
    }
  }
  if (want.returns) {
    try {
      const { items } = await listMarketplaceReturns(profileId, { marketplace: 'all', days: 31 });
      const ids = [...new Set((items || []).map((item) => `${item.marketplace}:${item.id}`))].slice(0, 2000);
      const prev = new Set(idList(state.seen_return_ids));
      if (state.returns_seeded) {
        const fresh = ids.filter((id) => !prev.has(id));
        if (fresh.length) push('returns', fresh.length);
      }
      await query(
        `
        UPDATE mobile_push_state
        SET seen_return_ids = $2::jsonb, returns_seeded = TRUE, updated_at = CURRENT_TIMESTAMP
        WHERE profile_id = $1
        `,
        [profileId, JSON.stringify(ids)]
      );
    } catch (error) {
      logger.warn('[MobilePush] returns check failed', { profileId, message: error?.message || String(error) });
    }
  }
  await sendExpoPush(messages);
}

async function tick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    await ensureSchema();
    const profiles = await query(`
      SELECT DISTINCT profile_id
      FROM mobile_push_devices
      WHERE profile_id IS NOT NULL
        AND push_token IS NOT NULL
        AND (notify_orders OR notify_returns OR notify_questions)
    `);
    for (const row of profiles.rows || []) {
      try {
        await tickProfile(row.profile_id);
      } catch (error) {
        logger.warn('[MobilePush] profile tick failed', {
          profileId: row.profile_id,
          message: error?.message || String(error),
        });
      }
    }
  } catch (error) {
    logger.warn('[MobilePush] tick failed', error?.message || error);
  } finally {
    tickRunning = false;
  }
}

export function startMobilePushWatcher() {
  if (watcherStarted) return;
  watcherStarted = true;
  setTimeout(() => {
    tick();
    setInterval(tick, INTERVAL_MS);
  }, FIRST_DELAY_MS);
  logger.info('[MobilePush] проверка новых заказов, возвратов и вопросов каждые 3 мин');
}

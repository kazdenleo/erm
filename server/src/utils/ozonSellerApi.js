/**
 * Ozon Seller API: очередь, пауза между запросами, retry при 429, cooldown по Client-Id.
 * priority:'interactive' — ответ на вопрос/отзыв: впереди FBS и остатков, короткие ретраи.
 * priority:'high' (FBS-заказы) обходит накопленный stock/FBO-трафик.
 * Во время окна синка заказов normal-запросы ждут его окончания.
 */
import integrationsService from '../services/integrations.service.js';
import logger from './logger.js';

/** Мин. интервал между запросами одного Client-Id (Ozon — лимит на секунду). */
export const OZON_SELLER_API_MIN_GAP_MS = Math.max(
  400,
  parseInt(process.env.OZON_SELLER_API_MIN_GAP_MS || '1500', 10) || 1500
);

/** После 429 не бить этот Client-Id ещё N мс. */
export const OZON_SELLER_API_COOLDOWN_MS = Math.max(
  5_000,
  parseInt(process.env.OZON_SELLER_API_COOLDOWN_MS || '60000', 10) || 60_000
);

let ozonSellerApiNormalQueue = Promise.resolve();
let ozonSellerApiHighQueue = Promise.resolve();
let ozonSellerApiInteractiveQueue = Promise.resolve();
let ozonSellerApiHighPending = 0;
let ozonSellerApiInteractivePending = 0;
/** Приоритетный mutex: interactive обгоняет high, high обгоняет normal. */
let ozonExecHeld = false;
const ozonExecInteractiveWaiters = [];
const ozonExecHighWaiters = [];
const ozonExecNormalWaiters = [];
/** Глубина «окна» синка FBS-заказов — normal (остатки/FBO) ждёт. */
let ozonOrdersSyncWindowDepth = 0;

/** @type {Map<string, number>} clientId → last request at */
const lastAtByClient = new Map();
/** @type {Map<string, number>} clientId → cooldown until */
const cooldownUntilByClient = new Map();

export function isOzonRateLimitError(err) {
  const msg = String(err?.message ?? '');
  return (
    msg.includes('429') ||
    /rate limit/i.test(msg) ||
    /too_many_requests/i.test(msg) ||
    /too frequently/i.test(msg) ||
    err?.code === 'OZON_RATE_LIMIT'
  );
}

/** Ошибки в теле ответа Ozon stocks (HTTP 200, но result[].errors). */
export function isOzonStockRateLimitPayload(errors) {
  const list = Array.isArray(errors) ? errors : [];
  return list.some((e) => {
    const code = String(e?.code ?? '');
    const message = String(e?.message ?? '');
    return (
      /too_many_requests/i.test(code) ||
      /too frequently/i.test(message) ||
      /rate limit/i.test(message)
    );
  });
}

/**
 * Постоянные ошибки пуша остатков — ретраи бесполезны (нет карточки / архив).
 * @param {unknown} errOrMessage
 */
export function isOzonPermanentStockError(errOrMessage) {
  const msg = String(
    errOrMessage?.message ?? errOrMessage?.error ?? errOrMessage ?? ''
  );
  const code = String(errOrMessage?.code ?? '');
  return (
    /NOT_FOUND_ERROR/i.test(msg) ||
    /NOT_FOUND_ERROR/i.test(code) ||
    /PRODUCT_IS_NOT_CREATED/i.test(msg) ||
    /PRODUCT_IS_NOT_CREATED/i.test(code) ||
    /PRODUCT_IS_ARCHIVED/i.test(msg) ||
    /PRODUCT_IS_ARCHIVED/i.test(code) ||
    /Product not found/i.test(msg) ||
    /Product is not created/i.test(msg) ||
    /archived product/i.test(msg)
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clientKeyFromOpts(ozonApiOpts) {
  const o = ozonApiOpts?.ozonOverride;
  const id = o?.client_id ?? o?.clientId ?? ozonApiOpts?.client_id ?? ozonApiOpts?.clientId;
  if (id != null && String(id).trim() !== '') return String(id).trim();
  const pid = ozonApiOpts?.profileId ?? ozonApiOpts?.profile_id;
  if (pid != null && String(pid).trim() !== '') return `profile:${pid}`;
  const org = ozonApiOpts?.organizationId ?? ozonApiOpts?.organization_id;
  if (org != null && String(org).trim() !== '') return `org:${org}`;
  return 'default';
}

/** Реальный Client-Id: иначе stock (profile:N) и FBS (client_id) жили в разных cooldown-бакетах. */
async function resolveOzonClientKey(ozonApiOpts) {
  const fromOpts = clientKeyFromOpts(ozonApiOpts || {});
  if (fromOpts && !fromOpts.startsWith('profile:') && !fromOpts.startsWith('org:') && fromOpts !== 'default') {
    return fromOpts;
  }
  try {
    const { client_id } = await integrationsService._resolveOzonCredentials(ozonApiOpts || {});
    if (client_id != null && String(client_id).trim() !== '') return String(client_id).trim();
  } catch {
    /* оставим fallback */
  }
  return fromOpts;
}

export function noteOzonClientRateLimited(clientIdOrOpts, cooldownMs = OZON_SELLER_API_COOLDOWN_MS) {
  const key =
    typeof clientIdOrOpts === 'string' || typeof clientIdOrOpts === 'number'
      ? String(clientIdOrOpts)
      : clientKeyFromOpts(clientIdOrOpts || {});
  const until = Date.now() + Math.max(1000, cooldownMs);
  const prev = cooldownUntilByClient.get(key) || 0;
  if (until > prev) cooldownUntilByClient.set(key, until);
}

/** Сколько мс осталось до снятия cooldown (0 = можно слать). */
export function getOzonClientCooldownRemainingMs(clientIdOrOpts) {
  const key =
    typeof clientIdOrOpts === 'string' || typeof clientIdOrOpts === 'number'
      ? String(clientIdOrOpts)
      : clientKeyFromOpts(clientIdOrOpts || {});
  return Math.max(0, (cooldownUntilByClient.get(key) || 0) - Date.now());
}

/** Долгий blackout после исчерпания retry FBS list — иначе cron снова бьёт каждые ~5–10 мин. */
export const OZON_FBS_BLACKOUT_MS = Math.max(
  60_000,
  parseInt(process.env.OZON_FBS_BLACKOUT_MS || '1800000', 10) || 1_800_000
);

export function beginOzonOrdersSyncWindow() {
  ozonOrdersSyncWindowDepth += 1;
}

export function endOzonOrdersSyncWindow() {
  ozonOrdersSyncWindowDepth = Math.max(0, ozonOrdersSyncWindowDepth - 1);
}

export function isOzonOrdersSyncWindowActive() {
  return ozonOrdersSyncWindowDepth > 0;
}

function rateLimitError(cause) {
  const err = new Error(
    'Ozon временно ограничил частоту запросов. Подождите 10–20 секунд и повторите отправку.'
  );
  err.statusCode = 429;
  err.code = 'OZON_RATE_LIMIT';
  err.cause = cause;
  return err;
}

function ozonPriorityTier(priority) {
  if (priority === 'interactive') return 'interactive';
  if (priority === 'high') return 'high';
  return 'normal';
}

function acquireOzonExecLock(priority) {
  const tier = ozonPriorityTier(priority);
  return new Promise((resolve) => {
    const grant = () => {
      ozonExecHeld = true;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        ozonExecHeld = false;
        const next =
          ozonExecInteractiveWaiters.shift() ||
          ozonExecHighWaiters.shift() ||
          ozonExecNormalWaiters.shift();
        if (next) next();
      });
    };
    const waiters =
      tier === 'interactive'
        ? ozonExecInteractiveWaiters
        : tier === 'high'
          ? ozonExecHighWaiters
          : ozonExecNormalWaiters;
    const lineIsClear =
      !ozonExecHeld &&
      ozonExecInteractiveWaiters.length === 0 &&
      (tier === 'interactive' || ozonExecHighWaiters.length === 0) &&
      (tier !== 'normal' || ozonExecNormalWaiters.length === 0);
    if (lineIsClear) {
      grant();
      return;
    }
    waiters.push(grant);
  });
}

async function withOzonSellerApiExecLock(fn, priority = 'normal') {
  const release = await acquireOzonExecLock(priority);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Normal-очередь не должна висеть бесконечно, пока идёт sync FBS / high. */
const OZON_NORMAL_QUEUE_MAX_WAIT_MS = Math.max(
  5_000,
  parseInt(process.env.OZON_NORMAL_QUEUE_MAX_WAIT_MS || '45000', 10) || 45_000
);

function enqueueOzonSellerApi(priority, fn) {
  const tier = ozonPriorityTier(priority);
  if (tier === 'interactive') ozonSellerApiInteractivePending += 1;
  if (tier === 'high') ozonSellerApiHighPending += 1;

  const run = async () => {
    try {
      if (tier !== 'interactive') {
        const waitStarted = Date.now();
        while (
          ozonSellerApiInteractivePending > 0 ||
          (tier === 'normal' && (ozonSellerApiHighPending > 0 || ozonOrdersSyncWindowDepth > 0))
        ) {
          const interactiveWaiting = ozonSellerApiInteractivePending > 0;
          // Окно FBS не должно держать остатки вечно. Ответ покупателю — не обгоняем.
          if (!interactiveWaiting && tier === 'normal' && Date.now() - waitStarted >= OZON_NORMAL_QUEUE_MAX_WAIT_MS) {
            break;
          }
          if (interactiveWaiting && Date.now() - waitStarted >= 25_000) {
            break;
          }
          await sleep(50);
        }
      }
      return await fn();
    } finally {
      if (tier === 'interactive') {
        ozonSellerApiInteractivePending = Math.max(0, ozonSellerApiInteractivePending - 1);
      }
      if (tier === 'high') ozonSellerApiHighPending = Math.max(0, ozonSellerApiHighPending - 1);
    }
  };

  if (tier === 'interactive') {
    const p = ozonSellerApiInteractiveQueue.then(run, run);
    ozonSellerApiInteractiveQueue = p.catch(() => {});
    return p;
  }
  if (tier === 'high') {
    const p = ozonSellerApiHighQueue.then(run, run);
    ozonSellerApiHighQueue = p.catch(() => {});
    return p;
  }
  const p = ozonSellerApiNormalQueue.then(run, run);
  ozonSellerApiNormalQueue = p.catch(() => {});
  return p;
}

/**
 * Ждём gap/cooldown ВНЕ exec-lock — иначе high (ответ на вопрос) блокируется на весь cooldown.
 * @returns {'ready'|'timeout'}
 */
async function waitClientGapAndCooldown(clientKey, minGapMs, maxWaitMs = null, { ignoreCooldown = false } = {}) {
  const started = Date.now();
  for (;;) {
    const coolUntil = cooldownUntilByClient.get(clientKey) || 0;
    const last = lastAtByClient.get(clientKey) || 0;
    const now = Date.now();
    const waitCool = ignoreCooldown ? 0 : coolUntil - now;
    const waitGap = last + minGapMs - now;
    const wait = Math.max(waitCool, waitGap, 0);
    if (wait <= 0) return 'ready';
    if (maxWaitMs != null && Date.now() - started + wait > maxWaitMs && Date.now() - started >= maxWaitMs) {
      return 'timeout';
    }
    const slice = maxWaitMs != null
      ? Math.min(wait, 1_000, Math.max(0, maxWaitMs - (Date.now() - started)))
      : Math.min(wait, 5_000);
    if (slice <= 0) return 'timeout';
    await sleep(slice);
  }
}

/** Интерактив (ответы/карточка): не держим пользователя в cooldown дольше nginx. */
const OZON_HIGH_PRIORITY_MAX_COOLDOWN_WAIT_MS = Math.max(
  2_000,
  parseInt(process.env.OZON_HIGH_PRIORITY_MAX_COOLDOWN_WAIT_MS || '12000', 10) || 12_000
);

async function runWithGapAndRetry(
  callFn,
  {
    maxAttempts = 5,
    minGapMs = OZON_SELLER_API_MIN_GAP_MS,
    clientKey = 'default',
    priority = 'normal',
  } = {}
) {
  const tier = ozonPriorityTier(priority);
  const isHigh = tier === 'high';
  const isInteractive = tier === 'interactive';
  // Ответ покупателю не ждёт cooldown фонового синка — иначе клик сгорает в 429, не дойдя до Ozon.
  const maxWaitMs = isInteractive ? 1_500 : isHigh ? OZON_HIGH_PRIORITY_MAX_COOLDOWN_WAIT_MS : null;
  const gapOpts = { ignoreCooldown: isInteractive };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      // Gap/cooldown — вне lock. Lock только на сам HTTP.
      const gate = await waitClientGapAndCooldown(clientKey, minGapMs, maxWaitMs, gapOpts);
      if (gate === 'timeout' && !(isInteractive && attempt === 0)) {
        throw rateLimitError(new Error('cooldown wait timeout for high-priority call'));
      }
      return await withOzonSellerApiExecLock(async () => {
        // Короткий re-check gap под lock (без долгого cooldown sleep).
        const recheck = await waitClientGapAndCooldown(
          clientKey,
          minGapMs,
          isInteractive ? 400 : isHigh ? 2_000 : 5_000,
          gapOpts
        );
        if (recheck === 'timeout' && !isInteractive) {
          throw rateLimitError(new Error('exec-lock gap timeout'));
        }
        try {
          return await callFn();
        } finally {
          // Пауза от конца ответа — иначе быстрые 200 мс-запросы снова бьют per-second.
          lastAtByClient.set(clientKey, Date.now());
        }
      }, priority);
    } catch (e) {
      if (!isOzonRateLimitError(e) || attempt >= maxAttempts - 1) {
        if (isOzonRateLimitError(e)) {
          const cool = isInteractive ? 15_000 : Math.min(90_000, OZON_SELLER_API_COOLDOWN_MS * 2);
          noteOzonClientRateLimited(clientKey, cool);
          if (isInteractive) {
            logger.warn('[Ozon API] interactive call rate-limited', {
              clientKey,
              attempts: attempt + 1,
              cause: e?.cause?.message || e?.message || String(e),
            });
          }
          throw rateLimitError(e);
        }
        throw e;
      }
      if (isInteractive) {
        await sleep(Math.min(4_000, 1500 * (attempt + 1)));
        continue;
      }
      const coolMs = Math.min(90_000, OZON_SELLER_API_COOLDOWN_MS + attempt * 15_000);
      noteOzonClientRateLimited(clientKey, coolMs);
      if (isHigh) {
        // FBS: не крутим долгий retry на 429 — пусть cooldown остынет.
        throw rateLimitError(e);
      }
      await sleep(Math.min(30_000, 1500 * 2 ** attempt));
    }
  }
}

function withRawFlag(ozonApiOpts) {
  return { ...(ozonApiOpts || {}), __ozonRaw: true };
}

export async function ozonApiPostWithRetry(path, body, ozonApiOpts, opts = {}) {
  const { priority = 'normal', timeoutMs, ...retryOpts } = opts;
  const clientKey = await resolveOzonClientKey(ozonApiOpts || {});
  const rawOpts = withRawFlag(ozonApiOpts);
  if (timeoutMs != null && Number(timeoutMs) > 0) rawOpts.timeoutMs = Number(timeoutMs);
  return enqueueOzonSellerApi(priority, () =>
    runWithGapAndRetry(
      () => integrationsService._ozonApiPost(path, body, rawOpts),
      { ...retryOpts, clientKey, priority }
    )
  );
}

export async function ozonApiGetWithRetry(path, ozonApiOpts, opts = {}) {
  const { priority = 'normal', ...retryOpts } = opts;
  const clientKey = await resolveOzonClientKey(ozonApiOpts || {});
  return enqueueOzonSellerApi(priority, () =>
    runWithGapAndRetry(() => integrationsService._ozonApiGet(path, withRawFlag(ozonApiOpts)), {
      ...retryOpts,
      clientKey,
      priority,
    })
  );
}

export async function ozonApiMultipartPostWithRetry(path, formData, ozonApiOpts, opts = {}) {
  const { priority = 'normal', maxAttempts = 4, minGapMs = OZON_SELLER_API_MIN_GAP_MS } = opts;
  const clientKey = await resolveOzonClientKey(ozonApiOpts || {});
  return enqueueOzonSellerApi(priority, () =>
    runWithGapAndRetry(
      () => integrationsService._ozonApiMultipartPost(path, formData, withRawFlag(ozonApiOpts)),
      { maxAttempts, minGapMs, clientKey, priority }
    )
  );
}

/**
 * Число элементов в ответе списка Seller API.
 * Поле `total` отключают 7.12.2026 → используем `total_items`
 * (/v3/product/list, /v4/product/info/stocks, /v5/product/info/prices).
 * Смотрим result и корень; `count` — у части методов (сертификаты).
 *
 * @param {object|null|undefined} data — тело ответа или data.result
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function ozonListTotal(data, fallback = 0) {
  const roots = [];
  if (data && typeof data === 'object') {
    roots.push(data);
    if (data.result && typeof data.result === 'object' && !Array.isArray(data.result)) {
      roots.push(data.result);
    }
  }
  for (const root of roots) {
    for (const key of ['total_items', 'count', 'total']) {
      const n = Number(root[key]);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  const fb = Number(fallback);
  return Number.isFinite(fb) && fb >= 0 ? fb : 0;
}

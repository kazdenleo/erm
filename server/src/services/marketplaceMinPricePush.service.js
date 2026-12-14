/**
 * Пуш цен ERP → маркетплейсы.
 *
 * Режимы из настроек профиля:
 * - pushMinPrice: поле минимальной цены (Ozon min_price)
 * - pushSellingPrice: продажная цена на МП
 * Можно включать независимо. WB/YM поддерживают только продажную (нет отдельного min).
 */

import fetch from 'node-fetch';
import { query } from '../config/database.js';
import repositoryFactory from '../config/repository-factory.js';
import integrationsService from './integrations.service.js';
import logger from '../utils/logger.js';
import { getYandexHttpsAgent } from '../utils/yandex-https-agent.js';
import { ozonApiPostWithRetry } from '../utils/ozonSellerApi.js';
import { ozonSellerPromotionActive } from '../utils/ozonPromoPriceLock.js';
import { assertMarketplacePricePushAllowed } from '../utils/organizationMarketplacePricePushPolicy.js';
import {
  filtersFromPricePushSettings,
  parsePricePushSettings,
  resolvePushFloorForMarketplace,
  isProductInPricePushScope,
  resolvePushMarketplacesAllowList,
  resolveMarketplacePushModes,
} from '../utils/pricePushSettings.js';
import { SYSTEM_ATTR_KEYS } from '../utils/attributeFormula.js';
import { refreshComputedAttributeValues } from './computedAttributes.service.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isMinPricePushEnabled() {
  const v = process.env.MARKETPLACE_MIN_PRICE_PUSH_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/**
 * Нормализует флаги «что пушить».
 * Legacy: syncSellingPriceToMin / boolean → оба или только мин.
 */
export function resolvePushPriceModes(opts) {
  if (opts && typeof opts === 'object') {
    const hasNew = 'pushMinPrice' in opts || 'pushSellingPrice' in opts;
    if (hasNew) {
      return {
        pushMinPrice: opts.pushMinPrice !== false,
        pushSellingPrice: opts.pushSellingPrice === true,
      };
    }
    if ('syncSellingPriceToMin' in opts) {
      return {
        pushMinPrice: true,
        pushSellingPrice: opts.syncSellingPriceToMin === true,
      };
    }
  }
  if (typeof opts === 'boolean') {
    return { pushMinPrice: true, pushSellingPrice: opts };
  }
  const v = process.env.MARKETPLACE_SYNC_PRICE_TO_MIN;
  if (v != null && String(v).trim() !== '') {
    const sync = !/^(0|false|no|off)$/i.test(String(v).trim());
    return { pushMinPrice: true, pushSellingPrice: sync };
  }
  return { pushMinPrice: true, pushSellingPrice: false };
}

/** @deprecated Используйте resolvePushPriceModes — true = пушим и мин., и продажную. */
export function isSyncSellingPriceToMinEnabled(explicit) {
  const m = resolvePushPriceModes(explicit);
  return m.pushMinPrice && m.pushSellingPrice;
}

/** Округление пола вверх до целых рублей (как обычно на МП). */
export function floorRub(minPrice) {
  if (minPrice == null || minPrice === '') return null;
  const n = Number(minPrice);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.max(1, Math.ceil(n));
}

/** Артикулы в product_skus иногда с хвостом «;» — API YM/Ozon его не принимают. */
export function normalizeMpOfferId(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;
  while (s.endsWith(';')) s = s.slice(0, -1).trim();
  return s || null;
}

export function pricesRoughlyEqual(a, b, eps = 1) {
  const x = Number(a);
  const y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return Math.abs(x - y) <= eps;
}

export function wbEffectivePrice(price, discountPercent) {
  const p = Number(price);
  const d = Math.max(0, Math.min(99, Number(discountPercent) || 0));
  if (!Number.isFinite(p) || p <= 0) return null;
  return Math.round(p * (1 - d / 100) * 100) / 100;
}

/** Новая цена до скидки, чтобы effective >= floor при той же скидке. */
export function wbPriceToMeetFloor(floor, discountPercent) {
  const f = floorRub(floor);
  if (f == null) return null;
  const d = Math.max(0, Math.min(99, Number(discountPercent) || 0));
  const denom = 1 - d / 100;
  if (denom <= 0.01) return f;
  return Math.ceil(f / denom);
}

export function needsOzonMinPricePush({
  erpFloor,
  mpMinPrice,
  mpPrice,
  sellingTarget = null,
  pushMinPrice,
  pushSellingPrice,
  syncSellingPriceToMin,
}) {
  const modes = resolvePushPriceModes({
    pushMinPrice,
    pushSellingPrice,
    syncSellingPriceToMin,
  });
  if (!modes.pushMinPrice && !modes.pushSellingPrice) return false;

  const floor = floorRub(erpFloor);
  const minOk =
    floor == null ||
    (mpMinPrice != null &&
      Number.isFinite(Number(mpMinPrice)) &&
      pricesRoughlyEqual(mpMinPrice, floor));

  if (modes.pushSellingPrice) {
    const target = floorRub(sellingTarget) ?? floor;
    if (target == null) return false;
    const priceOk =
      mpPrice != null && Number.isFinite(Number(mpPrice)) && pricesRoughlyEqual(mpPrice, target);
    if (modes.pushMinPrice) {
      return !(minOk && priceOk);
    }
    return !priceOk;
  }

  // Только min_price: продажную не трогаем; Ozon требует min_price < price.
  if (floor == null) return false;
  if (mpPrice == null || !Number.isFinite(Number(mpPrice)) || Number(mpPrice) <= floor + 0.009) {
    return false;
  }
  return !minOk;
}

export function needsWbFloorPush({
  erpFloor,
  price,
  discount,
  sellingTarget = null,
  pushMinPrice,
  pushSellingPrice,
  syncSellingPriceToMin,
}) {
  const modes = resolvePushPriceModes({
    pushMinPrice,
    pushSellingPrice,
    syncSellingPriceToMin,
  });
  // WB без отдельного поля минимума — только продажная.
  if (!modes.pushSellingPrice) return false;
  const target = floorRub(sellingTarget) ?? floorRub(erpFloor);
  if (target == null) return false;
  const eff = wbEffectivePrice(price, discount);
  if (eff == null) return false;
  return !pricesRoughlyEqual(eff, target);
}

export function needsYmFloorPush({
  erpFloor,
  currentPrice,
  sellingTarget = null,
  pushMinPrice,
  pushSellingPrice,
  syncSellingPriceToMin,
}) {
  const modes = resolvePushPriceModes({
    pushMinPrice,
    pushSellingPrice,
    syncSellingPriceToMin,
  });
  if (!modes.pushSellingPrice) return false;
  const target = floorRub(sellingTarget) ?? floorRub(erpFloor);
  if (target == null) return false;
  const cur = Number(currentPrice);
  if (!Number.isFinite(cur) || cur <= 0) return false;
  return !pricesRoughlyEqual(cur, target);
}

/**
 * Целевая продажная для Ozon.
 * Только мин. → текущая на МП; продажная → ERP selling (не ниже пола, если пушим и мин.).
 */
export function resolveOzonPushTargetPrice(
  floor,
  sellingTarget,
  modesOrSync,
  currentMpPrice = null
) {
  const modes = resolvePushPriceModes(modesOrSync);
  const floorVal = floorRub(floor);
  if (modes.pushSellingPrice) {
    let target = floorRub(sellingTarget) ?? floorVal;
    if (target == null) return null;
    if (modes.pushMinPrice && floorVal != null && target < floorVal) target = floorVal;
    return target;
  }
  if (modes.pushMinPrice) {
    return floorRub(currentMpPrice);
  }
  return null;
}

/**
 * Ozon: для цены 400–10000 ₽ зачёркнутая должна давать скидку > 5%,
 * иначе import/prices → discount_for_average_price_is_too_small.
 */
export function ozonStrikethroughDiscountOk(price, oldPrice) {
  const p = Number(price);
  const o = Number(oldPrice);
  if (!Number.isFinite(p) || p <= 0) return false;
  if (!Number.isFinite(o) || o <= 0) return true; // нет зачёркнутой
  if (o <= p) return true;
  if (p < 400 || p > 10000) return true;
  return (o - p) / o > 0.05;
}

/**
 * Какую old_price слать в import/prices при пуше продажной.
 * Если текущая зачёркнутая на МП «прижимает» новую цену правилом 5% — сбрасываем в 0.
 */
export function resolveOzonOldPriceForImport({
  targetPrice,
  erpBefore = null,
  currentMpOldPrice = null,
}) {
  const target = floorRub(targetPrice);
  if (target == null) return null;
  const erp = floorRub(erpBefore);
  if (erp != null && erp > target && ozonStrikethroughDiscountOk(target, erp)) {
    return erp;
  }
  const mpOld = floorRub(currentMpOldPrice);
  if (mpOld != null && mpOld > target && ozonStrikethroughDiscountOk(target, mpOld)) {
    return mpOld;
  }
  // Иначе Ozon оставит старую зачёркнутую и отклонит повышение цены.
  if (mpOld != null && mpOld > target && !ozonStrikethroughDiscountOk(target, mpOld)) {
    return 0;
  }
  if (erp != null && erp > target && !ozonStrikethroughDiscountOk(target, erp)) {
    return 0;
  }
  return null;
}

/**
 * Payload для Ozon import/prices.
 * pushMinPrice / pushSellingPrice независимы; declared_price — только если передан явно.
 */
export function buildOzonPriceImportEntry({
  floor,
  sellingTarget,
  ozonProductId,
  offerId,
  priceBeforeDiscount = null,
  /** Себестоимость ERP → Ozon net_price (юнит-экономика кабинета) */
  netPrice = null,
  /** Объявленная стоимость → prices.declared_price (опционально) */
  declaredPrice = null,
  /** Текущая цена продажи на Ozon (если продажную не пушим) */
  currentMpPrice = null,
  /** Текущая зачёркнутая на Ozon — нужна, чтобы не словить правило скидки > 5% */
  currentMpOldPrice = null,
  /** Текущий min_price на Ozon (для cost-only / selling-only без смены пола) */
  currentMpMinPrice = null,
  pushMinPrice,
  pushSellingPrice,
  /** Себестоимость → net_price */
  pushCost,
  syncSellingPriceToMin,
}) {
  const modes = resolvePushPriceModes({
    pushMinPrice,
    pushSellingPrice,
    syncSellingPriceToMin,
  });
  const sendCost = pushCost === true;
  if (!modes.pushMinPrice && !modes.pushSellingPrice && !sendCost) return null;

  const floorVal = floorRub(floor);
  let targetPrice = resolveOzonPushTargetPrice(floor, sellingTarget, modes, currentMpPrice);
  // Только себестоимость: цену на МП не меняем — берём текущую продажную.
  if (!modes.pushMinPrice && !modes.pushSellingPrice && sendCost) {
    const cur = floorRub(currentMpPrice);
    if (cur == null) return null;
    targetPrice = cur;
  }
  if (targetPrice == null) return null;

  if (modes.pushMinPrice && !modes.pushSellingPrice) {
    // Ozon: min_price строго меньше price.
    if (floorVal == null || floorVal >= targetPrice) return null;
  }

  const entry = {
    price: String(targetPrice),
    currency_code: 'RUB',
    // auto_action_enabled / manage_elastic_boosting_through_price — устарели в import/prices (11.09.2026)
    auto_add_to_ozon_actions_list_enabled: 'DISABLED',
  };
  if (modes.pushMinPrice && floorVal != null) {
    if (floorVal < targetPrice) {
      entry.min_price = String(floorVal);
    } else if (modes.pushSellingPrice && floorVal <= targetPrice) {
      // Ozon часто требует min_price < price; при цене = полу чуть опускаем min.
      entry.min_price = String(Math.max(1, targetPrice - 1));
    }
  } else if (!modes.pushMinPrice && sendCost && !modes.pushSellingPrice) {
    // Cost-only: сохраняем текущий min_price МП, если он ниже продажной.
    const curMin = floorRub(currentMpMinPrice);
    if (curMin != null && curMin < targetPrice) {
      entry.min_price = String(curMin);
    }
  }
  if (modes.pushSellingPrice) {
    const oldPrice = resolveOzonOldPriceForImport({
      targetPrice,
      erpBefore: priceBeforeDiscount,
      currentMpOldPrice,
    });
    if (oldPrice != null) {
      entry.old_price = String(oldPrice);
    }
  }
  if (sendCost) {
    const costRaw = netPrice == null || netPrice === '' ? NaN : Number(netPrice);
    if (Number.isFinite(costRaw) && costRaw > 0) {
      entry.net_price = String(Math.round(costRaw));
    }
  }
  const declared = floorRub(declaredPrice);
  if (declared != null && declared > 0) {
    entry.declared_price = String(declared);
  }
  if (ozonProductId) entry.product_id = ozonProductId;
  else if (offerId) entry.offer_id = offerId;
  else return null;
  return entry;
}

/** price + discount для WB upload/task (effective = ERP selling или пол). */
export function buildWbPriceUploadPayload({
  floor,
  sellingTarget,
  priceBeforeDiscount = null,
  discountPercent = null,
  currentWbDiscount = 0,
  pushMinPrice,
  pushSellingPrice,
  syncSellingPriceToMin,
}) {
  const modes = resolvePushPriceModes({
    pushMinPrice,
    pushSellingPrice,
    syncSellingPriceToMin,
  });
  if (!modes.pushSellingPrice) return null;

  const targetEff =
    floorRub(sellingTarget) ?? floorRub(floor);
  if (targetEff == null) return null;

  const erpBefore = floorRub(priceBeforeDiscount);
  let erpDiscount = null;
  if (discountPercent != null && discountPercent !== '' && Number.isFinite(Number(discountPercent))) {
    erpDiscount = Math.max(0, Math.min(99, Math.round(Number(discountPercent))));
  }

  // Цена до скидки + %: после скидки должна быть ровно targetEff (мин. цена).
  // Целое % скидки почти никогда не даёт exact match при фиксированном before —
  // поэтому подбираем discount от «до скидки», а price до скидки чуть корректируем
  // через wbPriceToMeetFloor, чтобы effective == floor.
  if (erpBefore != null && erpBefore > targetEff) {
    const discount =
      erpDiscount != null && erpDiscount > 0
        ? erpDiscount
        : Math.max(1, Math.min(99, Math.round((1 - targetEff / erpBefore) * 100)));
    const price = wbPriceToMeetFloor(targetEff, discount);
    if (price == null) return null;
    return { price, discount, targetEff };
  }

  if (erpDiscount != null && erpDiscount > 0) {
    const price = wbPriceToMeetFloor(targetEff, erpDiscount);
    if (price == null) return null;
    return { price, discount: erpDiscount, targetEff };
  }

  return { price: targetEff, discount: 0, targetEff };
}

/**
 * YM offer price: value = после скидки; discountBase = до скидки (скидка 5–99%).
 * @see https://yandex.ru/dev/market/partner-api/doc/ru/reference/business-assortment/updateBusinessPrices
 */
function ymRejectedOffersMessage(text) {
  try {
    const data = JSON.parse(text || '{}');
    const rejected = data?.result?.rejectedOffers || data?.rejectedOffers || [];
    if (!Array.isArray(rejected) || rejected.length === 0) return '';
    const first = rejected[0] || {};
    const reason =
      first.reason ||
      first.comment ||
      first.errors?.[0]?.message ||
      first.error?.message ||
      JSON.stringify(first);
    return String(reason).slice(0, 180);
  } catch {
    return '';
  }
}

export function buildYmOfferPrice({ value, priceBeforeDiscount = null }) {
  const v = floorRub(value);
  if (v == null) return null;
  const price = { value: v, currencyId: 'RUR' };
  const before = floorRub(priceBeforeDiscount);
  if (before != null && before > v) {
    const discountPct = (1 - v / before) * 100;
    if (discountPct >= 5 && discountPct <= 99) {
      price.discountBase = before;
    }
  }
  return price;
}

function isRateLimitStatus(status, text = '') {
  if (Number(status) === 429) return true;
  const t = String(text || '').toLowerCase();
  return t.includes('too many requests') || t.includes('rate limit');
}

async function fetchWithRetry(url, options, { maxAttempts = 4, label = 'API' } = {}) {
  let lastResponse = null;
  let lastText = '';
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const response = await fetch(url, options);
    lastResponse = response;
    lastText = await response.text().catch(() => '');
    if (!isRateLimitStatus(response.status, lastText) || attempt >= maxAttempts - 1) {
      return { response, text: lastText };
    }
    const retryAfter = parseInt(response.headers?.get?.('retry-after'), 10);
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Math.min(30_000, 1500 * 2 ** attempt);
    logger.warn(`[MP MinPrice Push] ${label} 429, retry in ${Math.round(waitMs / 1000)}s`);
    await sleep(waitMs);
  }
  return { response: lastResponse, text: lastText };
}

const _debounceTimers = new Map();

export function schedulePushForProduct(productId, delayMs = 2500, opts = {}) {
  if (!isMinPricePushEnabled()) return;
  const id = Number(productId);
  if (!Number.isFinite(id) || id < 1) return;
  const incoming = Array.isArray(opts.marketplaces)
    ? [...new Set(opts.marketplaces.map((mp) => String(mp || '').toLowerCase()).filter(Boolean))]
    : null;
  const prev = _debounceTimers.get(id);
  if (prev?.timer) clearTimeout(prev.timer);
  let marketplaces = incoming;
  if (prev) {
    if (prev.marketplaces == null || marketplaces == null) marketplaces = null;
    else marketplaces = [...new Set([...prev.marketplaces, ...marketplaces])];
  }
  const timer = setTimeout(() => {
    _debounceTimers.delete(id);
    pushForProduct(id, marketplaces ? { marketplaces } : {}).catch((e) => {
      logger.warn('[MP MinPrice Push] schedulePushForProduct failed', {
        productId: id,
        message: e?.message || String(e),
      });
    });
  }, delayMs);
  _debounceTimers.set(id, { timer, marketplaces });
}

async function loadProfilePushSchemes(profileId) {
  const pid = Number(profileId);
  if (!Number.isFinite(pid) || pid < 1) {
    return parsePricePushSettings(null);
  }
  try {
    const res = await query('SELECT price_push_settings FROM profiles WHERE id = $1 LIMIT 1', [pid]);
    return parsePricePushSettings(res.rows?.[0]?.price_push_settings);
  } catch {
    return parsePricePushSettings(null);
  }
}

async function loadCardPriceAttributes(productId) {
  const out = { before: null, after: null };
  const pid = Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return out;
  try {
    await refreshComputedAttributeValues(query, pid);
  } catch (e) {
    logger.warn('[MP MinPrice Push] refresh card prices failed', e?.message || e);
  }
  try {
    const r = await query(
      `SELECT pa.system_key, pav.value
       FROM product_attributes pa
       LEFT JOIN product_attribute_values pav
         ON pav.attribute_id = pa.id AND pav.product_id = $1
       WHERE pa.system_key IN ($2, $3)`,
      [pid, SYSTEM_ATTR_KEYS.PRICE_BEFORE_DISCOUNT, SYSTEM_ATTR_KEYS.PRICE_AFTER_DISCOUNT]
    );
    for (const row of r.rows || []) {
      const n = floorRub(row.value);
      if (n == null) continue;
      if (row.system_key === SYSTEM_ATTR_KEYS.PRICE_BEFORE_DISCOUNT) out.before = n;
      if (row.system_key === SYSTEM_ATTR_KEYS.PRICE_AFTER_DISCOUNT) out.after = n;
    }
  } catch (e) {
    logger.warn('[MP MinPrice Push] load card price attributes failed', e?.message || e);
  }
  return out;
}

async function loadProductPushContext(productId, pushSchemes = null) {
  const pid = Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return null;

  const schemes = pushSchemes || parsePricePushSettings(null);

  const prodRes = await query(
    `SELECT id, profile_id, organization_id, sku, wb_draft,
            mp_wb_vendor_code, cost
     FROM products WHERE id = $1 LIMIT 1`,
    [pid]
  );
  const product = prodRes.rows?.[0];
  if (!product) return null;

  let pricesRes;
  try {
    pricesRes = await query(
      `SELECT marketplace, min_price, min_price_fbs, min_price_fbo, selling_price,
              price_before_discount, discount_percent,
              COALESCE(selling_price_manual, false) AS selling_price_manual,
              pricing_strategy_id, active_price_scheme
       FROM product_marketplace_prices
       WHERE product_id = $1
         AND (
           (min_price IS NOT NULL AND min_price > 0)
           OR (min_price_fbs IS NOT NULL AND min_price_fbs > 0)
           OR (min_price_fbo IS NOT NULL AND min_price_fbo > 0)
         )`,
      [pid]
    );
  } catch (colErr) {
    if (!String(colErr?.message || '').includes('active_price_scheme')) throw colErr;
    pricesRes = await query(
      `SELECT marketplace, min_price, min_price_fbs, min_price_fbo, selling_price,
              price_before_discount, discount_percent,
              COALESCE(selling_price_manual, false) AS selling_price_manual,
              pricing_strategy_id
       FROM product_marketplace_prices
       WHERE product_id = $1
         AND (
           (min_price IS NOT NULL AND min_price > 0)
           OR (min_price_fbs IS NOT NULL AND min_price_fbs > 0)
           OR (min_price_fbo IS NOT NULL AND min_price_fbo > 0)
         )`,
      [pid]
    );
  }
  const floors = {};
  const selling = {};
  const floorSelling = {};
  const priceBeforeDiscount = {};
  const discountPercent = {};
  for (const row of pricesRes.rows || []) {
    const mp = String(row.marketplace || '').toLowerCase();
    const floor = resolvePushFloorForMarketplace(row, mp, schemes);
    if (floor != null) floors[mp] = floor;
    const s = row.selling_price != null ? floorRub(row.selling_price) : null;
    const manual = row.selling_price_manual === true;
    const fromStrategy = row.pricing_strategy_id != null && row.pricing_strategy_id !== '';
    if (s != null && (manual || fromStrategy)) selling[mp] = s;
    else if (s != null) floorSelling[mp] = s;
    const before = row.price_before_discount != null ? floorRub(row.price_before_discount) : null;
    if (before != null) priceBeforeDiscount[mp] = before;
    if (row.discount_percent != null && Number.isFinite(Number(row.discount_percent))) {
      discountPercent[mp] = Math.max(0, Math.min(99, Math.round(Number(row.discount_percent))));
    }
  }

  // Ручная цена МП и цена стратегии важнее общей пары карточки.
  // Атрибуты карточки заполняют только те МП, где своей цены ещё нет.
  const cardPrices = await loadCardPriceAttributes(pid);
  if (cardPrices.before != null) {
    for (const mp of Object.keys(floors)) {
      if (priceBeforeDiscount[mp] == null) priceBeforeDiscount[mp] = cardPrices.before;
    }
  }
  if (cardPrices.after != null) {
    for (const mp of Object.keys(floors)) {
      if (selling[mp] == null) selling[mp] = cardPrices.after;
    }
  }
  for (const mp of Object.keys(floors)) {
    if (selling[mp] == null && floorSelling[mp] != null) selling[mp] = floorSelling[mp];
  }

  const skusRes = await query(
    `SELECT marketplace, sku, marketplace_product_id, mp_extra
     FROM product_skus WHERE product_id = $1`,
    [pid]
  );
  const productSkus = skusRes.rows || [];

  return { product, floors, selling, priceBeforeDiscount, discountPercent, productSkus };
}

function resolveOzonIds(productSkus, product) {
  const row = productSkus.find((s) => String(s.marketplace).toLowerCase() === 'ozon');
  const productId =
    row?.marketplace_product_id != null && String(row.marketplace_product_id).trim() !== ''
      ? Number(row.marketplace_product_id)
      : null;
  const offerId = normalizeMpOfferId(row?.sku || product?.sku || null);
  return {
    ozonProductId: Number.isFinite(productId) && productId > 0 ? productId : null,
    offerId,
  };
}

function resolveWbNmIdSync(productSkus, product) {
  const row = productSkus.find((s) => String(s.marketplace).toLowerCase() === 'wb');
  let draft = product?.wb_draft;
  if (typeof draft === 'string') {
    try {
      draft = JSON.parse(draft);
    } catch {
      draft = null;
    }
  }
  const fromDraft = draft?.nmId ?? draft?.nmID ?? draft?.nm_id ?? null;
  if (fromDraft != null && /^\d+$/.test(String(fromDraft).trim())) {
    return Number(String(fromDraft).trim());
  }
  const sku = row?.sku != null ? String(row.sku).trim() : '';
  if (/^\d{5,}$/.test(sku)) return Number(sku);
  return null;
}

function resolveWbVendorCode(productSkus, product) {
  const row = productSkus.find((s) => String(s.marketplace).toLowerCase() === 'wb');
  return (
    normalizeMpOfferId(product?.mp_wb_vendor_code) ||
    normalizeMpOfferId(row?.sku) ||
    normalizeMpOfferId(product?.sku)
  );
}

async function resolveWbNmId(productSkus, product, orgId, profileId) {
  const sync = resolveWbNmIdSync(productSkus, product);
  if (sync) return sync;
  const vendorCode = resolveWbVendorCode(productSkus, product);
  if (!vendorCode) return null;
  try {
    const card = await integrationsService.getWildberriesProductByVendorCode(vendorCode, {
      organizationId: orgId,
      profileId,
    });
    const nm = Number(card?.nmId ?? card?.nmID);
    return Number.isFinite(nm) && nm > 0 ? nm : null;
  } catch (e) {
    logger.warn('[MP MinPrice Push] WB nmId by vendorCode failed', {
      vendorCode,
      message: e?.message || String(e),
    });
    return null;
  }
}

function resolveYmOfferId(productSkus, product) {
  const row = productSkus.find((s) => {
    const m = String(s.marketplace).toLowerCase();
    return m === 'ym' || m === 'yandex' || m === 'yandexmarket';
  });
  return normalizeMpOfferId(row?.sku || product?.sku || null);
}

async function pushOzonForProduct(ctx, floor, sellingTarget, orgId, profileId, modes) {
  const priceModes = resolvePushPriceModes(modes);
  const pushCost = modes?.pushCost === true;
  if (!priceModes.pushMinPrice && !priceModes.pushSellingPrice && !pushCost) {
    return { marketplace: 'ozon', skipped: true, reason: 'content_disabled' };
  }
  const cfg = await integrationsService.getMarketplaceConfig('ozon', {
    organizationId: orgId,
    profileId,
  });
  if (!integrationsService._hasOzonCredentials(cfg)) {
    return { marketplace: 'ozon', skipped: true, reason: 'no_credentials' };
  }
  const clientId = cfg.client_id ?? cfg.clientId;
  const apiKey = cfg.api_key ?? cfg.apiKey;
  const { ozonProductId, offerId } = resolveOzonIds(ctx.productSkus, ctx.product);
  if (!ozonProductId && !offerId) {
    return { marketplace: 'ozon', skipped: true, reason: 'not_linked' };
  }

  const ozonApiOpts = { ozonOverride: { client_id: clientId, api_key: apiKey } };
  let mpMin = null;
  let mpPrice = null;
  let mpOldPrice = null;
  let mpNetPrice = null;
  let priceItem = null;
  try {
    const filter = ozonProductId
      ? { product_id: [ozonProductId] }
      : { offer_id: [offerId] };
    const data = await ozonApiPostWithRetry(
      '/v5/product/info/prices',
      { cursor: '', filter: { visibility: 'ALL', ...filter }, limit: 100 },
      ozonApiOpts
    );
    const items = data?.items || data?.result?.items || [];
    const item = items[0];
    priceItem = item || null;
    const priceBlock = item?.price || item;
    mpMin = priceBlock?.min_price != null ? Number(priceBlock.min_price) : null;
    mpPrice = priceBlock?.price != null ? Number(priceBlock.price) : null;
    mpOldPrice = priceBlock?.old_price != null ? Number(priceBlock.old_price) : null;
    mpNetPrice = priceBlock?.net_price != null ? Number(priceBlock.net_price) : null;
  } catch (e) {
    logger.warn('[MP MinPrice Push] Ozon read failed', { message: e?.message || String(e) });
  }

  if (ozonSellerPromotionActive(priceItem)) {
    logger.info('[MP MinPrice Push] Ozon skip, product in promotion', {
      productId: ctx.product.id,
      offerId,
      ozonProductId,
    });
    return {
      marketplace: 'ozon',
      skipped: true,
      reason: 'in_promotion',
      floor,
      selling: mpPrice,
    };
  }

  if (!priceModes.pushSellingPrice) {
    if (mpPrice == null || !Number.isFinite(mpPrice)) {
      return { marketplace: 'ozon', skipped: true, reason: 'unknown_current' };
    }
    const floorVal = floorRub(floor);
    if (priceModes.pushMinPrice) {
      if (floorVal == null) {
        return { marketplace: 'ozon', skipped: true, reason: 'invalid_floor' };
      }
      if (floorVal >= mpPrice) {
        return {
          marketplace: 'ozon',
          skipped: true,
          reason: 'selling_not_above_min',
          floor: floorVal,
          selling: mpPrice,
        };
      }
    }
  }

  let targetPrice = resolveOzonPushTargetPrice(floor, sellingTarget, priceModes, mpPrice);
  if (
    targetPrice == null &&
    pushCost &&
    !priceModes.pushMinPrice &&
    !priceModes.pushSellingPrice
  ) {
    targetPrice = floorRub(mpPrice);
  }
  if (targetPrice == null) {
    return { marketplace: 'ozon', skipped: true, reason: 'invalid_floor' };
  }

  const entry = buildOzonPriceImportEntry({
    floor,
    sellingTarget,
    ozonProductId,
    offerId,
    priceBeforeDiscount: priceModes.pushSellingPrice
      ? ctx.priceBeforeDiscount?.ozon ?? null
      : null,
    netPrice: ctx.product?.cost ?? null,
    currentMpPrice: mpPrice,
    currentMpOldPrice: mpOldPrice,
    currentMpMinPrice: mpMin,
    pushCost,
    ...priceModes,
  });
  if (!entry) {
    return { marketplace: 'ozon', skipped: true, reason: 'invalid_entry' };
  }
  const entryOld = entry.old_price != null ? Number(entry.old_price) : null;
  const oldPriceOk =
    entry.old_price == null || entry.old_price === ''
      ? true
      : Number.isFinite(mpOldPrice) && pricesRoughlyEqual(mpOldPrice, entryOld);
  const netPriceOk =
    !entry.net_price ||
    (Number.isFinite(mpNetPrice) && pricesRoughlyEqual(mpNetPrice, Number(entry.net_price)));
  if (
    !needsOzonMinPricePush({
      erpFloor: floor,
      mpMinPrice: mpMin,
      mpPrice,
      sellingTarget,
      ...priceModes,
    }) &&
    oldPriceOk &&
    netPriceOk
  ) {
    return { marketplace: 'ozon', skipped: true, reason: 'already_ok', floor, selling: targetPrice };
  }

  let importRes;
  try {
    importRes = await ozonApiPostWithRetry(
      '/v1/product/import/prices',
      { prices: [entry] },
      ozonApiOpts
    );
  } catch (e) {
    return {
      marketplace: 'ozon',
      ok: false,
      error: `import/prices: ${e?.message || String(e)}`.substring(0, 240),
    };
  }
  const importItem = Array.isArray(importRes?.result)
    ? importRes.result[0]
    : Array.isArray(importRes?.prices)
      ? importRes.prices[0]
      : null;
  if (importItem && importItem.updated === false) {
    const errMsg =
      (Array.isArray(importItem.errors) && importItem.errors[0]?.message) ||
      (Array.isArray(importItem.errors) && importItem.errors[0]?.code) ||
      'updated=false';
    logger.warn('[MP MinPrice Push] Ozon rejected price', {
      productId: ctx.product.id,
      offerId,
      floor,
      selling: targetPrice,
      entry,
      errors: importItem.errors || [],
    });
    return {
      marketplace: 'ozon',
      ok: false,
      error: `import/prices: ${String(errMsg)}`.substring(0, 240),
      floor,
      selling: targetPrice,
    };
  }
  logger.info('[MP MinPrice Push] Ozon OK', {
    productId: ctx.product.id,
    floor,
    selling: targetPrice,
    pushMinPrice: priceModes.pushMinPrice,
    pushSellingPrice: priceModes.pushSellingPrice,
    ozonProductId,
    offerId,
  });
  return {
    marketplace: 'ozon',
    ok: true,
    floor,
    selling: targetPrice,
    raisedPrice: priceModes.pushSellingPrice,
    minOnly: priceModes.pushMinPrice && !priceModes.pushSellingPrice,
  };
}

async function pushWbForProduct(ctx, floor, sellingTarget, orgId, profileId, modes) {
  const priceModes = resolvePushPriceModes(modes);
  if (!priceModes.pushSellingPrice) {
    return {
      marketplace: 'wb',
      skipped: true,
      reason: priceModes.pushMinPrice ? 'min_only_unsupported' : 'content_disabled',
    };
  }
  const cfg = await integrationsService.getMarketplaceConfig('wildberries', {
    organizationId: orgId,
    profileId,
  });
  const token = integrationsService._normalizeWbToken(cfg?.api_key ?? cfg?.apiKey);
  if (!token) {
    return { marketplace: 'wb', skipped: true, reason: 'no_credentials' };
  }
  const nmID = await resolveWbNmId(ctx.productSkus, ctx.product, orgId, profileId);
  if (!nmID) {
    return { marketplace: 'wb', skipped: true, reason: 'not_linked' };
  }

  let price = null;
  let discount = 0;
  try {
    const qs = new URLSearchParams({
      limit: '10',
      offset: '0',
      filterNmID: String(nmID),
    });
    const { response, text } = await fetchWithRetry(
      `https://discounts-prices-api.wildberries.ru/api/v2/list/goods/filter?${qs}`,
      {
        method: 'GET',
        headers: {
          Authorization: String(token),
          Accept: 'application/json',
        },
      },
      { label: 'WB list/goods' }
    );
    if (response.ok) {
      const data = JSON.parse(text || '{}');
      const goods = data?.data?.listGoods || data?.listGoods || data?.data || [];
      const list = Array.isArray(goods) ? goods : [];
      const hit = list.find((g) => Number(g.nmID ?? g.nmId) === nmID) || list[0];
      if (hit) {
        const size0 = Array.isArray(hit.sizes) ? hit.sizes[0] : null;
        price =
          hit.price != null
            ? Number(hit.price)
            : size0?.price != null
              ? Number(size0.price)
              : null;
        discount = hit.discount != null ? Number(hit.discount) : 0;
      }
    }
  } catch (e) {
    logger.warn('[MP MinPrice Push] WB read failed', { message: e?.message || String(e) });
  }

  if (price == null || !Number.isFinite(price)) {
    return { marketplace: 'wb', skipped: true, reason: 'unknown_current' };
  }

  const uploadPack = buildWbPriceUploadPayload({
    floor,
    sellingTarget,
    priceBeforeDiscount: ctx.priceBeforeDiscount?.wb ?? null,
    discountPercent: ctx.discountPercent?.wb ?? null,
    currentWbDiscount: discount,
    ...priceModes,
  });
  if (!uploadPack) {
    return { marketplace: 'wb', skipped: true, reason: 'invalid_floor' };
  }

  const targetEff = uploadPack.targetEff;
  const currentEff = wbEffectivePrice(price, discount);
  if (
    !needsWbFloorPush({
      erpFloor: floor,
      price,
      discount,
      sellingTarget,
      ...priceModes,
    })
  ) {
    return { marketplace: 'wb', skipped: true, reason: 'already_ok', floor, selling: targetEff };
  }
  const priceMatch =
    Math.round(Number(price)) === Math.round(uploadPack.price) &&
    Math.round(Number(discount) || 0) === Math.round(uploadPack.discount);
  if (priceMatch && currentEff != null && pricesRoughlyEqual(currentEff, targetEff)) {
    return { marketplace: 'wb', skipped: true, reason: 'already_ok', floor, selling: targetEff };
  }

  const payload = {
    data: [
      {
        nmID,
        price: uploadPack.price,
        ...(Number.isFinite(uploadPack.discount) ? { discount: Math.round(uploadPack.discount) } : {}),
      },
    ],
  };
  const { response, text } = await fetchWithRetry(
    'https://discounts-prices-api.wildberries.ru/api/v2/upload/task',
    {
      method: 'POST',
      headers: {
        Authorization: String(token),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    { label: 'WB upload/task' }
  );
  if (!response.ok) {
    return {
      marketplace: 'wb',
      ok: false,
      error: `upload/task ${response.status}: ${text.substring(0, 200)}`,
    };
  }
  logger.info('[MP MinPrice Push] WB OK', {
    productId: ctx.product.id,
    nmID,
    floor,
    selling: uploadPack.targetEff,
    newPrice: uploadPack.price,
    discount: uploadPack.discount,
  });
  return {
    marketplace: 'wb',
    ok: true,
    floor,
    selling: uploadPack.targetEff,
    newPrice: uploadPack.price,
    discount: uploadPack.discount,
    before: uploadPack.discount > 0 ? uploadPack.price : null,
  };
}

async function pushYmForProduct(ctx, floor, sellingTarget, orgId, profileId, modes) {
  const priceModes = resolvePushPriceModes(modes);
  if (!priceModes.pushSellingPrice) {
    return {
      marketplace: 'ym',
      skipped: true,
      reason: priceModes.pushMinPrice ? 'min_only_unsupported' : 'content_disabled',
    };
  }
  const cfg = await integrationsService.getMarketplaceConfig('yandex', {
    organizationId: orgId,
    profileId,
  });
  const apiKey = integrationsService._normalizeYandexApiKey(cfg?.api_key ?? cfg?.apiKey);
  const campaignId = String(cfg?.campaign_id ?? cfg?.campaignId ?? '').trim();
  const businessIdRaw = cfg?.business_id ?? cfg?.businessId;
  let businessId =
    businessIdRaw != null && String(businessIdRaw).trim() !== ''
      ? String(businessIdRaw).trim()
      : '';
  if (!apiKey || (!campaignId && !businessId)) {
    return { marketplace: 'ym', skipped: true, reason: 'no_credentials' };
  }
  const offerId = resolveYmOfferId(ctx.productSkus, ctx.product);
  if (!offerId) {
    return { marketplace: 'ym', skipped: true, reason: 'not_linked' };
  }

  const targetPrice =
    floorRub(sellingTarget) ?? floorRub(floor);
  const configuredBusinessId = businessId;
  if (!businessId && campaignId) {
    try {
      const meta = await integrationsService._fetchYandexCampaignSnapshot(campaignId, apiKey);
      const resolved = meta?.businessId != null ? String(meta.businessId).trim() : '';
      if (resolved) businessId = resolved;
    } catch (e) {
      logger.warn('[MP MinPrice Push] YM businessId resolve failed', { message: e?.message || String(e) });
    }
  }
  if (!businessId) {
    return { marketplace: 'ym', skipped: true, reason: 'no_business_id' };
  }
  const useBusinessPrice = Boolean(configuredBusinessId);
  const pricesPath = useBusinessPrice
    ? `/v2/businesses/${encodeURIComponent(businessId)}/offer-prices`
    : `/v2/campaigns/${encodeURIComponent(campaignId)}/offer-prices`;
  const updatesPath = `/v3/businesses/${encodeURIComponent(businessId)}/offer-prices/update`;

  let currentPrice = null;
  try {
    const agent = getYandexHttpsAgent();
    const { response, text } = await fetchWithRetry(
      `https://api.partner.market.yandex.ru${pricesPath}`,
      {
        method: 'POST',
        headers: {
          'Api-Key': apiKey,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        agent,
        body: JSON.stringify({ offerIds: [offerId] }),
      },
      { label: 'YM offer-prices get' }
    );
    if (response.ok) {
      const data = JSON.parse(text || '{}');
      const offers = data?.result?.offers || data?.offers || [];
      const hit =
        offers.find((o) => String(o.offerId || o.id) === offerId) || offers[0];
      const val = hit?.price?.value ?? hit?.price;
      if (val != null) currentPrice = Number(val);
    }
  } catch (e) {
    logger.warn('[MP MinPrice Push] YM read failed', { message: e?.message || String(e) });
  }

  if (currentPrice == null || !Number.isFinite(currentPrice)) {
    return { marketplace: 'ym', skipped: true, reason: 'unknown_current' };
  }

  const priceObj = buildYmOfferPrice({
    value: targetPrice,
    priceBeforeDiscount: ctx.priceBeforeDiscount?.ym ?? null,
  });
  if (!priceObj) {
    return { marketplace: 'ym', skipped: true, reason: 'invalid_floor' };
  }
  const needsBefore = priceObj.discountBase != null;
  if (
    !needsYmFloorPush({
      erpFloor: floor,
      currentPrice,
      sellingTarget,
      ...priceModes,
    }) &&
    !needsBefore
  ) {
    return { marketplace: 'ym', skipped: true, reason: 'already_ok', floor, selling: targetPrice };
  }

  const agent = getYandexHttpsAgent();
  const offerPayload = { offerId, price: priceObj };
  if (!useBusinessPrice && campaignId) {
    const cid = Number(campaignId);
    if (Number.isFinite(cid) && cid > 0) offerPayload.campaignId = cid;
  }
  const { response, text } = await fetchWithRetry(
    `https://api.partner.market.yandex.ru${updatesPath}`,
    {
      method: 'POST',
      headers: {
        'Api-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      agent,
      body: JSON.stringify({ offers: [offerPayload] }),
    },
    { label: 'YM offer-prices update' }
  );
  const rejected = ymRejectedOffersMessage(text);
  if (!response.ok || rejected) {
    return {
      marketplace: 'ym',
      ok: false,
      error: `offer-prices ${response.status}${rejected ? `: ${rejected}` : `: ${text.substring(0, 200)}`}`,
    };
  }
  logger.info('[MP MinPrice Push] YM OK', {
    productId: ctx.product.id,
    offerId,
    floor,
    selling: targetPrice,
    before: priceObj.discountBase ?? null,
    previous: currentPrice,
    via: useBusinessPrice ? 'business' : 'campaign',
  });
  return {
    marketplace: 'ym',
    ok: true,
    floor,
    selling: targetPrice,
    newValue: priceObj.value,
    before: priceObj.discountBase ?? null,
  };
}

/**
 * Пуш мин. цен для одного товара ERP.
 * Только если у организации включено auto_push_marketplace_prices.
 */
export async function pushForProduct(productId, opts = {}) {
  if (!isMinPricePushEnabled()) {
    return { skipped: true, reason: 'disabled' };
  }
  let profileIdForSettings = null;
  const prodPeek = await query(
    'SELECT id, profile_id, user_category_id FROM products WHERE id = $1 LIMIT 1',
    [Number(productId)]
  );
  const peek = prodPeek.rows?.[0];
  profileIdForSettings = peek?.profile_id ?? null;
  const pushSchemes = await loadProfilePushSchemes(profileIdForSettings);

  if (!pushSchemes.pushFbs && !pushSchemes.pushFbo) {
    return {
      skipped: true,
      reason: 'schemes_disabled',
      productId: Number(productId),
    };
  }

  const allowList = resolvePushMarketplacesAllowList(
    pushSchemes,
    Array.isArray(opts.marketplaces) ? opts.marketplaces : null
  );
  if (!allowList.length) {
    return {
      skipped: true,
      reason: 'marketplaces_disabled',
      productId: Number(productId),
    };
  }
  const allow = new Set(allowList);
  const allowed = (mp) => allow.has(mp);

  // Область из «Цены → Настройки»: schedule после пересчёта / push-one
  // раньше игнорировали список товаров и пушили любой SKU с auto_push org.
  if (Number.isFinite(Number(profileIdForSettings)) && Number(profileIdForSettings) > 0) {
    try {
      const res = await query('SELECT price_push_settings FROM profiles WHERE id = $1 LIMIT 1', [
        Number(profileIdForSettings),
      ]);
      if (!isProductInPricePushScope(peek, res.rows?.[0]?.price_push_settings)) {
        return {
          skipped: true,
          reason: 'out_of_push_scope',
          productId: Number(productId),
        };
      }
    } catch (e) {
      logger.warn('[MP MinPrice Push] push scope check failed', {
        productId,
        message: e?.message || String(e),
      });
    }
  }

  let ctx = await loadProductPushContext(productId, pushSchemes);
  if (!ctx) return { skipped: true, reason: 'product_not_found' };
  if (!Object.keys(ctx.floors).length) {
    return { skipped: true, reason: 'no_stored_min_prices' };
  }

  const orgId = ctx.product.organization_id != null ? Number(ctx.product.organization_id) : null;
  const profileId = ctx.product.profile_id != null ? Number(ctx.product.profile_id) : null;

  const gate = await assertMarketplacePricePushAllowed({
    organizationId: orgId,
    productId: ctx.product.id,
    source: 'pushForProduct',
  });
  if (!gate.allowed) {
    return { skipped: true, reason: gate.reason || 'org_price_push_disabled', productId: Number(productId) };
  }

  try {
    const { recalculateSellingPricesForProduct } = await import('./pricingStrategy.service.js');
    await recalculateSellingPricesForProduct(productId);
    ctx = (await loadProductPushContext(productId, pushSchemes)) || ctx;
  } catch (e) {
    logger.warn('[MP MinPrice Push] strategy recalc failed', {
      productId,
      message: e?.message || String(e),
    });
  }

  const ozonModes = resolveMarketplacePushModes(pushSchemes, 'ozon');
  const wbModes = resolveMarketplacePushModes(pushSchemes, 'wb');
  const ymModes = resolveMarketplacePushModes(pushSchemes, 'ym');
  const anyContent =
    ozonModes.pushMinPrice ||
    ozonModes.pushSellingPrice ||
    ozonModes.pushCost ||
    wbModes.pushMinPrice ||
    wbModes.pushSellingPrice ||
    wbModes.pushCost ||
    ymModes.pushMinPrice ||
    ymModes.pushSellingPrice ||
    ymModes.pushCost;
  if (!anyContent) {
    return {
      skipped: true,
      reason: 'content_disabled',
      productId: Number(productId),
    };
  }
  const results = [];

  if (
    ctx.floors.ozon != null &&
    allowed('ozon') &&
    (ozonModes.pushMinPrice || ozonModes.pushSellingPrice || ozonModes.pushCost)
  ) {
    try {
      const selling = ctx.selling?.ozon ?? ctx.floors.ozon;
      results.push(
        await pushOzonForProduct(ctx, ctx.floors.ozon, selling, orgId, profileId, ozonModes)
      );
    } catch (e) {
      results.push({ marketplace: 'ozon', ok: false, error: e?.message || String(e) });
    }
  }
  if (ctx.floors.wb != null && allowed('wb') && (wbModes.pushMinPrice || wbModes.pushSellingPrice)) {
    try {
      const selling = ctx.selling?.wb ?? ctx.floors.wb;
      results.push(
        await pushWbForProduct(ctx, ctx.floors.wb, selling, orgId, profileId, wbModes)
      );
    } catch (e) {
      results.push({ marketplace: 'wb', ok: false, error: e?.message || String(e) });
    }
  }
  if (ctx.floors.ym != null && allowed('ym') && (ymModes.pushMinPrice || ymModes.pushSellingPrice)) {
    try {
      const selling = ctx.selling?.ym ?? ctx.floors.ym;
      results.push(
        await pushYmForProduct(ctx, ctx.floors.ym, selling, orgId, profileId, ymModes)
      );
    } catch (e) {
      results.push({ marketplace: 'ym', ok: false, error: e?.message || String(e) });
    }
  }

  return {
    productId: Number(productId),
    results,
    pushed: results.filter((r) => r.ok).length,
    skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => r.ok === false).length,
  };
}

let _fullRunInProgress = false;

/** Sentinel «без категории» — как на странице цен/товаров. */
export const PUSH_FILTER_CATEGORY_NONE = '__no_category__';

function parsePositiveIntList(raw) {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0))];
}

function parseCategoryIdList(raw) {
  if (raw == null || raw === '') return [];
  const arr = Array.isArray(raw) ? raw : [raw];
  return [...new Set(arr.map((v) => String(v).trim()).filter(Boolean))];
}

/**
 * ID товаров для пуша цен по фильтрам (только org с auto_push и сохранённым min_price).
 */
export async function resolvePushProductIds(filters = {}) {
  const organizationId =
    filters.organizationId != null && filters.organizationId !== ''
      ? Number(filters.organizationId)
      : null;
  const brandId =
    filters.brandId != null && filters.brandId !== '' ? Number(filters.brandId) : null;
  const productIds = parsePositiveIntList(filters.productIds);
  const categoryIds = parseCategoryIdList(filters.categoryIds);

  const params = [];
  let i = 1;
  let sql = `
    SELECT DISTINCT pmp.product_id
    FROM product_marketplace_prices pmp
    JOIN products p ON p.id = pmp.product_id
    JOIN organizations o ON o.id = p.organization_id
    WHERE (
      (pmp.min_price IS NOT NULL AND pmp.min_price > 0)
      OR (pmp.min_price_fbs IS NOT NULL AND pmp.min_price_fbs > 0)
      OR (pmp.min_price_fbo IS NOT NULL AND pmp.min_price_fbo > 0)
    )
      AND o.auto_push_marketplace_prices = true`;

  if (Number.isFinite(organizationId) && organizationId > 0) {
    sql += ` AND p.organization_id = $${i++}`;
    params.push(organizationId);
  }
  if (Number.isFinite(brandId) && brandId > 0) {
    sql += ` AND p.brand_id = $${i++}`;
    params.push(brandId);
  }
  if (productIds.length) {
    sql += ` AND p.id = ANY($${i++}::bigint[])`;
    params.push(productIds);
  }
  const excludeProductIds = parsePositiveIntList(filters.excludeProductIds);
  if (excludeProductIds.length) {
    sql += ` AND NOT (p.id = ANY($${i++}::bigint[]))`;
    params.push(excludeProductIds);
  }
  const profileId =
    filters.profileId != null && filters.profileId !== '' ? Number(filters.profileId) : null;
  if (Number.isFinite(profileId) && profileId > 0) {
    sql += ` AND o.profile_id = $${i++}`;
    params.push(profileId);
  }

  if (categoryIds.length) {
    const normal = categoryIds.filter((c) => c !== PUSH_FILTER_CATEGORY_NONE);
    const wantNone = categoryIds.includes(PUSH_FILTER_CATEGORY_NONE);
    if (normal.length && wantNone) {
      sql += ` AND (p.user_category_id IS NULL OR p.user_category_id::text = ANY($${i++}::text[]))`;
      params.push(normal);
    } else if (wantNone) {
      sql += ' AND p.user_category_id IS NULL';
    } else if (normal.length) {
      sql += ` AND p.user_category_id::text = ANY($${i++}::text[])`;
      params.push(normal);
    }
  }

  sql += ' ORDER BY pmp.product_id ASC';

  const r = await query(sql, params);
  return (r.rows || [])
    .map((row) => Number(row.product_id))
    .filter((n) => Number.isFinite(n) && n > 0);
}

/** Пуш только тех маркетплейсов, по которым минимум только что посчитан. */
export async function pushRecalculatedPrices(entries = []) {
  const list = (Array.isArray(entries) ? entries : []).filter(
    (row) => Number(row?.productId) > 0 && Array.isArray(row.marketplaces) && row.marketplaces.length
  );
  if (!list.length) {
    return { products: 0, pushed: 0, failed: 0, skipped: 0, reason: 'nothing_recalculated' };
  }
  let pushed = 0;
  let failed = 0;
  let skipped = 0;
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    const out = await pushForProduct(row.productId, { marketplaces: row.marketplaces }).catch((e) => ({
      failed: 1,
      error: e?.message || String(e),
    }));
    pushed += out.pushed || 0;
    failed += out.failed || 0;
    skipped += out.skipped || (out.reason ? 1 : 0);
    if (i > 0 && i % 20 === 0) await sleep(200);
  }
  return { products: list.length, pushed, failed, skipped };
}

async function pushProductIdList(ids, logMeta = {}) {
  let pushed = 0;
  let failed = 0;
  let skipped = 0;
  for (let i = 0; i < ids.length; i++) {
    const out = await pushForProduct(ids[i]).catch((e) => ({
      failed: 1,
      error: e?.message || String(e),
    }));
    pushed += out.pushed || 0;
    failed += out.failed || 0;
    skipped += out.skipped || (out.reason ? 1 : 0);
    if (i > 0 && i % 20 === 0) await sleep(200);
  }
  const result = { products: ids.length, pushed, failed, skipped, ...logMeta };
  return result;
}

/**
 * Пуш по явному списку product_id (после фильтра auto_push / min_price).
 */
export async function pushForProductIds(productIds, opts = {}) {
  if (!isMinPricePushEnabled()) {
    return { skipped: true, reason: 'disabled' };
  }
  if (_fullRunInProgress) {
    return { skipped: true, reason: 'in_progress' };
  }
  const ids = parsePositiveIntList(productIds);
  if (!ids.length) {
    return { skipped: true, reason: 'no_products', products: 0, pushed: 0, failed: 0, skipped: 0 };
  }
  _fullRunInProgress = true;
  try {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      return { skipped: true, reason: 'not_pg' };
    }
    const resolved = await resolvePushProductIds({
      productIds: ids,
      ...(opts.filters || {}),
    });
    if (!resolved.length) {
      return { skipped: true, reason: 'no_products', products: 0, pushed: 0, failed: 0, skipped: 0 };
    }
    const out = await pushProductIdList(resolved, { mode: 'product_ids', requested: ids.length });
    logger.info('[MP MinPrice Push] product ids run done', out);
    return out;
  } finally {
    _fullRunInProgress = false;
  }
}

/**
 * Пуш с фильтрами: organizationId, brandId, categoryIds, productIds.
 */
export async function pushWithFilters(filters = {}) {
  if (!isMinPricePushEnabled()) {
    return { skipped: true, reason: 'disabled' };
  }
  if (_fullRunInProgress) {
    return { skipped: true, reason: 'in_progress' };
  }
  _fullRunInProgress = true;
  try {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      return { skipped: true, reason: 'not_pg' };
    }
    const ids = await resolvePushProductIds(filters);
    if (!ids.length) {
      return { skipped: true, reason: 'no_products', products: 0, pushed: 0, failed: 0, skipped: 0 };
    }
    const out = await pushProductIdList(ids, { mode: 'filters', filters });
    logger.info('[MP MinPrice Push] filtered run done', out);
    return out;
  } finally {
    _fullRunInProgress = false;
  }
}

/**
 * Дневная сверка (каждые ~2 ч): для org с auto_push пересчитывает стратегию и
 * пушит на МП, если цена/пол отличаются от целевых в ERP (selling или мин.).
 * Раньше — только WB «ниже пола»; теперь тот же проход, что и полный пуш,
 * но без ночного sync кэша калькулятора.
 */
export async function reconcileBelowFloor() {
  const result = await pushForAllProfiles();
  if (result?.skipped) {
    return { mode: 'reconcile', ...result };
  }
  const out = { mode: 'reconcile', ...result };
  logger.info('[MP MinPrice Push] reconcile done', out);
  return out;
}

/**
 * Полный прогон: все товары с сохранёнными мин. ценами (только org с auto_push).
 */
export async function pushForAllProfiles({ limit = null } = {}) {
  if (!isMinPricePushEnabled()) {
    return { skipped: true, reason: 'disabled' };
  }
  if (_fullRunInProgress) {
    return { skipped: true, reason: 'in_progress' };
  }
  _fullRunInProgress = true;
  try {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      return { skipped: true, reason: 'not_pg' };
    }

    const profilesRes = await query(
      'SELECT id, price_push_settings FROM profiles ORDER BY id ASC'
    );
    const idSet = new Set();
    for (const row of profilesRes.rows || []) {
      const filters = filtersFromPricePushSettings(row.price_push_settings, row.id);
      const chunk = await resolvePushProductIds(filters);
      chunk.forEach((id) => idSet.add(id));
    }
    let ids = [...idSet].sort((a, b) => a - b);
    const lim = limit != null && Number.isFinite(Number(limit)) ? Number(limit) : null;
    if (lim != null) ids = ids.slice(0, Math.max(1, Math.floor(lim)));

    const out = await pushProductIdList(ids, { mode: 'all' });
    logger.info('[MP MinPrice Push] full run done', out);
    return out;
  } finally {
    _fullRunInProgress = false;
  }
}

/**
 * Пуш сохранённых мин. цен на МП для товаров одной организации.
 * Требует organizations.auto_push_marketplace_prices = true.
 */
export async function pushForOrganization(organizationId, { limit = null } = {}) {
  if (!isMinPricePushEnabled()) {
    return { skipped: true, reason: 'disabled' };
  }
  const orgId = Number(organizationId);
  if (!Number.isFinite(orgId) || orgId < 1) {
    return { skipped: true, reason: 'invalid_organization' };
  }

  const gate = await assertMarketplacePricePushAllowed({
    organizationId: orgId,
    source: 'pushForOrganization',
  });
  if (!gate.allowed) {
    return { skipped: true, reason: gate.reason || 'org_price_push_disabled', organizationId: orgId };
  }

  if (_fullRunInProgress) {
    return { skipped: true, reason: 'in_progress' };
  }
  _fullRunInProgress = true;
  try {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      return { skipped: true, reason: 'not_pg' };
    }

    const lim = limit != null && Number.isFinite(Number(limit)) ? Number(limit) : null;
    let ids = await resolvePushProductIds({ organizationId: orgId });
    if (lim != null) ids = ids.slice(0, Math.max(1, Math.floor(lim)));

    const out = await pushProductIdList(ids, { mode: 'organization', organizationId: orgId });
    logger.info('[MP MinPrice Push] org run done', { organizationId: orgId, ...out });
    return { organizationId: orgId, ...out };
  } finally {
    _fullRunInProgress = false;
  }
}

export default {
  isMinPricePushEnabled,
  resolvePushPriceModes,
  isSyncSellingPriceToMinEnabled,
  floorRub,
  normalizeMpOfferId,
  pricesRoughlyEqual,
  wbEffectivePrice,
  wbPriceToMeetFloor,
  needsOzonMinPricePush,
  needsWbFloorPush,
  needsYmFloorPush,
  ozonStrikethroughDiscountOk,
  resolveOzonOldPriceForImport,
  buildOzonPriceImportEntry,
  buildWbPriceUploadPayload,
  buildYmOfferPrice,
  schedulePushForProduct,
  pushForProduct,
  pushRecalculatedPrices,
  pushForProductIds,
  pushWithFilters,
  resolvePushProductIds,
  pushForAllProfiles,
  pushForOrganization,
  reconcileBelowFloor,
  PUSH_FILTER_CATEGORY_NONE,
};

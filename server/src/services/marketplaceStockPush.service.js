/**
 * Отправка остатков («Доступно») в API маркетплейсов.
 */

import fetch from 'node-fetch';
import { query } from '../config/database.js';
import integrationsService from './integrations.service.js';
import logger from '../utils/logger.js';
import { getYandexHttpsAgent } from '../utils/yandex-https-agent.js';
import {
  isOzonOrdersSyncWindowActive,
  isOzonPermanentStockError,
  isOzonStockRateLimitPayload,
  noteOzonClientRateLimited,
  ozonApiPostWithRetry,
} from '../utils/ozonSellerApi.js';
import {
  buildYandexOfferStockItem,
  buildYandexOfferStocksBody,
  parseYandexWarehouseMapping,
  yandexStockRejectionIsGroupedWarehouse,
} from '../utils/yandexWarehouseMapping.js';
import { parseMarketplaceWarehouseId } from '../utils/marketplaceWarehouseId.js';
import { normalizeBarcodeRows, parseBarcodesMarketplacesColumn } from '../utils/productBarcodes.js';
import { resolveOzonStockPushTargets } from '../utils/ozonStockPushTargets.js';

export { parseMarketplaceWarehouseId };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRateLimitStatus(status, text = '') {
  const s = Number(status);
  if (s === 429) return true;
  const t = String(text || '').toLowerCase();
  return t.includes('too many requests') || t.includes('rate limit');
}

async function fetchWithRateLimitRetry(url, options, { maxAttempts = 4, label = 'API' } = {}) {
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
    logger.warn(`[MP Stock Push] ${label} rate limited 429, retry in ${Math.round(waitMs / 1000)}s`);
    await sleep(waitMs);
  }
  return { response: lastResponse, text: lastText };
}

let wbStockPushQueue = Promise.resolve();
let ozonStockPushQueue = Promise.resolve();

function withWbStockPushLock(fn) {
  const run = wbStockPushQueue.then(fn, fn);
  wbStockPushQueue = run.catch(() => {});
  return run;
}

/** Сериализация пуша остатков Ozon: fan-out комплектов иначе бьёт rate limit. */
function withOzonStockPushLock(fn) {
  const run = ozonStockPushQueue.then(fn, fn);
  ozonStockPushQueue = run.catch(() => {});
  return run;
}

function mpConfig(cfg, type) {
  return integrationsService.getMarketplaceConfig(type, cfg);
}

function ozonHeaders(cfg) {
  const clientId = cfg?.client_id ?? cfg?.clientId;
  const apiKey = cfg?.api_key ?? cfg?.apiKey;
  return {
    'Client-Id': String(clientId),
    'Api-Key': String(apiKey),
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
}

function wbAuth(cfg) {
  return integrationsService._normalizeWbToken(cfg?.api_key ?? cfg?.apiKey);
}

function yandexKey(cfg) {
  return integrationsService._normalizeYandexApiKey(cfg?.api_key ?? cfg?.apiKey);
}

/**
 * Штрихкод для WB stocks API (поле sku).
 */
async function resolveWildberriesStockSku({ nmId, productId, profileId, organizationId, mpExtra }) {
  const extra = mpExtra && typeof mpExtra === 'object' ? mpExtra : {};
  if (extra.barcode && String(extra.barcode).trim()) return String(extra.barcode).trim();
  if (extra.wb_barcode && String(extra.wb_barcode).trim()) return String(extra.wb_barcode).trim();

  if (productId) {
    const bc = await query('SELECT barcode, marketplaces FROM barcodes WHERE product_id = $1 ORDER BY id', [
      productId
    ]);
    const rows = normalizeBarcodeRows(
      (bc.rows || []).map((r) => ({
        barcode: r.barcode,
        marketplaces: parseBarcodesMarketplacesColumn(r.marketplaces)
      }))
    );
    // ШК с бейджем только Ozon/ЯМ WB не знает — отдаёт 409 NotFound.
    const wbTagged = rows.find((r) => r.marketplaces.includes('wb'));
    if (wbTagged) return wbTagged.barcode;
    const untagged = rows.find((r) => r.marketplaces.length === 0);
    if (untagged) return untagged.barcode;
  }

  try {
    const card = await integrationsService.getWildberriesProductInfo({
      nm_id: nmId,
      profileId,
      organizationId
    });
    const sizes = card?.sizes ?? card?.raw?.sizes ?? [];
    for (const size of sizes) {
      const skus = size?.skus ?? size?.barcodes ?? [];
      if (Array.isArray(skus) && skus.length > 0) {
        const first = skus[0];
        const code = typeof first === 'string' ? first : first?.barcode ?? first?.sku;
        if (code && String(code).trim()) return String(code).trim();
      }
    }
    const vc = card?.vendorCode ?? card?.raw?.vendorCode;
    if (vc && String(vc).trim()) return String(vc).trim();
  } catch (e) {
    logger.warn('[MP Stock Push] WB barcode resolve failed:', e?.message || e);
  }

  return null;
}

/**
 * Вне production остатки на МП не отправляются: локальная база отстаёт от боевой,
 * а ключи МП те же — dev-сервер затирал реальные остатки нулями.
 * Включить явно: MARKETPLACE_STOCK_PUSH_ENABLED=1.
 */
export function isMarketplaceStockPushEnabled() {
  const v = process.env.MARKETPLACE_STOCK_PUSH_ENABLED;
  if (v != null && String(v).trim() !== '') {
    return !/^(0|false|no|off)$/i.test(String(v).trim());
  }
  return process.env.NODE_ENV === 'production';
}

let stockPushDisabledLogged = false;

/**
 * @param {{ marketplace: string, product: object, productSkus: object[], mapping: object, quantity: number, organizationId: number|string, profileId?: number|string|null }} ctx
 */
export async function pushStockToMarketplace(ctx) {
  const mp = String(ctx.marketplace || '').toLowerCase();
  if (!isMarketplaceStockPushEnabled()) {
    if (!stockPushDisabledLogged) {
      stockPushDisabledLogged = true;
      logger.warn(
        `[MP Stock Push] отключено (NODE_ENV=${process.env.NODE_ENV || '—'}): остатки на МП не отправляются. Включить: MARKETPLACE_STOCK_PUSH_ENABLED=1`
      );
    }
    return { marketplace: mp, ok: false, skipped: true, reason: 'stock_push_disabled' };
  }
  const qty = Math.max(0, Math.floor(Number(ctx.quantity) || 0));
  const orgId = ctx.organizationId;
  const profileId = ctx.profileId ?? ctx.product?.profile_id ?? ctx.product?.profileId ?? null;

  if (mp === 'ozon') {
    return pushOzon(ctx, qty, orgId, profileId);
  }
  if (mp === 'wb') {
    return pushWildberries(ctx, qty, orgId, profileId);
  }
  if (mp === 'ym') {
    return pushYandex(ctx, qty, orgId, profileId);
  }
  return { marketplace: mp, ok: false, skipped: true, reason: 'unsupported_marketplace' };
}

async function pushOzonStockRow(stockRow, { quantity, productId, offerId, mpWarehouseId, ozonApiOpts }) {
  // Пока идёт FBS-синк заказов — не занимаем Client-Id stock-пушами.
  while (isOzonOrdersSyncWindowActive()) {
    await sleep(100);
  }

  // Ozon часто отвечает HTTP 200 + result[].errors TOO_MANY_REQUESTS —
  // без ретрая фантомный остаток остаётся на складе МП.
  const maxAttempts = 6;
  let data = null;
  let rowErrors = [];
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    while (isOzonOrdersSyncWindowActive()) {
      await sleep(100);
    }
    data = await ozonApiPostWithRetry('/v2/products/stocks', { stocks: [stockRow] }, ozonApiOpts);
    rowErrors = (data?.result || [])
      .flatMap((row) => (Array.isArray(row?.errors) ? row.errors : []))
      .filter(Boolean);
    if (rowErrors.length === 0) break;
    if (!isOzonStockRateLimitPayload(rowErrors) || attempt >= maxAttempts - 1) {
      const err = new Error(`Ozon stocks: ${JSON.stringify(rowErrors).substring(0, 300)}`);
      if (isOzonStockRateLimitPayload(rowErrors)) {
        noteOzonClientRateLimited(ozonApiOpts);
        err.statusCode = 429;
        err.code = 'OZON_RATE_LIMIT';
      }
      throw err;
    }
    noteOzonClientRateLimited(ozonApiOpts);
    const waitMs = Math.min(30_000, 2000 * 2 ** attempt);
    logger.warn(
      `[MP Stock Push] Ozon stocks rate limited product=${productId} qty=${quantity}, retry in ${Math.round(waitMs / 1000)}s`
    );
    await sleep(waitMs);
  }
  logger.info(
    `[MP Stock Push] Ozon OK product=${productId} offer=${offerId || '—'} qty=${quantity} wh=${mpWarehouseId}`
  );
  return data;
}

async function pushOzon(ctx, quantity, organizationId, profileId) {
  const cfg = await mpConfig({ organizationId, profileId }, 'ozon');
  if (!integrationsService._hasOzonCredentials(cfg)) {
    return { marketplace: 'ozon', ok: false, skipped: true, reason: 'no_credentials' };
  }

  let barcodes = Array.isArray(ctx.barcodes) ? ctx.barcodes : null;
  if (!barcodes && ctx.product?.id) {
    try {
      const bc = await query('SELECT barcode FROM barcodes WHERE product_id = $1 ORDER BY id', [
        ctx.product.id,
      ]);
      barcodes = (bc.rows || []).map((r) => r.barcode).filter(Boolean);
    } catch {
      barcodes = [];
    }
  }

  const baseTargets = resolveOzonStockPushTargets({ ...ctx, barcodes });
  const fallbackTargets = resolveOzonStockPushTargets({
    ...ctx,
    barcodes,
    includeBarcodeFallback: true,
  }).filter((t) => t.source === 'barcode');
  const mpWarehouseId = parseMarketplaceWarehouseId(ctx.mapping?.marketplace_warehouse_id);

  if (baseTargets.length === 0 && fallbackTargets.length === 0) {
    return { marketplace: 'ozon', ok: false, skipped: true, reason: 'no_product_sku' };
  }
  if (!mpWarehouseId) {
    return {
      marketplace: 'ozon',
      ok: false,
      skipped: true,
      reason: String(ctx.mapping?.marketplace_warehouse_id ?? '').trim()
        ? 'invalid_warehouse_mapping'
        : 'no_warehouse_mapping'
    };
  }
  const warehouseIdNum = Number(mpWarehouseId);
  if (!Number.isFinite(warehouseIdNum) || warehouseIdNum <= 0) {
    return { marketplace: 'ozon', ok: false, skipped: true, reason: 'invalid_warehouse_mapping' };
  }

  const ozonApiOpts = { profileId, organizationId };
  return withOzonStockPushLock(async () => {
    const responses = [];
    const offerIds = [];
    const permanentErrors = [];
    let lastTransientError = null;

    const pushTargets = async (targets) => {
      for (const target of targets) {
        const stockRow = { stock: quantity, warehouse_id: warehouseIdNum };
        if (target.offerId) stockRow.offer_id = target.offerId;
        if (target.productId != null) stockRow.product_id = target.productId;
        try {
          const data = await pushOzonStockRow(stockRow, {
            quantity,
            productId: ctx.product?.id,
            offerId: target.offerId,
            mpWarehouseId,
            ozonApiOpts,
          });
          responses.push({
            source: target.source,
            offerId: target.offerId,
            productId: target.productId,
            data,
          });
          if (target.offerId) offerIds.push(target.offerId);
        } catch (e) {
          if (isOzonPermanentStockError(e)) {
            permanentErrors.push({
              offerId: target.offerId,
              productId: target.productId,
              source: target.source,
              error: e?.message || String(e),
            });
            logger.warn(
              `[MP Stock Push] Ozon permanent miss product=${ctx.product?.id} offer=${target.offerId || '—'} source=${target.source}: ${e?.message || e}`
            );
            continue;
          }
          lastTransientError = e;
          // Для временных ошибок не пробуем остальные алиасы — нужен общий ретрай.
          break;
        }
      }
    };

    await pushTargets(baseTargets);
    // Штрихкод только если primary/alias совсем не принялись.
    if (responses.length === 0 && !lastTransientError && fallbackTargets.length > 0) {
      await pushTargets(fallbackTargets);
    }

    if (responses.length > 0) {
      return {
        marketplace: 'ozon',
        ok: true,
        quantity,
        warehouseId: mpWarehouseId,
        offerId: offerIds[0] || null,
        offerIds,
        response: responses[0]?.data ?? null,
        responses,
        permanentErrors: permanentErrors.length ? permanentErrors : undefined,
      };
    }

    if (lastTransientError) {
      throw lastTransientError;
    }

    // Нет живой карточки на Ozon — не ретраим (иначе сотни NOT_FOUND в логах).
    return {
      marketplace: 'ozon',
      ok: false,
      skipped: true,
      reason: 'ozon_offer_not_found',
      quantity,
      warehouseId: mpWarehouseId,
      offerId: baseTargets[0]?.offerId || fallbackTargets[0]?.offerId || null,
      permanentErrors,
    };
  });
}

async function pushWildberries(ctx, quantity, organizationId, profileId) {
  const cfg = await mpConfig({ organizationId, profileId }, 'wildberries');
  const apiKey = wbAuth(cfg);
  if (!apiKey) {
    return { marketplace: 'wb', ok: false, skipped: true, reason: 'no_credentials' };
  }

  const wbSku = ctx.productSkus?.find((s) => s.marketplace === 'wb');
  const nmId = wbSku?.sku || ctx.product?.sku_wb;
  const mpWarehouseId = parseMarketplaceWarehouseId(ctx.mapping?.marketplace_warehouse_id);
  if (!nmId) {
    return { marketplace: 'wb', ok: false, skipped: true, reason: 'no_product_sku' };
  }
  if (!mpWarehouseId) {
    return {
      marketplace: 'wb',
      ok: false,
      skipped: true,
      reason: String(ctx.mapping?.marketplace_warehouse_id ?? '').trim()
        ? 'invalid_warehouse_mapping'
        : 'no_warehouse_mapping'
    };
  }

  let mpExtra = wbSku?.mp_extra;
  if (typeof mpExtra === 'string') {
    try {
      mpExtra = JSON.parse(mpExtra);
    } catch {
      mpExtra = {};
    }
  }

  const barcode = await resolveWildberriesStockSku({
    nmId,
    productId: ctx.product?.id,
    profileId,
    organizationId,
    mpExtra
  });
  if (!barcode) {
    return { marketplace: 'wb', ok: false, skipped: true, reason: 'no_wb_barcode' };
  }

  return withWbStockPushLock(async () => {
    const { response, text } = await fetchWithRateLimitRetry(
      `https://marketplace-api.wildberries.ru/api/v3/stocks/${encodeURIComponent(mpWarehouseId)}`,
      {
        method: 'PUT',
        headers: {
          Authorization: String(apiKey),
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ stocks: [{ sku: barcode, amount: quantity }] })
      },
      { label: 'WB stocks' }
    );
    if (!response.ok) {
      const err = new Error(`WB stocks: ${response.status} ${text.substring(0, 300)}`);
      err.statusCode = response.status;
      throw err;
    }
    logger.info(`[MP Stock Push] WB OK product=${ctx.product?.id} barcode=${barcode} qty=${quantity} wh=${mpWarehouseId}`);
    return { marketplace: 'wb', ok: true, quantity, warehouseId: mpWarehouseId, barcode };
  });
}

function summarizeYandexRejectedOffers(rejectedOffers) {
  const list = Array.isArray(rejectedOffers) ? rejectedOffers : [];
  if (!list.length) return '';
  const first = list[0] || {};
  return String(
    first.reason || first.comment || first.errors?.[0]?.message || JSON.stringify(first)
  ).slice(0, 240);
}

async function postYandexOfferStocks({ businessId, apiKey, agent, body }) {
  const response = await fetch(
    `https://api.partner.market.yandex.ru/v4/businesses/${encodeURIComponent(businessId)}/offers/stocks/update`,
    {
      method: 'POST',
      headers: {
        'Api-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(body),
      agent
    }
  );
  const text = await response.text().catch(() => '');
  let data = {};
  try {
    data = JSON.parse(text || '{}');
  } catch {
    data = {};
  }
  const rejectedOffers = data?.result?.rejectedOffers || data?.rejectedOffers || [];
  return { response, text, rejectedOffers: Array.isArray(rejectedOffers) ? rejectedOffers : [] };
}

async function pushYandex(ctx, quantity, organizationId, profileId) {
  const cfg = await mpConfig({ organizationId, profileId }, 'yandex');
  const apiKey = yandexKey(cfg);
  // campaignId из привязки склада приоритетнее campaign_id кабинета:
  // иначе остатки уходят в другую кампанию при нескольких магазинах YM на одном ключе.
  const parsedYm = parseYandexWarehouseMapping(ctx.mapping?.marketplace_warehouse_id);
  const campaignId = String(
    parsedYm.campaignId || cfg?.campaign_id || cfg?.campaignId || ''
  ).trim();
  if (!apiKey || !campaignId) {
    return { marketplace: 'ym', ok: false, skipped: true, reason: 'no_credentials' };
  }

  const ymSku = ctx.productSkus?.find((s) => s.marketplace === 'ym');
  const offerId = (ymSku?.sku || ctx.product?.sku_ym || ctx.product?.sku || '').trim();
  if (!offerId) {
    return { marketplace: 'ym', ok: false, skipped: true, reason: 'no_product_sku' };
  }

  const mpWarehouseId = String(parsedYm.warehouseId || '').trim();
  const businessIdRaw = cfg?.business_id ?? cfg?.businessId ?? '';
  let businessId = String(businessIdRaw).trim();
  if (!businessId) {
    try {
      const meta = await integrationsService._fetchYandexCampaignSnapshot(campaignId, apiKey);
      businessId = meta?.businessId != null ? String(meta.businessId).trim() : '';
    } catch (e) {
      logger.warn(`[MP Stock Push] YM businessId resolve failed: ${e?.message || e}`);
    }
  }
  if (!businessId) {
    const err = new Error('Укажите business_id в кабинете Яндекс.Маркета');
    err.statusCode = 400;
    throw err;
  }

  const updatedAt = new Date().toISOString();
  const agent = getYandexHttpsAgent();
  const postStocks = (item) =>
    postYandexOfferStocks({
      businessId,
      apiKey,
      agent,
      body: buildYandexOfferStocksBody(item),
    });

  let offerItem = buildYandexOfferStockItem({
    offerId,
    count: quantity,
    updatedAt,
    partnerWarehouseId: mpWarehouseId,
    campaignId,
  });
  let posted = await postStocks(offerItem);
  if (
    posted.response.ok &&
    offerItem.partnerWarehouseId &&
    yandexStockRejectionIsGroupedWarehouse(posted.rejectedOffers)
  ) {
    logger.warn(
      `[MP Stock Push] YM warehouse ${offerItem.partnerWarehouseId} is grouped, retry campaign=${campaignId} offer=${offerId}`
    );
    offerItem = buildYandexOfferStockItem({
      offerId,
      count: quantity,
      updatedAt,
      campaignId,
    });
    posted = await postStocks(offerItem);
  }
  const { response, text, rejectedOffers } = posted;
  const rejected = summarizeYandexRejectedOffers(rejectedOffers);
  if (!response.ok || rejected) {
    const err = new Error(
      `YM stocks: ${response.status}${rejected ? ` ${rejected}` : ` ${text.substring(0, 300)}`}`
    );
    err.statusCode = response.status;
    throw err;
  }
  logger.info(
    `[MP Stock Push] YM OK product=${ctx.product?.id} offer=${offerId} qty=${quantity}` +
      ` campaign=${campaignId}` +
      (mpWarehouseId ? ` wh=${mpWarehouseId}` : '')
  );
  return { marketplace: 'ym', ok: true, quantity, offerId, campaignId, warehouseId: mpWarehouseId || null };
}

export default { pushStockToMarketplace };

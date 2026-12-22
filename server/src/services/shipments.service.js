/**
 * Shipments Service (FBS)
 * Ozon, Яндекс — только локальные поставки (создаём в приложении).
 * Wildberries — создаём поставку на маркетплейсе (POST /api/v3/supplies) и добавляем в неё заказы (PATCH).
 * При закрытии WB-поставки: передача в доставку (PATCH deliver), запрос QR-стикера (GET barcode), сохранение в приложение.
 */

import fs from 'fs';
import { join } from 'path';
import { AsyncLocalStorage } from 'async_hooks';
import { readData, writeData, DATA_DIR } from '../utils/storage.js';
import integrationsService from './integrations.service.js';
import logger from '../utils/logger.js';
import { getFetchProxyAgent } from '../utils/fetchAgent.js';
import { ozonPostingNumberFromOrderId } from '../utils/ozonPosting.js';
import { getYandexHttpsAgent } from '../utils/yandex-https-agent.js';
import { marketplaceWarehouseLabel, shipmentsMatchMarketplaceWarehouse } from '../utils/marketplaceWarehouseId.js';
import { getManualOrderGroupKey } from '../utils/manualOrderGroup.js';

const SHIPMENT_STICKERS_DIR = join(DATA_DIR, 'shipment-stickers');

/**
 * Сколько дней хранить закрытые отгрузки (сборки) в списке.
 * ENV: CLOSED_SHIPMENT_RETENTION_DAYS (предпочтительно) или WB_CLOSED_SHIPMENT_RETENTION_DAYS.
 */
function closedShipmentRetentionDays() {
  const raw = parseInt(
    process.env.CLOSED_SHIPMENT_RETENTION_DAYS ||
      process.env.WB_CLOSED_SHIPMENT_RETENTION_DAYS ||
      '2',
    10
  );
  return Number.isFinite(raw) && raw >= 0 ? raw : 2;
}

/** @deprecated имя оставлено для совместимости nightly/скриптов — то же, что closedShipmentRetentionDays */
function wbClosedShipmentRetentionDays() {
  return closedShipmentRetentionDays();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Поставки лежат одним JSON-файлом (чтение → изменение → запись целиком): параллельные операции
// затирали друг друга — вторая «На сборку» теряла поставку, созданную первой.
const shipmentsLockCtx = new AsyncLocalStorage();
let shipmentsLockTail = Promise.resolve();
let shipmentsLockHolder = null;
const SHIPMENTS_LOCK_MAX_MS = 180_000;

function withShipmentsLock(fn) {
  return function lockedShipmentsOp(...args) {
    const token = shipmentsLockCtx.getStore();
    // Вложенный вызов из той же операции (closeShipment → orders → removeOrderFromOpenShipments).
    if (token && token === shipmentsLockHolder) return fn.apply(this, args);
    const myToken = {};
    const run = shipmentsLockTail.then(() => {
      shipmentsLockHolder = myToken;
      return shipmentsLockCtx.run(myToken, () => fn.apply(this, args));
    });
    // Зависший запрос к МП не должен навсегда заблокировать все поставки.
    shipmentsLockTail = Promise.race([run.catch(() => {}), sleep(SHIPMENTS_LOCK_MAX_MS)]).then(() => {
      if (shipmentsLockHolder === myToken) shipmentsLockHolder = null;
    });
    return run;
  };
}

function retryAfterMsFromResponse(response, fallbackMs) {
  try {
    const ra = response?.headers?.get?.('retry-after');
    if (!ra) return fallbackMs;
    const sec = parseInt(String(ra).trim(), 10);
    if (Number.isFinite(sec) && sec > 0) return sec * 1000;
  } catch {
    /* ignore */
  }
  return fallbackMs;
}

const MARKETPLACES = [
  { code: 'ozon', name: 'Ozon', icon: '🟠', localOnly: true },
  { code: 'wildberries', name: 'Wildberries', icon: '🟣', localOnly: false },
  { code: 'yandex', name: 'Яндекс.Маркет', icon: '🔴', localOnly: true },
  { code: 'manual', name: 'Ручные заказы', icon: '📝', localOnly: true }
];

/** Локальные поставки в JSON: без profileId не показываем пользователям с привязкой к аккаунту (мультитенант). */
function shipmentVisibleForProfile(s, profileId) {
  if (profileId == null || profileId === '') return true;
  const n = typeof profileId === 'string' ? parseInt(profileId, 10) : Number(profileId);
  if (!Number.isFinite(n) || n <= 0) return true;
  const sp = s.profileId;
  if (sp == null || sp === '') return false;
  const sn = typeof sp === 'string' ? parseInt(sp, 10) : Number(sp);
  return Number.isFinite(sn) && sn === n;
}

function normalizeOrgId(value) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? String(Math.trunc(n)) : s;
}

/** Локальные поставки не должны смешиваться между организациями в рамках одного профиля. */
function shipmentVisibleForScope(s, profileId, organizationId) {
  if (!shipmentVisibleForProfile(s, profileId)) return false;
  const org = normalizeOrgId(organizationId);
  if (org == null) return true;
  const so = normalizeOrgId(s?.organizationId ?? s?.organization_id ?? null);
  return so != null && String(so) === String(org);
}

async function getWildberriesConfigForScope(profileId, { organizationId = null } = {}) {
  if (profileId != null && profileId !== '') {
    const cfg = await integrationsService.getMarketplaceConfig('wildberries', { profileId, organizationId });
    return cfg && cfg.api_key ? cfg : null;
  }
  const { marketplaces } = await integrationsService.getAllConfigs();
  return marketplaces?.wildberries?.api_key ? marketplaces.wildberries : null;
}

function wbAuthHeaderFromConfig(cfg) {
  const raw = String(cfg?.api_key || '').trim();
  if (!raw) return '';
  const tokenClean =
    typeof integrationsService?._normalizeWbToken === 'function'
      ? integrationsService._normalizeWbToken(raw)
      : raw.replace(/\s+/g, '').replace(/\uFEFF/g, '').trim();
  return tokenClean.toLowerCase().startsWith('bearer ')
    ? tokenClean
    : `Bearer ${tokenClean}`;
}

async function confirmWBOrdersForAssembly(config, orderIds) {
  // FBS: прямого "confirm" эндпоинта нет. Статус supplierStatus=confirm выставляется при добавлении заказа в поставку.
  // Оставляем функцию как no-op для совместимости вызовов.
  return;
}

function generateId() {
  return `ship-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

async function getLocalShipments() {
  const data = await readData('shipments');
  return Array.isArray(data?.shipments) ? data.shipments : [];
}

/** Кэш индекса orderId→поставка (список заказов дергает его на каждой странице). */
let orderShipmentIndexCache = { key: '', at: 0, map: null };
const ORDER_SHIPMENT_INDEX_CACHE_MS = 20_000;

function orderShipmentLookupKey(marketplace, orderId) {
  const mp = marketplace === 'wb' ? 'wildberries' : marketplace;
  const oid = orderId != null ? String(orderId).trim() : '';
  return oid ? `${mp}|${oid}` : '';
}

function buildNeededShipmentKeys(onlyOrders) {
  if (!Array.isArray(onlyOrders) || onlyOrders.length === 0) return null;
  const set = new Set();
  for (const o of onlyOrders) {
    const k = orderShipmentLookupKey(o?.marketplace, o?.orderId ?? o?.order_id);
    if (k) set.add(k);
  }
  return set.size > 0 ? set : null;
}

async function saveLocalShipments(shipments) {
  await writeData('shipments', { shipments, updatedAt: new Date().toISOString() });
}

/** Минимальная запись только для печати сохранённого QR после «подчистки» списка перед новой поставкой. */
function buildStickerArchiveStub(s) {
  const org = normalizeOrgId(s.organizationId ?? s.organization_id ?? null);
  const m = s.marketplace === 'wb' ? 'wildberries' : s.marketplace;
  return {
    id: s.id,
    marketplace: m,
    closed: true,
    stickerArchiveOnly: true,
    qrStickerPath: s.qrStickerPath,
    orderIds: [],
    createdAt: s.createdAt || new Date().toISOString(),
    closedAt: s.closedAt || s.createdAt || new Date().toISOString(),
    ...(s.profileId != null && s.profileId !== '' ? { profileId: s.profileId } : {}),
    ...(org ? { organizationId: org } : {})
  };
}

/** Время закрытия / даты для политики хранения (мс). */
function shipmentRetentionTimeMs(s) {
  const raw = s?.closedAt ?? s?.shipmentDate ?? s?.createdAt ?? s?.date ?? null;
  if (raw == null || String(raw).trim() === '') return null;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * Закрытая отгрузка старше retentionDays (по closedAt / дате).
 * Для всех МП (Ozon / WB / YM / manual). Без даты не удаляем — безопаснее оставить.
 */
function isClosedShipmentPastRetention(s, retentionDays = closedShipmentRetentionDays()) {
  if (!s) return false;
  const closed =
    s.closed === true ||
    s.done === true ||
    String(s.status || '').toLowerCase() === 'closed' ||
    String(s.status || '').toLowerCase() === 'done';
  if (!closed) return false;
  if (s.stickerArchiveOnly === true) return false;
  const t = shipmentRetentionTimeMs(s);
  if (t == null) return false;
  const days = Math.max(0, Number(retentionDays) || 0);
  return Date.now() - t >= days * 24 * 60 * 60 * 1000;
}

/** @deprecated совместимость — то же, что isClosedShipmentPastRetention */
function isClosedWbPastRetention(s, retentionDays = closedShipmentRetentionDays()) {
  return isClosedShipmentPastRetention(s, retentionDays);
}

/**
 * Перед созданием новой поставки: убираем закрытые того же МП/scope старше retention.
 * Для WB QR оставляем в stickerArchiveOnly.
 */
async function pruneClosedLocalShipmentsForNewCreate(marketplaceCode, { profileId = null, organizationId = null } = {}) {
  const org = normalizeOrgId(organizationId);
  const all = await getLocalShipments();
  const next = [];
  let pruned = 0;
  const mpNorm = marketplaceCode === 'wb' ? 'wildberries' : marketplaceCode;
  for (const s of all) {
    const isLocal = s?.id && String(s.id).startsWith('ship-');
    const m = s.marketplace === 'wb' ? 'wildberries' : s.marketplace;
    const drop =
      isLocal &&
      m === mpNorm &&
      s.closed === true &&
      shipmentVisibleForScope(s, profileId, org) &&
      !s.stickerArchiveOnly &&
      isClosedShipmentPastRetention(s);
    if (drop) {
      pruned += 1;
      if (s.qrStickerPath) {
        next.push(buildStickerArchiveStub(s));
      }
      continue;
    }
    next.push(s);
  }
  if (pruned > 0) {
    await saveLocalShipments(next);
    logger.info(
      `[Shipments] Pruned ${pruned} closed ${mpNorm} shipment(s) older than ${closedShipmentRetentionDays()}d before new create`
    );
  }
  return next;
}

/**
 * Ежедневная очистка: закрытые локальные отгрузки старше N дней (все МП).
 * @returns {{ pruned: number, retentionDays: number }}
 */
async function pruneExpiredClosedWbShipments({ days = closedShipmentRetentionDays() } = {}) {
  const retentionDays = Math.max(0, Number(days) || 0);
  const all = await getLocalShipments();
  const next = [];
  let pruned = 0;
  for (const s of all) {
    const isLocal = s?.id && String(s.id).startsWith('ship-');
    if (isLocal && isClosedShipmentPastRetention(s, retentionDays)) {
      pruned += 1;
      if (s.qrStickerPath) {
        next.push(buildStickerArchiveStub(s));
      }
      continue;
    }
    next.push(s);
  }
  if (pruned > 0) {
    await saveLocalShipments(next);
    logger.info(`[Shipments] Pruned ${pruned} expired closed shipment(s) (retention=${retentionDays}d)`);
  }
  return { pruned, retentionDays };
}

/**
 * Список поставок: Ozon/Яндекс — из локального хранилища; WB — с маркетплейса + локальные (созданные через нас).
 */
async function getShipments({ profileId, organizationId } = {}) {
  const localAll = await getLocalShipments();
  const local = localAll.filter((s) => shipmentVisibleForScope(s, profileId, organizationId));
  const byMarketplace = { ozon: [], wildberries: [], yandex: [], manual: [] };

  for (const s of local) {
    if (s.stickerArchiveOnly) continue;
    // Закрытые отгрузки старше retention не показываем (файл чистит nightly / создание новой).
    if (isClosedShipmentPastRetention(s)) continue;
    const code = s.marketplace === 'wb' ? 'wildberries' : s.marketplace;
    if (byMarketplace[code]) {
      byMarketplace[code].push(normalizeShipment(s));
    }
  }

  try {
    const wbConfig = await getWildberriesConfigForScope(profileId, { organizationId });
    if (wbConfig?.api_key) {
      const wbList = await fetchWBSupplies(wbConfig);
      const localWbIds = new Set(byMarketplace.wildberries.map(s => s.externalId).filter(Boolean));
      for (const s of wbList) {
        if (localWbIds.has(s.id) || localWbIds.has(s.externalId)) continue;
        if (isClosedShipmentPastRetention(s)) continue;
        byMarketplace.wildberries.push(s);
      }
      byMarketplace.wildberries.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    }
  } catch (e) {
    logger.warn('[Shipments] WB fetch:', e.message);
  }

  return { marketplaces: MARKETPLACES, list: byMarketplace };
}

/** ID поставки WB в подписи (без дубля «WB WB-GI-…»). */
function wbSupplyLabelId(supplyId) {
  const id = supplyId != null ? String(supplyId).trim() : '';
  if (!id) return '';
  if (/^WB[-\s]/i.test(id)) return id;
  return `WB ${id}`;
}

/** Отображаемое имя поставки WB: дата + номер supply в ЛК. */
function formatWbShipmentDisplayName(supplyId, customName = null) {
  const label = wbSupplyLabelId(supplyId);
  const custom = customName != null ? String(customName).trim() : '';
  if (custom && label && !custom.includes(label)) {
    return `${custom} · ${label}`;
  }
  if (custom) return custom;
  const date = new Date().toLocaleDateString('ru-RU');
  return label ? `Сборка ${date} · ${label}` : `Сборка ${date}`;
}

/** Имя для POST /api/v3/supplies (1–128 символов, WB API). */
function buildWbSupplyApiName({ supplyId = null, customName = null, shipmentDate = null } = {}) {
  let name = formatWbShipmentDisplayName(supplyId, customName);
  if (!String(name || '').trim()) {
    const date =
      shipmentDate && !Number.isNaN(new Date(shipmentDate).getTime())
        ? new Date(shipmentDate).toLocaleDateString('ru-RU')
        : new Date().toLocaleDateString('ru-RU');
    const label = wbSupplyLabelId(supplyId);
    name = label ? `Сборка ${date} · ${label}` : `Сборка ${date}`;
  }
  name = String(name).trim();
  if (name.length < 6) {
    const tail = supplyId ? String(supplyId).replace(/\s+/g, '') : Date.now().toString(36).slice(-6);
    name = `${name} ${tail}`.trim();
  }
  if (name.length > 128) name = name.slice(0, 128);
  return name;
}

/** В отгрузке ручной заказ с несколькими товарами — одна запись (group id), не строка на товар. */
function collapseShipmentOrderIds(marketplace, orderIds) {
  const mp = String(marketplace || '').toLowerCase();
  const list = Array.isArray(orderIds) ? orderIds : [];
  if (mp !== 'manual') return list.map((id) => String(id));
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const id = String(raw ?? '').trim();
    if (!id) continue;
    const key = getManualOrderGroupKey(id) || id;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function shipmentOrderIdMatches(marketplace, storedId, wantedId) {
  const stored = String(storedId ?? '').trim();
  const wanted = String(wantedId ?? '').trim();
  if (!stored || !wanted) return false;
  if (stored === wanted) return true;
  if (String(marketplace || '').toLowerCase() !== 'manual') return false;
  return getManualOrderGroupKey(stored) === getManualOrderGroupKey(wanted);
}

function normalizeShipment(s) {
  const closed = s.closed === true;
  const isWb = s.marketplace === 'wildberries' || s.marketplace === 'wb';
  const orderIds = collapseShipmentOrderIds(s.marketplace, s.orderIds || []);
  const hasOrders = orderIds.length > 0;
  const noQr = !s.qrStickerPath;
  let localWbOnly = s.localWbOnly === true;
  if (
    isWb &&
    closed &&
    hasOrders &&
    noQr &&
    s.localWbOnly !== true &&
    s.localWbOnly !== false
  ) {
    localWbOnly = true;
  }
  const displayName = isWb ? formatWbShipmentDisplayName(s.externalId, s.name) : s.name || s.id;
  return {
    id: s.id,
    marketplace: s.marketplace,
    name: displayName,
    status: closed ? 'closed' : (s.status || 'draft'),
    closed,
    externalId: s.externalId,
    warehouseId: s.warehouseId ?? s.warehouse_id ?? null,
    marketplaceWarehouseId: s.marketplaceWarehouseId ?? s.marketplace_warehouse_id ?? null,
    orderIds,
    productsCount: orderIds.length,
    createdAt: s.createdAt,
    shipmentDate: s.shipmentDate,
    qrStickerPath: s.qrStickerPath || null,
    /** true, если заказы есть только в ERM, на WB в supply не попали */
    localWbOnly,
    wbLastSyncError: s.wbLastSyncError || null,
  };
}

/**
 * Добавить заказы в supply WB. При 409 не бросает — возвращает { ok: false }.
 * Обновляет ship.externalId / ship.name при создании supply.
 */
async function pushOrdersToWildberriesSupply(ship, orderIds, { organizationId = null } = {}) {
  const wbConfig = await getWildberriesConfigForScope(ship.profileId, { organizationId });
  if (!wbConfig?.api_key) {
    return {
      ok: false,
      reason: 'no_api',
      message: 'Нет API-ключа Wildberries — заказы только в ERM',
    };
  }

  const unique = Array.from(new Set((orderIds || []).map((o) => String(o)).filter(Boolean)));
  let supplyId = ship.externalId ? String(ship.externalId) : null;

  if (!supplyId) {
    const apiName = buildWbSupplyApiName({
      customName: ship.name,
      shipmentDate: ship.createdAt || ship.shipmentDate || ship.closedAt,
    });
    supplyId = await createWBSupply(wbConfig, { name: apiName });
    ship.externalId = supplyId;
    ship.name = formatWbShipmentDisplayName(supplyId, ship.name);
    logger.info(`[Shipments WB] Created supply ${supplyId} for shipment ${ship.id}`);
  }

  if (unique.length === 0) {
    return { ok: true, supplyId, added: 0, message: 'Нет заказов для добавления' };
  }

  try {
    await confirmWBOrdersForAssembly(wbConfig, unique);
    await addOrdersToWBSupplyBatch(wbConfig, supplyId, unique);
    return { ok: true, supplyId, added: unique.length };
  } catch (e) {
    if (e.message && e.message.includes('404') && supplyId) {
      logger.warn(`[Shipments WB] Supply ${supplyId} not found, creating new`);
      try {
        const apiName = buildWbSupplyApiName({
          customName: ship.name,
          shipmentDate: ship.createdAt || ship.shipmentDate || ship.closedAt,
        });
        const newSupplyId = await createWBSupply(wbConfig, { name: apiName });
        ship.externalId = newSupplyId;
        ship.name = formatWbShipmentDisplayName(newSupplyId, ship.name);
        await addOrdersToWBSupplyBatch(wbConfig, newSupplyId, unique);
        return { ok: true, supplyId: newSupplyId, added: unique.length, recreatedSupply: true };
      } catch (e2) {
        logger.warn('[Shipments WB] recreate supply failed', { message: e2?.message || String(e2) });
        return {
          ok: false,
          supplyId: ship.externalId || supplyId,
          statusCode: e2?.statusCode || e?.statusCode || 502,
          message: e2?.message || e?.message || 'Не удалось добавить заказы в поставку WB',
          failedOrderIds: e2?.failedOrderIds || e?.failedOrderIds,
        };
      }
    }
    return {
      ok: false,
      supplyId,
      statusCode: e?.statusCode || 502,
      message: e?.message || 'Не удалось добавить заказы в поставку WB',
      failedOrderIds: e?.failedOrderIds,
    };
  }
}

/** Передать supply в доставку на WB и сохранить QR-этикетку в ship.qrStickerPath. */
async function applyWbSupplyQrSticker(ship, wbConfig) {
  if (!ship?.externalId || !wbConfig?.api_key) return false;

  try {
    await wbDeliverSupply(wbConfig, ship.externalId);
  } catch (e) {
    const msg = String(e?.message || '');
    if (!/already|delivered|complete|409/i.test(msg)) {
      throw e;
    }
    logger.warn(`[Shipments WB] deliver ${ship.externalId}: ${msg.slice(0, 120)}`);
  }

  let barcodeBase64 = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt > 0) await sleep(600);
    barcodeBase64 = await wbGetSupplyBarcode(wbConfig, ship.externalId, 'png');
    if (barcodeBase64) break;
  }

  if (!barcodeBase64) {
    logger.warn('[Shipments WB] barcode empty after deliver', ship.externalId);
    return false;
  }

  if (!fs.existsSync(SHIPMENT_STICKERS_DIR)) {
    fs.mkdirSync(SHIPMENT_STICKERS_DIR, { recursive: true });
  }
  const safeName = `${(ship.id || ship.externalId).replace(/[^a-zA-Z0-9-_]/g, '_')}.png`;
  fs.writeFileSync(join(SHIPMENT_STICKERS_DIR, safeName), Buffer.from(barcodeBase64, 'base64'));
  ship.qrStickerPath = `shipment-stickers/${safeName}`;
  return true;
}

/**
 * Синхронизация заказов поставки с WB + (для закрытой) deliver и этикетка.
 */
async function syncWildberriesShipmentToMarketplace(
  shipmentId,
  { profileId = null, organizationId = null } = {}
) {
  const shipments = await getLocalShipments();
  const ship = shipments.find((s) => s.id === shipmentId);
  if (!ship) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (!shipmentVisibleForScope(ship, profileId, organizationId)) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (ship.marketplace !== 'wildberries') {
    const err = new Error('Синхронизация с WB только для поставок Wildberries');
    err.statusCode = 400;
    throw err;
  }

  const orderIds = Array.isArray(ship.orderIds) ? ship.orderIds : [];
  const push = await pushOrdersToWildberriesSupply(ship, orderIds, { organizationId });

  if (!push.ok) {
    ship.localWbOnly = true;
    ship.wbLastSyncError = push.message || 'Не удалось добавить заказы в поставку WB';
    ship._lastWbPush = push;
    await saveLocalShipments(shipments);
    const err = new Error(ship.wbLastSyncError);
    err.statusCode = push.statusCode || 409;
    err.failedOrderIds = push.failedOrderIds;
    throw err;
  }

  ship.localWbOnly = false;
  delete ship.wbLastSyncError;
  delete ship._lastWbPush;
  delete ship.wbPushRetries;

  let stickerApplied = false;
  if (ship.closed && ship.externalId) {
    const wbConfig = await getWildberriesConfigForScope(ship.profileId, { organizationId });
    if (wbConfig?.api_key) {
      try {
        stickerApplied = await applyWbSupplyQrSticker(ship, wbConfig);
      } catch (e) {
        ship.wbLastSyncError = `Заказы на WB, этикетка: ${e.message}`;
        logger.warn('[Shipments WB] sticker after sync:', e.message);
      }
    }
  }

  await saveLocalShipments(shipments);
  return {
    shipment: normalizeShipment(ship),
    push,
    stickerApplied,
  };
}

const WB_PUSH_RETRY_MAX = 24;
const WB_PUSH_RETRY_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

function isRetryableWbPushFailure(ship) {
  const status = ship?._lastWbPush?.statusCode;
  if (status === 429 || status === 'network') return true;
  if (typeof status === 'number' && status >= 500) return true;
  return status == null && /\(429\)/.test(String(ship?.wbLastSyncError || ''));
}

/**
 * Открытые WB-отгрузки, заказы которых не попали в поставку WB из-за лимита/сбоя WB.
 * Без поставки WB не выдаёт этикетки заказов — повторяем отправку в фоне.
 * 409 (заказ в другой поставке / неподходящий статус) не повторяем — нужен человек.
 */
async function retryFailedWildberriesSupplyPushes() {
  const now = Date.now();
  const shipments = await getLocalShipments();
  const candidates = shipments.filter(
    (s) =>
      (s.marketplace === 'wildberries' || s.marketplace === 'wb') &&
      !s.closed &&
      s.localWbOnly === true &&
      Array.isArray(s.orderIds) &&
      s.orderIds.length > 0 &&
      (Number(s.wbPushRetries) || 0) < WB_PUSH_RETRY_MAX &&
      now - new Date(s.createdAt || 0).getTime() < WB_PUSH_RETRY_MAX_AGE_MS &&
      isRetryableWbPushFailure(s)
  );
  const results = [];
  for (const cand of candidates) {
    const all = await getLocalShipments();
    const ship = all.find((s) => s.id === cand.id);
    if (!ship) continue;
    ship.wbPushRetries = (Number(ship.wbPushRetries) || 0) + 1;
    await saveLocalShipments(all);
    try {
      await syncWildberriesShipmentToMarketplace(ship.id, {
        profileId: ship.profileId ?? null,
        organizationId: ship.organizationId ?? null,
      });
      logger.info(`[Shipments WB] retry push ok: ${ship.id} (${ship.externalId || '—'}), orders=${ship.orderIds.length}`);
      results.push({ id: ship.id, ok: true });
    } catch (e) {
      logger.warn(`[Shipments WB] retry push failed: ${ship.id} attempt=${ship.wbPushRetries}: ${e?.message || e}`);
      results.push({ id: ship.id, ok: false, statusCode: e?.statusCode ?? null });
      if (e?.statusCode === 429) break;
    }
  }
  return results;
}

async function fetchWBSupplies(config) {
  const { api_key } = config;
  const agent = getFetchProxyAgent();
  const url = 'https://marketplace-api.wildberries.ru/api/v3/supplies?next=0';
  let response;
  for (let attempt = 0; attempt < 4; attempt++) {
    response = await fetch(url, {
      method: 'GET',
      headers: { Authorization: wbAuthHeaderFromConfig({ api_key }), Accept: 'application/json' },
      ...(agent && { agent })
    });
    if (response.ok) break;
    if (response.status === 429 && attempt < 3) {
      const waitMs = retryAfterMsFromResponse(response, 4000 * (attempt + 1));
      logger.warn(`[Shipments WB] rate limited 429 (supplies list), retry in ${Math.round(waitMs / 1000)}s...`);
      await sleep(waitMs);
      continue;
    }
    break;
  }
  if (!response?.ok) return [];
  const data = await response.json().catch(() => ({}));
  const supplies = Array.isArray(data?.supplies) ? data.supplies : [];
  return supplies.map(s => {
    const done = s.done === true;
    const closedAt = s.closedAt ?? s.closed_at ?? null;
    return {
      id: s.id ?? s.supplyId,
      marketplace: 'wildberries',
      name: s.name ?? s.supplyId ?? String(s.id),
      status: s.status ?? (done ? 'done' : 'active'),
      closed: done,
      done,
      externalId: String(s.id ?? s.supplyId),
      orderIds: [],
      productsCount: s.ordersCount ?? s.quantity ?? 0,
      createdAt: s.createdAt ?? s.date,
      closedAt: closedAt || undefined,
      shipmentDate: closedAt ?? s.shipmentDate
    };
  });
}

/**
 * Создать поставку. Ozon/Яндекс — только локально. WB — создать на маркетплейсе и сохранить у себя.
 */
async function createShipment({
  marketplace,
  name,
  profileId = null,
  organizationId = null,
  warehouseId = null,
  marketplaceWarehouseId = null,
} = {}) {
  const code = marketplace === 'wb' ? 'wildberries' : marketplace;
  if (!['ozon', 'wildberries', 'yandex', 'manual'].includes(code)) {
    const err = new Error('Неизвестный маркетплейс');
    err.statusCode = 400;
    throw err;
  }

  await pruneClosedLocalShipmentsForNewCreate(code, { profileId, organizationId });
  const shipments = await getLocalShipments();
  const id = generateId();
  const now = new Date().toISOString();
  const org = normalizeOrgId(organizationId);
  const mpWh =
    marketplaceWarehouseId != null && String(marketplaceWarehouseId).trim() !== ''
      ? String(marketplaceWarehouseId).trim()
      : null;
  const erpWhNum =
    warehouseId != null && warehouseId !== '' ? Number(warehouseId) : NaN;
  const mpWhFields = {
    ...(mpWh ? { marketplaceWarehouseId: mpWh } : {}),
    ...(Number.isFinite(erpWhNum) && erpWhNum > 0 ? { warehouseId: erpWhNum } : {}),
  };

  if (code === 'manual') {
    const whId = warehouseId != null && warehouseId !== '' ? Number(warehouseId) : NaN;
    if (!Number.isFinite(whId) || whId < 1) {
      const err = new Error('Укажите склад для отгрузки ручных заказов');
      err.statusCode = 400;
      throw err;
    }
    const local = {
      id,
      marketplace: 'manual',
      name: name || `Отгрузка ${new Date().toLocaleDateString('ru-RU')}`,
      status: 'draft',
      closed: false,
      warehouseId: whId,
      orderIds: [],
      createdAt: now,
      ...(profileId != null && profileId !== '' ? { profileId } : {}),
      ...(org ? { organizationId: org } : {}),
    };
    shipments.push(local);
    await saveLocalShipments(shipments);
    return normalizeShipment(local);
  }

  if (code === 'wildberries') {
    const wbConfig = await getWildberriesConfigForScope(profileId, { organizationId });
    if (wbConfig?.api_key) {
      const apiName = buildWbSupplyApiName({
        customName: name,
        shipmentDate: now,
      });
      const supplyId = await createWBSupply(wbConfig, { name: apiName });
      const local = {
        id,
        marketplace: code,
        name: formatWbShipmentDisplayName(supplyId, name),
        status: 'active',
        closed: false,
        externalId: supplyId,
        orderIds: [],
        createdAt: now,
        ...mpWhFields,
        ...(profileId != null && profileId !== '' ? { profileId } : {}),
        ...(org ? { organizationId: org } : {}),
      };
      shipments.push(local);
      await saveLocalShipments(shipments);
      return normalizeShipment(local);
    }
    logger.warn(
      '[Shipments] Wildberries: нет API-ключа для этого аккаунта — поставка только в ERM, без ЛК WB. ' +
        'Добавьте ключ в «Интеграции» и повторно отправьте на сборку или оформите поставки в кабинете WB.'
    );
    const local = {
      id,
      marketplace: code,
      name: name || `Сборка ${new Date().toLocaleDateString('ru-RU')}`,
      status: 'active',
      closed: false,
      orderIds: [],
      createdAt: now,
      localWbOnly: true,
      ...mpWhFields,
      ...(profileId != null && profileId !== '' ? { profileId } : {}),
      ...(org ? { organizationId: org } : {}),
    };
    shipments.push(local);
    await saveLocalShipments(shipments);
    return normalizeShipment(local);
  }

  const local = {
    id,
    marketplace: code,
    name: name || `Поставка ${id.slice(-6)}`,
    status: 'draft',
    closed: false,
    orderIds: [],
    createdAt: now,
    ...mpWhFields,
    ...(profileId != null && profileId !== '' ? { profileId } : {}),
    ...(org ? { organizationId: org } : {}),
  };
  shipments.push(local);
  await saveLocalShipments(shipments);
  return normalizeShipment(local);
}

/** Не подхватываем «забытые» открытые сборки (месяцами) — WB в такую GI уже не принимает заказы. */
const OPEN_SHIPMENT_REUSE_DAYS = 14;

function isOpenShipmentReusable(s) {
  if (!s || s.closed === true || s.stickerArchiveOnly === true) return false;
  const raw = s.createdAt ?? s.date ?? null;
  if (raw == null || String(raw).trim() === '') return false;
  const t = new Date(raw).getTime();
  if (!Number.isFinite(t)) return false;
  return Date.now() - t < OPEN_SHIPMENT_REUSE_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * Получить текущую открытую поставку по маркетплейсу и складу МП или создать новую.
 * Заказы с разных складов WB/Ozon/YM не смешиваются в одной поставке.
 */
async function getOrCreateOpenShipment(
  marketplace,
  { profileId = null, organizationId = null, warehouseId = null, marketplaceWarehouseId = null } = {}
) {
  const code = marketplace === 'wb' ? 'wildberries' : marketplace;
  if (!['ozon', 'wildberries', 'yandex', 'manual'].includes(code)) {
    const err = new Error('Неизвестный маркетплейс');
    err.statusCode = 400;
    throw err;
  }
  const shipments = await getLocalShipments();
  const org = normalizeOrgId(organizationId);
  const whId =
    code === 'manual' && warehouseId != null && warehouseId !== ''
      ? Number(warehouseId)
      : null;
  const openCandidates = shipments.filter((s) => {
    const m = s.marketplace === 'wb' ? 'wildberries' : s.marketplace;
    if (m !== code || s.closed === true) return false;
    if (!isOpenShipmentReusable(s)) return false;
    if (!shipmentVisibleForScope(s, profileId, org)) return false;
    if (code === 'manual') {
      const shipWh = Number(s.warehouseId ?? s.warehouse_id);
      if (!Number.isFinite(whId) || whId < 1) return false;
      return Number.isFinite(shipWh) && shipWh === whId;
    }
    return shipmentsMatchMarketplaceWarehouse(s, marketplaceWarehouseId);
  });
  if (openCandidates.length) {
    // Как overflow при закрытии: сначала непустые (туда уже перенесли несобранные), потом меньше заказов.
    openCandidates.sort((a, b) => {
      const ca = Array.isArray(a.orderIds) ? a.orderIds.length : 0;
      const cb = Array.isArray(b.orderIds) ? b.orderIds.length : 0;
      const aEmpty = ca === 0 ? 1 : 0;
      const bEmpty = cb === 0 ? 1 : 0;
      if (aEmpty !== bEmpty) return aEmpty - bEmpty;
      if (ca !== cb) return ca - cb;
      return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    });
    return normalizeShipment(openCandidates[0]);
  }
  const dateLabel = new Date().toLocaleDateString('ru-RU');
  const whLabel = marketplaceWarehouseLabel(marketplaceWarehouseId);
  const baseName =
    code === 'manual'
      ? `Отгрузка ${dateLabel}`
      : whLabel
        ? `Сборка ${dateLabel} · ${whLabel}`
        : `Сборка ${dateLabel}`;
  return createShipment({
    marketplace: code,
    name: code === 'manual' ? baseName : formatWbShipmentDisplayName(null, baseName),
    profileId,
    organizationId,
    warehouseId: code === 'manual' ? whId : warehouseId,
    marketplaceWarehouseId
  });
}

const ASSEMBLED_CLOSE_STATUSES = new Set(['assembled', 'shipped']);

/** Уже ушли с этапа сборки — в поставке «застряли», не требуют «Собран». */
const STALE_SHIPMENT_STATUSES = new Set([
  'in_transit',
  'delivered',
  'in_procurement',
  'shipped',
]);

function orderStatusLabel(status) {
  const s = String(status || '').toLowerCase();
  const map = {
    new: 'Новый',
    in_procurement: 'В закупке',
    in_assembly: 'На сборке',
    assembled: 'Собран',
    shipped: 'Отгружен',
    in_transit: 'В пути',
    delivered: 'Доставлен',
    cancelled: 'Отменён',
    not_found: 'Не найден в ERP'
  };
  return map[s] || s || '—';
}

function isOrderStaleInShipment(status) {
  return STALE_SHIPMENT_STATUSES.has(String(status || '').toLowerCase());
}

function isOrderCancelledForClose(status) {
  return String(status || '').toLowerCase() === 'cancelled';
}

function isOrderReadyForShipmentClose(status) {
  return ASSEMBLED_CLOSE_STATUSES.has(String(status || '').toLowerCase());
}

/**
 * Проверка заказов в поставке перед закрытием.
 */
async function inspectShipmentOrdersForClose(ship, profileId) {
  const { default: ordersService } = await import('./orders.service.js');
  const mp = ship.marketplace;
  const notAssembled = [];
  const staleInShipment = [];
  const cancelled = [];
  const ready = [];

  const found = await ordersService.findOrdersForShipmentClose(mp, ship.orderIds || [], { profileId });
  for (const rawOid of ship.orderIds || []) {
    const orderId = String(rawOid).trim();
    if (!orderId) continue;
    const order = found.get(orderId) || null;
    const st = order ? String(order.status || '').toLowerCase() : 'not_found';
    const item = {
      orderId,
      status: st,
      statusLabel: orderStatusLabel(st),
      productName: order?.productName || order?.product_name || null
    };
    if (!order || st === 'not_found') {
      notAssembled.push(item);
    } else if (isOrderCancelledForClose(st)) {
      cancelled.push(item);
    } else if (isOrderStaleInShipment(st)) {
      staleInShipment.push(item);
    } else if (!isOrderReadyForShipmentClose(st)) {
      notAssembled.push(item);
    } else {
      ready.push(item);
    }
  }

  return { notAssembled, staleInShipment, cancelled, ready };
}

async function removeStaleOrdersFromShipment(ship, profileId, organizationId) {
  const preview = await inspectShipmentOrdersForClose(ship, profileId);
  const staleIds = (preview.staleInShipment || []).map((i) => i.orderId).filter(Boolean);
  if (!staleIds.length) return { removed: 0, preview };
  await removeOrdersFromShipment(ship.id, staleIds, { profileId, organizationId });
  const refreshed = await getShipmentById(ship.id, { profileId, organizationId });
  const nextPreview = refreshed
    ? await inspectShipmentOrdersForClose(refreshed, profileId)
    : preview;
  return { removed: staleIds.length, preview: nextPreview, ship: refreshed };
}

async function getShipmentClosePreview(shipmentId, { profileId = null, organizationId = null } = {}) {
  const ship = await getShipmentById(shipmentId, { profileId, organizationId });
  if (!ship) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (ship.closed) {
    const err = new Error('Поставка уже закрыта');
    err.statusCode = 400;
    throw err;
  }
  const issues = await inspectShipmentOrdersForClose(ship, profileId);
  return {
    shipmentId: ship.id,
    canCloseImmediately: !issues.notAssembled.length && !issues.cancelled.length,
    ...issues
  };
}

function shipmentCloseConfirmError(preview) {
  const err = new Error(
    'Перед закрытием поставки нужно решить, что делать с несобранными и отменёнными заказами'
  );
  err.statusCode = 409;
  err.details = {
    code: 'SHIPMENT_CLOSE_CONFIRM_REQUIRED',
    notAssembled: preview.notAssembled,
    staleInShipment: preview.staleInShipment || [],
    cancelled: preview.cancelled,
    ready: preview.ready
  };
  return err;
}

/** WB: push, deliver и QR после локального закрытия (не блокирует HTTP). */
async function finalizeWildberriesShipmentClose({ shipmentId, profileId, organizationId, orderIds }) {
  const shipments = await getLocalShipments();
  const ship = shipments.find((s) => s.id === shipmentId);
  if (!ship || ship.marketplace !== 'wildberries') return;

  const ids = Array.isArray(orderIds) ? orderIds : ship.orderIds || [];
  try {
    const push = ids.length > 0 ? await pushOrdersToWildberriesSupply(ship, ids, { organizationId }) : { ok: true, added: 0 };

    if (!push.ok) {
      ship.wbLastSyncError = push.message || 'Заказы не добавлены в поставку WB';
      ship.localWbOnly = !ship.externalId;
      logger.warn(`[Shipments] Закрытие ${shipmentId}: WB push — ${ship.wbLastSyncError}`);
    } else {
      ship.localWbOnly = false;
      delete ship.wbLastSyncError;
    }

    const wbConfig = await getWildberriesConfigForScope(ship.profileId ?? profileId, { organizationId });
    if (wbConfig?.api_key && ship.externalId) {
      try {
        const stickerOk = await applyWbSupplyQrSticker(ship, wbConfig);
        if (stickerOk) {
          ship.localWbOnly = false;
          delete ship.wbLastSyncError;
        } else if (!ship.wbLastSyncError) {
          ship.wbLastSyncError =
            'Поставка передана на WB, этикетка пока недоступна — откройте «Печать этикетки»';
        }
      } catch (e) {
        ship.wbLastSyncError = ship.wbLastSyncError || `Этикетка WB: ${e.message}`;
        logger.warn('[Shipments] WB deliver/barcode:', e.message);
      }
    } else if (ids.length > 0 && !wbConfig?.api_key) {
      ship.wbLastSyncError = ship.wbLastSyncError || 'Wildberries API не настроен';
      if (!ship.externalId) ship.localWbOnly = true;
    }
  } catch (e) {
    ship.localWbOnly = !ship.externalId;
    ship.wbLastSyncError = e.message || 'Ошибка передачи поставки на WB';
    logger.warn('[Shipments] WB sync on close:', e.message);
  }

  await saveLocalShipments(shipments);
}

/** Списание остатков и статус «Отгружен» после закрытия поставки FBS. */
async function finalizeShipmentCloseStock({ shipmentId, marketplace, orderIds, profileId }) {
  if (!orderIds?.length || !marketplace) {
    return { processed: 0, skipped: 0, notFound: 0, statusUpdated: 0 };
  }
  const { default: ordersService } = await import('./orders.service.js');
  let fin = { processed: 0, skipped: 0, notFound: 0 };
  let st = { updated: 0, skipped: 0, notFound: 0 };
  try {
    fin = await ordersService.applyAssemblyStockForShipmentOrders(marketplace, orderIds, profileId);
  } catch (e) {
    logger.warn(`[Shipments] Закрытие ${shipmentId}: списание остатков:`, e?.message || e);
    throw e;
  }
  try {
    st = await ordersService.markShipmentOrdersAsShipped(marketplace, orderIds, profileId);
  } catch (e) {
    logger.warn(`[Shipments] Закрытие ${shipmentId}: статус «Отгружен»:`, e?.message || e);
  }
  logger.info(
    `[Shipments] Закрытие ${shipmentId}: резерв и списание — обработано ${fin?.processed ?? 0}, ` +
      `пропущено ${fin?.skipped ?? 0}, не найдено ${fin?.notFound ?? 0}; ` +
      `внутренний «Отгружен»: ${st?.updated ?? 0}, пропущено ${st?.skipped ?? 0}, не найдено ${st?.notFound ?? 0}`
  );
  return {
    ...fin,
    statusUpdated: st?.updated ?? 0,
    statusSkipped: st?.skipped ?? 0,
    statusNotFound: st?.notFound ?? 0
  };
}

/**
 * Яндекс не узнаёт о сборке из ERP: без READY_TO_SHIP заказ в ЛК остаётся «Новым»
 * (риск просрочки/отмены), а синк возвращает его как STARTED.
 */
async function markYandexOrdersReadyToShip({ shipmentId, campaignId, orderIds, profileId = null, organizationId = null }) {
  const ids = [...new Set((orderIds || []).map((id) => String(id).split(':')[0].trim()).filter((id) => /^\d+$/.test(id)))];
  if (!ids.length) return { ok: 0, failed: [] };

  const config = await integrationsService
    .getMarketplaceConfig('yandex', { profileId, organizationId })
    .catch(() => null);
  const apiKey = String(config?.api_key ?? config?.apiKey ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\uFEFF/g, '')
    .trim();
  if (!apiKey) {
    logger.warn(`[Shipments YM] ${shipmentId}: нет Api-Key — READY_TO_SHIP не отправлен`);
    return { ok: 0, failed: ids };
  }

  const { default: ordersService } = await import('./orders.service.js');
  const configuredCampaign = Number(config?.campaign_id ?? config?.campaignId) || null;
  const shipCampaign = Number(String(campaignId ?? '').match(/^\d+/)?.[0]) || null;
  const agent = getYandexHttpsAgent();
  let ok = 0;
  const failed = [];

  for (const orderId of ids) {
    const order = await ordersService.getByMarketplaceAndOrderId('yandex', orderId, { profileId }).catch(() => null);
    const cid =
      Number(String(order?.deliveryAddress ?? order?.delivery_address ?? '').trim()) ||
      shipCampaign ||
      configuredCampaign;
    if (!cid) {
      failed.push(orderId);
      continue;
    }
    const url = `https://api.partner.market.yandex.ru/v2/campaigns/${cid}/orders/${orderId}/status`;
    try {
      const resp = await fetch(url, {
        method: 'PUT',
        headers: { 'Api-Key': apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: { status: 'PROCESSING', substatus: 'READY_TO_SHIP' } }),
        ...(agent && { agent })
      });
      if (resp.ok) {
        ok += 1;
      } else {
        const text = await resp.text().catch(() => '');
        failed.push(orderId);
        logger.warn(`[Shipments YM] READY_TO_SHIP ${orderId}: ${resp.status} ${text.slice(0, 200)}`);
      }
    } catch (e) {
      failed.push(orderId);
      logger.warn(`[Shipments YM] READY_TO_SHIP ${orderId}: ${e?.message || e}`);
    }
  }
  logger.info(`[Shipments YM] ${shipmentId}: READY_TO_SHIP ok=${ok}, ошибок=${failed.length}`);
  return { ok, failed };
}

/**
 * Закрыть поставку. После закрытия новые заказы «на сборку» пойдут в новую поставку.
 * @param {{ notAssembled?: 'assemble'|'remove', cancelled?: 'remove'|'keep' }} [closeOptions]
 */
async function closeShipment(
  shipmentId,
  { profileId = null, organizationId = null, closeOptions = null } = {}
) {
  const shipments = await getLocalShipments();
  let ship = shipments.find(s => s.id === shipmentId);
  if (!ship) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (!shipmentVisibleForScope(ship, profileId, organizationId)) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (ship.closed) {
    const err = new Error('Поставка уже закрыта');
    err.statusCode = 400;
    throw err;
  }

  const initialOrderIds = [
    ...new Set((ship.orderIds || []).map((id) => String(id).trim()).filter(Boolean))
  ];
  const manuallyRemovedOrderIds = new Set();
  /** Overflow-поставка, куда ушли несобранные WB при закрытии с «перенести». */
  let closeRelocatedShipment = null;

  const staleCleanup = await removeStaleOrdersFromShipment(ship, profileId, organizationId);
  if (staleCleanup.ship) {
    ship = staleCleanup.ship;
  }
  const preview = staleCleanup.preview;
  const hasNotAssembled = preview.notAssembled.length > 0;
  const hasCancelled = preview.cancelled.length > 0;

  if (hasNotAssembled || hasCancelled) {
    const opts = closeOptions && typeof closeOptions === 'object' ? closeOptions : null;
    const notAssembledAction = opts?.notAssembled != null ? String(opts.notAssembled) : null;
    const cancelledAction = opts?.cancelled != null ? String(opts.cancelled) : null;

    if (hasNotAssembled && notAssembledAction !== 'assemble' && notAssembledAction !== 'remove') {
      throw shipmentCloseConfirmError(preview);
    }
    if (hasCancelled && cancelledAction !== 'remove' && cancelledAction !== 'keep') {
      throw shipmentCloseConfirmError(preview);
    }

    const { default: ordersService } = await import('./orders.service.js');
    const mp = ship.marketplace;
    const isWb = mp === 'wildberries' || mp === 'wb';

    if (hasNotAssembled && notAssembledAction === 'assemble') {
      for (const item of preview.notAssembled) {
        if (item.status === 'not_found' || isOrderStaleInShipment(item.status)) continue;
        try {
          await ordersService.markOrderAsAssembled(mp, item.orderId, null, profileId, null);
        } catch (e) {
          logger.warn(`[Shipments] mark assembled ${item.orderId}: ${e?.message || e}`);
        }
      }
    }

    // Несобранные WB: снять с закрываемой supply и перенести в overflow (локально + на WB).
    // На WB заказ после «в сборку» обязан оставаться в поставке — просто удалить нельзя.
    if (hasNotAssembled && notAssembledAction === 'remove') {
      const notAssembledIds = [
        ...new Set(
          preview.notAssembled
            .map((i) => String(i.orderId ?? '').trim())
            .filter(Boolean)
        ),
      ];
      for (const key of notAssembledIds) manuallyRemovedOrderIds.add(key);
      if (notAssembledIds.length) {
        const removeResult = await removeOrdersFromShipment(shipmentId, notAssembledIds, {
          profileId,
          organizationId,
          relocateWbToNewSupply: isWb,
        });
        if (removeResult?.relocatedShipment) {
          closeRelocatedShipment = removeResult.relocatedShipment;
        }
      }
    }

    // Отменённые: только убрать из поставки (на WB и локально), без переноса в новую.
    if (hasCancelled && cancelledAction === 'remove') {
      const cancelledIds = [
        ...new Set(
          preview.cancelled
            .map((i) => String(i.orderId ?? '').trim())
            .filter(Boolean)
        ),
      ];
      for (const key of cancelledIds) manuallyRemovedOrderIds.add(key);
      if (cancelledIds.length) {
        await removeOrdersFromShipment(shipmentId, cancelledIds, {
          profileId,
          organizationId,
          relocateWbToNewSupply: false,
        });
      }
    }
  }

  // removeOrdersFromShipment пишет свежий список в файл; начальный shipments устаревает.
  const shipmentsToSave = await getLocalShipments();
  const shipToClose = shipmentsToSave.find((s) => s.id === shipmentId);
  if (!shipToClose) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }

  shipToClose.closed = true;
  shipToClose.status = 'closed';
  shipToClose.closedAt = new Date().toISOString();

  const orderIdsForWb = Array.isArray(shipToClose.orderIds) ? shipToClose.orderIds : [];
  const stockOrderIds = initialOrderIds.filter((id) => !manuallyRemovedOrderIds.has(id));
  // Отменённые никогда не списываем со склада при закрытии — даже если оставили в списке поставки.
  const cancelledOrderIds = new Set(
    (preview.cancelled || []).map((i) => String(i.orderId ?? '').trim()).filter(Boolean)
  );
  const stockOrderIdsNoCancelled = stockOrderIds.filter((id) => !cancelledOrderIds.has(id));
  shipToClose.closedOrderIds = [...stockOrderIdsNoCancelled];

  await saveLocalShipments(shipmentsToSave);

  // Статус сразу: поставка уже закрыта, а списание остатков по заказам идёт следом и может занять минуты.
  const effectiveProfileId = shipToClose.profileId ?? profileId ?? null;
  if (stockOrderIdsNoCancelled.length > 0 && shipToClose.marketplace) {
    try {
      const { default: ordersService } = await import('./orders.service.js');
      const earlyStatus = await ordersService.markShipmentOrdersAsShipped(
        shipToClose.marketplace,
        [...stockOrderIdsNoCancelled],
        effectiveProfileId
      );
      logger.info(
        `[Shipments] Закрытие ${shipmentId}: статус до списания — обновлено ${earlyStatus?.updated ?? 0}, ` +
          `пропущено ${earlyStatus?.skipped ?? 0}, не найдено ${earlyStatus?.notFound ?? 0}`
      );
    } catch (e) {
      logger.warn(`[Shipments] Закрытие ${shipmentId}: статус до списания:`, e?.message || e);
    }
  }

  if (shipToClose.marketplace === 'wildberries') {
    const wbCloseCtx = {
      shipmentId,
      profileId: shipToClose.profileId ?? profileId ?? null,
      organizationId,
      orderIds: [...orderIdsForWb],
    };
    setImmediate(() => {
      finalizeWildberriesShipmentClose(wbCloseCtx).catch((e) => {
        logger.warn(`[Shipments] WB close background ${shipmentId}:`, e?.message || e);
      });
    });
  }

  if (shipToClose.marketplace === 'yandex' && stockOrderIdsNoCancelled.length > 0) {
    const ymCtx = {
      shipmentId,
      campaignId: shipToClose.marketplaceWarehouseId ?? shipToClose.marketplace_warehouse_id ?? null,
      orderIds: [...stockOrderIdsNoCancelled],
      profileId: shipToClose.profileId ?? profileId ?? null,
      organizationId
    };
    setImmediate(() => {
      markYandexOrdersReadyToShip(ymCtx).catch((e) => {
        logger.warn(`[Shipments YM] READY_TO_SHIP ${shipmentId}:`, e?.message || e);
      });
    });
  }

  // Остатки — по всем заказам, что были в поставке (в т.ч. убранным как «в пути»/«отгружен»),
  // кроме явно снятых при закрытии и отменённых. Статус уже выставлен выше; повтор — страховка.
  let stockClose = null;
  if (stockOrderIdsNoCancelled.length > 0 && shipToClose.marketplace) {
    stockClose = await finalizeShipmentCloseStock({
      shipmentId,
      marketplace: shipToClose.marketplace,
      orderIds: [...stockOrderIdsNoCancelled],
      profileId: effectiveProfileId
    });
  } else if (stockOrderIdsNoCancelled.length === 0) {
    logger.warn(`[Shipments] Закрытие ${shipmentId}: нет заказов для списания остатков`);
  }

  const out = normalizeShipment(shipToClose);
  if (stockClose) out.stockClose = stockClose;
  if (closeRelocatedShipment) {
    out.relocatedShipment = closeRelocatedShipment;
  }
  if (stockOrderIdsNoCancelled.length > 0 && shipToClose.marketplace) {
    import('./chestnyZnakOps.service.js')
      .then(({ default: chestnyZnakOps }) =>
        chestnyZnakOps.createFbsDocumentsForOrders({
          marketplace: shipToClose.marketplace,
          orderIds: [...stockOrderIdsNoCancelled],
          profileId: effectiveProfileId,
          fallbackOrganizationId: organizationId,
        })
      )
      .catch((e) => {
        logger.warn(`[Shipments] Честный знак FBS ${shipmentId}:`, e?.message || e);
      });
  }
  return out;
}

/**
 * Повторно списать остатки по заказам закрытой поставки (если при первом закрытии движения не создались).
 */
async function reapplyStockForShipment(shipmentId, { profileId = null, organizationId = null } = {}) {
  const shipments = await getLocalShipments();
  const ship = shipments.find((s) => s.id === shipmentId);
  if (!ship) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (!shipmentVisibleForScope(ship, profileId, organizationId)) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  const orderIds =
    Array.isArray(ship.closedOrderIds) && ship.closedOrderIds.length
      ? ship.closedOrderIds
      : Array.isArray(ship.orderIds)
        ? ship.orderIds
        : [];
  if (orderIds.length === 0 || !ship.marketplace) {
    return { processed: 0, stockOnly: 0 };
  }

  let wbSync = null;
  if (ship.marketplace === 'wildberries') {
    try {
      wbSync = await syncWildberriesShipmentToMarketplace(shipmentId, { profileId, organizationId });
    } catch (e) {
      wbSync = { error: e.message, statusCode: e.statusCode };
    }
  }

  const { default: ordersService } = await import('./orders.service.js');
  const effectiveProfileId = ship.profileId ?? profileId ?? null;
  const fin = await ordersService.applyAssemblyStockForShipmentOrders(
    ship.marketplace,
    orderIds,
    effectiveProfileId
  );
  const st = await ordersService.markShipmentOrdersAsShipped(
    ship.marketplace,
    orderIds,
    effectiveProfileId
  );
  return {
    ...fin,
    statusUpdated: st?.updated ?? 0,
    wbSync,
    shipment: wbSync?.shipment ?? normalizeShipment(ship),
  };
}

/** Передать поставку WB в доставку (обязательно перед запросом QR). */
async function wbDeliverSupply(config, supplyId) {
  const { api_key } = config;
  const agent = getFetchProxyAgent();
  const url = `https://marketplace-api.wildberries.ru/api/v3/supplies/${encodeURIComponent(supplyId)}/deliver`;
  const response = await fetch(url, {
    method: 'PATCH',
    headers: { Authorization: wbAuthHeaderFromConfig({ api_key }), 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({}),
    ...(agent && { agent })
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`WB deliver ${response.status}: ${text.slice(0, 150)}`);
  }
}

/** Получить QR-код поставки WB (svg, zplv, zplh, png). Доступен только после transfer to delivery. */
async function wbGetSupplyBarcode(config, supplyId, type = 'png') {
  const { api_key } = config;
  const agent = getFetchProxyAgent();
  const url = `https://marketplace-api.wildberries.ru/api/v3/supplies/${encodeURIComponent(supplyId)}/barcode?type=${encodeURIComponent(type)}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: { Authorization: wbAuthHeaderFromConfig({ api_key }), Accept: 'application/json' },
    ...(agent && { agent })
  });
  if (!response.ok) return null;
  const data = await response.json().catch(() => ({}));
  return data?.file || null;
}

async function createWBSupply(config, { name: supplyName } = {}) {
  const { api_key } = config;
  const agent = getFetchProxyAgent();
  const url = 'https://marketplace-api.wildberries.ru/api/v3/supplies';
  const apiName = buildWbSupplyApiName({ customName: supplyName });
  let response;
  for (let attempt = 0; attempt < 4; attempt++) {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: wbAuthHeaderFromConfig({ api_key }),
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ name: apiName }),
      ...(agent && { agent })
    });
    if (response.ok) break;
    if (response.status === 429 && attempt < 3) {
      const waitMs = retryAfterMsFromResponse(response, 5000 * (attempt + 1));
      logger.warn(`[Shipments WB] rate limited 429 (create supply), retry in ${Math.round(waitMs / 1000)}s...`);
      await sleep(waitMs);
      continue;
    }
    break;
  }
  if (!response.ok) {
    const text = await response.text();
    if (response.status === 429) {
      const waitMs = retryAfterMsFromResponse(response, 30000);
      const err = new Error(`WB временно ограничил запросы (429). Попробуйте ещё раз через ${Math.max(1, Math.round(waitMs / 1000))} сек.`);
      err.statusCode = 429;
      err.retryAfterMs = waitMs;
      throw err;
    }
    const err = new Error(`WB API ${response.status}: ${text.slice(0, 200)}`);
    err.statusCode = response.status >= 400 ? response.status : 502;
    throw err;
  }
  const data = await response.json().catch(() => ({}));
  const supplyId = data?.id ?? data?.supplyId ?? data?.supply_id;
  if (!supplyId) throw new Error('WB не вернул ID поставки');
  return String(supplyId);
}

const OZON_HEADERS = (client_id, api_key) => ({
  'Client-Id': String(client_id),
  'Api-Key': String(api_key),
  'Content-Type': 'application/json',
  Accept: 'application/json'
});

/** Ozon лимитирует запросы в секунду: пачка «На сборку» без паузы ловит 429. */
async function ozonFetchWithRetry(url, init, { attempts = 5 } = {}) {
  let resp;
  for (let i = 1; i <= attempts; i++) {
    resp = await fetch(url, init);
    if (resp.status !== 429 || i === attempts) return resp;
    await sleep(retryAfterMsFromResponse(resp, 1000 * i));
  }
  return resp;
}

function ozonIsAlreadyShippedErrorText(text) {
  const t = String(text || '');
  return t.includes('POSTING_ALREADY_SHIPPED');
}

/**
 * Перевести отправление Ozon в «Ожидает отгрузки» через ship (v4): получаем постинг, формируем packages, POST ship.
 * Нужно для заказов в статусе «Ожидает сборки» (awaiting_packaging).
 */
async function ozonShipWithPackages(config, postingNumber) {
  const pn = ozonPostingNumberFromOrderId(postingNumber) || String(postingNumber).trim();
  const { client_id, api_key } = config;
  const headers = OZON_HEADERS(client_id, api_key);
  const getResp = await ozonFetchWithRetry('https://api-seller.ozon.ru/v3/posting/fbs/get', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      posting_number: String(pn),
      with: { analytics_data: false, financial_data: false }
    })
  });
  if (!getResp.ok) {
    const text = await getResp.text();
    throw new Error(`Ozon get posting ${getResp.status}: ${text.substring(0, 150)}`);
  }
  const getData = await getResp.json();
  const posting = getData?.result;
  if (!posting || !Array.isArray(posting.products) || posting.products.length === 0) {
    throw new Error(`Ozon: постинг ${pn} без товаров`);
  }
  const products = posting.products.map((p) => {
    const id = Number(p.product_id) || Number(p.sku) || 0;
    const qty = Number(p.quantity) || 1;
    return { product_id: id, quantity: qty };
  }).filter((p) => p.product_id > 0);
  if (products.length === 0) {
    throw new Error(`Ozon: не удалось получить product_id для постинга ${pn}`);
  }
  const shipResp = await ozonFetchWithRetry('https://api-seller.ozon.ru/v4/posting/fbs/ship', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      posting_number: String(pn),
      packages: [{ products }]
    })
  });
  if (!shipResp.ok) {
    const text = await shipResp.text();
    // Идемпотентность: если Ozon уже считает постинг отгруженным — не ломаем процесс
    if (ozonIsAlreadyShippedErrorText(text)) return true;
    throw new Error(`Ozon ship ${shipResp.status}: ${text.substring(0, 250)}`);
  }
  return true;
}

/**
 * Перевести отправление Ozon в статус «Ожидает отгрузки» (awaiting_deliver).
 * Сначала пробуем POST /v2/posting/fbs/awaiting-delivery (для заказов уже «В сборке»/«Собран»).
 * Если Ozon вернул result: false (заказ в «Ожидает сборки»), вызываем ship (v4) с packages.
 */
async function ozonPassToAwaitingDeliver(config, postingNumber) {
  const pn = ozonPostingNumberFromOrderId(postingNumber) || String(postingNumber).trim();
  const { client_id, api_key } = config;
  const headers = OZON_HEADERS(client_id, api_key);
  const resp = await ozonFetchWithRetry('https://api-seller.ozon.ru/v2/posting/fbs/awaiting-delivery', {
    method: 'POST',
    headers,
    body: JSON.stringify({ posting_number: [String(pn)] })
  });
  const text = await resp.text();
  if (!resp.ok) {
    // Идемпотентность: часть постингов уже отгружена — считаем это успешным состоянием
    if (ozonIsAlreadyShippedErrorText(text)) return true;
    throw new Error(`Ozon awaiting-delivery ${resp.status}: ${text.substring(0, 250)}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Ozon awaiting-delivery: неверный JSON ответ`);
  }
  if (data?.result === true) {
    return true;
  }
  // result: false — заказ, скорее всего, в «Ожидает сборки»; переводим через ship с packages
  logger.info(`[Ozon] awaiting-delivery result: false для ${pn}, пробуем ship с packages`);
  return ozonShipWithPackages(config, pn);
}

/**
 * Добавить заказы в поставку. WB — вызов PATCH на маркетплейсе; Ozon — добавить локально и перевести в «Ожидает отгрузки» на маркетплейсе.
 */
async function addOrdersToShipment(shipmentId, orderIds, { profileId = null, organizationId = null } = {}) {
  if (!Array.isArray(orderIds) || orderIds.length === 0) {
    const err = new Error('Передайте массив orderIds');
    err.statusCode = 400;
    throw err;
  }

  const shipments = await getLocalShipments();
  const ship = shipments.find(s => s.id === shipmentId);
  if (!ship) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (!shipmentVisibleForScope(ship, profileId, organizationId)) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }

  const code = ship.marketplace === 'wb' ? 'wildberries' : ship.marketplace;
  let ozonFailedErr = null;

  // Идемпотентность: если часть/все заказы уже есть в поставке локально — не добавляем повторно в МП.
  // Ручной заказ: несколько товаров = один order id группы.
  const requestedIds =
    code === 'manual' ? collapseShipmentOrderIds('manual', orderIds) : orderIds.map((o) => String(o));
  const existing = new Set(
    code === 'manual'
      ? collapseShipmentOrderIds('manual', ship.orderIds || [])
      : (ship.orderIds || []).map(String)
  );
  const uniqueRequested = Array.from(new Set(requestedIds.map((o) => String(o))));
  const toAdd = uniqueRequested.filter((id) => !existing.has(String(id)));

  // Сначала локальная привязка: иначе при зависании/падении на API Ozon постинг уже
  // «Ожидает отгрузки» на МП, а в ERM orderIds пустой — заказ-сирота вне поставки.
  for (const id of toAdd) existing.add(String(id));
  ship.orderIds = Array.from(existing);
  if (toAdd.length > 0) {
    await saveLocalShipments(shipments);
    orderShipmentIndexCache = { key: '', at: 0, map: null };
  }

  if (code === 'ozon') {
    let ozonConfig;
    try {
      ozonConfig = await integrationsService.getMarketplaceConfig('ozon', {
        profileId: ship.profileId ?? null,
        organizationId
      });
    } catch (_) {
      ozonConfig = null;
    }
    if (ozonConfig?.client_id && ozonConfig?.api_key) {
      const ozonErrors = [];
      const newlyAdded = new Set(toAdd.map(String));
      // Даже если заказ уже числится в локальной поставке, повторная «На сборку» должна
      // попытаться перевести его на Ozon в «Ожидает отгрузки», иначе этикетка может быть недоступна (409).
      for (const postingNumber of uniqueRequested) {
        try {
          await ozonPassToAwaitingDeliver(ozonConfig, String(postingNumber));
          logger.info(`[Shipments Ozon] Постинг ${postingNumber} переведён в «Ожидает отгрузки»`);
        } catch (e) {
          logger.warn(`[Shipments Ozon] ship для ${postingNumber}: ${e.message}`);
          ozonErrors.push({ postingNumber: String(postingNumber), error: e.message });
        }
      }
      if (ozonErrors.length > 0) {
        // Новых, кого не удалось перевести на Ozon — убрать из локальной поставки (как раньше).
        // Уже лежавших в поставке при ошибке retry не трогаем.
        let removed = false;
        for (const e of ozonErrors) {
          const pn = String(e.postingNumber);
          if (newlyAdded.has(pn) && existing.delete(pn)) removed = true;
        }
        if (removed) {
          ship.orderIds = Array.from(existing);
          await saveLocalShipments(shipments);
          orderShipmentIndexCache = { key: '', at: 0, map: null };
        }
        const err = new Error(
          'Ozon: не удалось перевести заказы в «Ожидает отгрузки»: ' +
          ozonErrors.map((e) => `${e.postingNumber}: ${e.error}`).join('; ')
        );
        err.statusCode = 502;
        err.ozonErrors = ozonErrors;
        err.failedOrderIds = ozonErrors.map((e) => e.postingNumber);
        // Переведённые на Ozon заказы курьер заберёт — без них в поставке закрытие не спишет наличие.
        ozonFailedErr = err;
      }
    }
  }

  if (code === 'wildberries') {
    const toSync = uniqueRequested;
    if (toSync.length > 0) {
      let push;
      try {
        push = await pushOrdersToWildberriesSupply(ship, toSync, { organizationId });
      } catch (e) {
        logger.warn('[Shipments WB] push threw, keeping orders in local shipment', {
          shipmentId: ship.id,
          message: e?.message || String(e),
        });
        push = {
          ok: false,
          statusCode: e?.statusCode || 502,
          message: e?.message || 'Не удалось добавить заказы в поставку WB',
          failedOrderIds: e?.failedOrderIds,
        };
      }
      if (push.ok) {
        ship.localWbOnly = false;
        delete ship.wbLastSyncError;
        delete ship._lastWbPush;
        delete ship.wbPushRetries;
      } else {
        ship.localWbOnly = true;
        ship.wbLastSyncError = push.message || 'Не удалось добавить заказы в поставку WB';
        ship._lastWbPush = push;
      }
    } else if (!ship.externalId) {
      const wbConfig = await getWildberriesConfigForScope(ship.profileId, { organizationId });
      if (!wbConfig?.api_key) {
        ship.localWbOnly = true;
        logger.warn('[Shipments] Wildberries: нет API-ключа — поставка только в ERM');
      }
    }
  }

  // WB / уже сохранённый Ozon: orderIds уже актуален; для идемпотентных повторов без toAdd — просто нормализуем.
  ship.orderIds = Array.from(existing);
  if (code !== 'ozon' || toAdd.length === 0) {
    await saveLocalShipments(shipments);
    orderShipmentIndexCache = { key: '', at: 0, map: null };
  }
  const out = normalizeShipment(ship);
  if (ozonFailedErr) {
    ozonFailedErr.shipment = out;
    throw ozonFailedErr;
  }
  if (ship._lastWbPush && !ship._lastWbPush.ok) {
    const err = new Error(ship.wbLastSyncError || 'Не удалось добавить заказы в поставку WB');
    err.statusCode = ship._lastWbPush.statusCode || 409;
    err.failedOrderIds = ship._lastWbPush.failedOrderIds;
    err.shipment = out;
    throw err;
  }
  return out;
}

/**
 * Найти локальную поставку, в которой уже есть orderId (чтобы не пытаться добавлять повторно).
 * @returns {Promise<object|null>} normalizeShipment(row) или null
 */
/**
 * Индекс orderId → локальная поставка (для списка заказов).
 * @returns {Map<string, { shipmentId: string, shipmentName: string, shipmentClosed: boolean }>}
 */
async function getOrderShipmentIndex({
  profileId = null,
  organizationId = null,
  onlyOrders = null,
} = {}) {
  const needed = buildNeededShipmentKeys(onlyOrders);
  const cacheKey = `${profileId ?? ''}|${organizationId ?? ''}|${needed ? 'partial' : 'full'}`;
  const now = Date.now();
  if (
    !needed &&
    orderShipmentIndexCache.map &&
    orderShipmentIndexCache.key === cacheKey &&
    now - orderShipmentIndexCache.at < ORDER_SHIPMENT_INDEX_CACHE_MS
  ) {
    return orderShipmentIndexCache.map;
  }

  const shipments = await getLocalShipments();
  const index = new Map();
  for (const s of shipments) {
    if (!shipmentVisibleForScope(s, profileId, organizationId)) continue;
    const mp = s.marketplace === 'wb' ? 'wildberries' : s.marketplace;
    const shipmentName =
      s.marketplace === 'wildberries' || s.marketplace === 'wb'
        ? formatWbShipmentDisplayName(s.externalId, s.name)
        : s.name || s.externalId || `Поставка ${s.id}`;
    for (const rawOid of s.orderIds || []) {
      const oid = String(rawOid).trim();
      if (!oid) continue;
      const key = `${mp}|${oid}`;
      if (needed && !needed.has(key)) continue;
      index.set(key, {
        shipmentId: s.id,
        shipmentName,
        shipmentClosed: !!s.closed,
      });
    }
  }
  if (!needed) {
    orderShipmentIndexCache = { key: cacheKey, at: now, map: index };
  }
  return index;
}

async function findLocalShipmentContainingOrder(marketplace, orderId, { profileId = null, organizationId = null } = {}) {
  const code = marketplace === 'wb' ? 'wildberries' : marketplace;
  const oid = String(orderId || '').trim();
  if (!oid) return null;
  const shipments = await getLocalShipments();
  const found = shipments.find((s) => {
    const m = s.marketplace === 'wb' ? 'wildberries' : s.marketplace;
    if (m !== code) return false;
    if (!shipmentVisibleForScope(s, profileId, organizationId)) return false;
    return Array.isArray(s.orderIds) && s.orderIds.some((x) => shipmentOrderIdMatches(code, x, oid));
  });
  return found ? normalizeShipment(found) : null;
}

/**
 * Добавить заказы в поставку WB (batch до 100).
 * WB API принимает только числовые assembly order id (поле id из списка заказов), не orderUid.
 * PATCH /api/marketplace/v3/supplies/{supplyId}/orders, body: { "orders": [ id1, id2, ... ] }.
 */
async function addOrdersToWBSupplyBatch(config, supplyId, orderIds) {
  const { api_key } = config;
  const agent = getFetchProxyAgent();
  const auth = wbAuthHeaderFromConfig({ api_key });
  const ids = orderIds
    .map((id) => {
      if (typeof id === 'number' && Number.isInteger(id)) return id;
      const s = String(id).trim();
      if (!/^\d+$/.test(s)) return null;
      return parseInt(s, 10);
    })
    .filter((n) => n != null);
  if (ids.length === 0) {
    const err = new Error(
      'Для Wildberries нужны числовые ID заказов (assembly order id). У заказов WB в системе должен быть сохранён числовой id из маркетплейса, а не orderUid. Запустите синхронизацию заказов WB заново.'
    );
    err.statusCode = 400;
    throw err;
  }
  const pathSuffix = `/${encodeURIComponent(supplyId)}/orders`;
  const urlsToTry = [
    // По документации FBS: добавление заказов в поставку делается через /api/marketplace/v3/supplies/{supplyId}/orders
    'https://marketplace-api.wildberries.ru/api/marketplace/v3/supplies' + pathSuffix,
    // fallback на старый путь (в некоторых окружениях встречался)
    'https://marketplace-api.wildberries.ru/api/v3/supplies' + pathSuffix
  ];
  logger.info(`[Shipments WB] Adding ${ids.length} orders to supply ${supplyId}: ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? '...' : ''}`);
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const body = JSON.stringify({ orders: chunk });
    let lastError;
    for (const url of urlsToTry) {
      try {
        let response;
        let text = '';
        for (let attempt = 0; attempt < 4; attempt++) {
          response = await fetch(url, {
            method: 'PATCH',
            headers: {
              Authorization: auth,
              'Content-Type': 'application/json',
              Accept: 'application/json'
            },
            body,
            ...(agent && { agent })
          });
          if (response.ok) break;
          if (response.status === 429 && attempt < 3) {
            const waitMs = retryAfterMsFromResponse(response, 5000 * (attempt + 1));
            logger.warn(
              `[Shipments WB] rate limited 429 (add orders), retry in ${Math.round(waitMs / 1000)}s... supply=${supplyId}`
            );
            await sleep(waitMs);
            continue;
          }
          break;
        }

        text = await response.text();
        if (response.ok) {
          if (text) {
            try {
              const data = JSON.parse(text);
              if (data?.errors?.length) {
                logger.warn(`[Shipments WB] Partial errors from WB: ${JSON.stringify(data.errors)}`);
              }
            } catch (_) {}
          }
          lastError = null;
          break;
        }
        // WB часто возвращает JSON с деталями по конкретным заказам; сохраняем по возможности.
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch (_) {}
        lastError = { status: response.status, text: text.slice(0, 500), parsed };
        if (response.status !== 404) break;
      } catch (networkErr) {
        lastError = { status: 'network', text: (networkErr?.message || String(networkErr)).slice(0, 150) };
        logger.warn(`[Shipments WB] Request failed for ${url.split('/').slice(0, 3).join('/')}: ${lastError.text}`);
      }
    }
    if (lastError) {
      logger.error(
        `[Shipments WB] PATCH supplies/orders failed: ${lastError.status} ${lastError.text}`
      );

      if (lastError.status === 429) {
        const err = new Error('WB временно ограничил запросы (429). Подождите 30–60 секунд и нажмите «Собрать» ещё раз.');
        err.statusCode = 429;
        throw err;
      }

      // 409: заказы не удалось назначить поставке (часто — уже в другой поставке или статус не подходит).
      if (lastError.status === 409) {
        const errors = Array.isArray(lastError.parsed) ? lastError.parsed : (lastError.parsed?.errors || null);
        const failedIds =
          Array.isArray(errors)
            ? errors.flatMap((e) => (Array.isArray(e?.data) ? e.data : [])).map((x) => String(x)).filter(Boolean)
            : [];
        const sample = failedIds.slice(0, 12).join(', ');
        const err = new Error(
          `WB: не удалось добавить заказы в поставку (409). Обычно это значит, что часть заказов уже привязана к другой поставке WB или находится в неподходящем статусе. ` +
          (failedIds.length ? `Проблемные заказы: ${sample}${failedIds.length > 12 ? '…' : ''}. ` : '') +
          `Откройте ЛК WB → Поставки и проверьте, не назначены ли эти заказы другой поставке, затем попробуйте ещё раз.`
        );
        err.statusCode = 409;
        err.wbErrors = errors;
        err.failedOrderIds = failedIds;
        throw err;
      }

      const err = new Error(`WB: не удалось добавить заказы в поставку. ${lastError.status}: ${lastError.text}`);
      err.statusCode =
        lastError.status === 400 ? 400 : (lastError.status === 404 ? 404 : 502);
      throw err;
    }
  }
}

/**
 * Удалить заказы из поставки WB.
 * DELETE /api/v3/supplies/{supplyId}/orders/{orderId}
 */
async function removeOrdersFromWBSupply(config, supplyId, orderIds) {
  const { api_key } = config;
  const agent = getFetchProxyAgent();
  const auth = wbAuthHeaderFromConfig({ api_key });
  const ids = (Array.isArray(orderIds) ? orderIds : [])
    .map((id) => {
      if (typeof id === 'number' && Number.isInteger(id)) return id;
      const s = String(id).trim();
      if (!/^\d+$/.test(s)) return null;
      return parseInt(s, 10);
    })
    .filter((n) => n != null);
  if (ids.length === 0) return;

  for (const oid of ids) {
    const url = `https://marketplace-api.wildberries.ru/api/v3/supplies/${encodeURIComponent(supplyId)}/orders/${encodeURIComponent(String(oid))}`;
    const response = await fetch(url, {
      method: 'DELETE',
      headers: {
        Authorization: auth,
        Accept: 'application/json'
      },
      ...(agent && { agent })
    });
    const text = await response.text();
    if (!response.ok && response.status !== 404) {
      logger.error(`[Shipments WB] DELETE supply order failed: ${response.status} ${text.slice(0, 300)}`);
      const err = new Error(`WB: не удалось удалить заказ ${oid} из поставки. ${response.status}: ${text.slice(0, 300)}`);
      err.statusCode = response.status === 400 ? 400 : (response.status === 403 ? 403 : 502);
      throw err;
    }
  }
}

/**
 * Закрытая WB-поставка: deliver на маркетплейсе + сохранение QR, если файла ещё нет.
 * @returns {Promise<boolean>}
 */
async function ensureWbSupplyQrStickerForShipment(shipmentId, { profileId = null, organizationId = null } = {}) {
  const shipments = await getLocalShipments();
  const ship = shipments.find((s) => s.id === shipmentId);
  if (!ship || !shipmentVisibleForScope(ship, profileId, organizationId)) return false;
  const mp = ship.marketplace;
  if (mp !== 'wildberries' && mp !== 'wb') return false;
  if (!ship.closed) return false;

  const orderIds = Array.isArray(ship.orderIds) ? ship.orderIds : [];
  if (!ship.externalId) {
    if (!orderIds.length) return false;
    const push = await pushOrdersToWildberriesSupply(ship, orderIds, { organizationId });
    if (!push.ok) {
      ship.wbLastSyncError = push.message || 'Не удалось создать поставку на WB';
      ship.localWbOnly = true;
      await saveLocalShipments(shipments);
      return false;
    }
    ship.localWbOnly = false;
    delete ship.wbLastSyncError;
    await saveLocalShipments(shipments);
  }

  if (ship.qrStickerPath) {
    const absExisting = join(DATA_DIR, ship.qrStickerPath);
    if (fs.existsSync(absExisting)) return true;
  }

  const wbConfig = await getWildberriesConfigForScope(ship.profileId, { organizationId });
  if (!wbConfig?.api_key) return false;

  try {
    const ok = await applyWbSupplyQrSticker(ship, wbConfig);
    if (ok) {
      ship.localWbOnly = false;
      delete ship.wbLastSyncError;
      await saveLocalShipments(shipments);
    }
    return ok;
  } catch (e) {
    ship.wbLastSyncError = `Этикетка WB: ${e.message}`;
    await saveLocalShipments(shipments);
    logger.warn(`[Shipments WB] ensure sticker ${shipmentId}:`, e.message);
    return false;
  }
}

/**
 * Вернуть абсолютный путь к файлу QR-стикера поставки (для отдачи в HTTP). Если нет — null.
 */
async function getQrStickerFilePath(shipmentId, { profileId = null, organizationId = null } = {}) {
  const shipments = await getLocalShipments();
  const ship = shipments.find((s) => s.id === shipmentId);
  if (!ship || !shipmentVisibleForScope(ship, profileId, organizationId)) return null;

  if (!ship.qrStickerPath || !fs.existsSync(join(DATA_DIR, ship.qrStickerPath))) {
    await ensureWbSupplyQrStickerForShipment(shipmentId, { profileId, organizationId });
  }

  const fresh = (await getLocalShipments()).find((s) => s.id === shipmentId);
  if (!fresh?.qrStickerPath) return null;
  const abs = join(DATA_DIR, fresh.qrStickerPath);
  return fs.existsSync(abs) ? abs : null;
}

/**
 * Получить поставку по id (только локальные поставки из нашего хранилища).
 * Для просмотра заказов и удаления заказов из поставки.
 */
async function getShipmentById(shipmentId, { profileId = null, organizationId = null } = {}) {
  const shipments = await getLocalShipments();
  const ship = shipments.find(s => s.id === shipmentId);
  if (!ship) return null;
  if (!shipmentVisibleForScope(ship, profileId, organizationId)) return null;
  return normalizeShipment(ship);
}

/**
 * Открытая WB-поставка того же scope для переноса снятых заказов (overflow).
 * Исключает source; при нескольких — с наименьшим числом заказов, затем самая ранняя.
 * Так повторные снятия попадают во вторую поставку, а не создают 3-ю/4-ю GI.
 */
function pickWbOverflowShipment(shipments, sourceShip, { profileId = null, organizationId = null } = {}) {
  const sourceId = sourceShip?.id != null ? String(sourceShip.id) : '';
  const prof = sourceShip?.profileId ?? profileId;
  const org = sourceShip?.organizationId ?? organizationId;
  const candidates = [];
  for (const s of shipments || []) {
    if (!s || s.closed === true || s.stickerArchiveOnly === true) continue;
    if (sourceId && String(s.id) === sourceId) continue;
    const m = s.marketplace === 'wb' ? 'wildberries' : s.marketplace;
    if (m !== 'wildberries') continue;
    if (!shipmentVisibleForScope(s, prof, org)) continue;
    if (!shipmentsMatchMarketplaceWarehouse(s, sourceShip?.marketplaceWarehouseId ?? sourceShip?.marketplace_warehouse_id)) {
      continue;
    }
    candidates.push(s);
  }
  candidates.sort((a, b) => {
    const ca = Array.isArray(a.orderIds) ? a.orderIds.length : 0;
    const cb = Array.isArray(b.orderIds) ? b.orderIds.length : 0;
    // Непустые overflow раньше пустых (пустая GI после слияния не перехватывает следующие снятия).
    const aEmpty = ca === 0 ? 1 : 0;
    const bEmpty = cb === 0 ? 1 : 0;
    if (aEmpty !== bEmpty) return aEmpty - bEmpty;
    if (ca !== cb) return ca - cb;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
  return candidates[0] || null;
}

/**
 * Перенести заказы WB в overflow-отгрузку: существующую открытую того же scope или новую supply в ЛК WB.
 */
async function relocateWildberriesOrdersToNewShipment(sourceShip, orderIds, { profileId = null, organizationId = null } = {}) {
  const ids = [...new Set((orderIds || []).map((id) => String(id).trim()).filter(Boolean))];
  if (!ids.length) return null;

  const prof = sourceShip.profileId ?? profileId;
  const org = sourceShip.organizationId ?? organizationId;
  const shipments = await getLocalShipments();
  const existingOverflow = pickWbOverflowShipment(shipments, sourceShip, {
    profileId: prof,
    organizationId: org,
  });

  let targetShip;
  if (existingOverflow) {
    targetShip = normalizeShipment(existingOverflow);
    logger.info(
      `[Shipments WB] Reusing overflow shipment ${targetShip.id} (${targetShip.externalId || 'local'}) for relocate from ${sourceShip.id}`
    );
  } else {
    targetShip = await createShipment({
      marketplace: 'wildberries',
      name: formatWbShipmentDisplayName(null, `Сборка ${new Date().toLocaleDateString('ru-RU')}`),
      profileId: prof,
      organizationId: org,
      warehouseId: sourceShip.warehouseId ?? sourceShip.warehouse_id ?? null,
      marketplaceWarehouseId: sourceShip.marketplaceWarehouseId ?? sourceShip.marketplace_warehouse_id ?? null,
    });
    logger.info(
      `[Shipments WB] Created overflow shipment ${targetShip.id} (${targetShip.externalId || 'local'}) for relocate from ${sourceShip.id}`
    );
  }

  return addOrdersToShipment(targetShip.id, ids, { profileId: prof, organizationId: org });
}

/**
 * Удалить заказы из поставки.
 * Ozon/Яндекс — только локально. WB: убрать из текущей supply; при relocateWbToNewSupply —
 * в overflow (reuse/create) и на WB, и в ERP. Закрытие WB с несобранными вызывает
 * remove с relocateWbToNewSupply=true — на WB заказ после сборки обязан быть в поставке.
 */
async function removeOrdersFromShipment(
  shipmentId,
  orderIdsToRemove,
  { profileId = null, organizationId = null, relocateWbToNewSupply = false } = {}
) {
  if (!Array.isArray(orderIdsToRemove) || orderIdsToRemove.length === 0) {
    const err = new Error('Передайте массив orderIds для удаления');
    err.statusCode = 400;
    throw err;
  }
  const shipments = await getLocalShipments();
  const ship = shipments.find(s => s.id === shipmentId);
  if (!ship) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (!shipmentVisibleForScope(ship, profileId, organizationId)) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  if (ship.closed) {
    const err = new Error('Нельзя удалить заказ из закрытой поставки');
    err.statusCode = 400;
    throw err;
  }

  const isWb = ship.marketplace === 'wildberries' || ship.marketplace === 'wb';
  const wbConfig =
    isWb && ship.externalId
      ? await getWildberriesConfigForScope(ship.profileId, { organizationId })
      : null;

  if (isWb && ship.externalId) {
    if (!wbConfig?.api_key) {
      const err = new Error('Wildberries API не настроен');
      err.statusCode = 400;
      throw err;
    }
    await removeOrdersFromWBSupply(wbConfig, ship.externalId, orderIdsToRemove);
  }

  const toRemove = new Set(orderIdsToRemove.map(id => String(id)));
  const had = ship.orderIds || [];
  if (String(ship.marketplace || '').toLowerCase() === 'manual') {
    for (const id of had) {
      const raw = String(id);
      if (toRemove.has(raw) || toRemove.has(getManualOrderGroupKey(raw))) toRemove.add(raw);
    }
  }
  ship.orderIds = had.filter(id => !toRemove.has(String(id)));
  await saveLocalShipments(shipments);

  // Отменённые заказы, убранные из поставки, не должны держать резерв / зелёную плашку.
  try {
    const { default: ordersService } = await import('./orders.service.js');
    await ordersService.releaseReservesForCancelledOrdersRemovedFromShipment(
      ship.marketplace,
      [...toRemove],
      { profileId: ship.profileId ?? profileId ?? null }
    );
  } catch (e) {
    logger.warn(
      `[Shipments] release reserves after remove from ${shipmentId}: ${e?.message || e}`
    );
  }

  let relocatedShipment = null;
  if (isWb && relocateWbToNewSupply) {
    relocatedShipment = await relocateWildberriesOrdersToNewShipment(ship, orderIdsToRemove, {
      profileId,
      organizationId,
    });
    logger.info(
      `[Shipments WB] Relocated ${orderIdsToRemove.length} order(s) from ${shipmentId} to ${relocatedShipment?.id}`
    );
  }

  const out = normalizeShipment(ship);
  if (relocatedShipment) {
    out.relocatedShipment = relocatedShipment;
  }
  return out;
}

function normalizeShipmentMarketplaceCode(marketplace) {
  const m = String(marketplace || '').toLowerCase();
  if (m === 'wb' || m === 'wildberries') return 'wildberries';
  return m;
}

/**
 * Убрать заказы из открытых поставок пакетом.
 * Для WB при relocateWbToNewSupply все затронутые заказы попадают в одну overflow-поставку
 * (существующую открытую того же scope или новую, если её ещё нет).
 * @param {{ marketplace: string, orderId?: string, order_id?: string, profileId?: *, profile_id?: *, organizationId?: *, organization_id?: * }[]} orderRefs
 */
async function removeOrdersFromOpenShipmentsBatch(
  orderRefs,
  { profileId = null, organizationId = null, relocateWbToNewSupply = false } = {}
) {
  if (!Array.isArray(orderRefs) || orderRefs.length === 0) {
    return { removedFrom: [], relocatedShipment: null };
  }

  const byScope = new Map();
  for (const ref of orderRefs) {
    const mp = normalizeShipmentMarketplaceCode(ref.marketplace);
    const oid = String(ref.orderId ?? ref.order_id ?? '').trim();
    if (!mp || !oid) continue;
    const prof = ref.profileId ?? ref.profile_id ?? profileId ?? null;
    const org = ref.organizationId ?? ref.organization_id ?? organizationId ?? null;
    const scopeKey = `${mp}|${prof ?? ''}|${org ?? ''}`;
    if (!byScope.has(scopeKey)) {
      byScope.set(scopeKey, { mp, profileId: prof, organizationId: org, orderIds: new Set() });
    }
    byScope.get(scopeKey).orderIds.add(oid);
  }

  const removedFrom = [];
  let relocatedShipment = null;

  for (const { mp, profileId: prof, organizationId: org, orderIds } of byScope.values()) {
    if (!orderIds.size) continue;
    const idsArr = [...orderIds];
    const shipments = await getLocalShipments();
    const isWb = mp === 'wildberries';
    const affectedShipments = [];

    for (const ship of shipments) {
      if (ship.closed) continue;
      const m = ship.marketplace === 'wb' ? 'wildberries' : ship.marketplace;
      if (m !== mp) continue;
      if (!shipmentVisibleForScope(ship, prof, org)) continue;
      const shipOrderIds = (ship.orderIds || []).map(String);
      const matching = idsArr.filter((id) => shipOrderIds.includes(id));
      if (matching.length > 0) {
        affectedShipments.push({ ship, matching });
      }
    }

    if (!affectedShipments.length) continue;

    const allRemovedIds = new Set();
    for (const { ship, matching } of affectedShipments) {
      try {
        await removeOrdersFromShipment(ship.id, matching, {
          profileId: prof,
          organizationId: org,
          relocateWbToNewSupply: false,
        });
        removedFrom.push(ship.id);
        for (const id of matching) allRemovedIds.add(id);
      } catch (e) {
        logger.warn(
          `[Shipments] removeOrdersFromOpenShipmentsBatch ${ship.id}: ${e?.message || e}`
        );
      }
    }

    if (isWb && relocateWbToNewSupply && allRemovedIds.size > 0) {
      relocatedShipment = await relocateWildberriesOrdersToNewShipment(
        affectedShipments[0].ship,
        [...allRemovedIds],
        { profileId: prof, organizationId: org }
      );
      logger.info(
        `[Shipments WB] Relocated ${allRemovedIds.size} order(s) to shipment ${relocatedShipment?.id}`
      );
    }
  }

  return { removedFrom: [...new Set(removedFrom)], relocatedShipment };
}

/**
 * Убрать заказ из всех незакрытых локальных поставок (и с WB-поставки, если привязана).
 * @returns {Promise<string[]>} id поставок, из которых удалили
 */
async function removeOrderFromOpenShipments(marketplace, orderId, { profileId = null, organizationId = null } = {}) {
  const code = marketplace === 'wb' ? 'wildberries' : String(marketplace || '').toLowerCase();
  const oid = String(orderId || '').trim();
  if (!oid || !code) return [];

  const shipments = await getLocalShipments();
  const removedFrom = [];

  for (const ship of shipments) {
    if (ship.closed) continue;
    const m = ship.marketplace === 'wb' ? 'wildberries' : ship.marketplace;
    if (m !== code) continue;
    if (!shipmentVisibleForScope(ship, profileId, organizationId)) continue;
    const ids = (ship.orderIds || []).map(String);
    if (!ids.includes(oid)) continue;
    try {
      await removeOrdersFromShipment(ship.id, [oid], {
        profileId,
        organizationId,
        relocateWbToNewSupply: false,
      });
      removedFrom.push(ship.id);
    } catch (e) {
      logger.warn(`[Shipments] removeOrderFromOpenShipments ${ship.id} / ${oid}: ${e?.message || e}`);
    }
  }

  return removedFrom;
}

const pruneExpiredClosedWbShipmentsLocked = withShipmentsLock(pruneExpiredClosedWbShipments);

const shipmentsService = {
  getShipments,
  getShipmentById,
  createShipment: withShipmentsLock(createShipment),
  addOrdersToShipment: withShipmentsLock(addOrdersToShipment),
  removeOrdersFromShipment: withShipmentsLock(removeOrdersFromShipment),
  removeOrdersFromOpenShipmentsBatch: withShipmentsLock(removeOrdersFromOpenShipmentsBatch),
  removeOrderFromOpenShipments: withShipmentsLock(removeOrderFromOpenShipments),
  getOrCreateOpenShipment: withShipmentsLock(getOrCreateOpenShipment),
  pickWbOverflowShipment,
  getOrderShipmentIndex,
  findLocalShipmentContainingOrder,
  getShipmentClosePreview,
  closeShipment: withShipmentsLock(closeShipment),
  reapplyStockForShipment: withShipmentsLock(reapplyStockForShipment),
  syncWildberriesShipmentToMarketplace: withShipmentsLock(syncWildberriesShipmentToMarketplace),
  retryFailedWildberriesSupplyPushes: withShipmentsLock(retryFailedWildberriesSupplyPushes),
  getQrStickerFilePath: withShipmentsLock(getQrStickerFilePath),
  pruneExpiredClosedWbShipments: pruneExpiredClosedWbShipmentsLocked,
  wbClosedShipmentRetentionDays,
  closedShipmentRetentionDays,
  getMarketplaces: () => MARKETPLACES
};

export default shipmentsService;
export {
  pickWbOverflowShipment,
  pruneExpiredClosedWbShipmentsLocked as pruneExpiredClosedWbShipments,
  wbClosedShipmentRetentionDays,
  closedShipmentRetentionDays
};

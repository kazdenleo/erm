/**
 * Orders Sync Service
 * Логика синхронизации FBS‑заказов с маркетплейсов и ручного обновления заказа Ozon.
 *
 * Основано на существующей реализации в старом монолитном server.js,
 * адаптировано под модульную архитектуру.
 * При включённом PostgreSQL сохраняет заказы в БД; иначе — в файл.
 */

import fetch from 'node-fetch';
import { getYandexHttpsAgent } from '../utils/yandex-https-agent.js';
import { getFetchProxyAgent } from '../utils/fetchAgent.js';
import { readData, writeData } from '../utils/storage.js';
import repositoryFactory from '../config/repository-factory.js';
import integrationsService from './integrations.service.js';
import ordersService, { orderEligibleForProcurement, isOrderTerminalNoReserve } from './orders.service.js';
import logger from '../utils/logger.js';
import { ozonAssemblyStickerFromPosting, ozonPostingNumberFromOrderId } from '../utils/ozonPosting.js';
import {
  beginOzonOrdersSyncWindow,
  endOzonOrdersSyncWindow,
  getOzonClientCooldownRemainingMs,
  noteOzonClientRateLimited,
  OZON_FBS_BLACKOUT_MS,
  ozonApiPostWithRetry,
} from '../utils/ozonSellerApi.js';
import { isOrdersFbsBackgroundSyncPaused } from './orders-fbs-sync-pause.js';
import { notifyOrderChanges } from './telegramNotify.service.js';
import { detectSalesSchemeFromOrderPayload } from '../constants/marketplaceSalesSchemes.js';

/** Ключи Ozon из конфига синка — в общую очередь Seller API (пауза + retry 429). */
function ozonApiOptsFromConfig(config) {
  if (!config?.client_id || !config?.api_key) return null;
  return { ozonOverride: { client_id: config.client_id, api_key: config.api_key } };
}

/**
 * Перед upsert: сопоставить offer/sku/штрихкод → product_id (как WB после авторезерва),
 * чтобы OZ/YM писали product_id в БД и авторезерв мог сработать.
 */
async function attachResolvedProductIds(orders) {
  const list = Array.isArray(orders) ? orders : [];
  for (const o of list) {
    if (!o) continue;
    const existing = o.productId ?? o.product_id;
    if (existing != null && String(existing).trim() !== '' && Number(existing) > 0) continue;
    try {
      const pid =
        typeof ordersService._resolveProductIdForOrderStock === 'function'
          ? await ordersService._resolveProductIdForOrderStock(o)
          : typeof ordersService.resolveProductIdForAssemblyLine === 'function'
            ? await ordersService.resolveProductIdForAssemblyLine(o)
            : null;
      const n = Number(pid);
      if (Number.isFinite(n) && n >= 1) {
        o.productId = n;
        o.product_id = n;
      }
    } catch {
      /* не блокируем синк */
    }
  }
}

/** Ключ склада МП для привязки: числовой ID, название только как подпись. */
function marketplaceWarehouseBindKey(id, name) {
  const idStr = id != null && String(id).trim() !== '' ? String(id).trim() : '';
  const nameStr = String(name || '').trim();
  if (idStr) return nameStr ? `${idStr} — ${nameStr}` : idStr;
  return nameStr;
}

/**
 * Перед upsert: склад ERP из warehouse_mappings (склад МП в delivery_address → наш склад).
 * FBS-заказы относятся к связанному складу.
 */
async function attachResolvedWarehouseIds(orders) {
  const list = Array.isArray(orders) ? orders : [];
  for (const o of list) {
    if (!o) continue;
    const existing = o.warehouseId ?? o.warehouse_id;
    if (existing != null && String(existing).trim() !== '' && Number(existing) > 0) continue;
    try {
      const wid =
        typeof ordersService._resolveOwnWarehouseIdForOrder === 'function'
          ? await ordersService._resolveOwnWarehouseIdForOrder(o)
          : null;
      const n = Number(wid);
      if (Number.isFinite(n) && n >= 1) {
        o.warehouseId = n;
        o.warehouse_id = n;
      }
    } catch {
      /* не блокируем синк */
    }
  }
}

// Небольшой in‑memory кэш для rate‑limit'а и отдачи последнего результата.
// Stale-lock должен быть ≥ фонового таймаута: иначе через 5 мин сбрасываем флаг,
// пока syncFbsForAllProfiles ещё бежит (2 профиля × Ozon/WB/YM), и ручной
// «Обновить статусы» стартует параллельно — зависания и «статус не меняется».
const SYNC_BACKGROUND_MAX_MS = 25 * 60 * 1000;
const SYNC_STALE_LOCK_MS = SYNC_BACKGROUND_MAX_MS;

/** Ручной импорт: допустимые периоды (дней назад). */
export const MANUAL_ORDER_SYNC_DAYS = [7, 14, 28, 90];
const AUTO_ORDER_SYNC_DAYS = 7;

/**
 * WB Orders FBS API: price / convertedPrice / finalPrice — в копейках (×100).
 * @see https://dev.wildberries.ru/docs/openapi/orders-fbs
 */
export function wbOrderPriceToRub(order) {
  if (order == null) return 0;
  const raw =
    order.convertedFinalPrice ??
    order.convertedPrice ??
    order.finalPrice ??
    order.price ??
    0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n) / 100;
}

/**
 * Дата отгрузки / рекомендуемой сдачи на склад WB, если МП её отдаёт
 * (часто только для СГТ: sellerDate / ddate в формате DD.MM.YYYY).
 */
export function wbExtractShipmentDate(order) {
  if (order == null) return '';
  const raw = order.sellerDate ?? order.seller_date ?? order.ddate ?? order.dDate ?? null;
  if (raw == null || String(raw).trim() === '') return '';
  const s = String(raw).trim();
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (m) {
    const dd = String(m[1]).padStart(2, '0');
    const mm = String(m[2]).padStart(2, '0');
    const iso = `${m[3]}-${mm}-${dd}`;
    const d = new Date(`${iso}T00:00:00`);
    return Number.isNaN(d.getTime()) ? '' : iso;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '' : s;
}

/** Поля цен в сыром ответе WB → рубли (для карточки заказа). */
export function normalizeWbOrderDetailPrices(detail) {
  if (!detail || typeof detail !== 'object') return detail;
  const out = { ...detail };
  const fields = ['price', 'convertedPrice', 'finalPrice', 'convertedFinalPrice'];
  for (const f of fields) {
    if (out[f] == null || out[f] === '') continue;
    const n = Number(out[f]);
    if (!Number.isFinite(n) || n <= 0) continue;
    // Уже рубли (после синка/бэкфилла) обычно < 1e6; сырые копейки — целые ×100.
    // Надёжнее: всегда делим поля из live API (они всегда в копейках).
    out[f] = Math.round(n) / 100;
  }
  out.priceRub = out.convertedFinalPrice ?? out.convertedPrice ?? out.finalPrice ?? out.price ?? 0;
  return out;
}

function normalizeManualSyncDaysBack(raw) {
  const n = typeof raw === 'string' ? parseInt(raw, 10) : Number(raw);
  if (!Number.isFinite(n)) return null;
  return MANUAL_ORDER_SYNC_DAYS.includes(n) ? n : null;
}

function resolveAutoSchedulerDaysBack() {
  const n = Number(process.env.ORDERS_FBS_SYNC_SCHEDULER_DAYS_BACK);
  if (Number.isFinite(n) && n > 0) {
    return Math.min(90, Math.max(7, Math.floor(n)));
  }
  return AUTO_ORDER_SYNC_DAYS;
}

const ordersSyncCache = {
  lastSyncTime: null,
  lastSyncResult: null,
  lastSyncError: null,
  syncInProgress: false,
  syncStartedAt: null,
  /** Инвалидирует finally предыдущего фона после reset / нового старта. */
  syncGeneration: 0
};

/**
 * Для UI/статуса не отдаём массивы заказов (могут быть десятки КБ и тормозить опрос).
 * @param {object|null|undefined} result
 */
function summarizeSyncFbsResult(result) {
  if (result == null || typeof result !== 'object') return result ?? null;
  const summarizeMp = (mp) => {
    if (mp == null || typeof mp !== 'object') return mp ?? null;
    const orders = Array.isArray(mp.orders) ? mp.orders : null;
    return {
      success: Number(mp.success) || 0,
      failed: Number(mp.failed) || 0,
      ...(mp.reason != null && String(mp.reason).trim() !== '' ? { reason: String(mp.reason) } : {}),
      ...(orders ? { ordersCount: orders.length } : {})
    };
  };
  return {
    ozon: summarizeMp(result.ozon),
    wildberries: summarizeMp(result.wildberries),
    yandex: summarizeMp(result.yandex)
  };
}

/** Лёгкий опрос WB /orders/new (отдельный lock, не блокирует полный FBS sync). */
const wbNewPollCache = {
  inProgress: false,
  startedAt: null,
  lastRunAt: null,
  lastResult: null,
};

/** Заказ из GET /orders за период до сопоставления с POST /orders/status */
const WB_STATUS_PENDING = '__wb_status_pending__';
/**
 * WB не вернул статус по id или неоднозначный ответ — не считаем «Новым» (иначе сотни ложных «Новый» за год).
 */
const WB_STATUS_UNKNOWN = 'wb_status_unknown';

/** Нормализация marketplace для ключа слияния (как при сборе ordersMap из БД). */
function normMarketplaceMerge(mp) {
  const m = String(mp || '').toLowerCase();
  if (m === 'wb') return 'wildberries';
  return m;
}

function orderSyncKey(order) {
  const oid = order?.orderId ?? order?.order_id;
  const mp = normMarketplaceMerge(order?.marketplace);
  return oid != null && String(oid) !== '' ? `${mp}:${oid}` : '';
}

function markOrderSyncDirty(dirtyKeys, order) {
  const key = orderSyncKey(order);
  if (key) dirtyKeys.add(key);
}

/**
 * Якоря «в закупке»: любая строка группы (Ozon ~n, Yandex :offer, общий orderGroupId) даёт тот же набор ключей,
 * чтобы синк с МП не затирал in_procurement из‑за рассинхрона order_id между строками.
 */
function buildProcurementAnchorsFromMap(ordersMap) {
  const anchors = new Set();
  for (const [, o] of ordersMap.entries()) {
    if (o.status !== 'in_procurement') continue;
    const mp = normMarketplaceMerge(o.marketplace);
    const oid = String(o.orderId ?? o.order_id ?? '');
    const gid = o.orderGroupId ?? o.order_group_id;
    if (gid != null && String(gid).trim() !== '') {
      anchors.add(`${mp}|g:${String(gid)}`);
    }
    if (oid) {
      anchors.add(`${mp}|id:${oid}`);
      const t = oid.indexOf('~');
      if (t > 0) anchors.add(`${mp}|id:${oid.slice(0, t)}`);
      if (mp === 'yandex') {
        const c = oid.indexOf(':');
        if (c > 0) anchors.add(`${mp}|id:${oid.slice(0, c)}`);
      }
    }
  }
  return anchors;
}

function incomingMatchesProcurementAnchors(order, anchors) {
  const mp = normMarketplaceMerge(order.marketplace);
  const oid = String(order.orderId ?? '');
  const gid = order.orderGroupId ?? order.order_group_id;
  if (gid != null && String(gid).trim() !== '' && anchors.has(`${mp}|g:${String(gid)}`)) return true;
  if (oid) {
    if (anchors.has(`${mp}|id:${oid}`)) return true;
    const t = oid.indexOf('~');
    if (t > 0 && anchors.has(`${mp}|id:${oid.slice(0, t)}`)) return true;
    if (mp === 'yandex') {
      const c = oid.indexOf(':');
      if (c > 0 && anchors.has(`${mp}|id:${oid.slice(0, c)}`)) return true;
    }
  }
  return false;
}

/** Не тянуть в «В закупке» заказы, уже ушедшие на сборку / отгрузку. */
function existingAllowsProcurementAnchor(existing) {
  if (!existing?.status) return true;
  const st = String(existing.status).toLowerCase();
  return !['in_assembly', 'wb_assembly', 'assembled', 'shipped', 'in_transit', 'delivered'].includes(st);
}

/**
 * Ozon/Яндекс: статус «Собран» в ERM — только после отметки в приложении (markCollected).
 * Статусы МП вроде «ждёт отгрузки» не должны откатывать «На сборке» и не подменять локальный прогресс при лаге API.
 */
function preserveOzonYandexLocalStatus(existing, incomingStatus) {
  if (!existing || incomingStatus == null || incomingStatus === '') return incomingStatus;
  const mp = normMarketplaceMerge(existing.marketplace);
  if (mp !== 'ozon' && mp !== 'yandex') return incomingStatus;

  const logistics = ['in_transit', 'shipped', 'delivered', 'cancelled'];
  if (logistics.includes(incomingStatus)) return incomingStatus;

  const looseNewLike = new Set(['new', 'unknown', WB_STATUS_UNKNOWN, WB_STATUS_PENDING]);

  if (existing.status === 'assembled') {
    if (looseNewLike.has(incomingStatus) || incomingStatus === 'in_assembly') return 'assembled';
    return incomingStatus;
  }
  if (existing.status === 'in_assembly') {
    if (looseNewLike.has(incomingStatus)) return 'in_assembly';
    if (incomingStatus === 'assembled') return 'in_assembly';
    return incomingStatus;
  }
  return incomingStatus;
}

/**
 * Wildberries: в БД уже «На сборке» (пользователь вернул со «Собран»), а /orders/status даёт complete → assembled.
 * Для Ozon/Яндекс то же уже в preserveOzonYandexLocalStatus; здесь — единое правило для всех МП после слияния.
 */
function preserveLocalInAssemblyAgainstMpAssembled(existing, incomingStatus) {
  if (!existing || incomingStatus == null || incomingStatus === '') return incomingStatus;
  if (existing.status === 'in_assembly' && incomingStatus === 'assembled') return 'in_assembly';
  return incomingStatus;
}

function isTerminalMarketplaceStatus(status) {
  const s = String(status ?? '').toLowerCase();
  return s === 'cancelled' || s === 'delivered';
}

/** Статусы МП, при которых «В закупке» может перейти вперёд по синку (не откат в «Новый»).
 * Сборку/«собран» с МП не подтягиваем — «На сборке» только вручную в ERM
 * (иначе Ozon awaiting_deliver сразу выкидывает заказ из ручной закупки). */
const PROCUREMENT_ADVANCE_MP_STATUSES = new Set([
  'shipped',
  'in_transit',
  'delivered',
  'cancelled',
]);

export function shouldAdvanceFromProcurement(incomingStatus) {
  const s = String(incomingStatus ?? '').toLowerCase();
  if (!s) return false;
  if (PROCUREMENT_ADVANCE_MP_STATUSES.has(s)) return true;
  return false;
}

/** Локально «В закупке»: держим статус, пока МП не ушёл дальше по цепочке. */
export function mergeStatusWithProcurement(existing, incomingStatus) {
  if (String(existing?.status ?? '').toLowerCase() !== 'in_procurement') {
    return incomingStatus;
  }
  if (shouldAdvanceFromProcurement(incomingStatus)) {
    return String(incomingStatus).toLowerCase();
  }
  return 'in_procurement';
}

function isLogisticsOrTerminalMpStatus(status) {
  const s = String(status ?? '').toLowerCase();
  return s === 'in_transit' || s === 'shipped' || s === 'delivered' || s === 'cancelled';
}

/** Приоритет локального статуса: не откатывать «Отгружен» на «Собран», пока WB отдаёт complete/confirm. */
const LOCAL_STATUS_PRIORITY = {
  new: 0,
  unknown: 0,
  wb_status_unknown: 0,
  wb_assembly: 1,
  in_assembly: 2,
  in_procurement: 3,
  assembled: 4,
  shipped: 5,
  in_transit: 6,
  delivered: 7,
  cancelled: 99
};

function localStatusPriority(status) {
  const s = String(status ?? '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(LOCAL_STATUS_PRIORITY, s)
    ? LOCAL_STATUS_PRIORITY[s]
    : 0;
}

/**
 * Локально уже «Отгружен»/«В доставке» после закрытия поставки — ответ WB assembled не откатывает.
 */
function preserveLocalLogisticsStatus(existing, incomingStatus) {
  if (!existing || incomingStatus == null || incomingStatus === '') return incomingStatus;
  const existingS = String(existing.status ?? '').toLowerCase();
  const incomingS = String(incomingStatus).toLowerCase();
  if (incomingS === 'cancelled') return 'cancelled';
  if (localStatusPriority(existingS) < LOCAL_STATUS_PRIORITY.shipped) return incomingStatus;
  if (localStatusPriority(incomingS) >= localStatusPriority(existingS)) return incomingS;
  return existingS;
}

/** Локальные статусы, которые при «Обновить статусы» нужно сверить с МП (часто залипают «Новый»). */
function isStaleLocalStatusForRefresh(status) {
  const s = String(status ?? '').toLowerCase();
  return (
    s === 'new' ||
    s === 'unknown' ||
    s === WB_STATUS_UNKNOWN ||
    s === WB_STATUS_PENDING ||
    s === 'wb_assembly'
  );
}

function statusCatchUpPriority(status) {
  const s = String(status ?? '').toLowerCase();
  // «Обновить статусы»: в первую очередь догоняем «Новый» и «В закупке»
  // (иначе catch-up лимит съедают in_assembly/in_transit, а закупка остаётся старой).
  if (isStaleLocalStatusForRefresh(s) || s === 'in_procurement') return 0;
  if (s === 'in_assembly' || s === 'assembled') return 1;
  if (s === 'in_transit' || s === 'shipped') return 2;
  return 3;
}

function isYandexMarketplace(marketplace) {
  const m = String(marketplace || '').toLowerCase();
  return m === 'yandex' || m === 'ym' || m === 'yandexmarket';
}

/**
 * Ручное «Обновить статусы»: локально «Новый», на МП уже дальше — берём статус с маркетплейса.
 * В т.ч. Ozon awaiting_deliver / YM PACKAGING|READY_TO_SHIP → in_assembly (иначе preventAutoInAssembly
 * оставлял сотни «Новый» при живых ключах). «Собран» с МП по-прежнему не форсим.
 */
function shouldForceMpStatusOnRefresh(existing, incomingStatus, refreshStatuses) {
  if (!refreshStatuses || !existing || incomingStatus == null || incomingStatus === '') return false;
  const localS = String(existing.status ?? '').toLowerCase();
  const incomingS = String(incomingStatus).toLowerCase();
  const localStale = new Set(['new', 'unknown', WB_STATUS_UNKNOWN, WB_STATUS_PENDING]);
  const mpProgress = new Set(['in_assembly', 'in_transit', 'shipped', 'delivered', 'cancelled']);
  if (localStale.has(localS) && mpProgress.has(incomingS)) return true;
  if (localS === 'in_procurement' && shouldAdvanceFromProcurement(incomingS)) return true;
  return false;
}

/**
 * Правило: «На сборке» задаётся ТОЛЬКО вручную (кнопкой / сменой статуса в ERM).
 * Статус от маркетплейса "in_assembly" не переводит заказ из "new" и не выкидывает из "in_procurement".
 */
function preventAutoInAssembly(existing, incomingStatus) {
  if (incomingStatus == null || incomingStatus === '') return incomingStatus;
  if (incomingStatus !== 'in_assembly') return incomingStatus;
  // Если пользователь уже отправил в сборку в ERM — оставляем.
  if (existing?.status === 'in_assembly') return 'in_assembly';
  // Иначе держим локальный статус (или new для впервые увиденного заказа).
  if (existing?.status) return existing.status;
  return 'new';
}

/**
 * Пользователь вернул заказ в «Новый», а МП ещё отдаёт сборку — в ERM держим new до перехода в логистику.
 */
function applyReturnedToNewStatusGuard(status) {
  if (status == null || status === '') return status;
  const logistics = ['in_transit', 'shipped', 'delivered', 'cancelled'];
  if (logistics.includes(status)) return status;
  const mpStillAssemblingOrIdle = [
    'in_assembly',
    'assembled',
    'wb_assembly',
    'new',
    'unknown',
    WB_STATUS_UNKNOWN,
    WB_STATUS_PENDING
  ];
  if (mpStillAssemblingOrIdle.includes(status)) return 'new';
  return status;
}

class OrdersSyncService {
  resetStaleSyncLockIfNeeded() {
    if (!ordersSyncCache.syncInProgress || !ordersSyncCache.syncStartedAt) return false;
    if (Date.now() - ordersSyncCache.syncStartedAt < SYNC_STALE_LOCK_MS) return false;
    logger.warn('[Orders Sync] сброс зависшей блокировки (таймаут ожидания)');
    ordersSyncCache.syncGeneration = (Number(ordersSyncCache.syncGeneration) || 0) + 1;
    ordersSyncCache.syncInProgress = false;
    ordersSyncCache.syncStartedAt = null;
    if (!ordersSyncCache.lastSyncError) {
      ordersSyncCache.lastSyncError =
        'Предыдущая синхронизация заняла слишком долго и была сброшена. Запустите импорт снова.';
    }
    return true;
  }

  clearSyncFbsLock() {
    // Инвалидируем текущий фон: его finally больше не должен трогать новый прогон.
    ordersSyncCache.syncGeneration = (Number(ordersSyncCache.syncGeneration) || 0) + 1;
    ordersSyncCache.syncInProgress = false;
    ordersSyncCache.syncStartedAt = null;
    return { cleared: true };
  }

  getSyncFbsStatus() {
    this.resetStaleSyncLockIfNeeded();
    return {
      inProgress: Boolean(ordersSyncCache.syncInProgress),
      syncStartedAt: ordersSyncCache.syncStartedAt ?? null,
      lastSyncTime: ordersSyncCache.lastSyncTime ?? null,
      lastSyncResult: summarizeSyncFbsResult(ordersSyncCache.lastSyncResult),
      lastSyncError: ordersSyncCache.lastSyncError ?? null,
    };
  }

  /**
   * Запустить синхронизацию "в фоне", не удерживая HTTP-запрос.
   * Возвращает started=false, если синк уже выполняется.
   */
  startSyncFbsInBackground(options = {}) {
    const refreshStatuses = options.refreshStatuses === true;
    const force = options.force === true || refreshStatuses;
    const profileId = options.profileId ?? null;
    const organizationId = options.organizationId ?? null;
    const scheduler = options.scheduler === true;

    this.resetStaleSyncLockIfNeeded();
    if (ordersSyncCache.syncInProgress) {
      return { started: false, inProgress: true };
    }

    // Сразу помечаем «в работе», чтобы GET /sync-fbs/status не отдавал inProgress=false
    // до входа в syncFbs (клиент иначе завершает опрос раньше импорта).
    const myGen = (Number(ordersSyncCache.syncGeneration) || 0) + 1;
    ordersSyncCache.syncGeneration = myGen;
    ordersSyncCache.syncInProgress = true;
    ordersSyncCache.syncStartedAt = Date.now();

    // Важно: запуск в следующем тике, чтобы контроллер успел ответить.
    setTimeout(() => {
      const run = this.syncFbs({
        force,
        profileId,
        organizationId,
        scheduler,
        refreshStatuses,
        daysBack: options.daysBack,
        backgroundJob: true
      });
      const timeout = new Promise((_, reject) => {
        setTimeout(
          () => reject(new Error('Синхронизация прервана по таймауту (25 мин). Уменьшите период или повторите позже.')),
          SYNC_BACKGROUND_MAX_MS
        );
      });
      Promise.race([run, timeout])
        .catch((e) => {
          if (ordersSyncCache.syncGeneration === myGen) {
            ordersSyncCache.lastSyncError = e?.message || String(e);
          }
          logger.error(`[Orders Sync] background sync failed: ${e?.message || e}`);
        })
        .finally(() => {
          if (ordersSyncCache.syncGeneration === myGen) {
            ordersSyncCache.syncInProgress = false;
            ordersSyncCache.syncStartedAt = null;
          }
        });
    }, 0);

    return { started: true, inProgress: true };
  }

  /**
   * Фоновая синхронизация по всем профилям (планировщик) — не блокирует HTTP и пул БД.
   */
  startSyncFbsForAllProfilesInBackground(options = {}) {
    const refreshStatuses = options.refreshStatuses === true;
    const force = options.force === true || refreshStatuses;
    const scheduler = options.scheduler === true;

    this.resetStaleSyncLockIfNeeded();
    if (ordersSyncCache.syncInProgress) {
      return { started: false, inProgress: true };
    }

    const myGen = (Number(ordersSyncCache.syncGeneration) || 0) + 1;
    ordersSyncCache.syncGeneration = myGen;
    ordersSyncCache.syncInProgress = true;
    ordersSyncCache.syncStartedAt = Date.now();

    setTimeout(() => {
      const run = this.syncFbsForAllProfiles({
        ...options,
        force,
        scheduler,
        refreshStatuses,
        backgroundJob: true
      });
      const timeout = new Promise((_, reject) => {
        setTimeout(
          () => reject(new Error('Синхронизация прервана по таймауту (25 мин). Уменьшите период или повторите позже.')),
          SYNC_BACKGROUND_MAX_MS
        );
      });
      Promise.race([run, timeout])
        .catch((e) => {
          if (ordersSyncCache.syncGeneration === myGen) {
            ordersSyncCache.lastSyncError = e?.message || String(e);
          }
          logger.error(
            `[Orders Sync] background all-profiles sync failed: ${e?.message || e}`
          );
        })
        .finally(() => {
          if (ordersSyncCache.syncGeneration === myGen) {
            ordersSyncCache.syncInProgress = false;
            ordersSyncCache.syncStartedAt = null;
          }
        });
    }, 0);

    return { started: true, inProgress: true };
  }

  getWbNewPollStatus() {
    return {
      inProgress: Boolean(wbNewPollCache.inProgress),
      startedAt: wbNewPollCache.startedAt ?? null,
      lastRunAt: wbNewPollCache.lastRunAt ?? null,
      lastResult: wbNewPollCache.lastResult ?? null,
    };
  }

  /**
   * Быстрый опрос только WB GET /api/v3/orders/new по всем профилям с WB-ключом.
   * Не занимает lock полного FBS sync и не ждёт мьютекс auto-procurement.
   * Вставляет только ещё отсутствующие в ERP заказы (без demote статусов).
   */
  async pollWbNewOrdersForAllProfiles({ scheduler = true } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      return { skipped: true, reason: 'no_postgresql', inserted: 0 };
    }
    if (scheduler && isOrdersFbsBackgroundSyncPaused()) {
      return { skipped: true, reason: 'paused', inserted: 0 };
    }
    this.resetStaleSyncLockIfNeeded();
    if (ordersSyncCache.syncInProgress) {
      return { skipped: true, reason: 'full_sync_in_progress', inserted: 0 };
    }
    if (wbNewPollCache.inProgress) {
      return { skipped: true, reason: 'poll_in_progress', inserted: 0 };
    }

    wbNewPollCache.inProgress = true;
    wbNewPollCache.startedAt = Date.now();
    const startedMs = Date.now();

    try {
      const ids = await integrationsService.getProfileIdsWithActiveMarketplaceIntegrations();
      let feedTotal = 0;
      let inserted = 0;
      const profiles = [];

      for (const profileId of ids) {
        const orgIds = await integrationsService.getOrganizationIdsWithMarketplaceIntegrations(profileId);
        const targets =
          orgIds.length > 0
            ? orgIds.map((organizationId) => ({ profileId, organizationId }))
            : [{ profileId, organizationId: null }];

        for (const target of targets) {
          if (ordersSyncCache.syncInProgress) {
            profiles.push({ ...target, skipped: true, reason: 'full_sync_in_progress' });
            continue;
          }
          const out = await this.pollWbNewOrdersForProfile(target);
          profiles.push({ ...target, ...out });
          feedTotal += Number(out.feedCount) || 0;
          inserted += Number(out.inserted) || 0;
        }
      }

      const result = {
        skipped: false,
        feedTotal,
        inserted,
        profiles,
        durationMs: Date.now() - startedMs,
      };
      wbNewPollCache.lastResult = result;
      wbNewPollCache.lastRunAt = new Date().toISOString();
      if (inserted > 0) {
        logger.info('[Orders Sync] WB new-poll inserted', {
          inserted,
          feedTotal,
          durationMs: result.durationMs,
        });
      }
      return result;
    } catch (e) {
      logger.warn('[Orders Sync] WB new-poll failed:', e?.message || e);
      return {
        skipped: false,
        error: e?.message || String(e),
        inserted: 0,
        durationMs: Date.now() - startedMs,
      };
    } finally {
      wbNewPollCache.inProgress = false;
      wbNewPollCache.startedAt = null;
    }
  }

  /**
   * Один профиль/орг: GET /orders/new → upsert только новых строк → авторезерв + kick автозакупки.
   */
  async pollWbNewOrdersForProfile({ profileId = null, organizationId = null } = {}) {
    let marketplaces = (
      await integrationsService.getAllConfigs({
        profileId,
        organizationId,
        onlyActive: true,
      })
    )?.marketplaces;
    let wbConfig = marketplaces?.wildberries || {};
    let hasWbKeys = Boolean(wbConfig?.api_key || wbConfig?.apiKey);
    if (!hasWbKeys) {
      marketplaces = (
        await integrationsService.getAllConfigs({
          profileId,
          organizationId,
          onlyActive: false,
        })
      )?.marketplaces;
      wbConfig = marketplaces?.wildberries || {};
      hasWbKeys = Boolean(wbConfig?.api_key || wbConfig?.apiKey);
    }
    if (!hasWbKeys) {
      return { skipped: true, reason: 'no_wb_key', feedCount: 0, inserted: 0 };
    }

    const feed = await fetchWildberriesFBSOrders(wbConfig, { skipTitles: true });
    if (!feed.length) {
      return { feedCount: 0, inserted: 0 };
    }

    const ordersRepo = repositoryFactory.getOrdersRepository();
    const toInsert = [];
    for (const o of feed) {
      const oid = String(o.orderId ?? '').trim();
      if (!oid) continue;
      const existing = await ordersRepo.findByMarketplaceAndOrderIdLite('wildberries', oid, profileId);
      if (existing) continue;
      toInsert.push({
        ...o,
        profileId,
        profile_id: profileId,
      });
    }

    if (!toInsert.length) {
      return { feedCount: feed.length, inserted: 0 };
    }

    await attachResolvedProductIds(toInsert);
    await attachResolvedWarehouseIds(toInsert);
    await ordersRepo.upsertFromSyncBatch(toInsert);
    try {
      await notifyOrderChanges({
        profileId,
        rows: toInsert,
        previousRows: [],
        assumeFresh: true,
      });
    } catch (e) {
      logger.warn('[Telegram] WB new-poll:', e?.message || e);
    }

    const rowsToAutoReserve = [];
    for (const o of toInsert) {
      try {
        if (!o || !orderEligibleForProcurement(o)) continue;
        const rows =
          typeof ordersService._findOrderRowsForReserve === 'function'
            ? await ordersService._findOrderRowsForReserve(o.marketplace, String(o.orderId), {
                profileId,
              })
            : [];
        const list = rows.length
          ? rows
          : [
              await ordersRepo.findByMarketplaceAndOrderId(
                o.marketplace,
                String(o.orderId),
                profileId
              ),
            ].filter(Boolean);
        for (const row of list) {
          if (!row || isOrderTerminalNoReserve(row.status)) continue;
          rowsToAutoReserve.push(row);
        }
      } catch {
        // не блокируем poll из-за одного заказа
      }
    }

    if (rowsToAutoReserve.length > 0) {
      try {
        // Только эти новые строки — без FIFO-каскада на сотни других заказов.
        await ordersService._reapplyReserveForOrderRows(rowsToAutoReserve, {
          refillOtherOrders: false,
        });
        logger.info(`[Orders Sync] WB new-poll auto-reserve: ${rowsToAutoReserve.length} row(s)`);
      } catch (e) {
        logger.warn('[Orders Sync] WB new-poll auto-reserve failed:', e?.message || e);
      }
      try {
        const { default: autoProcurementService } = await import('./autoProcurement.service.js');
        void autoProcurementService.scheduleImmediateRun({ reason: 'orders-wb-new-poll' });
      } catch (e) {
        logger.warn('[Orders Sync] WB new-poll auto-procurement kick failed:', e?.message || e);
      }
    }

    return { feedCount: feed.length, inserted: toInsert.length };
  }

  /**
   * Синхронизация FBS заказов со всех маркетплейсов.
   * Реализует:
   *  - rate limiting: не чаще 1 раза в минуту (обходим при options.force)
   *  - кэширование результата последнего успешного запуска
   * @param {{ force?: boolean }} [options] — force: принудительно опросить МП, минутный кэш не отдаём
   */
  async syncFbs(options = {}) {
    const refreshStatuses = options.refreshStatuses === true;
    const force = options.force === true || refreshStatuses;
    const fromScheduler = options.scheduler === true;
    const profileId = options.profileId ?? null;
    const organizationId = options.organizationId ?? null;
    // Фоновый cron: короткий catch-up — иначе Ozon/YM get и WB status надолго блокируют upsert.
    const logisticsCatchUp = options.logisticsCatchUp === true;
    const catchUpLimit = logisticsCatchUp ? 400 : refreshStatuses ? 500 : fromScheduler ? 10 : 40;
    const oneMinute = 60 * 1000;
    this.resetStaleSyncLockIfNeeded();

    if (fromScheduler && isOrdersFbsBackgroundSyncPaused()) {
      logger.info('[Orders Sync] Фоновая синхронизация пропущена (пауза). Ручной импорт на странице «Заказы» по-прежнему доступен.');
      return {
        rateLimited: false,
        retryAfterSeconds: 0,
        cached: false,
        skipped: true,
        result: ordersSyncCache.lastSyncResult
      };
    }

    const ownsBackgroundLock = options.backgroundJob === true;
    if (ordersSyncCache.syncInProgress && !ownsBackgroundLock) {
      let waited = 0;
      const maxWait = force ? 120 * 1000 : oneMinute;
      while (ordersSyncCache.syncInProgress && waited < maxWait) {
        /* eslint-disable no-await-in-loop */
        await new Promise(resolve => setTimeout(resolve, 500));
        /* eslint-enable no-await-in-loop */
        waited += 500;
      }
      if (ordersSyncCache.syncInProgress && !ownsBackgroundLock) {
        logger.warn('[Orders Sync] предыдущий запуск ещё выполняется');
        return {
          rateLimited: true,
          retryAfterSeconds: 15,
          cached: false,
          result: null,
          message: 'Дождитесь завершения текущей синхронизации заказов'
        };
      }
      if (!force && ordersSyncCache.lastSyncResult) {
        return {
          rateLimited: false,
          retryAfterSeconds: 0,
          cached: true,
          result: ordersSyncCache.lastSyncResult
        };
      }
    }

    const now = Date.now();
    // rate‑limit: не чаще раза в минуту (импорт с force игнорирует)
    if (!force && ordersSyncCache.lastSyncTime && now - ordersSyncCache.lastSyncTime < oneMinute) {
      const timeLeft = Math.ceil((oneMinute - (now - ordersSyncCache.lastSyncTime)) / 1000);
      logger.info(`[Orders Sync] rate limited, retry after ${timeLeft} s (cached=${!!ordersSyncCache.lastSyncResult})`);
      if (ordersSyncCache.lastSyncResult) {
        return {
          rateLimited: true,
          retryAfterSeconds: timeLeft,
          cached: true,
          result: ordersSyncCache.lastSyncResult
        };
      }
      return {
        rateLimited: true,
        retryAfterSeconds: timeLeft,
        cached: false,
        result: null
      };
    }

    if (!ownsBackgroundLock) {
      ordersSyncCache.syncInProgress = true;
      ordersSyncCache.syncStartedAt = now;
    }
    ordersSyncCache.lastSyncTime = now;
    ordersSyncCache.lastSyncError = null;

    // Период опроса МП: авто — минимальный (7 дн.), ручной — 7/14/28/90 по выбору пользователя.
    const schedulerDays = resolveAutoSchedulerDaysBack();
    const manualDays = normalizeManualSyncDaysBack(options.daysBack);
    let syncDaysBack;
    if (fromScheduler) {
      syncDaysBack = schedulerDays;
    } else if (logisticsCatchUp) {
      syncDaysBack = 7;
    } else if (manualDays != null) {
      syncDaysBack = manualDays;
    } else if (refreshStatuses) {
      syncDaysBack = 90;
    } else if (force) {
      syncDaysBack = 14;
    } else {
      syncDaysBack = schedulerDays;
    }
    const WB_DAYS_BACK = syncDaysBack;
    const OZON_DAYS_BACK = syncDaysBack;

    const ctx = `profile=${profileId != null && profileId !== '' ? profileId : 'all'} org=${organizationId != null && organizationId !== '' ? organizationId : '—'} scheduler=${fromScheduler ? 1 : 0} force=${force ? 1 : 0} days=${syncDaysBack}`;
    if (refreshStatuses) {
      logger.info(
        `[Orders Sync] обновление статусов с маркетплейсов (catch-up до ${catchUpLimit} на МП, минутный лимит снят) (${ctx})`
      );
    } else if (force) {
      logger.info(`[Orders Sync] принудительный импорт заказов (полный опрос маркетплейсов, минутный лимит снят) (${ctx})`);
    }

    try {
      const results = {
        ozon: { success: 0, failed: 0, orders: [] },
        wildberries: { success: 0, failed: 0, orders: [] },
        yandex: { success: 0, failed: 0, orders: [] }
      };

    /** Если синк WB прошёл — множество id из /api/v3/orders/new (иначе null, правило не трогаем). */
    let wbNewIdsThisSync = null;

    // Конфиги маркетплейсов из того же источника, что и раздел «Интеграции» (БД или файлы).
    // Важно: если is_active сбился (или кабинет помечен неактивным), синк не должен «молчать» и переставать приносить заказы.
    // Поэтому при отсутствии ключей повторяем загрузку без фильтра onlyActive.
    let marketplaces = (await integrationsService.getAllConfigs({
      profileId,
      organizationId,
      onlyActive: true
    }))?.marketplaces;
    const hasAnyKeys = (mps) => {
      const oz = mps?.ozon || {};
      const wb = mps?.wildberries || {};
      const ym = mps?.yandex || {};
      const ymApiKey = ym?.api_key ?? ym?.apiKey;
      return Boolean((oz?.client_id && oz?.api_key) || (wb?.api_key || wb?.apiKey) || ymApiKey);
    };
    if (!hasAnyKeys(marketplaces)) {
      marketplaces = (await integrationsService.getAllConfigs({
        profileId,
        organizationId,
        onlyActive: false
      }))?.marketplaces;
    }
    const ozonConfig = marketplaces?.ozon || {};
    const wbConfig = marketplaces?.wildberries || {};
    const ymConfig = marketplaces?.yandex || {};

    const ymApiKey = ymConfig?.api_key ?? ymConfig?.apiKey;
    const hasOzonKeys = Boolean(ozonConfig?.client_id && ozonConfig?.api_key);
    const hasWbKeys = Boolean(wbConfig?.api_key || wbConfig?.apiKey);
    const hasYmKeys = Boolean(ymApiKey);

    if (!hasOzonKeys) results.ozon.reason = 'Ozon: ключи не настроены (client_id / api_key)';
    if (!hasWbKeys) results.wildberries.reason = 'WB: ключ не настроен (api_key)';
    if (!hasYmKeys) results.yandex.reason = 'Яндекс: ключ не настроен (api_key)';

    if (!hasOzonKeys && !hasWbKeys && !hasYmKeys) {
      const msg =
        `Синхронизация заказов не запущена: не найдены ключи интеграций ` +
        `(profile=${profileId != null && profileId !== '' ? profileId : '—'} org=${organizationId != null && organizationId !== '' ? organizationId : '—'}). ` +
        `Проверьте «Интеграции» и выбранную организацию.`;
      ordersSyncCache.lastSyncError = msg;
      logger.warn(`[Orders Sync] ${msg}`);
      return {
        rateLimited: false,
        retryAfterSeconds: 0,
        cached: false,
        skipped: true,
        result: results,
      };
    }
    logger.info(
      `[Orders Sync] start (${ctx}): Ozon=${!!ozonConfig?.api_key} WB=${!!wbConfig?.api_key} ` +
        `Yandex api_key=${!!ymApiKey} campaign_id=${!!(ymConfig?.campaign_id ?? ymConfig?.campaignId)} ` +
        `keys=${Object.keys(ymConfig || {}).join(', ') || '(none)'}`
    );

    // OZON — окно синка: normal-очередь (stock/FBO) ждёт, пока идут FBS list/get
    try {
      if (hasOzonKeys) {
        beginOzonOrdersSyncWindow();
        try {
          const ozonOrders = await fetchOzonFBSOrders(ozonConfig, OZON_DAYS_BACK);
          results.ozon.success = ozonOrders.length;
          results.ozon.orders = ozonOrders;
        } finally {
          endOzonOrdersSyncWindow();
        }
      }
    } catch (error) {
      console.error('[Orders Sync] Ozon error:', error);
      results.ozon.failed = 1;
      results.ozon.reason = error?.message || String(error);
    }

    // Wildberries
    try {
      if (hasWbKeys) {
        // 1) Точные "новые" заказы (WB отдаёт их только тут)
        const wbNewOrders = await fetchWildberriesFBSOrders(wbConfig);
        const wbNewIds = new Set(wbNewOrders.map(o => String(o.orderId || '')).filter(Boolean));
        // 2) Остальные заказы за период (без статуса) — подтянем и обновим статусами
        const wbPeriodOrders = await fetchWildberriesFBSOrdersByPeriod(wbConfig, WB_DAYS_BACK);

        // объединяем и дедуплицируем по orderId
        const byId = new Map();
        [...wbPeriodOrders, ...wbNewOrders].forEach(o => {
          const id = String(o.orderId || '');
          if (!id) return;
          byId.set(id, o);
        });
        const wbOrders = Array.from(byId.values());

        // догружаем статусы (/orders/status) для всех заказов периода — как по кнопке обновления.
        if (wbOrders.length) {
          const statuses = await fetchWBOrdersStatuses(wbConfig, wbOrders.map(o => o.orderId));
          const statusByWbId = new Map(statuses.map(s => [String(s.orderId), s.status]));
          for (const o of wbOrders) {
            const id = String(o.orderId || '');
            if (!id) continue;
            if (statusByWbId.has(id)) {
              const st = statusByWbId.get(id);
              if (st != null && st !== '') o.status = st;
            }
          }
        }

        // «Новый» строго по списку GET /orders/new — как при синке только новых (вкладка WB).
        for (const o of wbOrders) {
          applyWbNewOrdersFeedRule(o, wbNewIds);
        }
        logger.info(
          `[Orders Sync] WB: /orders/new → ${wbNewIds.size} id во фиде; «Новый» выставляется только согласованно с /orders/status`
        );
        results.wildberries.success = wbOrders.length;
        results.wildberries.orders = wbOrders;
        wbNewIdsThisSync = wbNewIds;
      }
    } catch (error) {
      console.error('[Orders Sync] Wildberries error:', error);
      results.wildberries.failed = 1;
      results.wildberries.reason = error?.message || String(error);
    }

    // Yandex Market
    let ymReason = null;
    try {
      if (hasYmKeys) {
        const ymCreationDays = syncDaysBack;
        const ymUpdateDays = fromScheduler ? 0 : force || refreshStatuses ? Math.min(30, syncDaysBack) : 0;
        const ymResult = await fetchYandexFBSOrders(ymConfig, {
          force,
          creationDaysBack: ymCreationDays,
          updateDaysBack: ymUpdateDays
        });
        const ymOrders = ymResult?.orders ?? [];
        ymReason = ymResult?.reason ?? null;
        results.yandex.success = ymOrders.length;
        results.yandex.orders = ymOrders;
        results.yandex.reason = ymReason ?? null;
        if (ymResult?.errors?.length) {
          results.yandex.errors = ymResult.errors;
        }
        const fbyIds = ymResult?.fbyCampaignIds || [];
        if (fbyIds.length > 0) {
          try {
            const moved = await removeYandexFbyOrdersFromFbsPipeline(fbyIds, profileId);
            if (moved > 0) {
              logger.info(
                `[Orders Sync] YM FBY: убрано из FBS-очереди ${moved} заказ(ов) (кампании ${fbyIds.join(', ')})`
              );
              results.yandex.fbyRemovedFromAssembly = moved;
            }
          } catch (e) {
            logger.warn(`[Orders Sync] YM FBY cleanup: ${e?.message || e}`);
          }
        }
      } else {
        ymReason = 'API-ключ Яндекс.Маркета не настроен (Интеграции → Яндекс, активная интеграция)';
        results.yandex.reason = ymReason;
      }
    } catch (error) {
      console.error('[Orders Sync] Yandex error:', error);
      results.yandex.failed = 1;
      ymReason = error?.message || String(error);
      results.yandex.reason = ymReason;
      ordersSyncCache.lastSyncError = ymReason;
    }

    const dirtyOrderKeys = new Set();

    // существующие заказы (из БД или файла — в зависимости от настроек)
    let existingOrders = [];
    try {
      logger.info(`[Orders Sync] load existing (profile=${profileId ?? 'all'})…`);
      if (repositoryFactory.isUsingPostgreSQL()) {
        const ordersRepo = repositoryFactory.getOrdersRepository();
        existingOrders =
          typeof ordersRepo.findAllForSync === 'function'
            ? await ordersRepo.findAllForSync(profileId)
            : await ordersRepo.findAll(profileId != null ? { profileId } : {});
        if (!Array.isArray(existingOrders)) existingOrders = [];
      } else {
        const existingData = await readData('orders');
        existingOrders = (existingData && existingData.orders) || [];
      }
      logger.info(`[Orders Sync] existing=${existingOrders.length}`);
    } catch (e) {
      console.warn('[Orders Sync] Failed to load existing orders:', e.message);
    }

    let newOrders = [
      ...results.ozon.orders,
      ...results.wildberries.orders,
      ...results.yandex.orders
    ];
    for (const o of newOrders) markOrderSyncDirty(dirtyOrderKeys, o);
    if (ozonConfig?.client_id && ozonConfig?.api_key && existingOrders.length) {
      try {
        const extraOzon = await fetchOzonExtraPostingsFromExisting(
          existingOrders,
          results.ozon.orders,
          ozonConfig,
          {
            maxCatchUp: catchUpLimit,
            onlyStatuses: logisticsCatchUp
              ? new Set(['in_transit', 'shipped', 'out_for_delivery'])
              : null,
          }
        );
        if (extraOzon.length) {
          newOrders = [...newOrders, ...extraOzon];
          for (const o of extraOzon) markOrderSyncDirty(dirtyOrderKeys, o);
        }
      } catch (e) {
        logger.warn('[Orders Sync] Ozon catch-up:', e.message);
        results.ozon.failed = (Number(results.ozon.failed) || 0) + 1;
        results.ozon.reason = e?.message || String(e);
      }
    }

    // объединяем по ключу marketplace:orderId
    const ordersMap = new Map();
    existingOrders.forEach(order => {
      const oid = order.orderId ?? order.order_id;
      const mp = (order.marketplace || '').toLowerCase();
      const normMp =
        mp === 'wb' || mp === 'wildberries'
          ? 'wildberries'
          : mp === 'ym' || mp === 'yandex' || mp === 'yandexmarket'
            ? 'yandex'
            : mp;
      const key = `${normMp}:${oid}`;
      ordersMap.set(key, { ...order, marketplace: normMp === 'wildberries' ? 'wildberries' : order.marketplace });
    });

    const procurementAnchors = buildProcurementAnchorsFromMap(ordersMap);
    let skippedUnpaidYm = 0;

    newOrders.forEach(order => {
      const incomingMpRaw = (order.marketplace || '').toLowerCase();
      const incomingKeyMp =
        incomingMpRaw === 'wb' || incomingMpRaw === 'wildberries'
          ? 'wildberries'
          : incomingMpRaw === 'ym' || incomingMpRaw === 'yandex' || incomingMpRaw === 'yandexmarket'
            ? 'yandex'
            : incomingMpRaw;
      const key = `${incomingKeyMp}:${order.orderId}`;
      const existing = ordersMap.get(key);
      if (shouldSkipUnpaidYandexInsert(order, existing)) {
        skippedUnpaidYm += 1;
        return;
      }
      const mpExisting = (existing?.marketplace || '').toLowerCase();
      const isWbExisting = mpExisting === 'wb' || mpExisting === 'wildberries';
      const incomingMp = incomingKeyMp;
      const isWbIncoming = incomingMp === 'wildberries';

      let nextStatus = order.status;
      const forceMpStatus = shouldForceMpStatusOnRefresh(existing, nextStatus, refreshStatuses);
      if (forceMpStatus) {
        nextStatus = String(order.status).toLowerCase();
      } else if (existing?.status === 'in_procurement') {
        nextStatus = mergeStatusWithProcurement(existing, order.status);
      } else if (
        incomingMatchesProcurementAnchors(order, procurementAnchors) &&
        existingAllowsProcurementAnchor(existing)
      ) {
        nextStatus = 'in_procurement';
      } else if (
        existing &&
        isWbExisting &&
        isWbIncoming &&
        (existing.status === 'assembled' || existing.status === 'shipped')
      ) {
        const inc = order.status;
        if (existing.status === 'shipped') {
          nextStatus = preserveLocalLogisticsStatus(existing, inc);
        } else if (
          inc == null ||
          inc === 'new' ||
          inc === 'in_assembly' ||
          inc === 'wb_assembly' ||
          inc === 'unknown' ||
          inc === WB_STATUS_PENDING ||
          inc === WB_STATUS_UNKNOWN
        ) {
          nextStatus = 'assembled';
        }
      } else if (
        isWbIncoming &&
        (order.status === WB_STATUS_PENDING || order.status === WB_STATUS_UNKNOWN)
      ) {
        const oid = String(order.orderId || '');
        const inFeed = wbNewIdsThisSync != null && wbNewIdsThisSync.has(oid);
        if (inFeed) {
          nextStatus = 'new';
        } else if (
          existing?.status &&
          !['new', WB_STATUS_PENDING, WB_STATUS_UNKNOWN, 'unknown'].includes(existing.status)
        ) {
          nextStatus = existing.status;
        } else {
          nextStatus = WB_STATUS_UNKNOWN;
        }
      }

      if (
        !forceMpStatus &&
        (incomingMp === 'ozon' || incomingMp === 'yandex') &&
        existing &&
        existing.status !== 'in_procurement' &&
        !incomingMatchesProcurementAnchors(order, procurementAnchors)
      ) {
        nextStatus = preserveOzonYandexLocalStatus(existing, nextStatus);
      }

      if (
        !forceMpStatus &&
        existing &&
        existing.status !== 'in_procurement' &&
        !incomingMatchesProcurementAnchors(order, procurementAnchors)
      ) {
        nextStatus = preserveLocalInAssemblyAgainstMpAssembled(existing, nextStatus);
      }

      // Не переводим автоматически в «На сборке» из данных МП — кроме ручного «Обновить статусы».
      if (!forceMpStatus) {
        nextStatus = preventAutoInAssembly(existing, nextStatus);
      }
      if (existing) {
        nextStatus = preserveLocalLogisticsStatus(existing, nextStatus);
      }

      const mergedReturnedToNewAt = existing?.returnedToNewAt ?? order.returnedToNewAt ?? null;

      const mergedOrder = {
        ...(existing || {}),
        ...order,
        // Не затирать уже сохранённый product_id входящим sync без сопоставления.
        productId: order.productId ?? order.product_id ?? existing?.productId ?? existing?.product_id ?? null,
        product_id: order.productId ?? order.product_id ?? existing?.productId ?? existing?.product_id ?? null,
        status: nextStatus,
        returnedToNewAt: mergedReturnedToNewAt
      };
      delete mergedOrder.ymStatus;
      ordersMap.set(key, mergedOrder);
    });
    if (skippedUnpaidYm > 0) {
      logger.info(`[Orders Sync] YM: пропущено неоплаченных заказов: ${skippedUnpaidYm}`);
    }

    const preWbPreserve = new Map();
    const preWbLocalAnchor = new Map();
    for (const order of existingOrders) {
      const oid = order.orderId ?? order.order_id;
      const mp = (order.marketplace || '').toLowerCase();
      const key = `${mp === 'wb' ? 'wildberries' : mp}:${oid}`;
      const st = String(order.status ?? '').toLowerCase();
      if (
        st === 'in_procurement' ||
        st === 'assembled' ||
        st === 'shipped' ||
        st === 'in_transit'
      ) {
        preWbLocalAnchor.set(key, st);
      }
    }
    for (const [key, order] of ordersMap.entries()) {
      const mp = String(order.marketplace || '').toLowerCase();
      if (mp !== 'wb' && mp !== 'wildberries') continue;
      if (
        order.status === 'in_procurement' ||
        order.status === 'assembled' ||
        order.status === 'shipped'
      ) {
        preWbPreserve.set(key, order.status);
      }
    }

    // Терминальные для доп. опроса WB: только доставлен/отменён («Отгружен» в ERM не блокирует синк).
    // Лимит как у Ozon/YM catch-up: иначе тысячи /orders/status блокируют upsert Ozon на минуты.
    const finalStatuses = ['delivered', 'cancelled'];
    const wbExistingIdsAll = existingOrders
      .filter(o => {
        const mp = (o.marketplace || '').toLowerCase();
        if (!(mp === 'wb' || mp === 'wildberries') || !o.status || finalStatuses.includes(o.status)) {
          return false;
        }
        if (
          logisticsCatchUp &&
          !['in_transit', 'shipped', 'out_for_delivery'].includes(String(o.status).toLowerCase())
        ) {
          return false;
        }
        return true;
      })
      .map(o => o.orderId ?? o.order_id)
      .filter(Boolean);
    const wbExistingIds = wbExistingIdsAll.slice(0, catchUpLimit);
    if (wbExistingIdsAll.length > wbExistingIds.length) {
      logger.info(
        `[Orders Sync] WB catch-up: ${wbExistingIds.length}/${wbExistingIdsAll.length} (лимит ${catchUpLimit})`
      );
    }
    if (wbExistingIds.length > 0 && wbConfig?.api_key) {
      try {
        const statuses = await fetchWBOrdersStatuses(wbConfig, wbExistingIds);
        const statusByWbId = new Map(statuses.map(s => [String(s.orderId), s.status]));
        for (const [key, order] of ordersMap.entries()) {
          if ((order.marketplace === 'wildberries' || order.marketplace === 'wb') && statusByWbId.has(String(order.orderId || order.order_id))) {
            const prev = order.status;
            const apiSt = statusByWbId.get(String(order.orderId || order.order_id));
            const anchorSt = preWbLocalAnchor.get(key) ?? prev;
            const existingBeforeWbPoll = { status: anchorSt };
            const prevSt = order.status;
            if (shouldForceMpStatusOnRefresh(existingBeforeWbPoll, apiSt, refreshStatuses)) {
              order.status = String(apiSt).toLowerCase();
            } else {
              // Иначе ответ /orders/status (confirm → in_assembly) перезаписывает «Новый» после preventAutoInAssembly в основном merge.
              let next = preserveLocalInAssemblyAgainstMpAssembled(existingBeforeWbPoll, apiSt);
              next = preventAutoInAssembly(existingBeforeWbPoll, next);
              next = preserveLocalLogisticsStatus(existingBeforeWbPoll, next);
              order.status = next;
            }
            if (order.status !== prevSt) markOrderSyncDirty(dirtyOrderKeys, order);
          }
        }
        for (const [key, order] of ordersMap.entries()) {
          const want = preWbPreserve.get(key);
          if (!want) continue;
          const api = order.status;
          const prevSt = order.status;
          if (
            want === 'in_procurement' &&
            (api === 'new' || api === WB_STATUS_UNKNOWN || api === WB_STATUS_PENDING || api === 'unknown')
          ) {
            order.status = 'in_procurement';
          } else if (want === 'assembled' && (api === 'new' || api === 'in_assembly')) {
            order.status = 'assembled';
          } else if (
            want === 'shipped' &&
            (api === 'assembled' || api === 'in_assembly' || api === 'new' || api === 'wb_assembly')
          ) {
            order.status = 'shipped';
          }
          if (order.status !== prevSt) markOrderSyncDirty(dirtyOrderKeys, order);
        }
        for (const [key, anchor] of preWbLocalAnchor) {
          const order = ordersMap.get(key);
          if (!order) continue;
          order.status = preserveLocalLogisticsStatus({ status: anchor }, order.status);
        }
        logger.info(`[Orders Sync] WB: обновлены статусы для ${statuses.length} заказов`);
      } catch (e) {
        logger.warn('[Orders Sync] WB status refresh failed:', e.message);
        results.wildberries.failed = (Number(results.wildberries.failed) || 0) + 1;
        results.wildberries.reason = e?.message || String(e);
      }
    }

    // YM detail без таймаута часто «висит» на сети — в cron не догружаем, list уже есть.
    if (ymApiKey && existingOrders.length > 0 && !fromScheduler) {
      try {
        const extraYm = await fetchYandexExtraOrdersFromExisting(
          existingOrders,
          results.yandex.orders,
          ymConfig,
          {
            maxCatchUp: catchUpLimit,
            onlyStatuses: logisticsCatchUp
              ? new Set(['in_transit', 'shipped', 'out_for_delivery'])
              : null,
          }
        );
        if (extraYm.length) {
          for (const order of extraYm) {
            const key = `${order.marketplace}:${order.orderId}`;
            const existing = ordersMap.get(key);
            if (shouldSkipUnpaidYandexInsert(order, existing)) continue;
            markOrderSyncDirty(dirtyOrderKeys, order);
            let nextStatus = order.status;
            const forceMpStatus = shouldForceMpStatusOnRefresh(existing, nextStatus, refreshStatuses);
            if (forceMpStatus) {
              nextStatus = String(order.status).toLowerCase();
            } else if (existing?.status === 'in_procurement') {
              nextStatus = mergeStatusWithProcurement(existing, order.status);
            } else if (existing) {
              nextStatus = preserveOzonYandexLocalStatus(existing, nextStatus);
            }
            if (!forceMpStatus) {
              nextStatus = preventAutoInAssembly(existing, nextStatus);
            }
            const mergedExtra = {
              ...(existing || {}),
              ...order,
              status: nextStatus,
              returnedToNewAt: existing?.returnedToNewAt ?? order.returnedToNewAt ?? null
            };
            delete mergedExtra.ymStatus;
            ordersMap.set(key, mergedExtra);
          }
        }
      } catch (e) {
        logger.warn('[Orders Sync] Yandex catch-up:', e.message);
        results.yandex.failed = (Number(results.yandex.failed) || 0) + 1;
        results.yandex.reason = e?.message || String(e);
      }
    }

    // Реальные «Новые» WB перечислены только в GET /orders/new. Старый «new» в БД без id во фиде — не показываем как новый заказ.
    if (wbNewIdsThisSync != null) {
      for (const [, order] of ordersMap.entries()) {
        const mp = String(order.marketplace || '').toLowerCase();
        if (mp !== 'wb' && mp !== 'wildberries') continue;
        if (order.status !== 'new') continue;
        if (order.returnedToNewAt) continue;
        const wid = String(order.orderId ?? order.order_id ?? '');
        if (wid && !wbNewIdsThisSync.has(wid)) {
          order.status = WB_STATUS_UNKNOWN;
        }
      }
    }

    if (wbNewIdsThisSync != null) {
      for (const [, order] of ordersMap.entries()) {
        const mp = String(order.marketplace || '').toLowerCase();
        if (mp !== 'wb' && mp !== 'wildberries') continue;
        const prevSt = order.status;
        applyWbNewOrdersFeedRule(order, wbNewIdsThisSync);
        if (order.status !== prevSt) markOrderSyncDirty(dirtyOrderKeys, order);
      }
    }

    for (const [, order] of ordersMap.entries()) {
      if (!order.returnedToNewAt || order.status === 'in_procurement') continue;
      const prevSt = order.status;
      order.status = applyReturnedToNewStatusGuard(order.status);
      if (order.status !== prevSt) markOrderSyncDirty(dirtyOrderKeys, order);
    }

    const allOrders = Array.from(ordersMap.values());
    if (profileId != null) {
      for (const o of allOrders) {
        if (o && (o.profileId == null && o.profile_id == null)) o.profileId = profileId;
      }
    }

    if (repositoryFactory.isUsingPostgreSQL()) {
      const ordersRepo = repositoryFactory.getOrdersRepository();
      const toUpsert =
        dirtyOrderKeys.size > 0
          ? allOrders.filter((o) => dirtyOrderKeys.has(orderSyncKey(o)))
          : allOrders;
      try {
        logger.info(
          `[Orders Sync] upsert ${toUpsert.length}/${allOrders.length} orders (profile=${profileId ?? 'all'})`
        );
        await attachResolvedProductIds(toUpsert);
        await attachResolvedWarehouseIds(toUpsert);
        await ordersRepo.upsertFromSyncBatch(toUpsert);
        await persistOzonAssemblyStickersFromSyncRows(toUpsert, profileId);
        try {
          await notifyOrderChanges({
            profileId,
            rows: toUpsert,
            previousRows: existingOrders,
          });
        } catch (e) {
          logger.warn('[Telegram] уведомление о заказах:', e?.message || e);
        }
      } catch (err) {
        console.error('[Orders Sync] Batch upsert failed:', err.message);
        throw err;
      }

      try {
        const { released } = await ordersService.releaseReservesForTerminalStatusOrders({ profileId });
        if (released > 0) {
          console.log(`[Orders Sync] Снят резерв по ${released} заказ(ам) в статусе отменён/отгружен`);
        }
      } catch (e) {
        console.warn('[Orders Sync] releaseReservesForTerminalStatusOrders:', e?.message || e);
      }

      // Авто-резерв только для заказов, пришедших с МП в этом прогоне (не для всего каталога в БД).
      const reserveKeysDone = new Set();
      const rowsToAutoReserve = [];
      for (const o of newOrders) {
        try {
          if (!o || !orderEligibleForProcurement(o)) continue;
          if (!o.marketplace || o.orderId == null) continue;
          if (isYandexUnpaidStatus(o.ymStatus)) continue;
          const rk = `${String(o.marketplace).toLowerCase()}|${String(o.orderId)}`;
          if (reserveKeysDone.has(rk)) continue;
          reserveKeysDone.add(rk);
          const rows =
            typeof ordersService._findOrderRowsForReserve === 'function'
              ? await ordersService._findOrderRowsForReserve(o.marketplace, String(o.orderId), {
                  profileId
                })
              : [];
          const list = rows.length
            ? rows
            : [
                await ordersRepo.findByMarketplaceAndOrderId(
                  o.marketplace,
                  String(o.orderId),
                  profileId
                )
              ].filter(Boolean);
          for (const row of list) {
            if (!row || isOrderTerminalNoReserve(row.status)) continue;
            rowsToAutoReserve.push(row);
          }
        } catch {
          // не блокируем синк из-за одного заказа
        }
      }
      if (rowsToAutoReserve.length > 0) {
        try {
          await ordersService._reapplyReserveForOrderRows(rowsToAutoReserve, {
            refillOtherOrders: false,
          });
          logger.info(`[Orders Sync] auto-reserve: ${rowsToAutoReserve.length} row(s)`);
        } catch (e) {
          logger.warn('[Orders Sync] auto-reserve failed:', e?.message || e);
        }
        // Сразу после новых FBS-заказов — в закупку и к поставщику (не ждать крона */2).
        try {
          const { default: autoProcurementService } = await import('./autoProcurement.service.js');
          void autoProcurementService.scheduleImmediateRun({ reason: 'orders-fbs-sync' });
        } catch (e) {
          logger.warn('[Orders Sync] auto-procurement kick failed:', e?.message || e);
        }
      }
    } else {
      await writeData('orders', {
        orders: allOrders,
        lastSync: new Date().toISOString()
      });
    }

      ordersSyncCache.lastSyncResult = results;
      ordersSyncCache.lastSyncError = null;

      logger.info(
        `[Orders Sync] done (${ctx}): ozon=${results.ozon.success} wb=${results.wildberries.success} yandex=${results.yandex.success} ` +
          `(yandex api_key was ${ymApiKey ? 'set' : 'missing'})`
      );

      const mpAuthHints = [results.ozon?.reason, results.wildberries?.reason, results.yandex?.reason]
        .filter((s) => s && /токен|ключ|401|403|истёк|deactivated|не настроен|Unauthorized|запрещён/i.test(String(s)))
        .map((s) => String(s));
      if (mpAuthHints.length) {
        ordersSyncCache.lastSyncError = mpAuthHints.join(' ');
      } else if (ymApiKey && results.yandex.success === 0 && ymReason) {
        const hint = `[YM Orders] 0 orders: ${ymReason}`;
        logger.info(hint);
        ordersSyncCache.lastSyncError = ymReason;
      }

      return {
        rateLimited: false,
        retryAfterSeconds: 0,
        cached: false,
        result: results
      };
    } finally {
      if (!ownsBackgroundLock) {
        ordersSyncCache.syncInProgress = false;
        ordersSyncCache.syncStartedAt = null;
      }
    }
  }

  /**
   * Фоновый сценарий: синхронизация заказов для каждого профиля (аккаунта) с отдельными интеграциями.
   * При файловом хранилище заказов — один проход как раньше.
   */
  async syncFbsForAllProfiles(options = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      return this.syncFbs(options);
    }
    const ids = await integrationsService.getProfileIdsWithActiveMarketplaceIntegrations();
    if (ids.length === 0) {
      return {
        rateLimited: false,
        cached: false,
        skipped: true,
        retryAfterSeconds: 0,
        profiles: [],
        result: [],
        message: 'Нет профилей с активными интеграциями маркетплейсов',
      };
    }
    const combined = {
      rateLimited: false,
      cached: false,
      skipped: false,
      retryAfterSeconds: 0,
      profiles: [],
      result: null
    };
    const backgroundJob = options.backgroundJob === true;
    for (const profileId of ids) {
      // Heartbeat: длинный multi-profile прогон не должен выглядеть «зависшим»
      // для resetStaleSyncLockIfNeeded, пока реально идёт работа.
      if (backgroundJob && ordersSyncCache.syncInProgress) {
        ordersSyncCache.syncStartedAt = Date.now();
      }
      const orgIds = await integrationsService.getOrganizationIdsWithMarketplaceIntegrations(profileId);
      const targets =
        orgIds.length > 0
          ? orgIds.map((organizationId) => ({ profileId, organizationId }))
          : [{ profileId, organizationId: null }];
      for (const target of targets) {
        const out = await this.syncFbs({
          ...options,
          profileId: target.profileId,
          organizationId: target.organizationId,
          backgroundJob
        });
        combined.profiles.push({ profileId: target.profileId, organizationId: target.organizationId, ...out });
        if (out.rateLimited) combined.rateLimited = true;
        if (out.cached) combined.cached = true;
        if (out.skipped) combined.skipped = true;
        if ((out.retryAfterSeconds || 0) > combined.retryAfterSeconds) {
          combined.retryAfterSeconds = out.retryAfterSeconds || 0;
        }
      }
    }
    combined.result = combined.profiles.map((p) => p.result).filter(Boolean);
    return combined;
  }

  /**
   * Принудительное обновление конкретного заказа Ozon по posting_number.
   */
  async refreshOzonOrder(orderIdRaw, { profileId = null } = {}) {
    const storageOrderId = decodeURIComponent(String(orderIdRaw || '').trim());
    const postingNum = ozonPostingNumberFromOrderId(storageOrderId);

    const { marketplaces } = await integrationsService.getAllConfigs({ profileId });
    const ozonConfig = marketplaces?.ozon || {};
    if (!ozonConfig?.client_id || !ozonConfig?.api_key) {
      const error = new Error('Ozon API не настроен');
      error.statusCode = 400;
      throw error;
    }

    let syncRows = [];
    let errorMessage = null;

    beginOzonOrdersSyncWindow();
    try {
      try {
        const raw = await fetchOzonOrderDetailRaw(ozonConfig, postingNum);
        syncRows = mapOzonPostingToSyncRows(raw);
      } catch (error) {
        console.error('[Order Refresh] Direct fetch failed:', error.message);
        errorMessage = error.message;
        try {
          const ozonOrders = await fetchOzonFBSOrders(ozonConfig);
          syncRows = ozonOrders.filter(
            (o) =>
              ozonPostingNumberFromOrderId(o.orderId) === postingNum ||
              o.orderId === storageOrderId
          );
        } catch (listError) {
          const err = new Error(
            `Ошибка получения заказа: ${errorMessage}. Дополнительная ошибка при попытке получить из списка: ${listError.message}`
          );
          err.statusCode = 500;
          throw err;
        }
      }
    } finally {
      endOzonOrdersSyncWindow();
    }

    if (!syncRows.length) {
      const err = new Error(
        errorMessage
          ? `Заказ ${storageOrderId} не найден в Ozon API. Ошибка при прямом запросе: ${errorMessage}`
          : `Заказ ${storageOrderId} не найден в Ozon API. Возможно, он не существует или недоступен через текущий API метод.`
      );
      err.statusCode = 404;
      throw err;
    }

    let oldStatus = null;
    let statusChanged = false;
    let lastMerged = null;

    const mergeOzonRow = (existing, incoming) => {
      const forceMpStatus = shouldForceMpStatusOnRefresh(existing, incoming.status, true);
      let nextStatus = forceMpStatus
        ? String(incoming.status).toLowerCase()
        : mergeStatusWithProcurement(existing, incoming.status);
      if (
        !forceMpStatus &&
        existing &&
        String(existing.status ?? '').toLowerCase() !== 'in_procurement'
      ) {
        nextStatus = preserveOzonYandexLocalStatus(existing, nextStatus);
        if (existing.returnedToNewAt) {
          nextStatus = applyReturnedToNewStatusGuard(nextStatus);
        }
      }
      if (!forceMpStatus) {
        nextStatus = preventAutoInAssembly(existing, nextStatus);
      }
      const rowStatusChanged = existing ? existing.status !== nextStatus : false;
      return {
        merged: {
          ...incoming,
          status: nextStatus,
          returnedToNewAt: existing?.returnedToNewAt ?? incoming.returnedToNewAt ?? null,
          profileId: existing?.profileId ?? existing?.profile_id ?? profileId ?? incoming.profileId
        },
        rowStatusChanged
      };
    };

    if (repositoryFactory.isUsingPostgreSQL()) {
      const ordersRepo = repositoryFactory.getOrdersRepository();
      const existingFirst = await ordersRepo.findByMarketplaceAndOrderId('ozon', storageOrderId, profileId);
      if (existingFirst) oldStatus = existingFirst.status;

      for (const row of syncRows) {
        const existing = await ordersRepo.findByMarketplaceAndOrderId('ozon', String(row.orderId), profileId);
        const { merged, rowStatusChanged } = mergeOzonRow(existing, row);
        if (rowStatusChanged) statusChanged = true;
        if (!existing && profileId != null && merged.profileId == null) {
          merged.profileId = profileId;
        }
        await attachResolvedProductIds([merged]);
        await attachResolvedWarehouseIds([merged]);
        await ordersRepo.upsertFromSync(merged);
        lastMerged = merged;
      }
    } else {
      const existingData = await readData('orders');
      const existingOrders = (existingData && existingData.orders) || [];
      const idxFirst = existingOrders.findIndex(
        (o) => o.marketplace === 'ozon' && (o.orderId || o.order_id) === storageOrderId
      );
      if (idxFirst >= 0) oldStatus = existingOrders[idxFirst].status;

      for (const row of syncRows) {
        const rid = String(row.orderId);
        const idx = existingOrders.findIndex((o) => o.marketplace === 'ozon' && (o.orderId || o.order_id) === rid);
        const existing = idx >= 0 ? existingOrders[idx] : null;
        const { merged, rowStatusChanged } = mergeOzonRow(existing, row);
        if (rowStatusChanged) statusChanged = true;
        if (idx >= 0) existingOrders[idx] = merged;
        else existingOrders.push(merged);
        lastMerged = merged;
      }
      await writeData('orders', {
        orders: existingOrders,
        lastSync: new Date().toISOString()
      });
    }

    return {
      message: `Заказ ${storageOrderId} обновлен`,
      order: lastMerged,
      oldStatus,
      statusChanged
    };
  }

  /**
   * Импорт / принудительное обновление заказа Яндекс.Маркета по orderId (GET order по API).
   */
  async refreshYandexOrder(orderIdRaw, { profileId = null, organizationId = null } = {}) {
    const storageOrderId = decodeURIComponent(String(orderIdRaw || '').trim());
    const baseId = yandexOrderIdForApi(storageOrderId);
    if (!baseId) {
      const err = new Error('ID заказа Яндекс.Маркета не указан');
      err.statusCode = 400;
      throw err;
    }

    const { marketplaces } = await integrationsService.getAllConfigs({
      profileId,
      organizationId,
      onlyActive: true
    });
    const ymConfig = marketplaces?.yandex || {};
    const api_key = normalizeYandexApiKey(ymConfig?.api_key ?? ymConfig?.apiKey);
    if (!api_key) {
      const err = new Error('Яндекс.Маркет API не настроен');
      err.statusCode = 400;
      throw err;
    }

    let syncRows = [];
    try {
      const raw = await fetchYandexOrderDetailRaw(ymConfig, baseId);
      syncRows = mapYandexBusinessOrderToInternal(raw);
    } catch (error) {
      const err = new Error(
        error.message
          ? `Не удалось загрузить заказ ${storageOrderId} из API Яндекс.Маркета: ${error.message}`
          : `Заказ ${storageOrderId} не найден в API Яндекс.Маркета`
      );
      err.statusCode = error.statusCode === 404 ? 404 : 500;
      throw err;
    }

    if (!syncRows.length) {
      const err = new Error(`Заказ ${storageOrderId} не найден в API Яндекс.Маркета`);
      err.statusCode = 404;
      throw err;
    }

    let oldStatus = null;
    let statusChanged = false;
    let lastMerged = null;

    const mergeYmRow = (existing, incoming) => {
      const forceMpStatus = shouldForceMpStatusOnRefresh(existing, incoming.status, true);
      let nextStatus = forceMpStatus
        ? String(incoming.status).toLowerCase()
        : mergeStatusWithProcurement(existing, incoming.status);
      if (
        !forceMpStatus &&
        existing &&
        String(existing.status ?? '').toLowerCase() !== 'in_procurement'
      ) {
        nextStatus = preserveOzonYandexLocalStatus(existing, nextStatus);
        if (existing.returnedToNewAt) {
          nextStatus = applyReturnedToNewStatusGuard(nextStatus);
        }
      }
      if (!forceMpStatus) {
        nextStatus = preventAutoInAssembly(existing, nextStatus);
      }
      const rowStatusChanged = existing ? existing.status !== nextStatus : true;
      return {
        merged: {
          ...incoming,
          status: nextStatus,
          returnedToNewAt: existing?.returnedToNewAt ?? incoming.returnedToNewAt ?? null,
          profileId: existing?.profileId ?? existing?.profile_id ?? profileId ?? incoming.profileId
        },
        rowStatusChanged
      };
    };

    if (repositoryFactory.isUsingPostgreSQL()) {
      const ordersRepo = repositoryFactory.getOrdersRepository();
      const existingFirst = await ordersRepo.findByMarketplaceAndOrderId('yandex', storageOrderId, profileId);
      if (existingFirst) oldStatus = existingFirst.status;

      for (const row of syncRows) {
        const existing = await ordersRepo.findByMarketplaceAndOrderId(
          'yandex',
          String(row.orderId),
          profileId
        );
        if (shouldSkipUnpaidYandexInsert(row, existing)) {
          continue;
        }
        const { merged, rowStatusChanged } = mergeYmRow(existing, row);
        delete merged.ymStatus;
        if (rowStatusChanged) statusChanged = true;
        if (!existing && profileId != null && merged.profileId == null) {
          merged.profileId = profileId;
        }
        await attachResolvedProductIds([merged]);
        await attachResolvedWarehouseIds([merged]);
        await ordersRepo.upsertFromSync(merged);
        lastMerged = merged;
      }
    } else {
      const existingData = await readData('orders');
      const existingOrders = (existingData && existingData.orders) || [];
      const idxFirst = existingOrders.findIndex(
        (o) => o.marketplace === 'yandex' && (o.orderId || o.order_id) === storageOrderId
      );
      if (idxFirst >= 0) oldStatus = existingOrders[idxFirst].status;

      for (const row of syncRows) {
        const rid = String(row.orderId);
        const idx = existingOrders.findIndex(
          (o) => o.marketplace === 'yandex' && (o.orderId || o.order_id) === rid
        );
        const existing = idx >= 0 ? existingOrders[idx] : null;
        if (shouldSkipUnpaidYandexInsert(row, existing)) {
          continue;
        }
        const { merged, rowStatusChanged } = mergeYmRow(existing, row);
        delete merged.ymStatus;
        if (rowStatusChanged) statusChanged = true;
        if (idx >= 0) existingOrders[idx] = merged;
        else existingOrders.push(merged);
        lastMerged = merged;
      }
      await writeData('orders', {
        orders: existingOrders,
        lastSync: new Date().toISOString()
      });
    }

    if (!lastMerged && !oldStatus) {
      return {
        message: `Заказ ${storageOrderId} ещё не оплачен и не загружен`,
        order: null,
        oldStatus,
        statusChanged: false,
        imported: false,
        skippedUnpaid: true
      };
    }

    return {
      message: `Заказ ${storageOrderId} импортирован / обновлён`,
      order: lastMerged,
      oldStatus,
      statusChanged,
      imported: !oldStatus
    };
  }

  /**
   * Получить детальную информацию по заказу для страницы «Карточка заказа».
   * Ozon: POST v3/posting/fbs/get с полным with.
   * WB: список заказов за период с пагинацией, поиск по id.
   */
  async getOrderDetail(marketplace, orderIdRaw, { profileId = null } = {}) {
    const orderId = decodeURIComponent(String(orderIdRaw || '').trim());
    if (!orderId) {
      const err = new Error('ID заказа не указан');
      err.statusCode = 400;
      throw err;
    }

    const { marketplaces } = await integrationsService.getAllConfigs({ profileId });
    const normMarketplace = String(marketplace || '').toLowerCase();
    if (normMarketplace === 'ozon') {
      const ozonConfig = marketplaces?.ozon || {};
      if (!ozonConfig?.client_id || !ozonConfig?.api_key) {
        const err = new Error('Ozon API не настроен');
        err.statusCode = 400;
        throw err;
      }
      try {
        const result = await fetchOzonOrderDetailRaw(ozonConfig, orderId);
        return { marketplace: 'ozon', detail: result };
      } catch (e) {
        if (e.statusCode === 404) {
          const local = await getLocalOrderByMarketplaceAndOrderId('ozon', orderId, profileId);
          if (local) {
            return {
              marketplace: 'ozon',
              detail: buildOzonDetailFromLocalOrder(local, ozonPostingNumberFromOrderId(orderId)),
              fromLocal: true
            };
          }
          const ordersService = (await import('./orders.service.js')).default;
          const any = await ordersService.getByOrderId(orderId, { profileId });
          if (any?.marketplace && String(any.marketplace).toLowerCase() !== 'ozon') {
            return this.getOrderDetail(any.marketplace, orderId, { profileId });
          }
        }
        throw e;
      }
    }
    if (normMarketplace === 'wildberries' || normMarketplace === 'wb') {
      const wbConfig = marketplaces?.wildberries || {};
      if (!wbConfig?.api_key) {
        const err = new Error('Wildberries API не настроен');
        err.statusCode = 400;
        throw err;
      }
      try {
        const result = await fetchWBOrderById(wbConfig, orderId);
        return { marketplace: 'wildberries', detail: normalizeWbOrderDetailPrices(result) };
      } catch (e) {
        if (e.statusCode !== 404) throw e;
        const localOrder = await getLocalOrderByMarketplaceAndOrderId('wildberries', orderId, profileId);
        if (!localOrder) throw e;
        const detail = buildWBDetailFromLocalOrder(localOrder, orderId);
        return { marketplace: 'wildberries', detail, fromLocal: true };
      }
    }
    if (normMarketplace === 'yandex' || normMarketplace === 'ym' || normMarketplace === 'yandexmarket') {
      const ymConfig = marketplaces?.yandex || {};
      try {
        const rawOrder = await fetchYandexOrderDetailRaw(ymConfig, orderId);
        return { marketplace: 'yandex', detail: rawOrder };
      } catch (e) {
        if (e.statusCode !== 404) throw e;
        const localOrder = await getLocalOrderByMarketplaceAndOrderId('yandex', orderId, profileId);
        if (!localOrder) throw e;
        const detail = await buildYandexDetailFromLocalOrder(localOrder, profileId);
        return { marketplace: 'yandex', detail, fromLocal: true };
      }
    }
    const err = new Error(`Детали заказа для маркетплейса "${marketplace}" пока не поддерживаются`);
    err.statusCode = 501;
    throw err;
  }

  /**
   * Детали только из локальной БД (без запроса к МП) — для быстрого резерва в карточке заказа.
   */
  async getOrderDetailLocalOnly(marketplace, orderIdRaw, { profileId = null } = {}) {
    const orderId = decodeURIComponent(String(orderIdRaw || '').trim());
    if (!orderId) return null;
    const normMarketplace = String(marketplace || '').toLowerCase();
    if (normMarketplace === 'ozon') {
      const local = await getLocalOrderByMarketplaceAndOrderId('ozon', orderId, profileId);
      if (!local) return null;
      return {
        marketplace: 'ozon',
        detail: buildOzonDetailFromLocalOrder(local, ozonPostingNumberFromOrderId(orderId)),
        fromLocal: true
      };
    }
    if (normMarketplace === 'wildberries' || normMarketplace === 'wb') {
      const localOrder = await getLocalOrderByMarketplaceAndOrderId('wildberries', orderId, profileId);
      if (!localOrder) return null;
      return {
        marketplace: 'wildberries',
        detail: buildWBDetailFromLocalOrder(localOrder, orderId),
        fromLocal: true
      };
    }
    if (normMarketplace === 'yandex' || normMarketplace === 'ym' || normMarketplace === 'yandexmarket') {
      const localOrder = await getLocalOrderByMarketplaceAndOrderId('yandex', orderId, profileId);
      if (!localOrder) return null;
      const detail = await buildYandexDetailFromLocalOrder(localOrder, profileId);
      return { marketplace: 'yandex', detail, fromLocal: true };
    }
    return null;
  }
}

// ===== Helpers, перенесённые из старого server.js =====

/** Детальная информация по отправлению Ozon (сырой result для карточки заказа) */
async function fetchOzonOrderDetailRaw(config, postingNumberRaw) {
  const posting_number = ozonPostingNumberFromOrderId(postingNumberRaw);
  if (!posting_number) {
    const err = new Error('Не указан posting_number Ozon');
    err.statusCode = 400;
    throw err;
  }
  const ozonApiOpts = ozonApiOptsFromConfig(config);
  if (!ozonApiOpts) {
    const err = new Error('Ozon API не настроен');
    err.statusCode = 400;
    throw err;
  }
  let data;
  try {
    data = await ozonApiPostWithRetry(
      '/v3/posting/fbs/get',
      {
        posting_number: String(posting_number),
        with: {
          analytics_data: false,
          barcodes: true,
          financial_data: false,
          legal_info: false,
          product_exemplars: false,
          related_postings: true,
          translit: false
        }
      },
      ozonApiOpts,
      { maxAttempts: 5, priority: 'high' }
    );
  } catch (e) {
    const upstream = e?.upstreamStatus ?? e?.statusCode ?? e?.cause?.upstreamStatus;
    const err = new Error(e?.message || `Ozon API error: ${String(e)}`);
    err.statusCode = upstream === 404 ? 404 : e?.statusCode === 429 ? 429 : 502;
    err.cause = e;
    throw err;
  }
  if (!data?.result) {
    const err = new Error(`Заказ ${posting_number} не найден в Ozon`);
    err.statusCode = 404;
    throw err;
  }
  return data.result;
}

async function fetchOzonOrderByPostingNumber(config, postingNumberRaw) {
  const postingNumber = ozonPostingNumberFromOrderId(postingNumberRaw);
  if (!postingNumber) {
    throw new Error('Не указан posting_number Ozon');
  }
  const { client_id, api_key } = config;

  const response = await fetch('https://api-seller.ozon.ru/v3/posting/fbs/get', {
    method: 'POST',
    headers: {
      'Client-Id': String(client_id),
      'Api-Key': String(api_key),
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      posting_number: String(postingNumber),
      with: {
        analytics_data: false,
        financial_data: false,
        transliteration: false,
        barcodes: true
      }
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Ozon API error ${response.status}: ${errorText.substring(0, 200)}`);
  }

  let data;
  try {
    data = await response.json();
  } catch (parseError) {
    throw new Error(`Failed to parse Ozon API response: ${parseError.message}`);
  }

  if (!data.result) {
    throw new Error(`Order ${postingNumber} not found in Ozon API response`);
  }

  const order = data.result;
  const mappedStatus = mapOzonOrderStatus(order.status);
  const createdAt = getOzonPostingDate(order);
  if (!createdAt && order.posting_number) {
    logger.info(`[Ozon] Нет даты у постинга ${order.posting_number} (get), ключи: ${Object.keys(order).join(', ')}`);
  }
  const inProcessAt = parseOzonDate(order.in_process_at ?? order.inProcessAt);
  const shipmentDate = parseOzonDate(order.shipment_date ?? order.shipmentDate);

  return {
    marketplace: 'ozon',
    orderId: order.posting_number,
    offerId: order.products?.[0]?.offer_id || '',
    sku: order.products?.[0]?.sku || '',
    productName: order.products?.[0]?.name || '',
    quantity: order.products?.[0]?.quantity || 0,
    price: order.products?.[0]?.price || 0,
    status: mappedStatus,
    createdAt: createdAt || '',
    inProcessAt: inProcessAt || '',
    shipmentDate: shipmentDate || '',
    customerName: order.customer_name || '',
    customerPhone: order.customer_phone || '',
    deliveryAddress: marketplaceWarehouseBindKey(
      order.delivery_method?.warehouse_id ?? order.delivery_method?.warehouseId,
      order.delivery_method?.warehouse_name ?? order.delivery_method?.warehouseName
    ),
    salesScheme: detectSalesSchemeFromOrderPayload('ozon', order) || 'fbs',
  };
}

/** Извлекает дату появления заказа на маркетплейсе из постинга Ozon.
 *  Приоритет: in_process_at (дата начала обработки / получения заказа), затем created_at, затем shipment_date. */
function getOzonPostingDate(posting) {
  if (!posting || typeof posting !== 'object') return '';
  const candidates = [
    posting.in_process_at,
    posting.inProcessAt,
    posting.created_at,
    posting.createdAt,
    posting.shipment_date,
    posting.shipmentDate
  ];
  for (const v of candidates) {
    const parsed = parseOzonDate(v);
    if (parsed) return parsed;
  }
  return '';
}

/** Парсит дату из ответа Ozon (строка ISO или timestamp), возвращает ISO-строку или пустую строку */
function parseOzonDate(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v;
  try {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  } catch {
    return '';
  }
}

/**
 * Один постинг FBS Ozon → одна или несколько строк заказа (по числу товаров).
 * Раньше брали только products[0] — штрихкод другой позиции не находил заказ на сборке.
 * Строки связаны order_group_id = posting_number; первая строка order_id = posting_number (этикетка API).
 * Доп. строки: "{posting_number}~{index}" чтобы уникальный ключ (marketplace, order_id).
 */
function mapOzonPostingToSyncRows(order) {
  const postingNumber = order?.posting_number != null ? String(order.posting_number).trim() : '';
  if (!postingNumber) return [];

  const rawProducts = Array.isArray(order.products) ? order.products.filter(Boolean) : [];
  const lines = rawProducts.length > 0 ? rawProducts : [null];

  const mappedStatus = mapOzonOrderStatus(order.status);
  const createdAt = getOzonPostingDate(order);
  if (!createdAt && postingNumber) {
    logger.debug(`[Ozon] Нет даты у постинга ${postingNumber}, ключи: ${Object.keys(order).join(', ')}`);
  }
  const inProcessAt = parseOzonDate(order.in_process_at ?? order.inProcessAt);
  const shipmentDate = parseOzonDate(order.shipment_date ?? order.shipmentDate);

  const multi = lines.length > 1;
  const groupId = multi ? postingNumber : null;
  const assemblySticker = ozonAssemblyStickerFromPosting(order);

  return lines.map((p, idx) => {
    const orderId = !multi ? postingNumber : idx === 0 ? postingNumber : `${postingNumber}~${idx}`;
    const offerId = p?.offer_id != null ? String(p.offer_id).trim() : '';
    const skuVal = p?.sku != null && p.sku !== '' ? String(p.sku).trim() : '';
    const qty = parseInt(p?.quantity, 10);
    // v4: price = { amount, currency }; v3: число/строка
    const priceRaw = p?.price?.amount ?? p?.price;
    const priceNum = parseFloat(priceRaw);

    return {
      marketplace: 'ozon',
      orderId,
      orderGroupId: groupId,
      offerId,
      sku: skuVal,
      productName: p?.name != null ? String(p.name) : '',
      quantity: !Number.isNaN(qty) && qty > 0 ? qty : 1,
      price: !Number.isNaN(priceNum) ? priceNum : 0,
      status: mappedStatus,
      createdAt: createdAt || '',
      inProcessAt: inProcessAt || '',
      shipmentDate: shipmentDate || '',
      customerName: order.customer_name || '',
      customerPhone: order.customer_phone || '',
      deliveryAddress: marketplaceWarehouseBindKey(
        order?.delivery_method?.warehouse_id ?? order?.delivery_method?.warehouseId,
        order?.delivery_method?.warehouse_name ?? order?.delivery_method?.warehouseName
      ),
      salesScheme: detectSalesSchemeFromOrderPayload('ozon', order) || 'fbs',
      ...(assemblySticker ? { assemblyStickerNumber: assemblySticker } : {})
    };
  });
}

/**
 * После upsert: сохранить номер с этикетки / order_number Ozon в assembly_sticker_number.
 * upsertFromSyncBatch само поле не обновляет (чтобы не затирать стикер WB).
 */
async function persistOzonAssemblyStickersFromSyncRows(rows, profileId = null) {
  const list = Array.isArray(rows) ? rows : [];
  const seen = new Set();
  for (const o of list) {
    if (!o || String(o.marketplace || '').toLowerCase() !== 'ozon') continue;
    const sn = o.assemblyStickerNumber ?? o.assembly_sticker_number;
    if (sn == null || String(sn).trim() === '') continue;
    const oid = o.orderId ?? o.order_id;
    if (oid == null || String(oid).trim() === '') continue;
    const key = `${profileId ?? ''}|${String(oid)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      await ordersService.setAssemblyStickerNumber('ozon', String(oid), String(sn).trim(), profileId);
    } catch (e) {
      logger.debug(`[Ozon] sticker save ${oid}: ${e?.message || e}`);
    }
  }
}

/**
 * /v4/posting/fbs/list для интервала since..to.
 * v3 deprecated (и у части кабинетов режется 429 по IP); v4 — курсорная пагинация,
 * postings часто на верхнем уровне ответа (не только в result).
 * @throws {Error} при HTTP-ошибке Ozon
 */
async function fetchOzonFbsListForPeriod(config, since, to) {
  const ozonApiOpts = ozonApiOptsFromConfig(config);
  if (!ozonApiOpts) return [];
  const acc = [];
  /** v4: Limit must be in (0, 100]; v3 допускал до 1000. */
  const limit = 100;
  let cursor = '';
  for (let page = 0; page < 500; page++) {
    const body = {
      dir: 'ASC',
      cursor,
      limit,
      filter: {
        since: since.toISOString(),
        to: to.toISOString(),
      },
      with: {
        analytics_data: false,
        financial_data: false,
        barcodes: true,
      },
      translit: false,
    };
    // Через общую очередь Seller API: иначе параллельный push остатков/FBO даёт 429
    // и сик FBS молча возвращает 0 заказов.
    const data = await ozonApiPostWithRetry('/v4/posting/fbs/list', body, ozonApiOpts, {
      maxAttempts: 3,
      priority: 'high',
    });
    const postings = Array.isArray(data?.postings)
      ? data.postings
      : Array.isArray(data?.result?.postings)
        ? data.result.postings
        : [];
    acc.push(...postings);
    const hasNext = data?.has_next === true || data?.result?.has_next === true;
    const nextCursor = data?.cursor ?? data?.result?.cursor ?? '';
    if (!hasNext || !nextCursor || postings.length === 0) break;
    cursor = String(nextCursor);
  }
  return acc;
}

async function fetchOzonFBSOrders(config, daysBack = 90) {
  try {
    const { client_id, api_key } = config;
    if (!client_id || !api_key) return [];

    const ozonApiOpts = ozonApiOptsFromConfig(config);
    const coolLeft = getOzonClientCooldownRemainingMs(ozonApiOpts || { ozonOverride: { client_id } });
    if (coolLeft > 0) {
      logger.warn(
        `[Ozon Orders] пропуск list: Client-Id в cooldown ещё ${Math.ceil(coolLeft / 1000)}с (blackout после 429)`
      );
      return [];
    }

    // Дать Client-Id «остыть» после stock/FBO перед первым list.
    const quietMs = Math.max(
      0,
      parseInt(process.env.OZON_FBS_LIST_QUIET_MS || '8000', 10) || 8000
    );
    if (quietMs > 0) {
      logger.info(`[Ozon Orders] пауза ${quietMs}ms перед list (снижение 429)`);
      await new Promise((r) => setTimeout(r, quietMs));
    }

    const now = new Date();
    const windowStart = new Date(now.getTime() - daysBack * 24 * 60 * 60 * 1000);
    /** Иначе 400 PERIOD_IS_TOO_LONG при одном запросе на 90–365 дн. */
    const CHUNK_DAYS = 30;
    const chunkMs = CHUNK_DAYS * 24 * 60 * 60 * 1000;

    const byPosting = new Map();
    let t = windowStart.getTime();
    const endMs = now.getTime();
    let chunkIdx = 0;
    while (t < endMs) {
      const chunkEndMs = Math.min(t + chunkMs, endMs);
      const since = new Date(t);
      const to = new Date(chunkEndMs);
      chunkIdx += 1;
      try {
        const postings = await fetchOzonFbsListForPeriod(config, since, to);
        logger.info(
          `[Ozon Orders] чанк ${chunkIdx}: ${since.toISOString().slice(0, 10)}..${to.toISOString().slice(0, 10)}, постингов ${postings.length}`
        );
        for (const p of postings) {
          const pn = p?.posting_number;
          if (pn) byPosting.set(String(pn), p);
        }
      } catch (e) {
        const em = e?.message || String(e);
        logger.warn(
          `[Ozon Orders] чанк ${chunkIdx} (${since.toISOString().slice(0, 10)}..${to.toISOString().slice(0, 10)}): ${em}`
        );
        // Не долбить следующие чанки в том же прогоне — только усугубляет ban.
        if (String(e?.code || em).includes('RATE_LIMIT') || /429|ограничил частоту/i.test(em)) {
          noteOzonClientRateLimited(ozonApiOpts || { ozonOverride: { client_id } }, OZON_FBS_BLACKOUT_MS);
          logger.warn(
            `[Ozon Orders] blackout ${Math.round(OZON_FBS_BLACKOUT_MS / 60000)} мин — следующие синки list пропускаем`
          );
          break;
        }
        if (/403|401|Api-key is deactivated|Invalid Api-Key|Unauthorized|deactivated/i.test(em)) {
          throw new Error(
            'Ozon: API-ключ недействителен или деактивирован. Обновите ключ в Интеграции → Ozon.'
          );
        }
      }
      t = chunkEndMs + 1;
    }

    logger.info(`[Ozon Orders] всего уникальных постингов: ${byPosting.size} (дней назад: ${daysBack})`);
    return [...byPosting.values()].flatMap(mapOzonPostingToSyncRows);
  } catch (error) {
    logger.error('[Ozon Orders] Fetch error:', error.message);
    return [];
  }
}

/**
 * Догоняющий опрос posting/fbs/get для постингов, которые уже есть в БД с нефинальным статусом,
 * но не попали в ответ list за период (часто из‑за фильтра дат/лага списка).
 */
async function fetchOzonExtraPostingsFromExisting(existingOrders, alreadySyncedOzonRows, ozonConfig, options = {}) {
  const maxCatchUp = Number(options.maxCatchUp) > 0 ? Number(options.maxCatchUp) : 40;
  const seenBases = new Set();
  for (const o of alreadySyncedOzonRows || []) {
    if (String(o.marketplace || '').toLowerCase() !== 'ozon') continue;
    seenBases.add(ozonPostingNumberFromOrderId(o.orderId));
  }
  const terminal = new Set(['delivered', 'cancelled']);
  const candidates = [];
  const queued = new Set();
  for (const o of existingOrders || []) {
    if (String(o.marketplace || '').toLowerCase() !== 'ozon') continue;
    const st = String(o.status || '').toLowerCase();
    if (!st || terminal.has(st)) continue;
    if (options.onlyStatuses && !options.onlyStatuses.has(st)) continue;
    const base = ozonPostingNumberFromOrderId(o.orderId ?? o.order_id);
    if (!base || seenBases.has(base) || queued.has(base)) continue;
    queued.add(base);
    candidates.push({ base, priority: statusCatchUpPriority(st) });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  const bases = candidates.slice(0, maxCatchUp).map((c) => c.base);
  if (!bases.length) return [];
  const extra = [];
  for (const base of bases) {
    try {
      const raw = await fetchOzonOrderDetailRaw(ozonConfig, base);
      extra.push(...mapOzonPostingToSyncRows(raw));
    } catch (e) {
      const msg = e?.message || String(e);
      logger.debug(`[Ozon catch-up] posting ${base}: ${msg}`);
      // Мёртвый ключ / 403 — не долбить сотни get подряд (минуты «тишины» в UI).
      if (/403|401|Api-key is deactivated|Invalid Api-Key|Unauthorized|deactivated/i.test(msg)) {
        const err = new Error(
          'Ozon: API-ключ недействителен или деактивирован. Обновите ключ в Интеграции → Ozon.'
        );
        err.code = 'OZON_AUTH';
        throw err;
      }
    }
    /* eslint-disable no-await-in-loop */
    await new Promise((r) => setTimeout(r, 40));
    /* eslint-enable no-await-in-loop */
  }
  if (extra.length) {
    logger.info(`[Ozon catch-up] догружено строк из get: ${extra.length} (уникальных постингов: ${bases.length})`);
  }
  return extra;
}

/**
 * Догоняющий опрос GET order для заказов YM с нефинальным статусом в БД (не попали в list).
 */
async function fetchYandexExtraOrdersFromExisting(existingOrders, alreadySyncedYandexRows, ymConfig, options = {}) {
  const maxCatchUp = Number(options.maxCatchUp) > 0 ? Number(options.maxCatchUp) : 40;
  const seenBases = new Set();
  for (const o of alreadySyncedYandexRows || []) {
    if (!isYandexMarketplace(o.marketplace)) continue;
    const base =
      yandexOrderIdForApi(o.orderGroupId ?? o.order_group_id ?? o.orderId ?? o.order_id) || null;
    if (base) seenBases.add(base);
  }
  const terminal = new Set(['delivered', 'cancelled']);
  const candidates = [];
  const queued = new Set();
  for (const o of existingOrders || []) {
    if (!isYandexMarketplace(o.marketplace)) continue;
    const st = String(o.status || '').toLowerCase();
    if (!st || terminal.has(st)) continue;
    if (options.onlyStatuses && !options.onlyStatuses.has(st)) continue;
    const base = yandexOrderIdForApi(o.orderGroupId ?? o.order_group_id ?? o.orderId ?? o.order_id);
    if (!base || seenBases.has(base) || queued.has(base)) continue;
    queued.add(base);
    candidates.push({ base, priority: statusCatchUpPriority(st) });
  }
  candidates.sort((a, b) => a.priority - b.priority);
  const bases = candidates.slice(0, maxCatchUp).map((c) => c.base);
  if (!bases.length) return [];
  const extra = [];
  for (const base of bases) {
    try {
      const raw = await fetchYandexOrderDetailRaw(ymConfig, base);
      extra.push(...mapYandexBusinessOrderToInternal(raw));
    } catch (e) {
      const msg = e?.message || String(e);
      logger.debug(`[YM catch-up] order ${base}: ${msg}`);
      if (/401|403|UNAUTHORIZED|Api-Key token is revoked|Unauthorized/i.test(msg)) {
        const err = new Error(
          'Яндекс: API-ключ отозван или недействителен. Обновите ключ в Интеграции → Яндекс.'
        );
        err.code = 'YM_AUTH';
        throw err;
      }
    }
    /* eslint-disable no-await-in-loop */
    await new Promise((r) => setTimeout(r, 50));
    /* eslint-enable no-await-in-loop */
  }
  if (extra.length) {
    logger.info(`[YM catch-up] догружено строк: ${extra.length} (уникальных заказов: ${bases.length})`);
  }
  return extra;
}

function normalizeWbStatusCode(c) {
  if (c == null) return '';
  return String(c).trim().toUpperCase();
}

function wbCodesIndicateCancel(codes) {
  return codes.some(c => c.includes('CANCEL'));
}

function wbCodesIndicateTransit(codes) {
  const transit = new Set([
    'SORTED',
    // С 12.11.2026 для трансграничных: delivering_by_carrier вместо accepted/sent_to_carrier.
    'DELIVERING_BY_CARRIER',
    'ACCEPTED_BY_CARRIER',
    'SENT_TO_CARRIER',
    'READY_FOR_PICKUP',
    'POSTPONED_DELIVERY',
    'RECEIVED_BY_CARRIER',
    'ARRIVED_AT_PICKUP_POINT',
    'AT_PICKUP_POINT',
    'ON_WAY_TO_PICKUP'
  ]);
  return codes.some(c => transit.has(c));
}

function wbStringInTransit(wb) {
  const transit = new Set([
    'sorted',
    // С 12.11.2026 для трансграничных: delivering_by_carrier вместо accepted/sent_to_carrier
    // (старые значения остаются для заданий, созданных до этой даты).
    'delivering_by_carrier',
    'accepted_by_carrier',
    'sent_to_carrier',
    'ready_for_pickup',
    'postponed_delivery',
    'received_by_carrier',
    'arrived_at_pickup_point',
    'at_pickup_point',
    'on_way_to_pickup'
  ]);
  return transit.has(wb);
}

function wbStringCancelled(wb) {
  return (
    wb === 'canceled' ||
    wb === 'cancelled' ||
    wb === 'canceled_by_client' ||
    wb === 'canceled_by_carrier' ||
    wb === 'declined_by_client' ||
    wb === 'defect' ||
    (wb && wb.includes('cancel'))
  );
}

/**
 * Единый разбор статуса WB FBS из supplierStatus, wbStatus и цепочки statuses[].code.
 * Учитываем оба слоя (продавец + логистика), чтобы не показывать «доставлен», пока wb не SOLD.
 * supplierStatus=complete без признаков логистики → «Собран» (пока поставка не ушла в доставку WB);
 * «В доставке» — когда в ответе есть этапы логистики (перевозчик, сортировка и т.д.), обычно после закрытия поставки.
 */
function resolveWildberriesOrderStatus(supplierStatus, wbStatus, statusCodes) {
  const sup = supplierStatus != null ? String(supplierStatus).trim().toLowerCase() : '';
  const wb = wbStatus != null ? String(wbStatus).trim().toLowerCase() : '';
  const codes = Array.isArray(statusCodes)
    ? statusCodes.map(normalizeWbStatusCode).filter(Boolean)
    : [];

  if (sup === 'cancel' || sup === 'cancel_carrier' || wbStringCancelled(wb) || wbCodesIndicateCancel(codes)) {
    return 'cancelled';
  }
  if (wb === 'sold' || codes.includes('SOLD')) {
    return 'delivered';
  }

  const inTransit = wbStringInTransit(wb) || wbCodesIndicateTransit(codes);

  // complete у продавца = всё собрано, но «В доставке» только после фактического входа в логистику WB
  if (sup === 'complete') {
    return inTransit ? 'in_transit' : 'assembled';
  }

  let stage = 0;
  if (sup === 'new') stage = Math.max(stage, 1);
  if (sup === 'confirm') stage = Math.max(stage, 2);
  if (inTransit) stage = Math.max(stage, 4);

  if (!sup && codes.length) {
    if (codes.some(c => c === 'NEW')) stage = Math.max(stage, 1);
    if (codes.some(c => c === 'CONFIRM' || c === 'CONFIRMED')) stage = Math.max(stage, 2);
    if (codes.some(c => c === 'COMPLETE' || c === 'SUPPLIER_COMPLETE')) {
      return inTransit ? 'in_transit' : 'assembled';
    }
  }

  if (stage >= 4) return 'in_transit';
  // По правилу: WB «На сборке» появляется только после действий в ERM (создали поставку/добавили заказ),
  // поэтому статус из API (confirm/waiting) не переводит заказ в in_assembly.
  if (stage === 2) return 'new';
  if (stage === 1) return 'new';
  // Нет ни new/confirm в ответе — не считаем заказ «на сборке» (иначе раздувается счётчик).
  if (!sup && wb === 'waiting') {
    return 'new';
  }
  return WB_STATUS_UNKNOWN;
}

/**
 * Согласование с вкладкой «Новые» WB (GET /api/v3/orders/new):
 * — id в этом списке → «Новый» в ERM (кроме уже финальных с маркетплейса / доставки).
 * «На сборке» (in_assembly) задаётся только из supplierStatus=confirm в /orders/status,
 * без эвристики «нет в /new значит на сборке» — она раздувала счётчик при любых «new» после резолвера.
 * Если id есть в фиде, но /orders/status уже дал confirm («На сборке») — не откатываем в «Новый».
 */
function applyWbNewOrdersFeedRule(order, newFeedIds) {
  const id = String(order.orderId ?? order.order_id ?? '');
  if (!id) return;
  if (order.status === 'in_procurement') return;

  if (order.status === 'wb_assembly') {
    order.status = 'in_assembly';
  }

  if (!order.status || order.status === 'unknown') {
    order.status = WB_STATUS_PENDING;
  }

  if (newFeedIds.has(id)) {
    if (
      [
        'delivered',
        'cancelled',
        'in_transit',
        'shipped',
        'in_assembly',
        'assembled',
        'in_procurement',
      ].includes(order.status)
    ) {
      return;
    }
    order.status = 'new';
  }
}

function extractWbStatusOrdersList(data) {
  if (!data || typeof data !== 'object') return [];
  const candidates = [data.orders, data.data, data.result?.orders, data.payload?.orders];
  for (const arr of candidates) {
    if (Array.isArray(arr)) return arr;
  }
  if (Array.isArray(data.result)) return data.result;
  return [];
}

/**
 * Получить текущие статусы заказов WB по списку ID (POST /api/v3/orders/status).
 * Нужно для обновления статусов уже загруженных заказов (которые больше не в /new).
 */
function wildberriesAuthErrorMessage(status, errText = '') {
  const t = String(errText || '');
  if (status === 401 || /token is expired|invalid API access token|Unauthorized/i.test(t)) {
    return 'WB: API-токен истёк или недействителен. Обновите ключ в Интеграции → Wildberries.';
  }
  if (status === 403) {
    return 'WB: доступ запрещён (403). Проверьте права токена Marketplace в кабинете WB.';
  }
  return `WB: ошибка API ${status}`;
}

async function fetchWBOrdersStatuses(config, orderIds) {
  if (!orderIds || orderIds.length === 0) return [];
  const { api_key } = config;
  const url = 'https://marketplace-api.wildberries.ru/api/v3/orders/status';
  const BATCH = 100;
  const all = [];
  for (let i = 0; i < orderIds.length; i += BATCH) {
    const batch = orderIds.slice(i, i + BATCH);
    const numericIds = batch.map(id => (typeof id === 'string' ? parseInt(id, 10) : id)).filter(n => !Number.isNaN(n));
    if (numericIds.length === 0) continue;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: String(api_key),
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ orders: numericIds })
      });
      if (!response.ok) {
        const errText = await response.text();
        logger.warn(`[WB Orders] status API error ${response.status}: ${errText.substring(0, 200)}`);
        if (response.status === 401 || response.status === 403) {
          throw new Error(wildberriesAuthErrorMessage(response.status, errText));
        }
        continue;
      }
      const data = await response.json();
      const list = extractWbStatusOrdersList(data);
      if (list.length === 0 && data && typeof data === 'object' && Object.keys(data).length > 0) {
        logger.warn('[WB Orders] status: пустой список заказов, ключи ответа: ' + Object.keys(data).join(', '));
      }
      list.forEach(item => {
        const id = item.id ?? item.orderID ?? item.orderId ?? item.order_id;

        const supplierRaw = item.supplierStatus ?? item.supplier_status ?? item.supplier_status_name ?? null;
        const wbStatus = item.wbStatus ?? item.wb_status ?? null;
        const codesFromApi = Array.isArray(item.statuses) ? item.statuses.map(s => s?.code).filter(Boolean) : [];
        const codes =
          !supplierRaw && !wbStatus && codesFromApi.length === 0 && (item.status || item.state)
            ? [item.status ?? item.state]
            : codesFromApi;
        const mapped = resolveWildberriesOrderStatus(supplierRaw, wbStatus, codes);

        if (id != null) {
          const orderIdStr = String(id);
          all.push({ orderId: orderIdStr, status: mapped });
        }
      });
      if (list.length > 0 && all.length === 0) {
        logger.warn('[WB Orders] status response had items but no id/status parsed. Sample keys: ' + (list[0] ? Object.keys(list[0]).join(', ') : 'empty'));
      }
    } catch (e) {
      logger.warn('[WB Orders] status fetch error:', e.message);
    }
  }
  return all;
}

/**
 * Корзина покупателя WB: у всех сборочных заданий одного заказа совпадает orderUid (см. WB API FBS).
 * Используем как order_group_id, чтобы в UI и отчётах сливались позиции одного заказа.
 */
function wildberriesOrderGroupIdFromRaw(order) {
  const u = order?.orderUid ?? order?.order_uid;
  const s = u != null ? String(u).trim() : '';
  if (s === '') return null;

  // WB orderUid часто выглядит как хэш (или r + hex, или префикс вроде ide + hex) и на практике может
  // давать неверную склейку разных заказов. Такие uid НЕ используем как order_group_id — группируем по order_id.
  const looksLikeHashUid =
    /^[a-f0-9]{24,}$/i.test(s) ||
    /^r[a-f0-9]{24,}$/i.test(s) ||
    /^[a-z]{3}[a-f0-9]{24,}$/i.test(s);
  if (looksLikeHashUid) {
    return null;
  }
  // Длинные только-цифровые uid (snowflake-подобные) тоже давали ложную склейку разных заказов в интерфейсе WB.
  if (/^\d{15,}$/.test(s)) {
    return null;
  }

  return s;
}

/** Поля названия, если WB добавит их в ответ /orders/new */
function pickWBOrderTitleFromRawOrder(order) {
  if (!order || typeof order !== 'object') return '';
  const candidates = [
    order.name,
    order.productName,
    order.product_name,
    order.title,
    order.offerName,
    order.subjectName,
    order.nmName
  ];
  for (const v of candidates) {
    if (v != null && String(v).trim()) return String(v).trim();
  }
  return '';
}

/**
 * Названия карточек по nmID через Content API (в ответе /orders/new названия нет, только nmId/article).
 */
async function fetchWBContentTitlesByNmIds(apiKey, nmIdStrings) {
  const map = new Map();
  const nums = [...new Set(
    (nmIdStrings || [])
      .map(s => Number(s))
      .filter(n => !Number.isNaN(n) && n > 0)
  )];
  if (nums.length === 0 || !apiKey) return map;

  const agent = getFetchProxyAgent();
  const url = 'https://content-api.wildberries.ru/content/v2/get/cards/list';
  const BATCH = 100;

  for (let i = 0; i < nums.length; i += BATCH) {
    const part = nums.slice(i, i + BATCH);
    const bodies = [
      {
        settings: {
          cursor: { limit: part.length },
          filter: { withPhoto: -1 }
        },
        nmIDs: part
      },
      {
        settings: {
          cursor: { limit: part.length },
          filter: { withPhoto: -1, nmIDs: part }
        }
      }
    ];
    try {
      let data = null;
      let lastErr = '';
      for (const body of bodies) {
        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: String(apiKey),
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify(body),
          ...(agent && { agent })
        });
        if (!resp.ok) {
          lastErr = await resp.text();
          continue;
        }
        data = await resp.json();
        break;
      }
      if (!data) {
        logger.warn(`[WB Content] cards/list failed: ${lastErr.substring(0, 200)}`);
        continue;
      }
      const cards = Array.isArray(data?.cards) ? data.cards : [];
      for (const c of cards) {
        const nm = c.nmID ?? c.nmId;
        const title = c.title ?? c.imtName ?? c.object ?? '';
        const combined = title
          ? String(title).trim()
          : [c.brand, c.subject].filter(Boolean).join(' ').trim();
        if (nm != null && combined) map.set(String(nm), combined);
      }
    } catch (e) {
      logger.warn(`[WB Content] titles batch: ${e.message}`);
    }
  }
  return map;
}

async function fetchWildberriesFBSOrders(config, { skipTitles = false } = {}) {
  try {
    const { api_key } = config;

    const url = 'https://marketplace-api.wildberries.ru/api/v3/orders/new';
    const agent = getFetchProxyAgent();
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: String(api_key),
        Accept: 'application/json'
      },
      ...(agent && { agent })
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('[WB Orders] API error:', response.status, errorText);
      if (response.status === 401 || response.status === 403) {
        throw new Error(wildberriesAuthErrorMessage(response.status, errorText));
      }
      return [];
    }

    const data = await response.json();
    const orders = Array.isArray(data.orders) ? data.orders : [];

    if (orders.length === 0) {
      return [];
    }

    let titlesByNm = new Map();
    if (!skipTitles) {
      const nmIdsForTitles = orders.map(o => (o.nmId != null ? String(o.nmId) : '')).filter(Boolean);
      titlesByNm = await fetchWBContentTitlesByNmIds(api_key, nmIdsForTitles);
    }

    return orders.map(order => {
      const mappedStatus = 'new';
      const nmId = order.nmId != null ? String(order.nmId) : '';
      const sellerSku = order.skus?.[0] || '';
      const sellerArticle = order.article != null ? String(order.article).trim() : '';
      const titleFromApi = pickWBOrderTitleFromRawOrder(order);
      const titleFromContent = nmId ? titlesByNm.get(nmId) : '';
      const productName =
        titleFromContent ||
        titleFromApi ||
        sellerArticle ||
        sellerSku ||
        (nmId ? nmId : '');
      // В ERM группируем WB строго по сборочному заданию: order.id.
      // Это гарантированно уникально для разных заданий и корректно объединяет несколько товаров в одном задании.
      const wbOrderIdStr = (order.id?.toString && order.id?.toString()) || order.id || order.orderUid || '';
      const wbOrderGroupId = wbOrderIdStr ? String(wbOrderIdStr).trim() : null;

      return {
        marketplace: 'wildberries',
        orderId: wbOrderIdStr,
        orderGroupId: wbOrderGroupId,
        // Для сопоставления с вашим каталогом используем:
        // - offerId: vendorCode/артикул продавца (order.article), т.к. обычно он заведён в product_skus
        // - sku (marketplace_sku): nmId (число), если заведено сопоставление по nmId
        offerId: sellerArticle || sellerSku || nmId,
        sku: nmId || '',
        productName,
        quantity: 1,
        price: wbOrderPriceToRub(order),
        status: mappedStatus,
        createdAt: order.createdAt || '',
        inProcessAt: order.createdAt || '',
        shipmentDate: wbExtractShipmentDate(order),
        customerName: '',
        customerPhone: '',
        deliveryAddress: marketplaceWarehouseBindKey(
          order.warehouseId ?? order.warehouse_id,
          Array.isArray(order.offices) ? (order.offices[0] || '') : (order.offices || '')
        ),
        salesScheme: detectSalesSchemeFromOrderPayload('wb', order) || 'fbs',
      };
    });
  } catch (error) {
    console.error('[WB Orders] Fetch error:', error.message);
    return [];
  }
}

/**
 * Получить ВСЕ assembly orders WB за период.
 * /api/v3/orders возвращает информацию без текущего статуса, поэтому статус догружаем отдельно через /api/v3/orders/status.
 * Поддерживает диапазон максимум 30 дней за запрос (chunked by 30d).
 */
async function fetchWildberriesFBSOrdersByPeriod(config, daysBack = 90) {
  const { api_key } = config;
  const urlBase = 'https://marketplace-api.wildberries.ru/api/v3/orders';
  const toDate = new Date();
  const startDate = new Date(toDate.getTime() - daysBack * 24 * 60 * 60 * 1000);

  const chunkDays = 30;
  const allRaw = [];
  const headers = {
    Authorization: String(api_key),
    Accept: 'application/json'
  };
  const limit = 1000;

  for (
    let chunkStart = new Date(startDate);
    chunkStart <= toDate;
    chunkStart = new Date(chunkStart.getTime() + chunkDays * 24 * 60 * 60 * 1000)
  ) {
    const chunkEnd = new Date(chunkStart);
    chunkEnd.setDate(chunkEnd.getDate() + (chunkDays - 1));
    if (chunkEnd > toDate) chunkEnd.setTime(toDate.getTime());

    const dateFrom = Math.floor(chunkStart.getTime() / 1000);
    const dateTo = Math.floor(chunkEnd.getTime() / 1000);

    let next = 0;
    let safety = 0;
    let lastNext = null;

    while (true) {
      safety++;
      if (safety > 80) break; // защита от потенциальных циклов из-за багов пагинации
      if (lastNext !== null && String(next) === String(lastNext)) break;
      lastNext = next;

      const url = `${urlBase}?limit=${limit}&next=${next}&dateFrom=${dateFrom}&dateTo=${dateTo}`;
      const response = await fetch(url, { method: 'GET', headers });
      if (!response.ok) {
        const errorText = await response.text();
        logger.warn(`[WB Orders] /api/v3/orders error ${response.status}: ${errorText.substring(0, 200)}`);
        if (response.status === 401 || response.status === 403) {
          throw new Error(wildberriesAuthErrorMessage(response.status, errorText));
        }
        break;
      }

      const data = await response.json();
      const orders = Array.isArray(data?.orders) ? data.orders : [];
      if (orders.length === 0) break;

      allRaw.push(...orders);

      if (data?.next == null) break;
      next = data.next;
    }
  }

  const mapped = allRaw.map(order => {
    const nmId = order.nmId != null ? String(order.nmId) : '';
    const sellerSku = order.skus?.[0] || '';
    const sellerArticle = order.article != null ? String(order.article).trim() : '';
    const wbOrderIdStr = (order.id?.toString && order.id?.toString()) || order.id || order.orderUid || '';
    const wbOrderGroupId = wbOrderIdStr ? String(wbOrderIdStr).trim() : null;

    return {
      marketplace: 'wildberries',
      orderId: wbOrderIdStr,
      orderGroupId: wbOrderGroupId,
      // сопоставление с product_skus: offer_id обычно хранит артикул продавца
      offerId: sellerArticle || sellerSku || nmId,
      sku: nmId || '',
      productName: sellerArticle || sellerSku || (nmId ? `Артикул ${nmId}` : ''),
      quantity: 1,
      price: wbOrderPriceToRub(order),
      // До ответа /orders/status — не «Новый»: иначе годовая выгрузка даёт сотни ложных «Новых».
      status: WB_STATUS_PENDING,
      createdAt: order.createdAt || order.sellerDate || '',
      inProcessAt: order.createdAt || order.sellerDate || '',
      shipmentDate: wbExtractShipmentDate(order),
      customerName: '',
      customerPhone: '',
      deliveryAddress: marketplaceWarehouseBindKey(
        order.warehouseId ?? order.warehouse_id,
        Array.isArray(order.offices) ? (order.offices[0] || '') : (order.offices || '')
      ),
      salesScheme: detectSalesSchemeFromOrderPayload('wb', order) || 'fbs',
    };
  });

  return mapped;
}

/**
 * Получить один заказ WB по id.
 * Используем только GET /api/v3/orders/new (без параметров) — тот же endpoint, что и в sync.
 * GET /api/v3/orders с limit/next возвращает 400 Incorrect parameter, поэтому не вызываем его.
 * Детали по WB доступны только для заказов в статусе «новый».
 */

/** Базовый числовой id заказа YM для API (без суффикса :offerId у позиции в группе) */
function yandexOrderIdForApi(orderIdRaw) {
  const s = decodeURIComponent(String(orderIdRaw || '').trim());
  const i = s.indexOf(':');
  return i >= 0 ? s.slice(0, i) : s;
}

/** Получить заказ из локального хранилища (БД или файл) по маркетплейсу и orderId */
async function getLocalOrderByMarketplaceAndOrderId(marketplace, orderId, profileId = null) {
  const norm = String(marketplace || '').toLowerCase();
  const id = String(orderId || '').trim();
  if (!id) return null;
  if (repositoryFactory.isUsingPostgreSQL()) {
    const repo = repositoryFactory.getOrdersRepository();
    const mp = norm === 'wb' ? 'wildberries' : marketplace;
    let row = await repo.findByMarketplaceAndOrderId(mp, id, profileId);
    if (!row && (norm === 'yandex' || norm === 'ym')) {
      const base = yandexOrderIdForApi(id);
      if (base && base !== id) {
        row = await repo.findByMarketplaceAndOrderId('yandex', base, profileId);
      }
    }
    return row;
  }
  const data = await readData('orders');
  const orders = (data && data.orders) || [];
  const matchMp = (o) => {
    const m = String(o.marketplace || '').toLowerCase();
    if (norm === 'wildberries' || norm === 'wb') return m === 'wildberries' || m === 'wb';
    if (norm === 'yandex' || norm === 'ym') return m === 'yandex' || m === 'ym';
    return m === norm;
  };
  const byId = (oid) =>
    orders.find((o) => matchMp(o) && String(o.orderId || o.order_id || '') === oid) || null;
  if (norm === 'wildberries' || norm === 'wb') return byId(id);
  if (norm === 'yandex' || norm === 'ym') {
    return byId(id) || byId(yandexOrderIdForApi(id));
  }
  if (norm === 'ozon') {
    const tilde = id.indexOf('~');
    if (tilde > 0) {
      const base = id.slice(0, tilde);
      const byBase = byId(base);
      if (byBase) return byBase;
    }
    return (
      orders.find(
        (o) =>
          matchMp(o) &&
          (String(o.orderGroupId ?? o.order_group_id ?? '') === id ||
            String(o.orderId ?? o.order_id ?? '').startsWith(`${id}~`))
      ) || byId(id)
    );
  }
  return byId(id);
}

/** Карточка заказа Ozon из локальной строки (если posting/fbs/get вернул 404) */
function buildOzonDetailFromLocalOrder(order, postingNumberHint) {
  const pn =
    postingNumberHint ||
    ozonPostingNumberFromOrderId(order.orderId ?? order.order_id ?? '') ||
    String(order.orderId ?? order.order_id ?? '');
  return {
    posting_number: pn,
    status: order.status,
    substatus: null,
    products: [],
    in_process_at: order.inProcessAt ?? order.in_process_at ?? null,
    shipment_date: order.shipmentDate ?? order.shipment_date ?? null,
    customer_name: order.customerName ?? order.customer_name ?? null,
    customer_phone: order.customerPhone ?? order.customer_phone ?? null,
    delivery_method: (order.deliveryAddress || order.delivery_address)
      ? { warehouse_name: order.deliveryAddress ?? order.delivery_address }
      : null,
    _fromLocal: true
  };
}

/** Собрать объект в формате WB detail из локального заказа (для карточки при 404 от API) */
/** Карточка заказа YM из локальных строк (все позиции order_group_id). */
async function buildYandexDetailFromLocalOrder(order, profileId = null) {
  const oid = order.orderId ?? order.order_id ?? '';
  const baseId = yandexOrderIdForApi(oid);
  const gid = order.orderGroupId ?? order.order_group_id ?? baseId;
  let itemRows = [order];
  if (repositoryFactory.isUsingPostgreSQL() && gid) {
    try {
      const repo = repositoryFactory.getOrdersRepository();
      const group = await repo.findByOrderGroupId(String(gid), profileId);
      if (group?.length) itemRows = group;
    } catch {
      /* одна строка */
    }
  }
  return {
    id: gid ? Number(gid) || gid : null,
    orderId: gid || baseId,
    status: order.status,
    substatus: null,
    creationDate: order.createdAt ?? order.created_at ?? null,
    updatedAt: order.inProcessAt ?? order.in_process_at ?? null,
    items: itemRows.map((r) => ({
      offerId: r.offerId ?? r.offer_id ?? '',
      offerName: r.productName ?? r.product_name ?? '—',
      count: r.quantity != null ? Number(r.quantity) : 1,
      price: r.price != null ? Number(r.price) : 0
    })),
    delivery: (order.deliveryAddress || order.delivery_address)
      ? { _localAddress: order.deliveryAddress ?? order.delivery_address }
      : null,
    buyer: null,
    currency: 'RUB',
    fake: false,
    _fromLocal: true
  };
}

function buildWBDetailFromLocalOrder(order, orderId) {
  const id = orderId || order.orderId || order.order_id;
  const skus = [];
  if (order.marketplaceSku != null) skus.push(String(order.marketplaceSku));
  if (order.offerId != null && !skus.includes(String(order.offerId))) skus.push(String(order.offerId));
  if (order.sku != null && !skus.includes(String(order.sku))) skus.push(String(order.sku));
  const productName = order.productName ?? order.product_name ?? null;
  const quantity = order.quantity != null ? Number(order.quantity) : null;
  const msku = order.marketplaceSku ?? order.marketplace_sku ?? order.sku ?? null;
  return {
    id,
    orderUid: id,
    article: order.offerId ?? order.productName ?? order.product_name ?? '—',
    /** nmId из БД — для сопоставления с localLines и отображения, как в ответе WB API */
    nmId: msku != null && String(msku).trim() !== '' ? msku : null,
    productName,
    quantity: Number.isNaN(quantity) ? null : quantity,
    createdAt: order.createdAt ?? order.created_at ?? null,
    price: order.price ?? 0,
    priceRub: order.price != null ? Number(order.price) : 0,
    convertedPrice: order.convertedPrice ?? order.converted_price ?? null,
    deliveryType: order.deliveryType ?? order.delivery_type ?? null,
    supplyId: order.supplyId ?? order.supply_id ?? null,
    address: { fullAddress: order.deliveryAddress ?? order.delivery_address ?? null },
    offices: order.offices ? (Array.isArray(order.offices) ? order.offices : [order.offices]) : [],
    comment: order.comment ?? null,
    skus: skus.length ? skus : null
  };
}

async function fetchWBOrderById(config, orderId) {
  const { api_key } = config;
  const url = 'https://marketplace-api.wildberries.ru/api/v3/orders/new';
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: String(api_key),
      Accept: 'application/json'
    }
  });
  if (!response.ok) {
    const errorText = await response.text();
    const err = new Error(`WB API error ${response.status}: ${errorText.substring(0, 200)}`);
    err.statusCode = response.status === 401 ? 401 : 502;
    throw err;
  }
  const data = await response.json();
  const orders = Array.isArray(data?.orders) ? data.orders : [];
  const found = orders.find(
    o => String(o.id) === String(orderId) || String(o.orderUid) === String(orderId)
  );
  if (found) return found;
  const err = new Error(
    `Заказ ${orderId} не найден в Wildberries. Детали доступны только для заказов в статусе «новый».`
  );
  err.statusCode = 404;
  throw err;
}

/** Нормализует ID кампании из объекта (id или campaignId) */
function getCampaignId(c) {
  const id = c.id ?? c.campaignId;
  return id != null ? Number(id) : NaN;
}

function getYandexCampaignBusinessId(c) {
  const bid = c?.businessId ?? c?.business?.id;
  if (bid == null || bid === '') return null;
  const n = Number(bid);
  return Number.isNaN(n) ? null : n;
}

/** Тип размещения YM: FBS / FBY / DBS / EXPRESS … */
function getYandexCampaignPlacementType(c) {
  return String(c?.type ?? c?.placementType ?? c?.campaignType ?? '')
    .trim()
    .toUpperCase();
}

/** FBY/FBO Маркета — склад МП, в FBS-сборку не импортируем. */
function isYandexFbyLikeCampaign(c) {
  const t = getYandexCampaignPlacementType(c);
  if (!t) return false;
  return t === 'FBY' || t === 'FBO' || t.includes('FBY') || t.includes('FBO');
}

/**
 * Уже попавшие FBY-заказы: уводим из new/in_assembly в in_transit
 * (исполняет склад Маркета, FBS-сборка не нужна).
 */
async function removeYandexFbyOrdersFromFbsPipeline(fbyCampaignIds, profileId = null) {
  const ids = [...new Set((fbyCampaignIds || []).map((n) => String(n).trim()).filter(Boolean))];
  if (ids.length === 0) return 0;
  if (!repositoryFactory.isUsingPostgreSQL()) return 0;
  const { query } = await import('../config/database.js');
  const params = [ids];
  let sql = `
    UPDATE orders
    SET status = 'in_transit',
        updated_at = NOW()
    WHERE LOWER(TRIM(marketplace::text)) IN ('ym', 'yandex', 'yandexmarket')
      AND status IN ('new', 'in_assembly', 'wb_assembly', 'in_procurement', 'unknown')
      AND (
        TRIM(delivery_address) = ANY($1::text[])
        OR TRIM(SPLIT_PART(delivery_address, ' ', 1)) = ANY($1::text[])
        OR TRIM(SPLIT_PART(delivery_address, '—', 1)) = ANY($1::text[])
        OR TRIM(SPLIT_PART(delivery_address, '-', 1)) = ANY($1::text[])
      )`;
  if (profileId != null && String(profileId).trim() !== '') {
    params.push(Number(profileId));
    sql += ` AND profile_id = $2`;
  }
  const r = await query(sql, params);
  return Number(r?.rowCount) || 0;
}

/** Нормализация Api-Key Яндекс.Маркета (пробелы, BOM, переносы) — как в integrations.service */
function normalizeYandexApiKey(apiKey) {
  if (apiKey == null) return '';
  return String(apiKey).replace(/\s+/g, ' ').replace(/\uFEFF/g, '').trim();
}

/**
 * Один заказ: GET v2/campaigns/{campaignId}/orders/{orderId}
 * @see https://yandex.ru/dev/market/partner-api/doc/ru/reference/orders/getOrder
 */
async function fetchYandexOrderDetailRaw(config, orderIdRaw) {
  const api_key = normalizeYandexApiKey(config?.api_key ?? config?.apiKey);
  if (!api_key) {
    const err = new Error('Яндекс.Маркет API не настроен');
    err.statusCode = 400;
    throw err;
  }
  const baseId = yandexOrderIdForApi(orderIdRaw);
  if (!baseId || !/^\d+$/.test(String(baseId))) {
    const err = new Error('Некорректный номер заказа Яндекс.Маркет');
    err.statusCode = 400;
    throw err;
  }

  const agent = getYandexHttpsAgent();
  // getOrder по id: пробуем все кампании ключа (узкий campaign_id из настроек иначе даёт ложный 404).
  const { campaignIds } = await getYandexBusinessAndCampaigns(config, { skipCampaignNarrowing: true });
  const fromConfig = config?.campaign_id ?? config?.campaignId;
  const idsToTry = [];
  if (fromConfig != null && String(fromConfig).trim() !== '') {
    const n = Number(fromConfig);
    if (!Number.isNaN(n) && n >= 1) idsToTry.push(n);
  }
  for (const c of campaignIds || []) {
    const n = Number(c);
    if (!Number.isNaN(n) && n >= 1) idsToTry.push(n);
  }
  const seen = new Set();
  const orderedCampaigns = [];
  for (const n of idsToTry) {
    if (seen.has(n)) continue;
    seen.add(n);
    orderedCampaigns.push(n);
  }
  if (orderedCampaigns.length === 0) {
    const err = new Error('Не удалось определить campaignId для Яндекс.Маркет. Укажите campaign_id в интеграции.');
    err.statusCode = 400;
    throw err;
  }

  let lastStatus = 404;
  for (const campaignId of orderedCampaigns) {
    const url = `https://api.partner.market.yandex.ru/v2/campaigns/${campaignId}/orders/${baseId}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Api-Key': api_key,
        'Content-Type': 'application/json'
      },
      ...(agent && { agent })
    });
    if (response.ok) {
      const data = await response.json();
      const order = data?.order ?? data?.result?.order ?? data;
      if (order && typeof order === 'object') {
        return order;
      }
      const err = new Error(`Пустой ответ по заказу ${baseId} в Яндекс.Маркет`);
      err.statusCode = 502;
      throw err;
    }
    lastStatus = response.status;
    if (response.status === 404) {
      continue;
    }
    const errorText = await response.text();
    const err = new Error(`YM getOrder ${response.status}: ${errorText.substring(0, 240)}`);
    err.statusCode = response.status === 401 || response.status === 403 ? response.status : 502;
    throw err;
  }
  const err = new Error(`Заказ ${baseId} не найден в Яндекс.Маркете (проверьте campaign_id и доступ к магазину)`);
  err.statusCode = lastStatus === 404 ? 404 : 502;
  throw err;
}

/** Кэш GET v2/campaigns — при догоне заказов YM иначе сотни одинаковых запросов подряд. */
const YANDEX_CAMPAIGNS_CACHE_MS = 5 * 60 * 1000;
const yandexCampaignsCache = new Map();

/**
 * Получить businessId и списки campaignIds для API v1.
 * Используется config.business_id или запрос GET v2/campaigns.
 * При сбое/пустом ответе v2/campaigns подставляются business_id и campaign_id из конфига.
 * @returns {{
 *   businessId: number | null,
 *   campaignIds: number[],
 *   orderGroups: Array<{ businessId: number, campaignIds: number[] }>
 * }}
 */
async function getYandexBusinessAndCampaigns(config, options = {}) {
  const api_key = normalizeYandexApiKey(config?.api_key ?? config?.apiKey);
  const campaign_id = config?.campaign_id ?? config?.campaignId;
  const configBusinessId = config?.business_id ?? config?.businessId;
  const skipCampaignNarrowing = options.skipCampaignNarrowing === true;
  const excludeFbyCampaigns = options.excludeFbyCampaigns === true;
  const cacheKey = `${api_key}|${String(campaign_id ?? '')}|${String(configBusinessId ?? '')}|narrow=${skipCampaignNarrowing ? 0 : 1}|nofby=${excludeFbyCampaigns ? 1 : 0}`;
  const hit = yandexCampaignsCache.get(cacheKey);
  if (hit && Date.now() - hit.at < YANDEX_CAMPAIGNS_CACHE_MS) {
    return hit.value;
  }
  const value = await resolveYandexBusinessAndCampaigns(config, {
    skipCampaignNarrowing,
    excludeFbyCampaigns
  });
  yandexCampaignsCache.set(cacheKey, { at: Date.now(), value });
  return value;
}

async function resolveYandexBusinessAndCampaigns(config, options = {}) {
  const rawKey = config?.api_key ?? config?.apiKey;
  const api_key = normalizeYandexApiKey(rawKey);
  const campaign_id = config?.campaign_id ?? config?.campaignId;
  const configBusinessId = config?.business_id ?? config?.businessId;
  const out = { businessId: null, campaignIds: [], orderGroups: [], fbyCampaignIds: [] };

  const agent = getYandexHttpsAgent();
  logger.info('[YM Orders] Запрос GET v2/campaigns...');
  const response = await fetch('https://api.partner.market.yandex.ru/v2/campaigns', {
    method: 'GET',
    headers: {
      'Api-Key': api_key,
      'Content-Type': 'application/json'
    },
    ...(agent && { agent })
  });
  logger.info(`[YM Orders] GET v2/campaigns ответ: status=${response.status}`);
  if (!response.ok) {
    const errText = await response.text();
    logger.error('[YM Orders] GET v2/campaigns failed:', response.status, errText.substring(0, 300));
    if (configBusinessId != null && String(configBusinessId).trim() !== '' && campaign_id != null && String(campaign_id).trim() !== '') {
      const bid = Number(configBusinessId);
      const cid = Number(campaign_id);
      out.businessId = bid;
      out.campaignIds = [cid];
      out.orderGroups = [{ businessId: bid, campaignIds: [cid] }];
      logger.info('[YM Orders] Используем business_id и campaign_id из настроек интеграции.');
    }
    return out;
  }
  const data = await response.json();
  const campaigns = data.campaigns ?? data.result?.campaigns ?? [];
  if (campaigns.length === 0) {
    logger.info('[YM Orders] GET v2/campaigns: список кампаний пуст. Проверьте api_key и доступ в ЛК Яндекс.Маркет.');
    if (configBusinessId != null && String(configBusinessId).trim() !== '' && campaign_id != null && String(campaign_id).trim() !== '') {
      const bid = Number(configBusinessId);
      const cid = Number(campaign_id);
      out.businessId = bid;
      out.campaignIds = [cid];
      out.orderGroups = [{ businessId: bid, campaignIds: [cid] }];
      logger.info('[YM Orders] Используем business_id и campaign_id из настроек интеграции.');
    }
    return out;
  }

  let campaign = campaign_id
    ? campaigns.find(c => getCampaignId(c) === Number(campaign_id))
    : null;
  if (!campaign) {
    const availableIds = campaigns.map(getCampaignId).filter(id => !Number.isNaN(id));
    if (campaign_id) {
      logger.warn(
        `[YM Orders] campaign_id ${campaign_id} нет в ответе v2/campaigns. Доступные: ${JSON.stringify(availableIds)}. Берём первую кампанию для определения business.`
      );
    }
    campaign = campaigns[0];
  }
  if (!campaign) {
    return out;
  }

  let rawBusinessId = configBusinessId != null && String(configBusinessId).trim() !== ''
    ? configBusinessId
    : (campaign.businessId ?? campaign.business?.id ?? data.businessId ?? data.business?.id);

  if (rawBusinessId == null || rawBusinessId === '') {
    const cid = getCampaignId(campaign);
    if (!Number.isNaN(cid) && api_key) {
      try {
        const singleRes = await fetch(`https://api.partner.market.yandex.ru/v2/campaigns/${cid}`, {
          method: 'GET',
          headers: { 'Api-Key': api_key, 'Content-Type': 'application/json' },
          ...(agent && { agent })
        });
        if (singleRes.ok) {
          const singleData = await singleRes.json();
          const camp = singleData.campaign ?? singleData.result ?? singleData;
          rawBusinessId = camp.businessId ?? camp.business?.id ?? singleData.businessId ?? singleData.business?.id;
        }
      } catch (e) {
        // ignore
      }
    }
  }

  const businessId = rawBusinessId != null ? Number(rawBusinessId) : null;
  if (businessId == null || Number.isNaN(businessId) || businessId < 1) {
    logger.info('[YM Orders] businessId не найден. Укажите Business ID в настройках интеграции Яндекс (Интеграции → Яндекс.Маркет → поле «Business ID»). Узнать: Настройки → API и модули в ЛК продавца Маркета.');
    return out;
  }

  out.businessId = businessId;

  const excludeFbyCampaigns = options.excludeFbyCampaigns === true;
  const fbyCampaignIds = [];
  for (const c of campaigns) {
    if (!isYandexFbyLikeCampaign(c)) continue;
    const cid = getCampaignId(c);
    if (!Number.isNaN(cid) && cid >= 1) fbyCampaignIds.push(cid);
  }
  out.fbyCampaignIds = [...new Set(fbyCampaignIds)];
  if (excludeFbyCampaigns && out.fbyCampaignIds.length > 0) {
    logger.info(
      `[YM Orders] FBY/FBO кампании не импортируем в FBS: ${out.fbyCampaignIds.join(', ')}`
    );
  }

  // У одного Api-Key может быть несколько businessId (разные договоры/кабинеты). Заказы запрашиваются
  // POST .../v1/businesses/{businessId}/orders — кампании с «чужим» businessId нельзя отбрасывать.
  const bucketByBusiness = new Map();
  const addCamp = (bid, cid) => {
    if (bid == null || Number.isNaN(Number(bid)) || Number(bid) < 1) return;
    if (cid == null || Number.isNaN(Number(cid)) || Number(cid) < 1) return;
    const b = Number(bid);
    const c = Number(cid);
    if (!bucketByBusiness.has(b)) bucketByBusiness.set(b, new Set());
    bucketByBusiness.get(b).add(c);
  };

  for (const c of campaigns) {
    if (excludeFbyCampaigns && isYandexFbyLikeCampaign(c)) continue;
    const cid = getCampaignId(c);
    const cb = getYandexCampaignBusinessId(c);
    const bidForRow = cb != null && !Number.isNaN(cb) && cb >= 1 ? cb : businessId;
    addCamp(bidForRow, cid);
  }
  if (campaign_id != null && String(campaign_id).trim() !== '') {
    const cfg = Number(campaign_id);
    const cfgCamp = campaigns.find((c) => getCampaignId(c) === cfg);
    if (excludeFbyCampaigns && cfgCamp && isYandexFbyLikeCampaign(cfgCamp)) {
      logger.warn(
        `[YM Orders] campaign_id=${cfg} в интеграции — FBY/FBO; в FBS-синк не берём. Укажите FBS-кампанию.`
      );
    } else if (!Number.isNaN(cfg) && cfg >= 1) {
      addCamp(businessId, cfg);
    }
  }

  if (bucketByBusiness.size === 0) {
    for (const c of campaigns) {
      const cid = getCampaignId(c);
      addCamp(businessId, cid);
    }
  }

  out.orderGroups = [...bucketByBusiness.entries()].map(([bid, set]) => ({
    businessId: bid,
    campaignIds: [...set]
  }));

  const flat = new Set();
  for (const g of out.orderGroups) for (const id of g.campaignIds) flat.add(id);
  out.campaignIds = [...flat];

  // В интеграции задана конкретная кампания — не тянем заказы с остальных кампаний,
  // которые Яндекс отдаёт по тому же Api-Key (часто у одного ключа видны несколько магазинов).
  const wantCid =
    options.skipCampaignNarrowing !== true &&
    campaign_id != null &&
    String(campaign_id).trim() !== ''
      ? Number(campaign_id)
      : null;
  if (wantCid != null && !Number.isNaN(wantCid) && wantCid >= 1) {
    const narrowed = [];
    for (const g of out.orderGroups) {
      if (g.campaignIds.some((c) => Number(c) === wantCid)) {
        narrowed.push({ businessId: g.businessId, campaignIds: [wantCid] });
        break;
      }
    }
    if (narrowed.length > 0) {
      out.orderGroups = narrowed;
    } else {
      const bid =
        configBusinessId != null && String(configBusinessId).trim() !== ''
          ? Number(configBusinessId)
          : out.businessId;
      if (bid != null && !Number.isNaN(bid) && bid >= 1) {
        out.orderGroups = [{ businessId: bid, campaignIds: [wantCid] }];
        logger.info(
          `[YM Orders] Кампания ${wantCid} не найдена в ответе v2/campaigns; берём business_id из настроек: ${bid}`
        );
      }
    }
    const flat2 = new Set();
    for (const g of out.orderGroups) for (const id of g.campaignIds) flat2.add(id);
    out.campaignIds = [...flat2];
    if (out.orderGroups[0]) out.businessId = out.orderGroups[0].businessId;
    logger.info(
      `[YM Orders] Ограничение по интеграции: только campaign_id=${wantCid} (остальные кампании с этим ключом не импортируются).`
    );
  }

  logger.info(
    `[YM Orders] Групп заказов YM: ${out.orderGroups.length} — ${out.orderGroups.map(g => `business ${g.businessId}: ${g.campaignIds.length} камп.`).join('; ')}`
  );

  return out;
}

/** Даты в фильтре POST .../orders — по календарным суткам Europe/Moscow (как в ЛК), иначе возможны «дыры» и пропуски заказов. */
function formatYandexOrderFilterDate(d) {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
}

/** YYYY-MM-DD ± n календарных дней (григориан). */
function yandexYmdAddDays(ymd, n) {
  const [y, m, day] = String(ymd).split('-').map(Number);
  const u = Date.UTC(y, m - 1, day);
  const u2 = u + Number(n) * 86400000;
  const x = new Date(u2);
  return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}-${String(x.getUTCDate()).padStart(2, '0')}`;
}

function yandexYmdCompare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Сырые объекты заказов YM для одного businessId (POST v1/businesses/{id}/orders).
 * Чанки только по календарю YYYY-MM-DD (без смешивания setDate и +30 суток в мс — иначе между окнами возможны пропуски дат).
 */
async function fetchYandexOrdersRawForBusinessGroup(
  api_key,
  businessId,
  campaignIds,
  logLabel = '',
  { dateField = 'creation', daysBack = 365 } = {}
) {
  const toDate = new Date();
  const DAYS_BACK = Math.max(1, Number(daysBack) || 365);
  const chunkDays = dateField === 'update' ? Math.min(DAYS_BACK, 30) : 30;
  const endYmd = formatYandexOrderFilterDate(toDate);
  const startYmd = yandexYmdAddDays(endYmd, -DAYS_BACK);
  const dateFromKey = dateField === 'update' ? 'updateDateFrom' : 'creationDateFrom';
  const dateToKey = dateField === 'update' ? 'updateDateTo' : 'creationDateTo';

  const CAMPAIGN_BATCH = 50;
  const campaignBatches = [];
  for (let i = 0; i < campaignIds.length; i += CAMPAIGN_BATCH) {
    campaignBatches.push(campaignIds.slice(i, i + CAMPAIGN_BATCH));
  }

  logger.info(
    `[YM Orders] ${logLabel}businessId=${businessId} кампаний=${campaignIds.length} (батчи по ${CAMPAIGN_BATCH}), ~${DAYS_BACK} д. по ${dateField}, МСК ${startYmd}..${endYmd}`
  );

  const allOrders = [];
  const ymAgent = getYandexHttpsAgent();

  let fromYmd = startYmd;
  while (yandexYmdCompare(fromYmd, endYmd) <= 0) {
    const chunkEndCandidate = yandexYmdAddDays(fromYmd, chunkDays - 1);
    const lastInChunk = yandexYmdCompare(chunkEndCandidate, endYmd) > 0 ? endYmd : chunkEndCandidate;
    const dateFrom = fromYmd;
    // API: *DateTo не включается; последний включаемый день — lastInChunk → передаём следующий день.
    const dateTo = yandexYmdAddDays(lastInChunk, 1);

    for (let bi = 0; bi < campaignBatches.length; bi += 1) {
      const campaignIdsPart = campaignBatches[bi];

      logger.info(
        `[YM Orders] business ${businessId}: ${dateField} МСК ${dateFrom}..${lastInChunk} вкл. (${dateToKey}=${dateTo}), камп. batch ${bi + 1}/${campaignBatches.length} (${campaignIdsPart.length} id)`
      );

      let pageToken = null;
      do {
        const query = new URLSearchParams();
        query.set('limit', '50');
        if (pageToken) query.set('pageToken', pageToken);

        const url = `https://api.partner.market.yandex.ru/v1/businesses/${businessId}/orders?${query.toString()}`;
        const body = {
          campaignIds: campaignIdsPart,
          dates: {
            [dateFromKey]: dateFrom,
            [dateToKey]: dateTo
          },
          fake: false
        };

        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'Api-Key': api_key,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body),
          ...(ymAgent && { agent: ymAgent })
        });

        if (!response.ok) {
          const errorText = await response.text();
          logger.error('[YM Orders] API error:', response.status, errorText.substring(0, 400), `businessId=${businessId}`);
          throw new Error(`YM orders HTTP ${response.status} for business ${businessId}`);
        }

        const data = await response.json();
        const paging = data.paging ?? data.result?.paging;
        const orders = data.orders ?? data.result?.orders ?? [];
        allOrders.push(...orders);

        pageToken = paging?.nextPageToken ?? null;
      } while (pageToken);
    }

    fromYmd = yandexYmdAddDays(lastInChunk, 1);
  }

  return allOrders;
}

/**
 * Заказы Яндекс.Маркета через API v1: POST v1/businesses/{businessId}/orders.
 * Требуется businessId (кабинет); при отсутствии в конфиге запрашивается GET v2/campaigns.
 * Несколько businessId (разные кабинеты под одним ключом) обрабатываются отдельными запросами.
 */
async function fetchYandexFBSOrders(config, options = {}) {
  const force = options.force === true;
  const creationDaysBack = Math.max(1, Math.min(365, Number(options.creationDaysBack) || (force ? 45 : 14)));
  const updateDaysBack = Math.max(
    0,
    Math.min(45, Number(options.updateDaysBack) ?? (force ? 30 : 0))
  );
  const skipCampaignNarrowing = options.skipCampaignNarrowing === true;
  try {
    logger.info(
      `[YM Orders] fetch started (creation ${creationDaysBack}д${updateDaysBack > 0 ? `, update ${updateDaysBack}д` : ''}${skipCampaignNarrowing ? ', все кампании FBS' : ''})`
    );
    const api_key = normalizeYandexApiKey(config?.api_key ?? config?.apiKey);

    if (!api_key) {
      logger.info('[YM Orders] No API key configured');
      return { orders: [], reason: 'No API key', fbyCampaignIds: [] };
    }

    // FBS-синк: FBY/FBO по тому же Api-Key не тянем (иначе заказы склада Маркета попадают в сборку).
    const { businessId, campaignIds, orderGroups, fbyCampaignIds } = await getYandexBusinessAndCampaigns(
      config,
      {
        skipCampaignNarrowing,
        excludeFbyCampaigns: true
      }
    );
    const fbyIds = Array.isArray(fbyCampaignIds) ? fbyCampaignIds.filter((n) => Number(n) > 0) : [];
    const groups =
      Array.isArray(orderGroups) && orderGroups.length > 0
        ? orderGroups.filter(g => g && g.businessId >= 1 && Array.isArray(g.campaignIds) && g.campaignIds.length > 0)
        : businessId != null && businessId >= 1 && campaignIds.length > 0
          ? [{ businessId, campaignIds }]
          : [];

    if (groups.length === 0) {
      logger.info('[YM Orders] Нет пар businessId+campaignIds. Проверьте api_key, business_id и campaign_id в интеграции Яндекс.');
      return { orders: [], reason: 'businessId/campaigns not found', fbyCampaignIds: fbyIds };
    }

    const allOrders = [];
    const fetchErrors = [];
    for (let gi = 0; gi < groups.length; gi += 1) {
      const g = groups[gi];
      const prefix = groups.length > 1 ? `группа ${gi + 1}/${groups.length} ` : '';
      const loadGroup = async (dateField, daysBack, labelSuffix) => {
        try {
          const batch = await fetchYandexOrdersRawForBusinessGroup(
            api_key,
            g.businessId,
            g.campaignIds,
            `${prefix}${labelSuffix}`,
            { dateField, daysBack }
          );
          allOrders.push(...batch);
        } catch (e) {
          const msg = `${prefix}${labelSuffix}: ${e.message}`;
          fetchErrors.push(msg);
          logger.warn(`[YM Orders] ${msg}`);
        }
      };
      if (updateDaysBack > 0) {
        await loadGroup('update', updateDaysBack, `update ${updateDaysBack}д `);
      }
      await loadGroup('creation', creationDaysBack, '');
    }

    const uniqueByOrderId = new Map();
    for (const o of allOrders) {
      const oid = yandexBusinessOrderRawId(o);
      if (oid == null) continue;
      uniqueByOrderId.set(String(oid), o);
    }
    const dedupedRaw = [...uniqueByOrderId.values()];
    logger.info(`[YM Orders] API raw строк: ${allOrders.length}, уникальных заказов по orderId: ${dedupedRaw.length}`);

    // Диагностика multi-item заказов (помогает понять, где лежат позиции)
    try {
      const wanted = ['55682943297', '55668638915', '55622675010', '55637889728', '55643376067', '55644537664', '55672283648'];
      for (const w of wanted) {
        const dbg = dedupedRaw.find(o => yandexBusinessOrderRawId(o) === w);
        if (!dbg) {
          logger.warn(
            `[YM Orders][DBG] orderId=${w} нет в ответе API после объединения групп (кампания/business или срок создания заказа)`
          );
          continue;
        }
        const items = Array.isArray(dbg.items) ? dbg.items : [];
        const offers = items.slice(0, 6).map(it => it?.offerId).filter(Boolean);
        logger.info(`[YM Orders][DBG] orderId=${w} status=${dbg.status} items=${items.length} offerIds=${offers.join(', ') || '(none)'}`);
      }
    } catch (_) {
      // ignore
    }

    const fbySet = new Set(fbyIds.map((n) => Number(n)));
    const mapped = dedupedRaw
      .filter((order) => {
        const cid = Number(yandexOrderCampaignId(order));
        if (fbySet.size > 0 && Number.isFinite(cid) && cid >= 1 && fbySet.has(cid)) return false;
        return true;
      })
      .flatMap((order) => mapYandexBusinessOrderToInternal(order));
    if (mapped.length > 0) {
      logger.info(`[YM Orders] Загружено заказов: ${mapped.length}`);
    }
    let reason;
    if (mapped.length === 0) {
      reason =
        fetchErrors.length > 0
          ? fetchErrors.join('; ')
          : 'API не вернул заказов (проверьте Business ID, Campaign ID и права Api-Key в ЛК Яндекс.Маркета)';
    }

    const configuredCampaignId = config?.campaign_id ?? config?.campaignId;
    if (
      mapped.length === 0 &&
      !skipCampaignNarrowing &&
      options.campaignFallback !== false &&
      configuredCampaignId != null &&
      String(configuredCampaignId).trim() !== ''
    ) {
      logger.warn(
        `[YM Orders] 0 заказов при campaign_id=${configuredCampaignId} — повторный запрос по остальным FBS-кампаниям ключа (без FBY)`
      );
      return fetchYandexFBSOrders(config, {
        ...options,
        skipCampaignNarrowing: true,
        campaignFallback: false
      });
    }

    return {
      orders: mapped,
      reason,
      errors: fetchErrors.length ? fetchErrors : undefined,
      fbyCampaignIds: fbyIds
    };
  } catch (error) {
    logger.error('[YM Orders] Fetch error:', error.message);
    const reason = error.message && /request to .* failed|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|network/i.test(error.message)
      ? `Сеть: ${error.message}. Проверьте доступность api.partner.market.yandex.ru с сервера (firewall, VPN). При работе через прокси задайте HTTPS_PROXY.`
      : `Error: ${error.message}`;
    return { orders: [], reason, fbyCampaignIds: [] };
  }
}

/**
 * campaignId в POST v1/businesses/{id}/orders может отсутствовать:
 * магазин удалён и кампанию определить нельзя. 0 и пустая строка — не кампания.
 */
export function yandexOrderCampaignId(order) {
  const raw = order?.campaignId ?? order?.campaign_id ?? order?.shopId ?? order?.shop_id;
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return null;
  return String(Math.trunc(n));
}

/** Идентификатор заказа в ответе v1/businesses/.../orders (поле обычно orderId, реже id). */
function yandexBusinessOrderRawId(o) {
  if (o == null || typeof o !== 'object') return null;
  const v = o.orderId ?? o.id ?? o.order_id ?? o.orderID;
  if (v == null || v === '') return null;
  return String(v);
}

/**
 * Сумма payment + subsidy + cashback из блока prices (Business API) — обычно равна цене до скидок.
 */
function yandexPricesBlockBeforeDiscountRub(prices) {
  if (!prices || typeof prices !== 'object' || Array.isArray(prices)) return null;
  const parts = [prices.payment?.value, prices.subsidy?.value, prices.cashback?.value];
  let sum = 0;
  let any = false;
  for (const raw of parts) {
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0) continue;
    sum += v;
    any = true;
  }
  return any && sum > 0 ? sum : null;
}

/**
 * Цена строки заказа YM (руб.) — витринная / до скидок (как «Цена за шт.» в кабинете Маркета).
 * Приоритет: buyerPriceBeforeDiscount / priceBeforeDiscount / buyerItemsTotalBeforeDiscount,
 * затем payment+subsidy+cashback (Business API), иначе цена после акций.
 */
function yandexExtractLinePriceRub(item, order, rawItemsList) {
  const qty = item != null && item.count != null ? Number(item.count) : 1;
  const qtySafe = Number.isFinite(qty) && qty > 0 ? qty : 1;

  const pos = (x) => {
    const v = Number(x);
    return Number.isFinite(v) && v > 0 ? v : null;
  };

  const listQty = () => {
    const list = Array.isArray(rawItemsList) && rawItemsList.length ? rawItemsList : [item];
    let sumQty = 0;
    for (const it of list) {
      const c = it != null && it.count != null ? Number(it.count) : 1;
      sumQty += Number.isFinite(c) && c > 0 ? c : 1;
    }
    return sumQty > 0 ? sumQty : 1;
  };

  let p = pos(item?.buyerPriceBeforeDiscount);
  if (p != null) return p;

  p = pos(item?.priceBeforeDiscount);
  if (p != null) return p;

  const orderBefore = pos(order?.buyerItemsTotalBeforeDiscount);
  if (orderBefore != null) {
    return (orderBefore * qtySafe) / listQty();
  }

  p = yandexPricesBlockBeforeDiscountRub(item?.prices);
  if (p != null) return p;

  const orderBlock = yandexPricesBlockBeforeDiscountRub(order?.prices);
  if (orderBlock != null) {
    return (orderBlock * qtySafe) / listQty();
  }

  // Fallback: цена после акций / оплата покупателя
  p = pos(item?.prices?.payment?.value);
  if (p != null) return p;

  p = pos(item?.buyerPrice);
  if (p != null) return p;

  p = pos(item?.price);
  if (p != null) return p;

  const ip = item?.prices;
  if (Array.isArray(ip)) {
    for (const block of ip) {
      if (!block || typeof block !== 'object') continue;
      const t = pos(block.total);
      if (t != null) return t;
      const cpi = pos(block.costPerItem);
      if (cpi != null) return cpi * qtySafe;
    }
  }

  const orderPay = pos(order?.prices?.payment?.value);
  if (orderPay != null) {
    return (orderPay * qtySafe) / listQty();
  }

  return 0;
}

/**
 * Дата Яндекса: «ДД-ММ-ГГГГ», «ДД-ММ-ГГГГ ЧЧ:ММ:СС» или ISO.
 * Пустое и неразборчивое значение → null, заказ из-за этого не отбрасывается.
 */
export function parseYandexMarketDate(value) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  if (!s) return null;
  const dmy = s.match(/^(\d{2})-(\d{2})-(\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (dmy) {
    const dd = dmy[1];
    const mm = dmy[2];
    const yyyy = dmy[3];
    const hh = dmy[4] ?? '12';
    const mi = dmy[5] ?? '00';
    const ss = dmy[6] ?? '00';
    const iso = `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+03:00`;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const day = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Moscow',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
    if (day !== `${yyyy}-${mm}-${dd}`) return null;
    return iso;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : s;
}

/**
 * delivery.dates больше не обязателен: если дат доставки нет, объекта может не быть.
 * Если dates передан, fromDate обязателен; без toDate конец интервала совпадает с fromDate.
 */
export function yandexDeliveryDates(delivery) {
  const dates = delivery?.dates;
  if (dates == null || typeof dates !== 'object' || Array.isArray(dates)) {
    return { from: null, to: null };
  }
  const from = parseYandexMarketDate(dates.fromDate);
  if (!from) return { from: null, to: null };
  return { from, to: parseYandexMarketDate(dates.toDate) || from };
}

/** Маппинг заказа из формата BusinessOrderDTO (v1) в внутренний формат.
 * YM может возвращать несколько items в одном заказе — разворачиваем в несколько строк
 * с одинаковым orderGroupId (order.orderId), чтобы UI показывал все товары.
 */
function mapYandexBusinessOrderToInternal(order) {
  const rawOrderId = yandexBusinessOrderRawId(order) || '';
  const items = Array.isArray(order.items) ? order.items : [];
  // campaignId — ключ склада. Если магазин удалён и поля нет, адрес покупателя ключом не подставляем.
  const ymWarehouseKey = yandexOrderCampaignId(order) || '';

  if (!rawOrderId) return [];

  // Если items пустой (редко, но бывает на некоторых статусах) — сохраняем хотя бы одну строку,
  // чтобы заказ не пропадал из списка.
  const safeItems = items.length ? items : [null];

  return safeItems.map((item, idx) => {
    const offerId = item?.offerId ?? '';
    const itemIdPart = offerId ? String(offerId) : String(idx + 1);
    // Важно: для UI/карточки используем "чистый" orderId у первой позиции, даже если items пустой.
    const internalOrderId = idx === 0 ? rawOrderId : `${rawOrderId}:${itemIdPart}`;
    const priceValue = yandexExtractLinePriceRub(item, order, items.length ? items : [item]);
    const count = item?.count ?? null;
    const quantity = count != null ? count : 1;

    return {
      marketplace: 'yandex',
      ymStatus: order.status == null ? '' : String(order.status).trim().toUpperCase(),
      orderId: internalOrderId,
      orderGroupId: rawOrderId,
      offerId,
      sku: offerId,
      productName: item?.offerName ?? '',
      quantity,
      price: Number(priceValue) || 0,
      status: mapYMOrderStatus(order.status, order.substatus),
      createdAt: parseYandexMarketDate(order.creationDate) || '',
      inProcessAt: parseYandexMarketDate(order.updateDate || order.creationDate) || '',
      shipmentDate: parseYandexMarketDate(order.delivery?.shipment?.shipmentDate) || '',
      customerName: '',
      customerPhone: '',
      // Нет campaignId — не затираем уже сохранённый ключ склада (см. upsert).
      deliveryAddress: ymWarehouseKey || null,
      salesScheme: detectSalesSchemeFromOrderPayload('ym', order) || 'fbs',
    };
  });
}

/** Неоплаченный заказ Яндекса ещё нельзя собирать: этикетки нет, Маркет может отменить его. */
export function isYandexUnpaidStatus(status) {
  return String(status ?? '').trim().toUpperCase() === 'UNPAID';
}

/** Новый UNPAID не сохраняем. Уже загруженный продолжаем обновлять до оплаты или отмены. */
export function shouldSkipUnpaidYandexInsert(incoming, existing) {
  if (existing) return false;
  const mp = String(incoming?.marketplace ?? '').trim().toLowerCase();
  if (mp !== 'yandex' && mp !== 'ym' && mp !== 'yandexmarket') return false;
  return isYandexUnpaidStatus(incoming?.ymStatus);
}

// status mappers
function mapOzonOrderStatus(status) {
  if (!status || typeof status !== 'string') {
    return 'new';
  }
  const normalizedStatus = status.toLowerCase().trim();
  const statusMap = {
    awaiting_packaging: 'new',
    awaiting_registration: 'new',
    awaiting_approve: 'new',
    awaiting_validate: 'new',
    acceptance_in_progress: 'in_assembly',
    // у Ozon «ожидает отгрузки» ≠ «собран в ERM»; «Собран» только после markCollected
    awaiting_deliver: 'in_assembly',
    awaiting_delivery: 'in_assembly',
    sent_by_seller: 'in_transit',
    driver_pickup: 'in_transit',
    delivering: 'in_transit',
    at_last_mile: 'in_transit',
    driving_to_pickup_point: 'in_transit',
    arrived_to_pickup_point: 'in_transit',
    cancel: 'cancelled',
    cancelled: 'cancelled',
    delivered: 'delivered',
    delivery: 'in_transit'
  };
  const mapped = statusMap[normalizedStatus];
  if (mapped) return mapped;
  if (normalizedStatus === 'unknown') return 'new';
  return normalizedStatus;
}

/**
 * Статус YM из BusinessOrderDTO. У status=PROCESSING смысл задаёт substatus:
 * STARTED — «можно начать обрабатывать» (в ЛК часто «Новый»), PACKAGING — сборка, READY_TO_SHIP — собран.
 * @see https://yandex.ru/dev/market/partner-api/doc/ru/reference/orders/getBusinessOrders
 */
function mapYMOrderStatus(status, substatus) {
  const raw = status;
  if (raw == null) return 'new';
  const normalized = String(raw).trim().toUpperCase();
  const sub = substatus == null || substatus === '' ? '' : String(substatus).trim().toUpperCase();

  if (normalized === 'PROCESSING') {
    // Явные стадии сборки / отгрузки (см. справочник substatus для PROCESSING в Partner API).
    if (sub === 'READY_TO_SHIP' || sub === 'PACKAGING') return 'in_assembly';
    const processingAsTransit = new Set([
      'SHIPPED',
      'DELIVERY_SERVICE_RECEIVED',
      'USER_RECEIVED',
      'READY_FOR_LAST_MILE',
      'LAST_MILE_STARTED',
      'DELIVERY_USER_NOT_RECEIVED',
      'DELIVERY_SERVICE_UNDELIVERED'
    ]);
    if (processingAsTransit.has(sub)) return 'in_transit';
    if (sub === 'STARTED') return 'new';
    const processingAsNew = new Set([
      'AWAIT_CONFIRMATION',
      'AWAIT_DELIVERY_DATES_CONFIRMATION',
      'WAITING_FOR_STOCKS',
      'PREORDER',
      'ASYNC_PROCESSING',
      'AWAIT_PAYMENT',
      'WAITING_USER_INPUT',
      'WAITING_BANK_DECISION',
      'AS_PART_OF_MULTI_ORDER',
      'ANTIFRAUD'
    ]);
    if (processingAsNew.has(sub)) return 'new';
    if (!sub) return 'new';
    // Раньше неизвестный substatus маппили в in_assembly — в ЛК Яндекса эти заказы часто в «Новых».
    // Безопаснее считать неизвестное PROCESSING «новым», пока не появится явная стадия сборки/логистики.
    return 'new';
  }

  const statusMap = {
    PLACING: 'new',
    RESERVED: 'new',
    UNPAID: 'new',
    PENDING: 'new',
    DELIVERY: 'in_transit',
    PICKUP: 'in_transit',
    SHIPMENT: 'in_transit',
    PENDING_DELIVERY: 'in_assembly',
    PENDING_SHIPMENT: 'in_assembly',
    CANCELLED: 'cancelled',
    DELIVERED: 'delivered',
    PARTIALLY_RETURNED: 'cancelled',
    RETURNED: 'cancelled',
    UNKNOWN: 'new'
  };
  const mapped = statusMap[normalized];
  if (mapped) return mapped;
  const low = String(raw).trim().toLowerCase();
  if (low === 'unknown') return 'new';
  return raw || 'new';
}

const ordersSyncService = new OrdersSyncService();

export default ordersSyncService;

export {
  getYandexBusinessAndCampaigns,
  normalizeYandexApiKey,
  yandexExtractLinePriceRub,
  resolveWildberriesOrderStatus,
  mapYandexBusinessOrderToInternal,
};



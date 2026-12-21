/**
 * Резерв остатков под поставки FBO: только если включено «Списать остатки при отгрузке»
 * и задан склад списания; очередь по ready_at.
 * Жёсткий резерв закрывается и наличием, и «в пути» (reserve_from_on_hand / reserve_from_incoming).
 */

import { getClient, query } from '../config/database.js';
import repositoryFactory from '../config/repository-factory.js';
import { runReserveDbLimited } from '../utils/reserveDbLimiter.js';
import { trySessionAdvisoryLock } from '../utils/sessionAdvisoryLock.js';
import stockMovementsService from './stockMovements.service.js';
import { getProductSupplySnapshotWithClient } from './sellableQuantity.service.js';
import { freeIncomingFromSupply } from '../utils/reserveIncomingSplit.js';
import { NET_RESERVED_MOVEMENT_ROW_CASE_SQL } from '../constants/netReservedStockSql.js';
import {
  allocateKitReservePriority,
  aggregateKitComponents,
  buildKitComponentQtyMap,
  computeAssemblableFromComponentPoolMap,
  computeAssemblableFromComponents,
  computeKitReservableBreakdown,
  getKitComponents,
  getReservedKitUnitsForFboItem,
  batchGetReservedKitUnitsForFboItems,
  batchIsKitProductIds,
  isKitProductId,
  recalculateKitsForComponent,
  resolveComplementaryKitReserveUnits,
} from './kitStock.service.js';

const FBO_RESERVE_ACTIVE_STATUSES = [
  'new',
  'collecting',
  'packing',
  'ready_for_supply',
];

/** Старый ранг статуса. Очередь резерва по нему больше не сортируется. */
export function fboReserveStatusRank(status) {
  const s = String(status || '').trim();
  if (s === 'ready_for_supply' || s === 'packed') return 0;
  if (s === 'packing') return 1;
  if (s === 'collecting') return 2;
  if (s === 'new') return 3;
  return 4;
}

/** Сначала самые ранние поставки. Статус сборки очередь не обгоняет. */
const FBO_RESERVE_QUEUE_ORDER_SQL = `
  s.ready_at ASC NULLS LAST,
  s.created_at ASC,
  s.id ASC,
  si.id ASC`;

const fboSourceWarehousesCache = new Map();

const stockEventDebounce = new Map();
const incomingBackfillAt = new Map();

/** Сериализация полного цикла rebalance по товару (иначе два параллельных прохода могут удвоить резерв). */
const rebalanceProductChain = new Map();
const STOCK_EVENT_DEBOUNCE_MS = Math.max(
  100,
  Math.min(5000, Number(process.env.FBO_STOCK_EVENT_DEBOUNCE_MS) || 750)
);

function normalizeWarehouseId(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Склад списания из настроек профиля (единственный источник, если в поставке не задан свой). */
async function getFboSourceWarehouseIds(profileId) {
  const pid = normalizeProfileId(profileId);
  if (pid == null) return [];
  const cacheKey = String(pid);
  if (fboSourceWarehousesCache.has(cacheKey)) {
    return fboSourceWarehousesCache.get(cacheKey);
  }
  const r = await query(
    `SELECT p.fbo_deduction_warehouse_id
     FROM profiles p
     INNER JOIN warehouses w ON w.id = p.fbo_deduction_warehouse_id
       AND w.profile_id = p.id
       AND w.type = 'warehouse'
       AND w.supplier_id IS NULL
     WHERE p.id = $1`,
    [pid]
  );
  const n = normalizeWarehouseId(r.rows?.[0]?.fbo_deduction_warehouse_id);
  const ids = n != null ? [n] : [];
  fboSourceWarehousesCache.set(cacheKey, ids);
  return ids;
}

/** Склад списания для строки FBO: из поставки, иначе из настроек аккаунта. */
function resolveFboDeductionWarehouseIdForRow(profileDefaultWarehouseId, supplyDeductionWarehouseId) {
  const fromSupply = normalizeWarehouseId(supplyDeductionWarehouseId);
  if (fromSupply != null) return fromSupply;
  return normalizeWarehouseId(profileDefaultWarehouseId);
}

async function getProfileFboDeductionWarehouseId(profileId) {
  const ids = await getFboSourceWarehouseIds(profileId);
  return ids[0] ?? null;
}

export function clearFboSourceWarehousesCache(profileId = null) {
  if (profileId == null) {
    fboSourceWarehousesCache.clear();
    return;
  }
  fboSourceWarehousesCache.delete(String(profileId));
}

function normalizeWarehouseIdList(warehouseId) {
  if (Array.isArray(warehouseId)) {
    const ids = [];
    for (const raw of warehouseId) {
      const n = normalizeWarehouseId(raw);
      if (n != null && !ids.includes(n)) ids.push(n);
    }
    return ids;
  }
  const single = normalizeWarehouseId(warehouseId);
  return single != null ? [single] : [];
}

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isNaN(n) ? null : n;
}

const FBO_META_ON_HAND_SUM_SQL = `
  SUM(CASE
    WHEN type = 'reserve' THEN COALESCE(NULLIF(TRIM(meta->>'reserve_from_on_hand'), '')::int, 0)
    WHEN type = 'unreserve' THEN -COALESCE(NULLIF(TRIM(meta->>'reserve_from_on_hand'), '')::int, 0)
    ELSE 0
  END)`;

const FBO_META_INCOMING_SUM_SQL = `
  SUM(CASE
    WHEN type = 'reserve' THEN COALESCE(NULLIF(TRIM(meta->>'reserve_from_incoming'), '')::int, 0)
    WHEN type = 'unreserve' THEN -COALESCE(NULLIF(TRIM(meta->>'reserve_from_incoming'), '')::int, 0)
    ELSE 0
  END)`;

/** Нетто резерва строки: без meta «в пути» старые движения считаются резервом с наличия. */
export function splitFboReserveNet(net, metaOnHand, metaIncoming) {
  const n = Math.max(0, Math.floor(Number(net) || 0));
  const metaOh = Math.max(0, Math.floor(Number(metaOnHand) || 0));
  const metaInc = Math.max(0, Math.floor(Number(metaIncoming) || 0));
  const untagged = Math.max(0, n - metaOh - metaInc);
  const onHand = Math.min(n, metaOh + untagged);
  const incoming = Math.max(0, n - onHand);
  return { onHand, incoming, net: n };
}

/**
 * Уже записанный резерв строк раскладываем по текущему складу и открытым закупкам.
 * pool.reserved — только резерв с полки. Чужой резерв «в пути» полку не занимает.
 * onHandNet — часть журнала строки с наличия; без него берём весь net.
 * Хвост журнала без наличия и без закупки в метку не входит. rows идут в порядке очереди.
 */
export function allocateShownFboReserve(rows, poolsByWarehouse, incoming = 0) {
  const list = rows || [];
  const queueOnHandByWh = new Map();
  for (const row of list) {
    const wh = row?.warehouseId ?? null;
    const onHandNet =
      row?.onHandNet != null
        ? Math.max(0, Math.floor(Number(row.onHandNet) || 0))
        : Math.max(0, Math.floor(Number(row?.net) || 0));
    queueOnHandByWh.set(wh, (queueOnHandByWh.get(wh) || 0) + onHandNet);
  }
  const freeOh = new Map();
  for (const [wh, pool] of poolsByWarehouse || []) {
    const physical = Math.max(0, Math.floor(Number(pool?.onHand) || 0));
    const reserved = Math.max(0, Math.floor(Number(pool?.reserved) || 0));
    const others = Math.max(0, reserved - (queueOnHandByWh.get(wh) || 0));
    freeOh.set(wh, Math.max(0, physical - others));
  }
  let freeInc = Math.max(0, Math.floor(Number(incoming) || 0));
  return list.map((row) => {
    const net = Math.max(0, Math.floor(Number(row?.net) || 0));
    const wh = row?.warehouseId ?? null;
    const ohAvail = freeOh.get(wh) || 0;
    const fromOh = Math.min(net, ohAvail);
    freeOh.set(wh, ohAvail - fromOh);
    const fromInc = Math.min(net - fromOh, freeInc);
    freeInc -= fromInc;
    return {
      supplyItemId: String(row?.supplyItemId ?? row?.supply_item_id ?? ''),
      onHand: fromOh,
      incoming: fromInc,
    };
  });
}

/**
 * Разница между текущим и нужным резервом строки.
 * Совпадающую часть не снимаем: пересчёт дописывает или отдаёт только дельту.
 */
export function adjustFboReserveSplit(current = {}, target = {}) {
  const curOh = Math.max(0, Math.floor(Number(current.onHand) || 0));
  const curInc = Math.max(0, Math.floor(Number(current.incoming) || 0));
  const tgtOh = Math.max(0, Math.floor(Number(target.onHand) || 0));
  const tgtInc = Math.max(0, Math.floor(Number(target.incoming) || 0));
  return {
    releaseOnHand: Math.max(0, curOh - tgtOh),
    releaseIncoming: Math.max(0, curInc - tgtInc),
    addOnHand: Math.max(0, tgtOh - curOh),
    addIncoming: Math.max(0, tgtInc - curInc),
  };
}

/** При снятии сначала отдаём «в пути», остаток — с наличия. */
export function allocateFboUnreserveSplit(releaseQty, current = {}) {
  let release = Math.max(0, Math.floor(Number(releaseQty) || 0));
  const curInc = Math.max(0, Math.floor(Number(current.incoming) || 0));
  const curOh = Math.max(0, Math.floor(Number(current.onHand) || 0));
  const incoming = Math.min(curInc, release);
  release -= incoming;
  const onHandTagged = Math.min(curOh, release);
  release -= onHandTagged;
  return { onHand: onHandTagged + release, incoming };
}

/**
 * Очередь поставок на одном складе: сначала свободный нал, затем свободный «в пути».
 * Чужой резерв (заказы и другие поставки) уже вычтен в others*.
 */
function purchaseLockQty(pinnedByItem, supplyItemId) {
  if (!pinnedByItem) return 0;
  const id = String(supplyItemId);
  const raw = pinnedByItem instanceof Map ? pinnedByItem.get(id) : pinnedByItem[id];
  return Math.max(0, Math.floor(Number(raw) || 0));
}

export function planFboWarehouseReserve(
  queueRows,
  { onHand = 0, incoming = 0, othersOnHand = 0, othersIncoming = 0, pinnedByItem = null } = {}
) {
  const H = Math.max(0, Math.floor(Number(onHand) || 0));
  const I = Math.max(0, Math.floor(Number(incoming) || 0));
  const oH = Math.max(0, Math.floor(Number(othersOnHand) || 0));
  const oI = Math.max(0, Math.floor(Number(othersIncoming) || 0));
  const available = Math.max(0, H + I - (oH + oI));
  let freeOh = Math.min(Math.max(0, H - Math.min(oH, H)), available);
  let freeInc = Math.min(Math.max(0, I - oI), Math.max(0, available - freeOh));
  const rows = queueRows || [];
  const assigned = new Map();
  const take = (id, want) => {
    const target = Math.max(0, Math.floor(Number(want) || 0));
    if (target <= 0) return;
    const prev = assigned.get(id) || { onHand: 0, incoming: 0 };
    const fromOh = Math.min(target, freeOh);
    freeOh -= fromOh;
    const fromInc = Math.min(target - fromOh, freeInc);
    freeInc -= fromInc;
    assigned.set(id, { onHand: prev.onHand + fromOh, incoming: prev.incoming + fromInc });
  };
  // Закупка из расчёта закреплена за своими поставками и забирает пул раньше общего FIFO.
  for (const row of rows) {
    const id = String(row?.supply_item_id);
    const cap = Math.max(0, parseInt(row?.quantity, 10) || 0);
    take(id, Math.min(cap, purchaseLockQty(pinnedByItem, id)));
  }
  for (const row of rows) {
    const id = String(row?.supply_item_id);
    const cap = Math.max(0, parseInt(row?.quantity, 10) || 0);
    const prev = assigned.get(id) || { onHand: 0, incoming: 0 };
    take(id, cap - (prev.onHand + prev.incoming));
  }
  return rows.map((row) => {
    const id = String(row?.supply_item_id);
    const a = assigned.get(id) || { onHand: 0, incoming: 0 };
    return { supplyItemId: id, onHand: a.onHand, incoming: a.incoming, total: a.onHand + a.incoming };
  });
}

/**
 * Добор только свободного остатка. Само добор уже стоящий резерв не снимает:
 * лишнее снимает пересчёт, если наличие на складе стало меньше резерва с полки.
 * rows идут в порядке очереди: сначала самые ранние.
 */
export function allocateFboReserveTopUp(rows, { freeOnHand = 0, freeIncoming = 0 } = {}) {
  let freeOh = Math.max(0, Math.floor(Number(freeOnHand) || 0));
  let freeInc = Math.max(0, Math.floor(Number(freeIncoming) || 0));
  const out = [];
  for (const row of rows || []) {
    const cap = Math.max(0, Math.floor(Number(row?.quantity) || 0));
    const held = Math.max(0, Math.floor(Number(row?.held) || 0));
    const gap = Math.max(0, cap - held);
    const addOnHand = Math.min(gap, freeOh);
    freeOh -= addOnHand;
    const addIncoming = Math.min(Math.max(0, gap - addOnHand), freeInc);
    freeInc -= addIncoming;
    out.push({
      supplyItemId: String(row?.supply_item_id ?? row?.supplyItemId ?? ''),
      addOnHand,
      addIncoming,
    });
  }
  return out;
}

function compareFboSupplyChronological(a, b) {
  const ta = a?.ready_at ? new Date(a.ready_at).getTime() : Number.POSITIVE_INFINITY;
  const tb = b?.ready_at ? new Date(b.ready_at).getTime() : Number.POSITIVE_INFINITY;
  const na = Number.isFinite(ta) ? ta : Number.POSITIVE_INFINITY;
  const nb = Number.isFinite(tb) ? tb : Number.POSITIVE_INFINITY;
  if (na !== nb) return na - nb;
  const sa = Number(a?.fbo_supply_id) || 0;
  const sb = Number(b?.fbo_supply_id) || 0;
  if (sa !== sb) return sa - sb;
  return (Number(a?.supply_item_id) || 0) - (Number(b?.supply_item_id) || 0);
}

/** Сколько из снимаемого резерва относится к закупке расчёта (сначала «в пути»). */
export function splitPurchaseLockRelease(fromOnHand, fromIncoming, lockedQty) {
  const oh = Math.max(0, Math.floor(Number(fromOnHand) || 0));
  const inc = Math.max(0, Math.floor(Number(fromIncoming) || 0));
  let left = Math.max(0, Math.floor(Number(lockedQty) || 0));
  const incoming = Math.min(inc, left);
  left -= incoming;
  const onHand = Math.min(oh, left);
  return {
    onHand,
    incoming,
    freeOnHand: oh - onHand,
    freeIncoming: inc - incoming,
  };
}

/**
 * Откуда забрать незакреплённый резерв FBO, чтобы поставить закупку на свои строки.
 * Строки этой закупки (protectItemIds) не доноры.
 */
export function pickFboReserveDonors(donors, { protectItemIds = [], limit = 0 } = {}) {
  const protect = new Set((protectItemIds || []).map((id) => String(id)));
  let left = Math.max(0, Math.floor(Number(limit) || 0));
  const picks = [];
  const sorted = (donors || [])
    .map((d) => ({
      itemId: String(d?.itemId ?? d?.item_id ?? ''),
      supplyId: d?.supplyId ?? d?.supply_id ?? null,
      warehouseId: d?.warehouseId ?? d?.warehouse_id ?? null,
      unlocked: Math.max(0, Math.floor(Number(d?.unlocked) || 0)),
    }))
    .filter((d) => d.itemId && !protect.has(d.itemId) && d.unlocked > 0 && d.warehouseId != null)
    .sort((a, b) => b.unlocked - a.unlocked || String(a.itemId).localeCompare(String(b.itemId)));
  for (const donor of sorted) {
    if (left <= 0) break;
    const take = Math.min(left, donor.unlocked);
    picks.push({ ...donor, take });
    left -= take;
  }
  return picks;
}

/**
 * Единая подпись поставки FBO в reason движений (резерв / снятие / пересчёт).
 * Пример: «№184 · 2000073812893» или «№191 · PRE-54472463».
 */
export function formatFboSupplyMovementLabel(supplyId, externalShipmentNumber) {
  const id = Number(supplyId);
  const idPart = Number.isFinite(id) && id > 0 ? `№${id}` : null;
  const ext =
    externalShipmentNumber != null ? String(externalShipmentNumber).trim() : '';
  if (idPart && ext) return `${idPart} · ${ext}`;
  if (ext) return ext;
  if (idPart) return `поставка ${idPart}`;
  return 'FBO';
}

function fboReserveReason(kind, supplyId, externalShipmentNumber) {
  const label = formatFboSupplyMovementLabel(supplyId, externalShipmentNumber);
  if (kind === 'release') return `Снятие резерва FBO (${label})`;
  if (kind === 'rebalance') return `Пересчёт резерва FBO (${label})`;
  return `Резерв FBO (${label})`;
}

async function getNetReservedForFboItem(fboSupplyItemId, productId, client = null) {
  const run = client?.query ? client.query.bind(client) : query;
  const r = await run(
    `SELECT GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
     FROM stock_movements
     WHERE product_id = $1
       AND meta->>'fbo_supply_item_id' = $2`,
    [productId, String(fboSupplyItemId)]
  );
  return parseInt(r.rows?.[0]?.net ?? 0, 10) || 0;
}

/** Нетто-резерв FBO по строке в разрезе складов (для корректного снятия). */
async function getNetReservedForFboItemByWarehouse(fboSupplyItemId, productId, client = null) {
  const run = client?.query ? client.query.bind(client) : query;
  const r = await run(
    `SELECT warehouse_id,
            GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
     FROM stock_movements
     WHERE product_id = $1
       AND meta->>'fbo_supply_item_id' = $2
       AND type IN ('reserve', 'unreserve')
     GROUP BY warehouse_id`,
    [productId, String(fboSupplyItemId)]
  );
  return (r.rows || [])
    .map((row) => ({
      warehouseId: normalizeWarehouseId(row.warehouse_id),
      net: parseInt(row.net ?? 0, 10) || 0,
    }))
    .filter((row) => row.warehouseId != null && row.net > 0);
}

async function getNetReservedOnWarehouse(productId, warehouseId, client = null) {
  const run = client?.query ? client.query.bind(client) : query;
  const r = await run(
    `SELECT GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
     FROM stock_movements
     WHERE product_id = $1
       AND warehouse_id = $2
       AND type IN ('reserve', 'unreserve')`,
    [productId, warehouseId]
  );
  return parseInt(r.rows?.[0]?.net ?? 0, 10) || 0;
}

async function getWarehouseReservableUnits(productId, warehouseId) {
  const repo = repositoryFactory.getProductsRepository();
  const wid = await repo.resolveStrictOwnWarehouseId(warehouseId);
  if (!wid) return 0;
  const onHand = await repo.getWarehouseFreeStock(productId, wid);
  const reservedOnWh = await getNetReservedOnWarehouse(productId, wid);
  return Math.max(0, onHand - reservedOnWh);
}

async function findFboReserveQueueByProduct(productId, profileId = null) {
  const byProduct = await findFboReserveQueuesByProducts([productId], profileId);
  return byProduct.get(Number(productId)) || [];
}

/** Очереди резерва FBO по нескольким товарам — один запрос. */
async function findFboReserveQueuesByProducts(productIds, profileId = null) {
  const uniquePids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const result = new Map();
  if (!uniquePids.length) return result;

  const profId = normalizeProfileId(profileId);
  const r = await query(
    `SELECT si.id AS supply_item_id,
            si.fbo_supply_id,
            si.product_id,
            si.quantity::int AS quantity,
            s.ready_at,
            s.deduction_warehouse_id,
            s.status,
            s.external_shipment_number
     FROM fbo_supply_items si
     INNER JOIN fbo_supplies s ON s.id = si.fbo_supply_id
     WHERE si.product_id = ANY($1::bigint[])
       AND ($2::bigint IS NULL OR s.profile_id = $2)
       AND s.deduction_warehouse_id IS NOT NULL
       AND COALESCE(s.deduct_stock, false) = true
       AND s.status = ANY($3::text[])
     ORDER BY si.product_id, ${FBO_RESERVE_QUEUE_ORDER_SQL}`,
    [uniquePids, profId, FBO_RESERVE_ACTIVE_STATUSES]
  );
  for (const row of r.rows || []) {
    const pid = Number(row.product_id);
    if (!result.has(pid)) result.set(pid, []);
    result.get(pid).push(row);
  }
  return result;
}

/** Нетто-резерв по строкам FBO — один запрос на набор товаров. */
async function getNetReservedForFboItemsBatch(productIds, client = null) {
  const uniquePids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const result = new Map();
  if (!uniquePids.length) return result;

  const run = client?.query ? client.query.bind(client) : query;
  const r = await run(
    `SELECT meta->>'fbo_supply_item_id' AS supply_item_id,
            product_id,
            GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
     FROM stock_movements
     WHERE product_id = ANY($1::bigint[])
       AND meta->>'fbo_supply_item_id' IS NOT NULL
     GROUP BY meta->>'fbo_supply_item_id', product_id`,
    [uniquePids]
  );
  for (const row of r.rows || []) {
    const itemId = String(row.supply_item_id);
    result.set(itemId, parseInt(row.net ?? 0, 10) || 0);
  }
  return result;
}

/** Остатки на складах для набора товаров — один запрос. */
async function batchGetWarehouseOnHand(productIds, warehouseIds) {
  const pids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const whs = normalizeWarehouseIdList(warehouseIds);
  const result = new Map();
  if (!pids.length || !whs.length) return result;

  const r = await query(
    `SELECT product_id, warehouse_id, COALESCE(quantity, 0)::int AS on_hand
     FROM product_warehouse_stock
     WHERE product_id = ANY($1::bigint[]) AND warehouse_id = ANY($2::bigint[])`,
    [pids, whs]
  );
  for (const row of r.rows || []) {
    const pid = Number(row.product_id);
    const wid = normalizeWarehouseId(row.warehouse_id);
    if (!result.has(pid)) result.set(pid, new Map());
    result.get(pid).set(wid, Number(row.on_hand) || 0);
  }
  return result;
}

/**
 * Резерв с полки: нетто склада минус «в пути», которое реально сидит в плюсовых
 * корзинах (заказ или поставка). Чужой резерв закупки полку не занимает.
 */
async function batchGetOnHandReservedOnWarehouses(productIds, warehouseIds) {
  const pids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const whs = normalizeWarehouseIdList(warehouseIds);
  const result = new Map();
  if (!pids.length || !whs.length) return result;

  const r = await query(
    `SELECT product_id, warehouse_id,
            GREATEST(
              0,
              SUM(net) - SUM(LEAST(GREATEST(net, 0), GREATEST(inc_meta, 0)))
            )::int AS on_hand
     FROM (
       SELECT product_id,
              warehouse_id,
              COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0)::int AS net,
              COALESCE(SUM(CASE
                WHEN type = 'reserve' THEN COALESCE(NULLIF(TRIM(meta->>'reserve_from_incoming'), '')::int, 0)
                WHEN type = 'unreserve' THEN -COALESCE(NULLIF(TRIM(meta->>'reserve_from_incoming'), '')::int, 0)
                ELSE 0
              END), 0)::int AS inc_meta
       FROM stock_movements
       WHERE product_id = ANY($1::bigint[])
         AND warehouse_id = ANY($2::bigint[])
         AND type IN ('reserve', 'unreserve')
       GROUP BY product_id, warehouse_id,
                COALESCE(meta->>'fbo_supply_id', ''),
                COALESCE(meta->>'order_id', '')
     ) buckets
     GROUP BY product_id, warehouse_id`,
    [pids, whs]
  );
  for (const row of r.rows || []) {
    const pid = Number(row.product_id);
    const wid = normalizeWarehouseId(row.warehouse_id);
    if (!result.has(pid)) result.set(pid, new Map());
    result.get(pid).set(wid, parseInt(row.on_hand ?? 0, 10) || 0);
  }
  return result;
}

/** Нетто-резерв на складах для набора товаров — один запрос. */
async function batchGetNetReservedOnWarehouses(productIds, warehouseIds) {
  const pids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const whs = normalizeWarehouseIdList(warehouseIds);
  const result = new Map();
  if (!pids.length || !whs.length) return result;

  const r = await query(
    `SELECT product_id, warehouse_id,
            GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
     FROM stock_movements
     WHERE product_id = ANY($1::bigint[])
       AND warehouse_id = ANY($2::bigint[])
       AND type IN ('reserve', 'unreserve')
     GROUP BY product_id, warehouse_id`,
    [pids, whs]
  );
  for (const row of r.rows || []) {
    const pid = Number(row.product_id);
    const wid = normalizeWarehouseId(row.warehouse_id);
    if (!result.has(pid)) result.set(pid, new Map());
    result.get(pid).set(wid, parseInt(row.net ?? 0, 10) || 0);
  }
  return result;
}

/**
 * Пул «в пути» для FBO: только незакрытый остаток открытых закупок
 * на склады списания FBO (не глобальный products.incoming_quantity).
 */
async function batchGetIncomingPoolForFboProducts(productIds, { warehouseIds = [] } = {}) {
  const pids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const whs = normalizeWarehouseIdList(warehouseIds);
  const result = new Map();
  for (const pid of pids) result.set(pid, 0);
  if (!pids.length || !whs.length) return result;

  const pendingR = await query(
    `SELECT pi.product_id,
            COALESCE(SUM(
              GREATEST(0, COALESCE(pi.expected_quantity, 0) - COALESCE(pi.received_quantity, 0))
            ), 0)::int AS pending
     FROM purchase_items pi
     INNER JOIN purchases p ON p.id = pi.purchase_id
     WHERE pi.product_id = ANY($1::bigint[])
       AND p.status = 'open'
       AND p.warehouse_id = ANY($2::bigint[])
     GROUP BY pi.product_id`,
    [pids, whs]
  );
  for (const row of pendingR.rows || []) {
    const pid = Number(row.product_id);
    if (!Number.isFinite(pid) || pid < 1) continue;
    result.set(pid, Math.max(0, Number(row.pending) || 0));
  }
  return result;
}

/**
 * Свободный остаток на складах FBO (нал − резерв по складу).
 * Нужен, чтобы «путь» комплекта учитывал пару «одна нога на складе + вторая в закупке».
 */
async function batchGetFreeOnHandForFboProducts(productIds, warehouseIds) {
  const pids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const whs = normalizeWarehouseIdList(warehouseIds);
  const result = new Map();
  for (const pid of pids) result.set(pid, 0);
  if (!pids.length || !whs.length) return result;

  const [onHandByProductWh, reservedByProductWh] = await Promise.all([
    batchGetWarehouseOnHand(pids, whs),
    batchGetNetReservedOnWarehouses(pids, whs),
  ]);
  for (const pid of pids) {
    const onHandByWh = onHandByProductWh.get(pid) || new Map();
    const reservedByWh = reservedByProductWh.get(pid) || new Map();
    let free = 0;
    for (const wh of whs) {
      free += Math.max(0, (onHandByWh.get(wh) || 0) - (reservedByWh.get(wh) || 0));
    }
    result.set(pid, free);
  }
  return result;
}

/**
 * Сколько комплектов закрывается закупкой при уже лежащих на FBO комплектующих.
 * Чистый нал (без пути) не засчитываем в «путь» — его закрывает hard-резерв / нал.
 * Пример: SN-2134 нал 38 + SN-2135 в пути 38 → 38 комплектов «с пути».
 */
function takeKitsCoveredByIncomingWithStock(components, freePools, incomingPools, kitsWanted) {
  const wanted = Math.max(0, Math.floor(Number(kitsWanted) || 0));
  if (wanted <= 0 || !components?.length) return 0;

  const freeOnly = new Map();
  const mixed = new Map();
  for (const c of components) {
    const pid = Number(c.component_product_id);
    if (!Number.isFinite(pid) || pid < 1) continue;
    const free = Math.max(0, Number(freePools.get(pid)) || 0);
    const inc = Math.max(0, Number(incomingPools.get(pid)) || 0);
    freeOnly.set(pid, free);
    mixed.set(pid, free + inc);
  }
  const canMixed = computeAssemblableFromComponentPoolMap(components, mixed);
  const canFree = computeAssemblableFromComponentPoolMap(components, freeOnly);
  const pathCap = Math.max(0, canMixed - canFree);
  const take = Math.min(wanted, pathCap);
  if (take <= 0) return 0;

  for (const c of components) {
    const pid = Number(c.component_product_id);
    if (!Number.isFinite(pid) || pid < 1) continue;
    let need = take * Math.max(1, parseInt(c.quantity, 10) || 1);
    const inc = Math.max(0, Number(incomingPools.get(pid)) || 0);
    const fromInc = Math.min(need, inc);
    if (fromInc > 0) incomingPools.set(pid, inc - fromInc);
    need -= fromInc;
    if (need > 0) {
      const free = Math.max(0, Number(freePools.get(pid)) || 0);
      freePools.set(pid, Math.max(0, free - need));
    }
  }
  return take;
}

/** Сколько комплектов даёт «путь» при учёте нала комплектующих на FBO (без мутации пулов). */
function assemblableKitsFromIncomingWithStock(components, freeByProduct, incomingByProduct) {
  if (!components?.length) return 0;
  const freeOnly = new Map();
  const mixed = new Map();
  for (const c of components) {
    const pid = Number(c.component_product_id);
    if (!Number.isFinite(pid) || pid < 1) continue;
    const free = Math.max(0, Number(freeByProduct.get(pid)) || 0);
    const inc = Math.max(0, Number(incomingByProduct.get(pid)) || 0);
    freeOnly.set(pid, free);
    mixed.set(pid, free + inc);
  }
  const canMixed = computeAssemblableFromComponentPoolMap(components, mixed);
  const canFree = computeAssemblableFromComponentPoolMap(components, freeOnly);
  return Math.max(0, canMixed - canFree);
}

/**
 * Для расчёта закупки: забрать из пула «в пути» потребность других поставок по каждому
 * комплектующему отдельно (gap × шт./компл.), даже если полного комплекта из «пути» не собрать.
 * Иначе остаются «сироты» (например 1 шт. при 2 ед./компл. или лишний SN-2170 без пары SN-2171).
 */
function claimComponentIncomingForKitGap(components, componentPools, kitsWanted) {
  const wanted = Math.max(0, Math.floor(Number(kitsWanted) || 0));
  if (wanted <= 0 || !components?.length) return;
  for (const c of components) {
    const pid = Number(c.component_product_id);
    if (!Number.isFinite(pid) || pid < 1) continue;
    const perKit = Math.max(1, parseInt(c.quantity, 10) || 1);
    const need = wanted * perKit;
    const pool = Math.max(0, Number(componentPools.get(pid)) || 0);
    const take = Math.min(need, pool);
    if (take > 0) componentPools.set(pid, Math.max(0, pool - take));
  }
}

/** Склады FBO для пула «путь»: профиль + склады списания из очереди поставок. */
async function resolveFboIncomingWarehouseIds(profileId, queuesByProduct = null) {
  const whs = [...(await getFboSourceWarehouseIds(profileId))];
  if (queuesByProduct) {
    for (const queue of queuesByProduct.values()) {
      for (const row of queue || []) {
        const wh = normalizeWarehouseId(row.deduction_warehouse_id);
        if (wh != null && !whs.includes(wh)) whs.push(wh);
      }
    }
  }
  return whs;
}

function takeFromStockPoolsMaps(stockPools, onHandByWh, reservedByWh, warehouseIds, need) {
  let reserved = 0;
  let remaining = Math.max(0, Math.floor(Number(need) || 0));
  for (const sourceWh of warehouseIds) {
    if (remaining <= 0) break;
    if (!stockPools.has(sourceWh)) {
      const onHand = onHandByWh?.get(sourceWh) || 0;
      const reservedOnWh = reservedByWh?.get(sourceWh) || 0;
      stockPools.set(sourceWh, Math.max(0, onHand - reservedOnWh));
    }
    const pool = stockPools.get(sourceWh) || 0;
    const take = Math.min(remaining, pool);
    if (take > 0) {
      reserved += take;
      stockPools.set(sourceWh, Math.max(0, pool - take));
      remaining -= take;
    }
  }
  return reserved;
}

function readyAtTs(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

/** Снимать резерв — с самых поздних поставок (обратный порядок очереди). */
function compareSupplyRowsForUnreserve(a, b) {
  const ta = readyAtTs(a?.ready_at);
  const tb = readyAtTs(b?.ready_at);
  // null → в конец (как "самая поздняя / неизвестная")
  const na = ta == null;
  const nb = tb == null;
  if (na && nb) {
    // fallback по id, чтобы было детерминированно
    const supplyA = Number(a?.fbo_supply_id) || 0;
    const supplyB = Number(b?.fbo_supply_id) || 0;
    if (supplyA !== supplyB) return supplyB - supplyA;
    const ia = Number(a?.supply_item_id) || 0;
    const ib = Number(b?.supply_item_id) || 0;
    return ib - ia;
  }
  if (na) return -1; // a(null) раньше в сортировке DESC (т.е. "снимать первым")
  if (nb) return 1;
  if (ta !== tb) return tb - ta; // поздние раньше
  const supplyA = Number(a?.fbo_supply_id) || 0;
  const supplyB = Number(b?.fbo_supply_id) || 0;
  if (supplyA !== supplyB) return supplyB - supplyA;
  const ia = Number(a?.supply_item_id) || 0;
  const ib = Number(b?.supply_item_id) || 0;
  return ib - ia;
}

async function batchGetFboItemReserveSplits(itemIds) {
  const ids = [...new Set((itemIds || []).map((id) => String(id)).filter(Boolean))];
  const result = new Map();
  if (!ids.length) return result;
  const r = await query(
    `SELECT meta->>'fbo_supply_item_id' AS item_id,
            GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net,
            COALESCE(${FBO_META_ON_HAND_SUM_SQL}, 0)::int AS meta_oh,
            COALESCE(${FBO_META_INCOMING_SUM_SQL}, 0)::int AS meta_inc
     FROM stock_movements
     WHERE type IN ('reserve', 'unreserve')
       AND meta->>'fbo_supply_item_id' = ANY($1::text[])
     GROUP BY meta->>'fbo_supply_item_id'`,
    [ids]
  );
  for (const row of r.rows || []) {
    const itemId = String(row.item_id || '');
    if (!itemId) continue;
    result.set(itemId, splitFboReserveNet(row.net, row.meta_oh, row.meta_inc));
  }
  return result;
}

/** Нетто и метки «нал / путь» отдельно по товару строки (комплект и комплектующие не смешиваются). */
async function batchGetFboItemProductReserveSplits(itemIds) {
  const ids = [...new Set((itemIds || []).map((id) => String(id)).filter(Boolean))];
  const result = new Map();
  if (!ids.length) return result;
  const r = await query(
    `SELECT meta->>'fbo_supply_item_id' AS item_id,
            product_id,
            GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net,
            COALESCE(${FBO_META_ON_HAND_SUM_SQL}, 0)::int AS meta_oh,
            COALESCE(${FBO_META_INCOMING_SUM_SQL}, 0)::int AS meta_inc
     FROM stock_movements
     WHERE type IN ('reserve', 'unreserve')
       AND meta->>'fbo_supply_item_id' = ANY($1::text[])
     GROUP BY meta->>'fbo_supply_item_id', product_id`,
    [ids]
  );
  for (const row of r.rows || []) {
    const itemId = String(row.item_id || '');
    const productId = Number(row.product_id);
    if (!itemId || !Number.isFinite(productId)) continue;
    if (!result.has(itemId)) result.set(itemId, new Map());
    result.get(itemId).set(productId, splitFboReserveNet(row.net, row.meta_oh, row.meta_inc));
  }
  return result;
}

/**
 * Резерв с наличия по строке поставки и товару (комплект и комплектующее не смешиваются).
 * @returns {Promise<Map<string, number>>} ключ `${supplyItemId}:${productId}`
 */
export async function batchGetSupplyItemOnHandReserve(itemIds, warehouseId) {
  const ids = [
    ...new Set((itemIds || []).map((id) => String(id)).filter((id) => /^\d+$/.test(id))),
  ];
  const result = new Map();
  if (!ids.length) return result;
  const params = [ids];
  let whSql = '';
  const wid = normalizeWarehouseId(warehouseId);
  if (wid != null) {
    params.push(wid);
    whSql = ` AND warehouse_id = $${params.length}`;
  }
  const r = await query(
    `SELECT meta->>'fbo_supply_item_id' AS item_id,
            product_id,
            GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net,
            COALESCE(${FBO_META_ON_HAND_SUM_SQL}, 0)::int AS meta_oh,
            COALESCE(${FBO_META_INCOMING_SUM_SQL}, 0)::int AS meta_inc
     FROM stock_movements
     WHERE type IN ('reserve', 'unreserve')
       AND meta->>'fbo_supply_item_id' = ANY($1::text[])
       ${whSql}
     GROUP BY meta->>'fbo_supply_item_id', product_id`,
    params
  );
  for (const row of r.rows || []) {
    const itemId = String(row.item_id || '');
    const productId = Number(row.product_id);
    if (!itemId || !Number.isFinite(productId)) continue;
    const split = splitFboReserveNet(row.net, row.meta_oh, row.meta_inc);
    result.set(`${itemId}:${productId}`, Math.max(0, split.onHand));
  }
  return result;
}

let fboSupplyReserveServiceRef = null;

function scheduleFboIncomingBackfill(productId, profileId) {
  const pid = Number(productId);
  if (!Number.isFinite(pid) || pid < 1 || !fboSupplyReserveServiceRef) return;
  const now = Date.now();
  if (now - (incomingBackfillAt.get(pid) || 0) < 60_000) return;
  incomingBackfillAt.set(pid, now);
  fboSupplyReserveServiceRef.onSupplyStockEvent(pid, null, { profileId }).catch((err) => {
    logFboReserveFailure(`incoming backfill product ${pid}`, err);
  });
}

async function readFboItemReserveSplit(productId, supplyItemId, warehouseId) {
  const pid = Number(productId);
  const itemId = String(supplyItemId ?? '').trim();
  if (!Number.isFinite(pid) || pid < 1 || !itemId) return { onHand: 0, incoming: 0, net: 0 };
  const params = [pid, itemId];
  let whSql = '';
  const wid = normalizeWarehouseId(warehouseId);
  if (wid != null) {
    params.push(wid);
    whSql = ` AND warehouse_id = $${params.length}`;
  }
  const r = await query(
    `SELECT GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net,
            COALESCE(${FBO_META_ON_HAND_SUM_SQL}, 0)::int AS meta_oh,
            COALESCE(${FBO_META_INCOMING_SUM_SQL}, 0)::int AS meta_inc
     FROM stock_movements
     WHERE product_id = $1
       AND type IN ('reserve', 'unreserve')
       AND meta->>'fbo_supply_item_id' = $2${whSql}`,
    params
  );
  const row = r.rows?.[0] || {};
  return splitFboReserveNet(row.net, row.meta_oh, row.meta_inc);
}

/** Нетто резерва, поставленного закупкой из расчёта. Ключ: itemId:productId:warehouseId. */
async function loadFboPurchaseLocksByItems(itemIds) {
  const ids = [...new Set((itemIds || []).map((id) => String(id ?? '').trim()).filter(Boolean))];
  const result = new Map();
  if (!ids.length) return result;
  const r = await query(
    `SELECT product_id,
            COALESCE(meta->>'fbo_supply_item_id', '') AS item_id,
            warehouse_id,
            GREATEST(0, COALESCE(SUM(
              CASE
                WHEN COALESCE(meta->>'fbo_purchase_lock', '') IN ('true', '1')
                  THEN (${NET_RESERVED_MOVEMENT_ROW_CASE_SQL})
                ELSE 0
              END
            ), 0))::int AS locked
     FROM stock_movements
     WHERE type IN ('reserve', 'unreserve')
       AND meta->>'fbo_supply_item_id' = ANY($1::text[])
     GROUP BY product_id, 2, warehouse_id`,
    [ids]
  );
  for (const row of r.rows || []) {
    const wh = normalizeWarehouseId(row.warehouse_id);
    const locked = Number(row.locked) || 0;
    if (locked <= 0 || wh == null) continue;
    result.set(`${row.item_id}:${Number(row.product_id)}:${wh}`, locked);
  }
  return result;
}

/**
 * Резерв другой поставки не снимаем ради этой закупки.
 * Свободный остаток строка берёт сама; чужое уже зарезервированное остаётся на месте.
 */
async function reclaimFboReserveForPurchase() {
  return 0;
}

/**
 * Уже стоящий на строке резерв помечаем закупкой, не снимая его с поставки.
 * Сплит «нал / путь» сохраняем. Если повторный резерв не встал — возвращаем как было.
 */
async function relockHeldAsPurchase({
  productId,
  warehouseId,
  supplyId,
  supplyItemId,
  held,
  stamp,
  reason,
  extraMeta,
}) {
  const qty = Math.max(0, Math.floor(Number(stamp) || 0));
  if (qty < 1 || warehouseId == null) return 0;
  const split = allocateFboUnreserveSplit(qty, held);
  await applyFboReserveDelta({
    productId,
    warehouseId,
    supplyId,
    supplyItemId,
    delta: -qty,
    fromOnHand: split.onHand,
    fromIncoming: split.incoming,
    reason,
    extraMeta: { fbo_purchase_relock: true },
  });
  try {
    await applyFboReserveDelta({
      productId,
      warehouseId,
      supplyId,
      supplyItemId,
      delta: qty,
      fromOnHand: split.onHand,
      fromIncoming: split.incoming,
      reason,
      extraMeta,
    });
  } catch (err) {
    await applyFboReserveDelta({
      productId,
      warehouseId,
      supplyId,
      supplyItemId,
      delta: qty,
      fromOnHand: split.onHand,
      fromIncoming: split.incoming,
      reason,
      extraMeta: { fbo_purchase_relock_restore: true },
    }).catch((restoreErr) => {
      logFboReserveFailure(`relock restore item ${supplyItemId}`, restoreErr);
    });
    throw err;
  }
  return qty;
}

/** Нетто «в пути» заказов на складе. Корзина — заказ, не общая куча без item_id. */
async function orderIncomingReservedOnWarehouses(productId, warehouseIds) {
  const pid = Number(productId);
  const whs = normalizeWarehouseIdList(warehouseIds);
  const result = new Map();
  if (!Number.isFinite(pid) || pid < 1 || !whs.length) return result;
  const r = await query(
    `SELECT warehouse_id,
            COALESCE(SUM(LEAST(GREATEST(net, 0), GREATEST(inc_meta, 0))), 0)::int AS inc
     FROM (
       SELECT warehouse_id,
              COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0)::int AS net,
              COALESCE(SUM(CASE
                WHEN type = 'reserve' THEN COALESCE(NULLIF(TRIM(meta->>'reserve_from_incoming'), '')::int, 0)
                WHEN type = 'unreserve' THEN -COALESCE(NULLIF(TRIM(meta->>'reserve_from_incoming'), '')::int, 0)
                ELSE 0
              END), 0)::int AS inc_meta
       FROM stock_movements
       WHERE product_id = $1
         AND warehouse_id = ANY($2::bigint[])
         AND type IN ('reserve', 'unreserve')
         AND COALESCE(meta->>'order_id', '') <> ''
         AND COALESCE(meta->>'fbo_supply_id', '') = ''
       GROUP BY warehouse_id, COALESCE(meta->>'order_id', '')
     ) buckets
     GROUP BY warehouse_id`,
    [pid, whs]
  );
  for (const row of r.rows || []) {
    const wh = normalizeWarehouseId(row.warehouse_id);
    if (wh == null) continue;
    result.set(wh, Math.max(0, Number(row.inc) || 0));
  }
  return result;
}

async function loadWarehouseReserveSplits(productId, warehouseIds) {
  const pid = Number(productId);
  const whs = normalizeWarehouseIdList(warehouseIds);
  const result = new Map();
  if (!Number.isFinite(pid) || pid < 1 || !whs.length) return result;
  const r = await query(
    `SELECT warehouse_id,
            COALESCE(meta->>'fbo_supply_item_id', '') AS item_id,
            GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net,
            ${FBO_META_ON_HAND_SUM_SQL}::int AS meta_oh,
            ${FBO_META_INCOMING_SUM_SQL}::int AS meta_inc
     FROM stock_movements
     WHERE product_id = $1
       AND warehouse_id = ANY($2::bigint[])
       AND type IN ('reserve', 'unreserve')
     GROUP BY warehouse_id, COALESCE(meta->>'fbo_supply_item_id', '')`,
    [pid, whs]
  );
  for (const row of r.rows || []) {
    const wh = normalizeWarehouseId(row.warehouse_id);
    if (wh == null) continue;
    if (!result.has(wh)) result.set(wh, new Map());
    result.get(wh).set(String(row.item_id || ''), {
      net: Number(row.net) || 0,
      metaOh: Number(row.meta_oh) || 0,
      metaInc: Number(row.meta_inc) || 0,
    });
  }
  return result;
}

/**
 * План резерва обычного SKU: нал, затем «в пути» на складе списания строки.
 * Свой резерв очереди (в том числе на чужом складе) возвращается в пул — как после снятия.
 */
async function planNonKitFboQueue(productId, queue, profileDeductionWh) {
  const byItem = new Map();
  const freeByWarehouse = new Map();
  const rows = queue || [];
  if (!rows.length) return { byItem, freeByWarehouse, matches: false };

  const whIds = [
    ...new Set(
      rows
        .map((row) =>
          resolveFboDeductionWarehouseIdForRow(profileDeductionWh, row.deduction_warehouse_id)
        )
        .filter((wh) => wh != null)
    ),
  ];
  if (!whIds.length) {
    for (const row of rows) {
      byItem.set(String(row.supply_item_id), {
        onHand: 0,
        incoming: 0,
        currentOnHand: 0,
        currentIncoming: 0,
        foreign: 0,
      });
    }
    return { byItem, freeByWarehouse, matches: false };
  }

  const [splitsByWh, purchaseLocks, orderIncomingByWh] = await Promise.all([
    loadWarehouseReserveSplits(productId, whIds),
    loadFboPurchaseLocksByItems(rows.map((row) => row.supply_item_id)),
    orderIncomingReservedOnWarehouses(productId, whIds),
  ]);
  const snaps = await Promise.all(
    whIds.map(async (wh) => {
      const snap = await getProductSupplySnapshotWithClient(null, productId, { warehouseId: wh });
      return [wh, snap];
    })
  );
  const snapByWh = new Map(snaps);

  const rowsByWh = new Map();
  for (const row of rows) {
    const wh = resolveFboDeductionWarehouseIdForRow(profileDeductionWh, row.deduction_warehouse_id);
    const itemId = String(row.supply_item_id);
    let currentOnHand = 0;
    let currentIncoming = 0;
    let foreign = 0;
    if (wh != null) {
      const onWh = splitsByWh.get(wh)?.get(itemId);
      if (onWh) {
        const parts = splitFboReserveNet(onWh.net, onWh.metaOh, onWh.metaInc);
        currentOnHand = parts.onHand;
        currentIncoming = parts.incoming;
      }
      for (const [splitWh, bucket] of splitsByWh) {
        if (splitWh === wh) continue;
        const other = bucket.get(itemId);
        if (!other) continue;
        const parts = splitFboReserveNet(other.net, other.metaOh, other.metaInc);
        foreign += parts.onHand + parts.incoming;
      }
    }
    byItem.set(itemId, {
      onHand: 0,
      incoming: 0,
      currentOnHand,
      currentIncoming,
      foreign,
      warehouseId: wh,
    });
    if (wh == null) continue;
    if (!rowsByWh.has(wh)) rowsByWh.set(wh, []);
    rowsByWh.get(wh).push(row);
  }

  for (const [wh, whRows] of rowsByWh) {
    const snap = snapByWh.get(wh) || { onHand: 0, incoming: 0, reserved: 0 };
    const bucket = splitsByWh.get(wh) || new Map();
    const queueIds = new Set(whRows.map((row) => String(row.supply_item_id)));
    let queueNet = 0;
    for (const row of whRows) {
      const cur = byItem.get(String(row.supply_item_id));
      queueNet += (cur?.currentOnHand || 0) + (cur?.currentIncoming || 0);
    }
    let othersIncoming = 0;
    for (const [itemId, cell] of bucket) {
      // Пустой item_id — это заказы и безымянные движения, не строка поставки.
      // Их «в пути» считаем отдельно по заказу, иначе грязная meta съедает метку.
      if (!itemId || queueIds.has(itemId)) continue;
      const parts = splitFboReserveNet(cell.net, cell.metaOh, cell.metaInc);
      othersIncoming += parts.incoming;
    }
    othersIncoming += orderIncomingByWh.get(wh) || 0;
    const othersNet = Math.max(0, (Number(snap.reserved) || 0) - queueNet);
    othersIncoming = Math.min(othersIncoming, othersNet);
    const othersOnHand = Math.max(0, othersNet - othersIncoming);
    const pinnedByItem = new Map();
    for (const row of whRows) {
      const id = String(row.supply_item_id);
      const locked = purchaseLocks.get(`${id}:${Number(productId)}:${wh}`) || 0;
      if (locked > 0) pinnedByItem.set(id, locked);
    }
    let queueOnHand = 0;
    let queueIncoming = 0;
    for (const row of whRows) {
      const cur = byItem.get(String(row.supply_item_id));
      queueOnHand += cur?.currentOnHand || 0;
      queueIncoming += cur?.currentIncoming || 0;
    }
    freeByWarehouse.set(wh, {
      onHand: Math.max(0, Math.floor(Number(snap.onHand) || 0) - othersOnHand - queueOnHand),
      incoming: Math.max(0, Math.floor(Number(snap.incoming) || 0) - othersIncoming - queueIncoming),
    });
    const planned = planFboWarehouseReserve(whRows, {
      onHand: snap.onHand,
      incoming: snap.incoming,
      othersOnHand,
      othersIncoming,
      pinnedByItem,
    });
    for (const cell of planned) {
      const prev = byItem.get(cell.supplyItemId) || {};
      byItem.set(cell.supplyItemId, {
        ...prev,
        onHand: cell.onHand,
        incoming: cell.incoming,
      });
    }
  }

  let matches = true;
  for (const row of rows) {
    const cur = byItem.get(String(row.supply_item_id));
    if (!cur || cur.foreign > 0) {
      matches = false;
      break;
    }
    if ((cur.currentOnHand || 0) !== (cur.onHand || 0) || (cur.currentIncoming || 0) !== (cur.incoming || 0)) {
      matches = false;
      break;
    }
  }
  return { byItem, matches, purchaseLocks, freeByWarehouse };
}

async function applyFboReserveDelta({
  productId,
  warehouseId,
  supplyId,
  supplyItemId,
  delta,
  reason,
  extraMeta = {},
  fromOnHand = null,
  fromIncoming = null,
}) {
  const d = Math.floor(Number(delta) || 0);
  if (d === 0) return;
  const wid = normalizeWarehouseId(warehouseId);
  const meta = {
    warehouse_id: wid ?? warehouseId,
    fbo_supply_id: String(supplyId),
    fbo_supply_item_id: String(supplyItemId),
    ...(wid != null ? { strict_warehouse: true } : {}),
    ...extraMeta,
  };
  const explicitSplit = fromOnHand != null || fromIncoming != null;
  if (explicitSplit) {
    meta.reserve_from_on_hand = Math.max(0, Math.floor(Number(fromOnHand) || 0));
    meta.reserve_from_incoming = Math.max(0, Math.floor(Number(fromIncoming) || 0));
  }
  if (d > 0) {
    if (!explicitSplit) {
      meta.reserve_from_on_hand = d;
      meta.reserve_from_incoming = 0;
    }
    await stockMovementsService.applyChange(productId, {
      delta: -d,
      type: 'reserve',
      reason,
      meta,
    });
    return;
  }
  if (meta.reserve_from_on_hand == null && meta.reserve_from_incoming == null) {
    const current = await readFboItemReserveSplit(productId, supplyItemId, wid);
    const split = allocateFboUnreserveSplit(Math.abs(d), current);
    meta.reserve_from_on_hand = split.onHand;
    meta.reserve_from_incoming = split.incoming;
  }
  await stockMovementsService.applyChange(productId, {
    delta: Math.abs(d),
    type: 'unreserve',
    reason,
    meta,
  });
}

function mapFboItemReserveRows(rows) {
  return (rows || [])
    .map((row) => ({
      productId: Number(row.product_id),
      warehouseId: normalizeWarehouseId(row.warehouse_id),
      net: parseInt(row.net ?? 0, 10) || 0,
    }))
    .filter(
      (row) =>
        Number.isFinite(row.productId) && row.productId > 0 && row.warehouseId != null && row.net > 0
    );
}

/** Нетто-резерв по строке FBO в разрезе товара и склада (включая комплектующие). */
async function getFboItemReserveNetByProductWarehouse(fboSupplyItemId, client = null) {
  const itemId = String(fboSupplyItemId ?? '').trim();
  if (!itemId) return [];
  const batch = await batchGetFboItemReserveNetByProductWarehouse([itemId], client);
  return batch.get(itemId) || [];
}

/** Пакет: нетто-резерв по строкам FBO → Map item_id → [{ productId, warehouseId, net }]. */
async function batchGetFboItemReserveNetByProductWarehouse(itemIds, client = null) {
  const ids = [...new Set((itemIds || []).map((id) => String(id)).filter(Boolean))];
  const result = new Map();
  if (!ids.length) return result;

  const run = client?.query ? client.query.bind(client) : query;
  const r = await run(
    `SELECT meta->>'fbo_supply_item_id' AS supply_item_id,
            product_id,
            warehouse_id,
            GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
     FROM stock_movements
     WHERE meta->>'fbo_supply_item_id' = ANY($1::text[])
       AND type IN ('reserve', 'unreserve')
     GROUP BY meta->>'fbo_supply_item_id', product_id, warehouse_id
     HAVING GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0)) > 0`,
    [ids]
  );
  for (const itemId of ids) {
    result.set(itemId, []);
  }
  for (const row of r.rows || []) {
    const itemId = String(row.supply_item_id);
    if (!result.has(itemId)) result.set(itemId, []);
    result.get(itemId).push(...mapFboItemReserveRows([row]));
  }
  return result;
}

function buildWarehouseCandidates(deductionWarehouseId, stockWarehouseIds) {
  const primary = normalizeWarehouseId(deductionWarehouseId);
  if (primary != null) return [primary];
  return normalizeWarehouseIdList(stockWarehouseIds);
}

async function createKitFboReserveSimulator(kitId, stockWarehouseIds) {
  return buildKitStockPoolsForWarehouses(kitId, stockWarehouseIds);
}

/** Комплектующие нескольких комплектов — один запрос. */
async function batchGetKitComponentsMap(kitIds) {
  const ids = [...new Set((kitIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const result = new Map();
  if (!ids.length) return result;
  const r = await query(
    `SELECT kit_product_id, component_product_id, quantity
     FROM kit_components
     WHERE kit_product_id = ANY($1::bigint[])
     ORDER BY kit_product_id, component_product_id`,
    [ids]
  );
  for (const row of r.rows || []) {
    const kid = Number(row.kit_product_id);
    if (!result.has(kid)) result.set(kid, []);
    result.get(kid).push({
      component_product_id: Number(row.component_product_id),
      quantity: Math.max(1, parseInt(row.quantity, 10) || 1),
    });
  }
  for (const [kid, comps] of result) {
    result.set(kid, aggregateKitComponents(comps));
  }
  return result;
}

/** Пул комплекта из предзагруженных on_hand / reserved (без N+1 запросов). */
function buildKitStockPoolsFromMaps(
  kitId,
  components,
  stockWarehouseIds,
  onHandByProductWh,
  reservedByProductWh
) {
  const whs = normalizeWarehouseIdList(stockWarehouseIds);
  const comps = Array.isArray(components) ? components : [];
  let wholeRemaining = 0;
  const kitOnHand = onHandByProductWh?.get(Number(kitId)) || new Map();
  const kitReserved = reservedByProductWh?.get(Number(kitId)) || new Map();
  for (const wh of whs) {
    wholeRemaining += Math.max(0, (kitOnHand.get(wh) || 0) - (kitReserved.get(wh) || 0));
  }
  const componentPools = new Map();
  for (const c of comps) {
    const pid = Number(c.component_product_id);
    if (!Number.isFinite(pid) || pid < 1) continue;
    const byWh = onHandByProductWh?.get(pid) || new Map();
    const resByWh = reservedByProductWh?.get(pid) || new Map();
    let pool = 0;
    for (const wh of whs) {
      pool += Math.max(0, (byWh.get(wh) || 0) - (resByWh.get(wh) || 0));
    }
    componentPools.set(pid, pool);
  }
  return { components: comps, wholeRemaining, componentPools };
}

/** Пул целых комплектов и комплектующих по нескольким складам-источникам FBO. */
async function buildKitStockPoolsForWarehouses(kitId, stockWarehouseIds) {
  const whs = normalizeWarehouseIdList(stockWarehouseIds);
  const components = await getKitComponents(kitId);
  if (!whs.length) {
    return { components, wholeRemaining: 0, componentPools: new Map() };
  }
  const pids = [
    Number(kitId),
    ...components
      .map((c) => Number(c.component_product_id))
      .filter((id) => Number.isFinite(id) && id > 0),
  ];
  const [onHandByProductWh, reservedByProductWh] = await Promise.all([
    batchGetWarehouseOnHand(pids, whs),
    batchGetNetReservedOnWarehouses(pids, whs),
  ]);
  return buildKitStockPoolsFromMaps(
    kitId,
    components,
    whs,
    onHandByProductWh,
    reservedByProductWh
  );
}

/**
 * Остаток собираемых комплектов по нескольким SKU одним проходом снимков.
 * Раньше каждый комплект заново читал склады — на сборке поставки это занимало секунды.
 */
async function computeKitOnHandTotals(kitIds, warehouseIds, kitComponentsByKit) {
  const totals = new Map();
  const ids = [...new Set((kitIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  if (!ids.length) return totals;
  const whs = normalizeWarehouseIdList(warehouseIds);
  if (!whs.length) {
    for (const kitId of ids) {
      const breakdownKit = await computeKitReservableBreakdown(kitId, { warehouseId: null });
      totals.set(kitId, Number(breakdownKit.total) || 0);
    }
    return totals;
  }
  const allPids = [];
  for (const kitId of ids) {
    allPids.push(kitId);
    for (const component of kitComponentsByKit.get(kitId) || []) {
      const cid = Number(component.component_product_id);
      if (cid > 0) allPids.push(cid);
    }
  }
  const uniquePids = [...new Set(allPids)];
  const snapshots = new Map();
  const chunkSize = 40;
  for (let i = 0; i < uniquePids.length; i += chunkSize) {
    const part = await loadSupplySnapshots(uniquePids.slice(i, i + chunkSize), whs);
    for (const [key, snap] of part) snapshots.set(key, snap);
  }
  for (const kitId of ids) {
    const components = kitComponentsByKit.get(kitId) || [];
    const whole = sumFreePoolsFromSnapshots(kitId, whs, snapshots);
    const onHandPools = new Map();
    const combinedPools = new Map();
    for (const component of components) {
      const cid = Number(component.component_product_id);
      if (!Number.isFinite(cid) || cid < 1) continue;
      const pools = sumFreePoolsFromSnapshots(cid, whs, snapshots);
      onHandPools.set(cid, pools.onHand);
      combinedPools.set(cid, pools.onHand + pools.incoming);
    }
    const fromComponentsOnHand = computeAssemblableFromComponentPoolMap(components, onHandPools);
    const fromComponents = computeAssemblableFromComponentPoolMap(components, combinedPools);
    const fromComponentsIncoming = Math.max(0, fromComponents - fromComponentsOnHand);
    const allocCap = allocateKitReservePriority(
      9999,
      {
        wholeReserveAvail: whole.onHand,
        wholeIncomingAvail: whole.incoming,
        fromComponents,
        fromComponentsOnHand,
        fromComponentsIncoming,
        physicalOnHand: whole.onHand,
      },
      { allowIncoming: true }
    );
    totals.set(kitId, Number(allocCap.kitsToReserve) || 0);
  }
  return totals;
}

async function loadSupplySnapshots(productIds, warehouseIds) {
  const pids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const whs = normalizeWarehouseIdList(warehouseIds);
  const entries = [];
  for (const pid of pids) {
    for (const wh of whs) {
      entries.push(
        getProductSupplySnapshotWithClient(null, pid, { warehouseId: wh }).then((snap) => [
          `${pid}:${wh}`,
          snap,
        ])
      );
    }
  }
  return new Map(await Promise.all(entries));
}

/** Свободный нал и «в пути» по складам. queueNetByWh — нетто, которое wipe вернёт в пул. */
function sumFreePoolsFromSnapshots(productId, warehouseIds, snapshots, queueNetByWh = null) {
  let onHand = 0;
  let incoming = 0;
  for (const wh of warehouseIds) {
    const snap = snapshots.get(`${Number(productId)}:${wh}`) || { onHand: 0, incoming: 0, reserved: 0 };
    const pools = freePoolsReturningQueueNet(snap, queueNetByWh?.get(wh) || 0);
    onHand += pools.onHand;
    incoming += pools.incoming;
  }
  return { onHand, incoming };
}

async function computeKitReservableBreakdownForWarehouseIds(kitId, warehouseIds) {
  const whs = normalizeWarehouseIdList(warehouseIds);
  const empty = {
    wholeAvail: 0,
    wholeReserveAvail: 0,
    wholeIncomingAvail: 0,
    fromComponents: 0,
    fromComponentsOnHand: 0,
    fromComponentsIncoming: 0,
    total: 0,
    physicalOnHand: 0,
  };
  if (!whs.length) return empty;

  const components = await getKitComponents(kitId);
  const productIds = [
    Number(kitId),
    ...components.map((c) => Number(c.component_product_id)).filter((id) => id > 0),
  ];
  const snapshots = await loadSupplySnapshots(productIds, whs);
  const whole = sumFreePoolsFromSnapshots(kitId, whs, snapshots);
  const onHandPools = new Map();
  const combinedPools = new Map();
  for (const component of components) {
    const cid = Number(component.component_product_id);
    if (!Number.isFinite(cid) || cid < 1) continue;
    const pools = sumFreePoolsFromSnapshots(cid, whs, snapshots);
    onHandPools.set(cid, pools.onHand);
    combinedPools.set(cid, pools.onHand + pools.incoming);
  }
  const fromComponentsOnHand = computeAssemblableFromComponentPoolMap(components, onHandPools);
  const fromComponents = computeAssemblableFromComponentPoolMap(components, combinedPools);
  const fromComponentsIncoming = Math.max(0, fromComponents - fromComponentsOnHand);
  const allocCap = allocateKitReservePriority(
    9999,
    {
      wholeReserveAvail: whole.onHand,
      wholeIncomingAvail: whole.incoming,
      fromComponents,
      fromComponentsOnHand,
      fromComponentsIncoming,
      physicalOnHand: whole.onHand,
    },
    { allowIncoming: true }
  );
  return {
    wholeAvail: whole.onHand + whole.incoming,
    wholeReserveAvail: whole.onHand,
    wholeIncomingAvail: whole.incoming,
    fromComponents,
    fromComponentsOnHand,
    fromComponentsIncoming,
    total: allocCap.kitsToReserve,
    physicalOnHand: whole.onHand,
  };
}

/** Пишет резерв по складам: сначала свободный нал, остаток — с пути. */
async function applySplitReserveAcrossWarehouses({
  productId,
  need,
  warehouses,
  supplyId,
  supplyItemId,
  reason,
  extraMeta,
}) {
  let left = Math.max(0, Math.floor(Number(need) || 0));
  for (const wh of warehouses) {
    if (left <= 0) break;
    const snap = await getProductSupplySnapshotWithClient(null, productId, { warehouseId: wh });
    const freeOnHand = onHandHeadroomFromSnap(snap);
    const freeIncoming = freeIncomingFromSupply({
      onHand: snap.onHand,
      incoming: snap.incoming,
      reserved: snap.reserved,
    });
    const takeOnHand = Math.min(left, freeOnHand);
    const takeIncoming = Math.min(left - takeOnHand, freeIncoming);
    const add = takeOnHand + takeIncoming;
    if (add <= 0) continue;
    await applyFboReserveDelta({
      productId,
      warehouseId: wh,
      supplyId,
      supplyItemId,
      delta: add,
      reason,
      extraMeta,
      fromOnHand: takeOnHand,
      fromIncoming: takeIncoming,
    });
    left -= add;
  }
  return Math.max(0, Math.floor(Number(need) || 0) - left);
}

/** Свободный нал и «в пути», если нетто очереди уже снято (как после wipe). */
export function freePoolsReturningQueueNet(snap, queueNet = 0) {
  const onHand = Math.max(0, Math.floor(Number(snap?.onHand) || 0));
  const incoming = Math.max(0, Math.floor(Number(snap?.incoming) || 0));
  const reserved = Math.max(
    0,
    Math.floor(Number(snap?.reserved) || 0) - Math.max(0, Math.floor(Number(queueNet) || 0))
  );
  return {
    onHand: Math.max(0, onHand - Math.min(reserved, onHand)),
    incoming: freeIncomingFromSupply({ onHand, incoming, reserved }),
  };
}

function onHandHeadroomFromSnap(snap) {
  const onHand = Math.max(0, Math.floor(Number(snap?.onHand) || 0));
  const reserved = Math.max(0, Math.floor(Number(snap?.reserved) || 0));
  return Math.max(0, onHand - Math.min(reserved, onHand));
}

/**
 * FIFO комплекта: сначала нал, затем «в пути» (целый SKU, потом комплектующие).
 * Пулы incoming уменьшаются отдельно, чтобы следующая строка не заняла их повторно.
 */
export function simulateKitReserveFromPools(sim, wanted, allocOut = null) {
  const qty = Math.max(0, parseInt(wanted, 10) || 0);
  if (qty <= 0 || !sim) return 0;
  const components = sim.components || [];
  const onHandAssemblable = computeAssemblableFromComponentPoolMap(components, sim.componentPools);
  const combined = new Map();
  for (const component of components) {
    const id = Number(component.component_product_id);
    if (!Number.isFinite(id) || id < 1) continue;
    const onHand = Math.max(0, Number(sim.componentPools?.get(id)) || 0);
    const incoming = Math.max(0, Number(sim.componentIncomingPools?.get(id)) || 0);
    combined.set(id, onHand + incoming);
  }
  const totalAssemblable = computeAssemblableFromComponentPoolMap(components, combined);
  const incomingAssemblable = Math.max(0, totalAssemblable - onHandAssemblable);
  const alloc = allocateKitReservePriority(
    qty,
    {
      wholeReserveAvail: sim.wholeRemaining,
      wholeIncomingAvail: sim.wholeIncomingRemaining || 0,
      fromComponents: totalAssemblable,
      fromComponentsOnHand: onHandAssemblable,
      fromComponentsIncoming: incomingAssemblable,
      physicalOnHand: sim.wholeRemaining,
    },
    { allowIncoming: true }
  );
  if (alloc.fromWholeOnHand > 0) {
    sim.wholeRemaining = Math.max(0, sim.wholeRemaining - alloc.fromWholeOnHand);
  }
  if (alloc.fromWholeIncoming > 0) {
    sim.wholeIncomingRemaining = Math.max(0, (sim.wholeIncomingRemaining || 0) - alloc.fromWholeIncoming);
  }
  if (alloc.fromComponents > 0) {
    const compMap = buildKitComponentQtyMap(components, alloc.fromComponents);
    for (const [compId, compQty] of compMap) {
      const onHand = Math.max(0, Number(sim.componentPools?.get(compId)) || 0);
      const takeOnHand = Math.min(compQty, onHand);
      componentPoolsDecrement(sim.componentPools, compId, takeOnHand);
      const takeIncoming = compQty - takeOnHand;
      if (takeIncoming > 0) componentPoolsDecrement(sim.componentIncomingPools, compId, takeIncoming);
    }
  }
  if (allocOut && typeof allocOut === 'object') Object.assign(allocOut, alloc);
  return alloc.kitsToReserve;
}

function poolQty(pools, productId) {
  if (!pools) return 0;
  if (typeof pools.get === 'function') return Math.max(0, Number(pools.get(productId)) || 0);
  return Math.max(0, Number(pools[productId]) || 0);
}

/**
 * Добор резерва строки комплекта.
 * Уже лежащие на строке комплектующие входят в расчёт: свободная вторая деталь
 * закрывает комплект, даже если первая деталь целиком в резерве этой строки.
 * После полных комплектов свободные штуки комплектующих закрепляются за строкой
 * до её количества.
 */
export function planKitLineReserveTopUp({
  lineQty,
  components = [],
  heldWhole = 0,
  heldPieces = null,
  freeWholeOnHand = 0,
  freeWholeIncoming = 0,
  freeOnHand = null,
  freeIncoming = null,
} = {}) {
  const qty = Math.max(0, parseInt(lineQty, 10) || 0);
  const wholeHeld = Math.min(qty, Math.max(0, Math.floor(Number(heldWhole) || 0)));
  const addWhole = Math.min(
    Math.max(0, qty - wholeHeld),
    Math.max(0, Math.floor(Number(freeWholeOnHand) || 0)) +
      Math.max(0, Math.floor(Number(freeWholeIncoming) || 0))
  );
  const slots = Math.max(0, qty - wholeHeld - addWhole);
  const addByComponent = new Map();
  if (slots < 1 || !components.length) {
    return { addWhole, addByComponent, slots };
  }

  const combinedPools = new Map();
  for (const component of components) {
    const cid = Number(component.component_product_id);
    if (!Number.isFinite(cid) || cid < 1) continue;
    const held = poolQty(heldPieces, cid);
    const onHand = poolQty(freeOnHand, cid);
    const incoming = poolQty(freeIncoming, cid);
    combinedPools.set(cid, held + onHand + incoming);
    addByComponent.set(cid, 0);
  }

  const heldCompKits = computeAssemblableFromComponentPoolMap(
    components,
    new Map(
      [...addByComponent.keys()].map((cid) => [cid, poolQty(heldPieces, cid)])
    )
  );
  const assemblable = computeAssemblableFromComponentPoolMap(components, combinedPools);
  const completeTarget = Math.min(slots, Math.max(heldCompKits, assemblable));

  for (const component of components) {
    const cid = Number(component.component_product_id);
    if (!Number.isFinite(cid) || cid < 1) continue;
    const per = Math.max(1, Math.floor(Number(component.quantity) || 1));
    const held = poolQty(heldPieces, cid);
    const free = poolQty(freeOnHand, cid) + poolQty(freeIncoming, cid);
    const needForComplete = Math.max(0, completeTarget * per - held);
    const takeComplete = Math.min(needForComplete, free);
    const heldAfter = held + takeComplete;
    const freeLeft = free - takeComplete;
    const needPartial = Math.max(0, slots * per - heldAfter);
    const takePartial = Math.min(needPartial, freeLeft);
    addByComponent.set(cid, takeComplete + takePartial);
  }

  return { addWhole, addByComponent, slots, completeTarget };
}

/** Нетто reserve_from_incoming очереди FBO по товарам на складах списания. */
async function incomingMetaByProductForItems(productIds, warehouseIds, itemIds) {
  const pids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const whs = normalizeWarehouseIdList(warehouseIds);
  const ids = [...new Set((itemIds || []).map((id) => String(id)).filter(Boolean))];
  const result = new Map();
  if (!pids.length || !whs.length || !ids.length) return result;
  const r = await query(
    `SELECT product_id,
            COALESCE(${FBO_META_INCOMING_SUM_SQL}, 0)::int AS meta_inc
     FROM stock_movements
     WHERE type IN ('reserve', 'unreserve')
       AND product_id = ANY($1::bigint[])
       AND warehouse_id = ANY($2::bigint[])
       AND meta->>'fbo_supply_item_id' = ANY($3::text[])
     GROUP BY product_id`,
    [pids, whs, ids]
  );
  for (const row of r.rows || []) {
    result.set(Number(row.product_id), Math.max(0, Number(row.meta_inc) || 0));
  }
  return result;
}

/**
 * true, если текущий нетто-резерв по очереди уже совпадает с тем, что даст wipe+reapply.
 * Тогда движения «Пересчёт −N / Резерв +N» не пишем.
 */
/**
 * Сколько комплектов должна держать каждая строка очереди.
 * Пулы считаются так, будто резерв этой очереди уже свободен, — это цель, не дельта.
 */
async function planKitQueueDesiredUnits(pid, queue, profileDeductionWh) {
  const itemIds = queue.map((row) => String(row.supply_item_id));
  const netsByItem = await batchGetFboItemReserveNetByProductWarehouse(itemIds);
  const current = await batchGetReservedKitUnitsForFboItems(
    queue.map((row) => ({
      kitProductId: pid,
      fboSupplyItemId: row.supply_item_id,
      lineQty: row.quantity,
    }))
  );
  const allWhs = [
    ...new Set(
      queue
        .map((row) =>
          resolveFboDeductionWarehouseIdForRow(profileDeductionWh, row.deduction_warehouse_id)
        )
        .filter((wh) => wh != null)
    ),
  ];
  if (!allWhs.length) return null;

  const components = await getKitComponents(pid);
  const poolPids = [
    Number(pid),
    ...components
      .map((c) => Number(c.component_product_id))
      .filter((id) => Number.isFinite(id) && id > 0),
  ];
  const queueNetByProductWh = new Map();
  let outsideWarehouse = false;
  for (const itemId of itemIds) {
    for (const { productId, warehouseId, net } of netsByItem.get(itemId) || []) {
      if (net <= 0) continue;
      if (warehouseId == null || !allWhs.includes(warehouseId)) {
        outsideWarehouse = true;
        continue;
      }
      const p = Number(productId);
      if (!queueNetByProductWh.has(p)) queueNetByProductWh.set(p, new Map());
      const byWh = queueNetByProductWh.get(p);
      byWh.set(warehouseId, (byWh.get(warehouseId) || 0) + net);
    }
  }
  const snapshots = await loadSupplySnapshots(poolPids, allWhs);
  const poolsFor = (productId) =>
    sumFreePoolsFromSnapshots(
      productId,
      allWhs,
      snapshots,
      queueNetByProductWh.get(Number(productId))
    );
  const componentPools = new Map();
  const componentIncomingPools = new Map();
  const incomingAtStart = new Map();
  for (const c of components) {
    const cid = Number(c.component_product_id);
    if (!Number.isFinite(cid) || cid < 1) continue;
    const pools = poolsFor(cid);
    componentPools.set(cid, pools.onHand);
    componentIncomingPools.set(cid, pools.incoming);
    incomingAtStart.set(cid, pools.incoming);
  }
  const whole = poolsFor(pid);
  incomingAtStart.set(Number(pid), whole.incoming);
  const sim = {
    components,
    wholeRemaining: whole.onHand,
    wholeIncomingRemaining: whole.incoming,
    componentPools,
    componentIncomingPools,
  };
  const desired = new Map();
  const allocByItem = new Map();
  for (const row of queue) {
    const target = Math.max(0, parseInt(row.quantity, 10) || 0);
    const alloc = {};
    const units = simulateKitReserveFromPools(sim, target, alloc);
    const itemId = String(row.supply_item_id);
    desired.set(itemId, units);
    allocByItem.set(itemId, alloc);
  }
  // Полные комплекты уже разложены. Оставшиеся свободные комплектующие
  // закрепляем за строками, которым ещё не хватает штук до количества.
  const desiredPiecesByItem = new Map();
  for (const row of queue) {
    const itemId = String(row.supply_item_id);
    const lineQty = Math.max(0, parseInt(row.quantity, 10) || 0);
    const alloc = allocByItem.get(itemId) || {};
    const fromWhole = Math.max(0, Math.floor(Number(alloc.fromWhole) || 0));
    const fromComp = Math.max(0, Math.floor(Number(alloc.fromComponents) || 0));
    const slots = Math.max(0, lineQty - fromWhole);
    const pieces = new Map();
    for (const component of components) {
      const cid = Number(component.component_product_id);
      if (!Number.isFinite(cid) || cid < 1) continue;
      const per = Math.max(1, Math.floor(Number(component.quantity) || 1));
      const assigned = fromComp * per;
      let need = Math.max(0, slots * per - assigned);
      const onHand = Math.max(0, Number(componentPools.get(cid)) || 0);
      const takeOnHand = Math.min(need, onHand);
      componentPools.set(cid, onHand - takeOnHand);
      need -= takeOnHand;
      const incoming = Math.max(0, Number(componentIncomingPools.get(cid)) || 0);
      const takeIncoming = Math.min(need, incoming);
      componentIncomingPools.set(cid, incoming - takeIncoming);
      pieces.set(cid, assigned + takeOnHand + takeIncoming);
    }
    desiredPiecesByItem.set(itemId, pieces);
  }
  return {
    desired,
    allocByItem,
    desiredPiecesByItem,
    current,
    components,
    poolPids,
    allWhs,
    itemIds,
    incomingAtStart,
    sim,
    outsideWarehouse,
    netsByItem,
  };
}

/**
 * Делит уже записанный резерв комплекта на «нал» и «путь».
 * Целый комплект закрывается остатком SKU комплекта, сборка — комплектующими.
 * Пулы уменьшаются, чтобы следующая строка очереди не получила те же штуки.
 */
export function splitShownKitReserve({
  wholeReserved = 0,
  componentReserved = 0,
  wholePhysicalLeft = null,
  wholeIncomingLeft = null,
  components = [],
  componentPhysicalLeft = new Map(),
  componentFreePools = new Map(),
  componentIncomingPools = new Map(),
} = {}) {
  const wholeNeed = Math.max(0, Math.floor(Number(wholeReserved) || 0));
  const compNeed = Math.max(0, Math.floor(Number(componentReserved) || 0));

  const wholePhys = Math.max(0, Math.floor(Number(wholePhysicalLeft?.value) || 0));
  const wholeFromStock = Math.min(wholeNeed, wholePhys);
  if (wholePhysicalLeft) wholePhysicalLeft.value = wholePhys - wholeFromStock;

  const wholeInc = Math.max(0, Math.floor(Number(wholeIncomingLeft?.value) || 0));
  const wholeFromPath = Math.min(wholeNeed - wholeFromStock, wholeInc);
  if (wholeIncomingLeft) wholeIncomingLeft.value = wholeInc - wholeFromPath;

  let compFromStock = 0;
  let compFromPath = 0;
  if (compNeed > 0 && components.length) {
    const creditedFree = new Map();
    const mixed = new Map();
    for (const c of components) {
      const cid = Number(c.component_product_id);
      if (!Number.isFinite(cid) || cid < 1) continue;
      const per = Math.max(1, Math.floor(Number(c.quantity) || 1));
      const phys = Math.max(0, Number(componentPhysicalLeft.get(cid)) || 0);
      const credit = Math.min(compNeed * per, phys);
      const free = Math.min(phys, (Number(componentFreePools.get(cid)) || 0) + credit);
      creditedFree.set(cid, free);
      mixed.set(cid, free + (Number(componentIncomingPools.get(cid)) || 0));
      componentPhysicalLeft.set(cid, phys - credit);
    }
    const canFree = computeAssemblableFromComponentPoolMap(components, creditedFree);
    const canMixed = computeAssemblableFromComponentPoolMap(components, mixed);
    compFromStock = Math.min(compNeed, canFree);
    compFromPath = Math.min(compNeed - compFromStock, Math.max(0, canMixed - canFree));
    if (compFromPath > 0) {
      takeKitsCoveredByIncomingWithStock(
        components,
        new Map(componentFreePools),
        componentIncomingPools,
        compFromPath
      );
    }
  }

  let reservedFromStock = wholeFromStock + compFromStock;
  let reservedFromIncoming = wholeFromPath + compFromPath;
  const covered = wholeNeed + compNeed;
  const uncovered = Math.max(0, covered - reservedFromStock - reservedFromIncoming);
  const directLeft = Math.max(0, Math.floor(Number(wholeIncomingLeft?.value) || 0));
  const fromDirect = Math.min(uncovered, directLeft);
  if (fromDirect > 0) {
    if (wholeIncomingLeft) wholeIncomingLeft.value = directLeft - fromDirect;
    reservedFromIncoming += fromDirect;
  }

  return { reservedFromStock, reservedFromIncoming };
}

function kitUnitsHeldOnNets(kitId, components, nets) {
  const whole = (nets || [])
    .filter((n) => Number(n.productId) === Number(kitId))
    .reduce((sum, n) => sum + Math.max(0, Number(n.net) || 0), 0);
  let compKits = components?.length ? Infinity : 0;
  for (const c of components || []) {
    const per = Math.max(1, Math.floor(Number(c.quantity) || 1));
    const cid = Number(c.component_product_id);
    const have = (nets || [])
      .filter((n) => Number(n.productId) === cid)
      .reduce((sum, n) => sum + Math.max(0, Number(n.net) || 0), 0);
    compKits = Math.min(compKits, Math.floor(have / per));
  }
  if (compKits === Infinity) compKits = 0;
  return { whole, compKits };
}

/** Снимает только лишние штуки относительно плана строки. Совпадающий резерв не трогает. */
async function releaseKitReserveDownToPlan({
  kitId,
  row,
  components,
  nets,
  extraMeta,
  fromWhole = 0,
  fromComponents = 0,
  desiredPieces = null,
}) {
  const reason = fboReserveReason('rebalance', row.fbo_supply_id, row.external_shipment_number);
  const itemId = String(row.supply_item_id);
  const purchaseLocks = await loadFboPurchaseLocksByItems([itemId]);
  const releasePieces = async (productId, pieces) => {
    let remain = Math.max(0, Math.floor(pieces) || 0);
    for (const net of nets) {
      if (remain <= 0) break;
      if (Number(net.productId) !== Number(productId) || net.net <= 0) continue;
      const locked =
        purchaseLocks.get(`${itemId}:${Number(productId)}:${net.warehouseId}`) || 0;
      const releasable = Math.max(0, net.net - locked);
      const take = Math.min(remain, releasable);
      if (take <= 0) continue;
      await applyFboReserveDelta({
        productId,
        warehouseId: net.warehouseId,
        supplyId: row.fbo_supply_id,
        supplyItemId: row.supply_item_id,
        delta: -take,
        reason,
        extraMeta,
      });
      net.net -= take;
      remain -= take;
    }
  };
  const plannedCompKits = Math.max(0, Math.floor(Number(fromComponents) || 0));
  for (const c of components || []) {
    const per = Math.max(1, Math.floor(Number(c.quantity) || 1));
    const cid = Number(c.component_product_id);
    if (!Number.isFinite(cid) || cid < 1) continue;
    const have = nets
      .filter((n) => Number(n.productId) === cid)
      .reduce((sum, n) => sum + (Number(n.net) || 0), 0);
    const plannedPieces =
      desiredPieces instanceof Map && desiredPieces.has(cid)
        ? Math.max(0, Math.floor(Number(desiredPieces.get(cid)) || 0))
        : plannedCompKits * per;
    const extra = have - plannedPieces;
    if (extra > 0) await releasePieces(cid, extra);
  }
  const wholeHave = nets
    .filter((n) => Number(n.productId) === Number(kitId))
    .reduce((sum, n) => sum + (Number(n.net) || 0), 0);
  const wholeExtra = wholeHave - Math.max(0, Math.floor(Number(fromWhole) || 0));
  if (wholeExtra > 0) await releasePieces(Number(kitId), wholeExtra);
}

async function fboQueueAllocationAlreadyMatches(pid, queue, isKit, profileDeductionWh) {
  if (!queue.length) return false;

  const itemIds = queue.map((row) => String(row.supply_item_id));

  if (isKit) {
    const plan = await planKitQueueDesiredUnits(pid, queue, profileDeductionWh);
    if (!plan || plan.outsideWarehouse) return false;
    for (const row of queue) {
      const id = String(row.supply_item_id);
      if ((plan.desired.get(id) || 0) !== (plan.current.get(id) || 0)) return false;
      const held = kitUnitsHeldOnNets(pid, plan.components, plan.netsByItem.get(id) || []);
      const alloc = plan.allocByItem.get(id) || {};
      const wantWhole = Math.max(0, Math.floor(Number(alloc.fromWhole) || 0));
      const wantComp = Math.max(0, Math.floor(Number(alloc.fromComponents) || 0));
      if (held.whole !== wantWhole || held.compKits !== wantComp) return false;
      const wantPieces = plan.desiredPiecesByItem?.get(id);
      if (wantPieces) {
        for (const component of plan.components || []) {
          const cid = Number(component.component_product_id);
          if (!Number.isFinite(cid) || cid < 1) continue;
          const have = (plan.netsByItem.get(id) || [])
            .filter((net) => Number(net.productId) === cid)
            .reduce((sum, net) => sum + Math.max(0, Number(net.net) || 0), 0);
          if (have !== (wantPieces.get(cid) || 0)) return false;
        }
      }
    }
    const metaIncoming = await incomingMetaByProductForItems(
      plan.poolPids,
      plan.allWhs,
      plan.itemIds
    );
    for (const productId of plan.poolPids) {
      const start = plan.incomingAtStart.get(productId) || 0;
      const left =
        Number(productId) === Number(pid)
          ? plan.sim.wholeIncomingRemaining || 0
          : plan.sim.componentIncomingPools?.get(productId) || 0;
      const planned = Math.max(0, start - left);
      if ((metaIncoming.get(productId) || 0) !== planned) return false;
    }
    return true;
  }

  const netsByItem = await batchGetFboItemReserveNetByProductWarehouse(itemIds);

  const queueWhIds = [
    ...new Set(
      queue
        .map((row) =>
          resolveFboDeductionWarehouseIdForRow(profileDeductionWh, row.deduction_warehouse_id)
        )
        .filter((wh) => wh != null)
    ),
  ];
  if (!queueWhIds.length) return false;

  const [onHandByProductWh, reservedOnWhByProductWh] = await Promise.all([
    batchGetWarehouseOnHand([pid], queueWhIds),
    batchGetNetReservedOnWarehouses([pid], queueWhIds),
  ]);
  const onHandByWh = onHandByProductWh.get(pid) || new Map();
  const reservedByWh = reservedOnWhByProductWh.get(pid) || new Map();

  const queueReservedByWh = new Map();
  const currentByItemWh = new Map();
  for (const row of queue) {
    const itemId = String(row.supply_item_id);
    const rowWh = resolveFboDeductionWarehouseIdForRow(profileDeductionWh, row.deduction_warehouse_id);
    let onCorrectWh = 0;
    for (const { productId, warehouseId, net } of netsByItem.get(itemId) || []) {
      if (Number(productId) !== Number(pid) || net <= 0) continue;
      if (rowWh != null && warehouseId === rowWh) {
        onCorrectWh += net;
        queueReservedByWh.set(rowWh, (queueReservedByWh.get(rowWh) || 0) + net);
      } else if (net > 0) {
        return false;
      }
    }
    currentByItemWh.set(itemId, onCorrectWh);
  }

  const poolByWh = new Map();
  for (const wh of queueWhIds) {
    const onHand = onHandByWh.get(wh) || 0;
    const reservedOnWh = reservedByWh.get(wh) || 0;
    const queuePart = queueReservedByWh.get(wh) || 0;
    poolByWh.set(wh, Math.max(0, onHand - reservedOnWh + queuePart));
  }

  for (const row of queue) {
    const itemId = String(row.supply_item_id);
    const target = Math.max(0, parseInt(row.quantity, 10) || 0);
    const rowWh = resolveFboDeductionWarehouseIdForRow(profileDeductionWh, row.deduction_warehouse_id);
    if (rowWh == null) {
      if ((currentByItemWh.get(itemId) || 0) !== 0) return false;
      continue;
    }
    const pool = poolByWh.get(rowWh) || 0;
    const desired = Math.min(target, pool);
    poolByWh.set(rowWh, pool - desired);
    if ((currentByItemWh.get(itemId) || 0) !== desired) return false;
  }
  return true;
}

function componentPoolsDecrement(componentPools, compId, qty) {
  if (!componentPools) return;
  const pid = Number(compId);
  const dec = Math.max(0, Number(qty) || 0);
  if (!Number.isFinite(pid) || pid < 1 || dec <= 0) return;
  componentPools.set(pid, Math.max(0, (componentPools.get(pid) || 0) - dec));
}

function logFboReserveFailure(context, err) {
  const msg = err?.message || String(err);
  console.warn(`[FBO reserve] ${context}: ${msg}`);
}

/**
 * Снимает резерв строк, которых уже нет в активной очереди товара.
 * Вызывать до раскладки: иначе освободившиеся штуки не попадут в другие поставки.
 */
async function releaseInactiveFboReserveForProduct({ pid, isKit, allItemIds, unreserveMeta }) {
  // Резерв комплектующих (meta.kit_product_id) не трогаем при пересчёте одиночного SKU —
  // иначе rebalanceReservesForProduct(компонент) снимает резерв активных строк комплекта.
  // LEFT JOIN: строки поставки могли удалить, а нетто в журнале остаётся — иначе хвост вечный.
  const orphanR = isKit
    ? await query(
        `SELECT DISTINCT sm.meta->>'fbo_supply_item_id' AS item_id,
                sm.meta->>'fbo_supply_id' AS supply_id
         FROM stock_movements sm
         WHERE sm.meta->>'kit_product_id' = $1
           AND sm.type IN ('reserve', 'unreserve')
           AND sm.meta ? 'fbo_supply_item_id'
           AND sm.meta->>'fbo_supply_item_id' ~ '^[0-9]+$'`,
        [String(pid)]
      )
    : await query(
        `SELECT DISTINCT sm.meta->>'fbo_supply_item_id' AS item_id,
                sm.meta->>'fbo_supply_id' AS supply_id
         FROM stock_movements sm
         LEFT JOIN fbo_supply_items si ON si.id = (sm.meta->>'fbo_supply_item_id')::bigint
         WHERE sm.product_id = $1
           AND (si.id IS NULL OR si.product_id = $1)
           AND sm.type IN ('reserve', 'unreserve')
           AND sm.meta ? 'fbo_supply_item_id'
           AND sm.meta->>'fbo_supply_item_id' ~ '^[0-9]+$'`,
        [pid]
      );
  const orphanItemIds = (orphanR.rows || [])
    .filter((or) => !allItemIds.has(String(or.item_id)))
    .map((or) => String(or.item_id));
  const orphanNetsByItem = await batchGetFboItemReserveNetByProductWarehouse(orphanItemIds);
  let released = 0;
  for (const or of orphanR.rows || []) {
    if (allItemIds.has(String(or.item_id))) continue;
    const nets = orphanNetsByItem.get(String(or.item_id)) || [];
    for (const { productId, warehouseId, net } of nets) {
      if (net <= 0) continue;
      await applyFboReserveDelta({
        productId,
        warehouseId,
        supplyId: or.supply_id,
        supplyItemId: or.item_id,
        delta: -net,
        reason: 'Снятие резерва FBO (строка неактивна)',
        extraMeta: unreserveMeta,
      }).catch((err) => logFboReserveFailure(`orphan item ${or.item_id}`, err));
      released += net;
    }
  }
  return released;
}

async function applyKitFboReserve(
  kitProductId,
  lineQty,
  { supplyId, supplyItemId, stockWarehouseIds, deductionWarehouseId, label, applyMeta = {} }
) {
  const kitId = Number(kitProductId);
  const wanted = Math.max(0, parseInt(lineQty, 10) || 0);
  if (!Number.isFinite(kitId) || kitId < 1 || wanted <= 0) return 0;

  const whCandidates = buildWarehouseCandidates(deductionWarehouseId, stockWarehouseIds);
  const poolWhs = whCandidates;
  if (!poolWhs.length) return 0;

  const components = await getKitComponents(kitId);
  const productIds = [
    kitId,
    ...components.map((c) => Number(c.component_product_id)).filter((id) => id > 0),
  ];
  const snapshots = await loadSupplySnapshots(productIds, poolWhs);
  const wholeFree = sumFreePoolsFromSnapshots(kitId, poolWhs, snapshots);
  const freeOnHand = new Map();
  const freeIncoming = new Map();
  for (const component of components) {
    const cid = Number(component.component_product_id);
    if (!Number.isFinite(cid) || cid < 1) continue;
    const pools = sumFreePoolsFromSnapshots(cid, poolWhs, snapshots);
    freeOnHand.set(cid, pools.onHand);
    freeIncoming.set(cid, pools.incoming);
  }

  const netsByItem = supplyItemId
    ? await batchGetFboItemReserveNetByProductWarehouse([String(supplyItemId)])
    : new Map();
  const nets = netsByItem.get(String(supplyItemId)) || [];
  const held = kitUnitsHeldOnNets(kitId, components, nets);
  const heldPieces = new Map();
  for (const component of components) {
    const cid = Number(component.component_product_id);
    if (!Number.isFinite(cid) || cid < 1) continue;
    const have = nets
      .filter((net) => Number(net.productId) === cid)
      .reduce((sum, net) => sum + Math.max(0, Number(net.net) || 0), 0);
    heldPieces.set(cid, have);
  }

  const topUp = planKitLineReserveTopUp({
    lineQty: wanted,
    components,
    heldWhole: held.whole,
    heldPieces,
    freeWholeOnHand: wholeFree.onHand,
    freeWholeIncoming: wholeFree.incoming,
    freeOnHand,
    freeIncoming,
  });

  const reason = `Резерв FBO (${label})`;

  if (topUp.addWhole > 0) {
    await applySplitReserveAcrossWarehouses({
      productId: kitId,
      need: topUp.addWhole,
      warehouses: whCandidates,
      supplyId,
      supplyItemId,
      reason,
      extraMeta: {
        kit_product_id: kitId,
        kit_reserve_scope: 'whole',
        kit_reserve_from_whole: topUp.addWhole,
        kit_reserve_from_components: 0,
        ...applyMeta,
      },
    });
  }

  for (const [compId, compQty] of topUp.addByComponent) {
    if (compQty < 1) continue;
    await applySplitReserveAcrossWarehouses({
      productId: compId,
      need: compQty,
      warehouses: whCandidates,
      supplyId,
      supplyItemId,
      reason,
      extraMeta: {
        kit_product_id: kitId,
        kit_reserve_scope: 'component',
        kit_reserve_from_whole: 0,
        kit_reserve_from_components: topUp.completeTarget || 0,
        kit_units: topUp.completeTarget || 0,
        ...applyMeta,
      },
    });
  }

  return getReservedKitUnitsForFboItem(kitId, supplyItemId, wanted);
}

async function getWarehouseAvailablePoolForFbo(productId, warehouseId) {
  const pid = Number(productId);
  const wid = Number(warehouseId);
  if (!Number.isFinite(pid) || pid < 1 || !Number.isFinite(wid) || wid < 1) return 0;

  const pwsR = await query(
    `SELECT COALESCE(quantity, 0)::int AS on_hand
     FROM product_warehouse_stock
     WHERE product_id = $1 AND warehouse_id = $2`,
    [pid, wid]
  );
  const onHand = Number(pwsR.rows?.[0]?.on_hand) || 0;
  const reservedOnWh = await getNetReservedOnWarehouse(pid, wid);
  return Math.max(0, onHand - reservedOnWh);
}

/** Пул «в пути» для покрытия строк FBO (глобально + по складам-источникам). */
async function getIncomingPoolForFboProduct(productId, warehouseId = null) {
  const pid = Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return 0;

  const globalR = await query(
    `SELECT COALESCE(incoming_quantity, 0)::int AS inc FROM products WHERE id = $1`,
    [pid]
  );
  let pool = Number(globalR.rows[0]?.inc) || 0;

  const warehouseIds = normalizeWarehouseIdList(warehouseId);
  for (const wh of warehouseIds) {
    const snap = await getProductSupplySnapshotWithClient(null, pid, { warehouseId: wh });
    pool = Math.max(pool, Number(snap.incoming) || 0);
  }

  if (pool <= 0) {
    const netR = await query(
      `SELECT GREATEST(0, COALESCE(SUM(quantity_change), 0))::int AS net
       FROM stock_movements
       WHERE product_id = $1 AND LOWER(TRIM(type::text)) = 'incoming'`,
      [pid]
    );
    pool = Number(netR.rows[0]?.net) || 0;
  }

  return Math.max(0, pool);
}

async function getSourceOnHandForProduct(productId, profileId, stockWarehouseIds = null) {
  const pid = Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return 0;
  const whs =
    stockWarehouseIds?.length > 0 ? stockWarehouseIds : await getFboSourceWarehouseIds(profileId);
  if (!whs.length) return 0;
  const r = await query(
    `SELECT COALESCE(SUM(quantity), 0)::int AS total
     FROM product_warehouse_stock
     WHERE product_id = $1 AND warehouse_id = ANY($2::bigint[])`,
    [pid, whs]
  );
  return Number(r.rows[0]?.total) || 0;
}

async function takeFromStockPools(stockPools, productId, warehouseIds, need) {
  let reserved = 0;
  let remaining = Math.max(0, Math.floor(Number(need) || 0));
  for (const sourceWh of warehouseIds) {
    if (remaining <= 0) break;
    if (!stockPools.has(sourceWh)) {
      stockPools.set(sourceWh, await getWarehouseAvailablePoolForFbo(productId, sourceWh));
    }
    const pool = stockPools.get(sourceWh) || 0;
    const take = Math.min(remaining, pool);
    if (take > 0) {
      reserved += take;
      stockPools.set(sourceWh, Math.max(0, pool - take));
      remaining -= take;
    }
  }
  return reserved;
}

class FboSupplyReserveService {
  /**
   * Разовая «лечение» дыр: если по активной очереди FBO нет движений reserve в журнале,
   * а на складе списания есть свободный остаток — прогнать rebalance.
   * Не вызывается при открытии списка/карточки (там только чтение); пересчёт — onSupplyStockEvent
   * и CRUD/import поставок. Метод оставлен для ручного/скриптового восстановления.
   */
  async materializeMissingHardReserves(productIds, { profileId, skipMarketplaceSync = true } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) return;
    const uniquePids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
    if (!uniquePids.length) return;

    const profileDeductionWh = await getProfileFboDeductionWarehouseId(profileId);
    const [queuesByProduct, kitFlags] = await Promise.all([
      findFboReserveQueuesByProducts(uniquePids, profileId),
      batchIsKitProductIds(uniquePids),
    ]);

    for (const productId of uniquePids) {
      const queue = queuesByProduct.get(productId) || [];
      if (!queue.length) continue;

      const isKit = kitFlags.get(productId) === true;
      let hardTotal = 0;
      if (isKit) {
        const kitReserved = await batchGetReservedKitUnitsForFboItems(
          queue.map((row) => ({
            kitProductId: productId,
            fboSupplyItemId: row.supply_item_id,
            lineQty: row.quantity,
          }))
        );
        for (const v of kitReserved.values()) hardTotal += Number(v) || 0;
      } else {
        const nets = await getNetReservedForFboItemsBatch([productId]);
        for (const row of queue) {
          hardTotal += Number(nets.get(String(row.supply_item_id))) || 0;
        }
      }
      if (hardTotal > 0) continue;

      const whIds = [
        ...new Set(
          queue
            .map((row) =>
              resolveFboDeductionWarehouseIdForRow(profileDeductionWh, row.deduction_warehouse_id)
            )
            .filter((wh) => wh != null)
        ),
      ];
      if (!whIds.length) continue;

      let free = 0;
      if (isKit) {
        const bd = await computeKitReservableBreakdownForWarehouseIds(productId, whIds);
        free = Number(bd.total) || 0;
      } else {
        const [onHandByProductWh, reservedByProductWh] = await Promise.all([
          batchGetWarehouseOnHand([productId], whIds),
          batchGetNetReservedOnWarehouses([productId], whIds),
        ]);
        const onHandByWh = onHandByProductWh.get(productId) || new Map();
        const reservedByWh = reservedByProductWh.get(productId) || new Map();
        for (const wh of whIds) {
          free += Math.max(0, (onHandByWh.get(wh) || 0) - (reservedByWh.get(wh) || 0));
        }
      }
      if (free <= 0) continue;

      await this.rebalanceReservesForProduct(productId, {
        profileId,
        skipMarketplaceSync,
      }).catch((err) => logFboReserveFailure(`materialize product ${productId}`, err));
    }
  }

  /**
   * Покрытие строк FBO. Число резерва — только уже записанный hard-резерв.
   * Деление «нал / путь» — по текущему наличию и открытым закупкам, не по старой meta.
   * @returns {Map<string, { reservedFromStock: number, reservedFromIncoming: number }>}
   */
  async _computeReserveBreakdownByItem(productIds, { profileId, scheduleIncomingBackfill = true } = {}) {
    const breakdown = new Map();
    const uniquePids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
    if (!uniquePids.length) return breakdown;

    const [queuesByProduct, netReservedByItem, kitFlags] = await Promise.all([
      findFboReserveQueuesByProducts(uniquePids, profileId),
      getNetReservedForFboItemsBatch(uniquePids),
      batchIsKitProductIds(uniquePids),
    ]);

    const kitIds = uniquePids.filter((id) => kitFlags.get(id) === true);
    const kitComponentsByKit = await batchGetKitComponentsMap(kitIds);
    const componentIds = [];
    for (const comps of kitComponentsByKit.values()) {
      for (const c of comps) componentIds.push(Number(c.component_product_id));
    }

    const fboIncomingWhs = await resolveFboIncomingWarehouseIds(profileId, queuesByProduct);
    const incomingLookupIds = [...new Set([...uniquePids, ...componentIds.filter((id) => id > 0)])];
    const [incomingByProduct, freeOnHandByProduct, componentOnHandByProductWh] = await Promise.all([
      batchGetIncomingPoolForFboProducts(incomingLookupIds, {
        warehouseIds: fboIncomingWhs,
      }),
      batchGetFreeOnHandForFboProducts(incomingLookupIds, fboIncomingWhs),
      batchGetWarehouseOnHand(componentIds, fboIncomingWhs),
    ]);

    /** Пул закупок комплектующих + свободный нал на FBO — делится между комплектами FIFO. */
    const componentIncomingPools = new Map();
    const componentFreePools = new Map();
    const componentPhysicalLeft = new Map();
    for (const cid of componentIds) {
      if (!componentIncomingPools.has(cid)) {
        componentIncomingPools.set(cid, Math.max(0, Number(incomingByProduct.get(cid)) || 0));
      }
      if (!componentFreePools.has(cid)) {
        componentFreePools.set(cid, Math.max(0, Number(freeOnHandByProduct.get(cid)) || 0));
      }
      if (!componentPhysicalLeft.has(cid)) {
        const byWh = componentOnHandByProductWh.get(cid) || new Map();
        let physical = 0;
        for (const qty of byWh.values()) physical += Math.max(0, Number(qty) || 0);
        componentPhysicalLeft.set(cid, physical);
      }
    }

    const kitQueueEntries = [];
    for (const productId of kitIds) {
      for (const row of queuesByProduct.get(productId) || []) {
        kitQueueEntries.push({
          kitProductId: productId,
          fboSupplyItemId: row.supply_item_id,
          lineQty: row.quantity,
        });
      }
    }
    const kitReservedByItem = await batchGetReservedKitUnitsForFboItems(kitQueueEntries);
    const kitNetsByItem = await batchGetFboItemReserveNetByProductWarehouse(
      kitQueueEntries.map((entry) => entry.fboSupplyItemId)
    );
    const kitOnHandByProductWh = await batchGetWarehouseOnHand(kitIds, fboIncomingWhs);
    const kitPhysicalLeft = new Map();
    for (const kitId of kitIds) {
      const byWh = kitOnHandByProductWh.get(kitId) || new Map();
      let physical = 0;
      for (const qty of byWh.values()) physical += Math.max(0, Number(qty) || 0);
      kitPhysicalLeft.set(kitId, physical);
    }
    const incomingBackfillProducts = new Set();
    const profileDeductionWh = await getProfileFboDeductionWarehouseId(profileId);
    const labelWarehouses = new Set();
    if (profileDeductionWh != null) labelWarehouses.add(profileDeductionWh);
    for (const queue of queuesByProduct.values()) {
      for (const row of queue) {
        const wh = resolveFboDeductionWarehouseIdForRow(
          profileDeductionWh,
          row.deduction_warehouse_id
        );
        if (wh != null) labelWarehouses.add(wh);
      }
    }
    const labelWhList = [...labelWarehouses];
    const labelItemIds = [];
    for (const queue of queuesByProduct.values()) {
      for (const row of queue) labelItemIds.push(row.supply_item_id);
    }
    const [labelOnHandByProductWh, labelOnHandReservedByProductWh, labelJournalSplits] =
      await Promise.all([
        batchGetWarehouseOnHand(uniquePids, labelWhList),
        batchGetOnHandReservedOnWarehouses(uniquePids, labelWhList),
        batchGetFboItemReserveSplits(labelItemIds),
      ]);

    /** Прямые закупки самого SKU (не комплектующих) — по каждому product_id. */
    const directIncomingPools = new Map();
    for (const productId of uniquePids) {
      directIncomingPools.set(productId, Math.max(0, Number(incomingByProduct.get(productId)) || 0));
    }

    for (const productId of uniquePids) {
      const queue = queuesByProduct.get(productId) || [];
      const isKit = kitFlags.get(productId) === true;
      const components = isKit ? kitComponentsByKit.get(productId) || [] : [];
      const shownByItem = new Map();
      if (!isKit && queue.length) {
        const onHandByWh = labelOnHandByProductWh.get(productId) || new Map();
        const reservedByWh = labelOnHandReservedByProductWh.get(productId) || new Map();
        const pools = new Map();
        const allocRows = queue.map((row) => {
          const wh = resolveFboDeductionWarehouseIdForRow(
            profileDeductionWh,
            row.deduction_warehouse_id
          );
          const itemId = String(row.supply_item_id);
          const net = netReservedByItem.get(itemId) || 0;
          const split = labelJournalSplits.get(itemId);
          if (wh != null && !pools.has(wh)) {
            pools.set(wh, {
              onHand: onHandByWh.get(wh) || 0,
              reserved: reservedByWh.get(wh) || 0,
            });
          }
          return {
            supplyItemId: row.supply_item_id,
            warehouseId: wh,
            net,
            onHandNet: split ? split.onHand : net,
          };
        });
        for (const cell of allocateShownFboReserve(
          allocRows,
          pools,
          directIncomingPools.get(productId) || 0
        )) {
          shownByItem.set(cell.supplyItemId, cell);
        }
      }

      for (const row of queue) {
        const itemId = String(row.supply_item_id);
        const qty = Math.max(0, parseInt(row.quantity, 10) || 0);

        if (isKit) {
          const covered = kitReservedByItem.get(itemId) || 0;
          const held = kitUnitsHeldOnNets(productId, components, kitNetsByItem.get(itemId) || []);
          const wholeReserved = Math.min(covered, held.whole);
          const componentReserved = Math.max(0, covered - wholeReserved);
          const wholePhysicalLeft = { value: kitPhysicalLeft.get(productId) || 0 };
          const wholeIncomingLeft = { value: directIncomingPools.get(productId) || 0 };
          const shownKit = splitShownKitReserve({
            wholeReserved,
            componentReserved,
            wholePhysicalLeft,
            wholeIncomingLeft,
            components,
            componentPhysicalLeft,
            componentFreePools,
            componentIncomingPools,
          });
          kitPhysicalLeft.set(productId, wholePhysicalLeft.value);
          directIncomingPools.set(productId, wholeIncomingLeft.value);
          breakdown.set(itemId, {
            reservedFromStock: shownKit.reservedFromStock,
            reservedFromIncoming: shownKit.reservedFromIncoming,
          });
          if (qty > covered) {
            const still = qty - covered;
            const fromDirect = Math.min(still, directIncomingPools.get(productId) || 0);
            const fromParts =
              still > fromDirect && components.length
                ? takeKitsCoveredByIncomingWithStock(
                    components,
                    componentFreePools,
                    componentIncomingPools,
                    still - fromDirect
                  )
                : 0;
            if (fromDirect + fromParts > 0) incomingBackfillProducts.add(productId);
          }
          continue;
        }

        const net = netReservedByItem.get(itemId) || 0;
        const shown = shownByItem.get(itemId);
        breakdown.set(itemId, {
          reservedFromStock: shown?.onHand || 0,
          reservedFromIncoming: shown?.incoming || 0,
        });
        if (qty > net && (directIncomingPools.get(productId) || 0) > 0) {
          incomingBackfillProducts.add(productId);
        }
      }
    }
    if (scheduleIncomingBackfill !== false) {
      for (const productId of incomingBackfillProducts) {
        scheduleFboIncomingBackfill(productId, profileId);
      }
    }
    return breakdown;
  }

  async enrichItemsWithReserved(items, { profileId, reserveEnabled = true } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL() || !Array.isArray(items)) return items;

    const productIds = [
      ...new Set(
        items
          .map((it) => it.productId ?? it.product_id)
          .filter((id) => id != null && id !== '')
          .map((id) => Number(id))
          .filter((id) => Number.isFinite(id) && id > 0)
      ),
    ];
    // Hard-резерв пишется на событиях склада/поставки — на чтении карточки не rebalance.
    const breakdown =
      reserveEnabled === true
        ? await this._computeReserveBreakdownByItem(productIds, { profileId })
        : new Map();
    const sourceWarehouseIds = await getFboSourceWarehouseIds(profileId);
    const kitFlags = await batchIsKitProductIds(productIds);
    const kitIds = productIds.filter((id) => kitFlags.get(id) === true);
    const kitComponentsByKit = await batchGetKitComponentsMap(kitIds);
    const incomingLookupIds = [...productIds];
    for (const comps of kitComponentsByKit.values()) {
      for (const c of comps) incomingLookupIds.push(Number(c.component_product_id));
    }
    const [onHandByProductWh, incomingByProduct, freeOnHandByProduct] = await Promise.all([
      batchGetWarehouseOnHand(productIds, sourceWarehouseIds),
      batchGetIncomingPoolForFboProducts(incomingLookupIds, { warehouseIds: sourceWarehouseIds }),
      batchGetFreeOnHandForFboProducts(incomingLookupIds, sourceWarehouseIds),
    ]);
    const sourceOnHandByProduct = new Map();
    const sourceIncomingByProduct = new Map();
    for (const productId of productIds) {
      const direct = Math.max(0, Number(incomingByProduct.get(productId)) || 0);
      if (kitFlags.get(productId) === true) {
        const comps = kitComponentsByKit.get(productId) || [];
        const fromComponents = assemblableKitsFromIncomingWithStock(
          comps,
          freeOnHandByProduct,
          incomingByProduct
        );
        sourceIncomingByProduct.set(productId, direct + fromComponents);
      } else {
        sourceIncomingByProduct.set(productId, direct);
      }
    }
    for (const productId of productIds) {
      if (kitFlags.get(productId) === true) continue;
      const byWh = onHandByProductWh.get(productId) || new Map();
      let total = 0;
      for (const wid of sourceWarehouseIds) {
        total += byWh.get(wid) || 0;
      }
      sourceOnHandByProduct.set(productId, total);
    }
    const kitTotals = await computeKitOnHandTotals(kitIds, sourceWarehouseIds, kitComponentsByKit);
    for (const [kitId, total] of kitTotals) {
      sourceOnHandByProduct.set(kitId, total);
    }

    const kitFallbackEntries = [];
    for (const it of items) {
      const pid = Number(it.productId ?? it.product_id);
      if (!Number.isFinite(pid) || pid <= 0 || !it.id) continue;
      if (breakdown.has(String(it.id)) || reserveEnabled !== true) continue;
      if (kitFlags.get(pid) === true) {
        kitFallbackEntries.push({
          kitProductId: pid,
          fboSupplyItemId: it.id,
          lineQty: it.quantity,
        });
      }
    }
    const kitFallbackReserved = await batchGetReservedKitUnitsForFboItems(kitFallbackEntries);

    const out = [];
    for (const it of items) {
      const pid = it.productId ?? it.product_id;
      const pidNum = Number(pid);
      const sourceOnHand =
        Number.isFinite(pidNum) && pidNum > 0 ? sourceOnHandByProduct.get(pidNum) || 0 : 0;
      const sourceIncoming =
        Number.isFinite(pidNum) && pidNum > 0 ? sourceIncomingByProduct.get(pidNum) || 0 : 0;
      if (!pid || !it.id) {
        out.push({
          ...it,
          reservedQuantity: 0,
          reservedFromStock: 0,
          reservedFromIncoming: 0,
          reservedTotal: 0,
          sourceOnHand,
          sourceIncoming,
        });
        continue;
      }
      const b = breakdown.get(String(it.id));
      if (b && reserveEnabled === true) {
        const reservedTotal = (Number(b.reservedFromStock) || 0) + (Number(b.reservedFromIncoming) || 0);
        out.push({
          ...it,
          reservedQuantity: b.reservedFromStock,
          reservedFromStock: b.reservedFromStock,
          reservedFromIncoming: b.reservedFromIncoming,
          reservedTotal,
          sourceOnHand,
          sourceIncoming,
        });
        continue;
      }
      if (reserveEnabled !== true) {
        out.push({
          ...it,
          reservedQuantity: 0,
          reservedFromStock: 0,
          reservedFromIncoming: 0,
          reservedTotal: 0,
          sourceOnHand,
          sourceIncoming,
        });
        continue;
      }
      const reservedFromStock = kitFlags.get(pidNum) === true
        ? (kitFallbackReserved.get(String(it.id)) ?? 0)
        : await getNetReservedForFboItem(it.id, pid);
      out.push({
        ...it,
        reservedQuantity: reservedFromStock,
        reservedFromStock,
        reservedFromIncoming: 0,
        reservedTotal: reservedFromStock,
        sourceOnHand,
        sourceIncoming,
      });
    }
    return out;
  }

  /**
   * Сводка резерва для списка поставок.
   * Только чтение журнала + мягкий «путь» — без rebalance на открытии списка
   * (пересчёт hard-резерва: onSupplyStockEvent / create-update-import поставки).
   */
  async enrichSuppliesListWithReserveTotals(supplies, { profileId } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL() || !Array.isArray(supplies) || !supplies.length) {
      return supplies;
    }

    const deductBySupply = new Map(
      supplies.map((s) => [Number(s.id), s.deductStock === true])
    );
    const reserveSupplyIds = supplies
      .map((s) => Number(s.id))
      .filter((id) => Number.isFinite(id) && id > 0 && deductBySupply.get(id) === true);

    if (!reserveSupplyIds.length) {
      return supplies.map((s) => ({
        ...s,
        reservedFromStockTotal: 0,
        reservedFromIncomingTotal: 0,
      }));
    }

    const itemsR = await query(
      `SELECT i.id, i.fbo_supply_id, i.product_id, i.quantity::int AS quantity
       FROM fbo_supply_items i
       WHERE i.fbo_supply_id = ANY($1::bigint[])
       ORDER BY i.fbo_supply_id, i.id`,
      [reserveSupplyIds]
    );
    const allItems = (itemsR.rows || []).map((row) => ({
      id: row.id,
      fboSupplyId: row.fbo_supply_id,
      productId: row.product_id,
      quantity: row.quantity,
    }));

    const productIds = [
      ...new Set(
        allItems
          .map((it) => Number(it.productId))
          .filter((id) => Number.isFinite(id) && id > 0)
      ),
    ];

    // Тот же разбор, что в карточке: «нал» только если резерв лежит на складе списания.
    // Открытие списка само резерв не пишет.
    const breakdown = await this._computeReserveBreakdownByItem(productIds, {
      profileId,
      scheduleIncomingBackfill: false,
    });

    const totalsBySupply = new Map();
    for (const item of allItems) {
      const sid = Number(item.fboSupplyId);
      const b = breakdown.get(String(item.id));
      if (!b) continue;
      if (!totalsBySupply.has(sid)) {
        totalsBySupply.set(sid, { reservedFromStockTotal: 0, reservedFromIncomingTotal: 0 });
      }
      const t = totalsBySupply.get(sid);
      t.reservedFromStockTotal += Number(b.reservedFromStock) || 0;
      t.reservedFromIncomingTotal += Number(b.reservedFromIncoming) || 0;
    }

    return supplies.map((s) => {
      const sid = Number(s.id);
      if (deductBySupply.get(sid) !== true) {
        return { ...s, reservedFromStockTotal: 0, reservedFromIncomingTotal: 0 };
      }
      const t = totalsBySupply.get(sid);
      if (!t) {
        return { ...s, reservedFromStockTotal: 0, reservedFromIncomingTotal: 0 };
      }
      return { ...s, ...t };
    });
  }

  /**
   * Перераспределить резерв по всем активным строкам товара (FIFO по ready_at).
   */
  async rebalanceReservesForProduct(productId, { profileId, skipMarketplaceSync = false } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) return;
    const pid = Number(productId);
    if (!Number.isFinite(pid) || pid < 1) return;

    const prev = rebalanceProductChain.get(pid) || Promise.resolve();
    let unlock = () => {};
    const gate = new Promise((resolve) => {
      unlock = resolve;
    });
    const next = prev.catch(() => {}).then(() => gate);
    rebalanceProductChain.set(pid, next);
    await prev.catch(() => {});
    try {
      return await runReserveDbLimited(() =>
        this._rebalanceReservesForProductInner(pid, { profileId, skipMarketplaceSync })
      );
    } finally {
      unlock();
      if (rebalanceProductChain.get(pid) === next) rebalanceProductChain.delete(pid);
    }
  }

  async _withFboRebalanceLock(pid, fn) {
    const id = Number(pid);
    if (!Number.isFinite(id) || id < 1 || id > 2147483647) return fn();
    const client = await getClient();
    let locked = false;
    try {
      await client.query(`SELECT set_config('lock_timeout', '30s', false)`);
      await client.query(`SELECT pg_advisory_lock($1::int, $2::int)`, [74021, id]);
      locked = true;
      return await fn();
    } catch (err) {
      if (String(err?.code) === '55P03' || /lock timeout/i.test(String(err?.message || ''))) {
        logFboReserveFailure(`rebalance lock product ${id}`, err);
        return;
      }
      throw err;
    } finally {
      if (locked) {
        try {
          await client.query(`SELECT pg_advisory_unlock($1::int, $2::int)`, [74021, id]);
        } catch (unlockErr) {
          logFboReserveFailure(`rebalance unlock product ${id}`, unlockErr);
        }
      }
      try {
        await client.query(`SELECT set_config('lock_timeout', '0', false)`);
      } catch {
        /* соединение всё равно вернётся в пул */
      }
      client.release();
    }
  }

  async _rebalanceReservesForProductInner(pid, opts = {}) {
    if (opts._rebalanceLockHeld !== true) {
      return this._withFboRebalanceLock(pid, () =>
        this._rebalanceReservesForProductInner(pid, { ...opts, _rebalanceLockHeld: true })
      );
    }
    const { profileId, skipMarketplaceSync = false } = opts;
    const applyMeta =
      skipMarketplaceSync === true
        ? { skip_marketplace_sync: true, fbo_bulk_rebalance: true }
        : {};
    // Жёсткое снятие при пересчёте: не упираться в рассинхрон products.reserved_quantity.
    const unreserveMeta = {
      ...applyMeta,
      manual_unreserve: true,
      orphan_cleanup: true,
      fbo_rebalance_unreserve: true,
    };

    // Блокировка пересчёта — pg_advisory_lock(74021, product_id) на отдельном соединении.
    // Ключ не совпадает с product_id: applyChange берёт pg_advisory_xact_lock(product_id).
    const queue = await findFboReserveQueueByProduct(pid, profileId);
    const allItemIds = new Set(queue.map((r) => String(r.supply_item_id)));
    const isKit = await isKitProductId(pid);
    const profileDeductionWh = await getProfileFboDeductionWarehouseId(profileId);

    // Сначала снимаем резерв удалённых и неактивных строк. Иначе раскладка
    // видит эти штуки занятыми, а после снятия свободный товар уже не раздаётся.
    await releaseInactiveFboReserveForProduct({
      pid,
      isKit,
      allItemIds,
      unreserveMeta,
    });

    let nonKitPlan = null;
    const allocationMatches = isKit
      ? await fboQueueAllocationAlreadyMatches(pid, queue, true, profileDeductionWh).catch((err) => {
          logFboReserveFailure(`allocation check product ${pid}`, err);
          return false;
        })
      : await planNonKitFboQueue(pid, queue, profileDeductionWh)
          .then((plan) => {
            nonKitPlan = plan;
            return plan.matches === true;
          })
          .catch((err) => {
            logFboReserveFailure(`allocation check product ${pid}`, err);
            return false;
          });

    if (!allocationMatches && (isKit || nonKitPlan)) {
      if (isKit) {
        const plan = await planKitQueueDesiredUnits(pid, queue, profileDeductionWh).catch((err) => {
          logFboReserveFailure(`kit plan product ${pid}`, err);
          return null;
        });
        if (plan) {
          const ordered = [...queue].sort(compareFboSupplyChronological);
          // Сначала снимаем резерв, который склад уже не держит или который должен
          // переехать с комплектующих на целый комплект. Иначе строка остаётся
          // «закрытой» пустым резервом и целые комплекты на полке не занимает.
          const netsByItem = await batchGetFboItemReserveNetByProductWarehouse(plan.itemIds);
          for (const row of ordered) {
            const itemId = String(row.supply_item_id);
            const nets = (netsByItem.get(itemId) || []).map((net) => ({ ...net }));
            const held = kitUnitsHeldOnNets(pid, plan.components, nets);
            const alloc = plan.allocByItem.get(itemId) || {};
            const wantWhole = Math.max(0, Math.floor(Number(alloc.fromWhole) || 0));
            const wantComp = Math.max(0, Math.floor(Number(alloc.fromComponents) || 0));
            const wantPieces = plan.desiredPiecesByItem?.get(itemId);
            const piecesMatch = !(plan.components || []).some((component) => {
              const cid = Number(component.component_product_id);
              if (!Number.isFinite(cid) || cid < 1) return false;
              const have = nets
                .filter((net) => Number(net.productId) === cid)
                .reduce((sum, net) => sum + Math.max(0, Number(net.net) || 0), 0);
              const want =
                wantPieces instanceof Map && wantPieces.has(cid)
                  ? Math.max(0, Math.floor(Number(wantPieces.get(cid)) || 0))
                  : wantComp * Math.max(1, Math.floor(Number(component.quantity) || 1));
              return have !== want;
            });
            if (held.whole === wantWhole && held.compKits === wantComp && piecesMatch) continue;
            await releaseKitReserveDownToPlan({
              kitId: pid,
              row,
              components: plan.components,
              nets,
              extraMeta: unreserveMeta,
              fromWhole: wantWhole,
              fromComponents: wantComp,
              desiredPieces: plan.desiredPiecesByItem?.get(itemId) || null,
            }).catch((err) => logFboReserveFailure(`kit release item ${row.supply_item_id}`, err));
          }
          const heldAfterRelease = await batchGetReservedKitUnitsForFboItems(
            ordered.map((row) => ({
              kitProductId: pid,
              fboSupplyItemId: row.supply_item_id,
              lineQty: row.quantity,
            }))
          );
          for (const row of ordered) {
            const itemId = String(row.supply_item_id);
            const lineQty = Math.max(0, parseInt(row.quantity, 10) || 0);
            const held = Math.max(0, Number(heldAfterRelease.get(itemId)) || 0);
            const gap = Math.max(0, lineQty - held);
            const rowWh = resolveFboDeductionWarehouseIdForRow(
              profileDeductionWh,
              row.deduction_warehouse_id
            );
            const netsNow = (
              await batchGetFboItemReserveNetByProductWarehouse([itemId])
            ).get(itemId) || [];
            const piecesShort = (plan.components || []).some((component) => {
              const cid = Number(component.component_product_id);
              const per = Math.max(1, Math.floor(Number(component.quantity) || 1));
              const want = plan.desiredPiecesByItem?.get(itemId)?.get(cid);
              const target =
                want != null
                  ? Math.max(0, Math.floor(Number(want) || 0))
                  : Math.max(0, lineQty - (kitUnitsHeldOnNets(pid, plan.components, netsNow).whole || 0)) *
                    per;
              const have = netsNow
                .filter((net) => Number(net.productId) === cid)
                .reduce((sum, net) => sum + Math.max(0, Number(net.net) || 0), 0);
              return have < target;
            });
            if (gap < 1 && !piecesShort) continue;
            await applyKitFboReserve(pid, lineQty, {
              supplyId: row.fbo_supply_id,
              supplyItemId: row.supply_item_id,
              stockWarehouseIds: rowWh != null ? [rowWh] : [],
              deductionWarehouseId: rowWh,
              label: formatFboSupplyMovementLabel(row.fbo_supply_id, row.external_shipment_number),
              applyMeta,
            }).catch((err) => logFboReserveFailure(`kit reserve item ${row.supply_item_id}`, err));
          }
        }
      } else {
        // Наличие уменьшилось — резерв с полки не может оставаться больше остатка.
        // «В пути» держит резерв только в пределах открытой закупки на этом складе.
        const releaseRows = [...queue].sort(compareSupplyRowsForUnreserve);
        const netsByItem = await batchGetFboItemReserveNetByProductWarehouse(
          releaseRows.map((row) => String(row.supply_item_id))
        );
        for (const row of releaseRows) {
          const itemId = String(row.supply_item_id);
          const cell = nonKitPlan?.byItem?.get(itemId);
          const home = resolveFboDeductionWarehouseIdForRow(
            profileDeductionWh,
            row.deduction_warehouse_id
          );
          if (home == null) continue;
          for (const net of netsByItem.get(itemId) || []) {
            if (Number(net.productId) !== pid || net.net <= 0) continue;
            if (net.warehouseId === home) continue;
            await applyFboReserveDelta({
              productId: pid,
              warehouseId: net.warehouseId,
              supplyId: row.fbo_supply_id,
              supplyItemId: row.supply_item_id,
              delta: -net.net,
              reason: fboReserveReason('rebalance', row.fbo_supply_id, row.external_shipment_number),
              extraMeta: unreserveMeta,
            }).catch((err) => logFboReserveFailure(`fbo foreign reserve item ${itemId}`, err));
          }
          if (!cell || home == null) continue;
          const adj = adjustFboReserveSplit(
            { onHand: cell.currentOnHand, incoming: cell.currentIncoming },
            { onHand: cell.onHand, incoming: cell.incoming }
          );
          const release = adj.releaseOnHand + adj.releaseIncoming;
          if (release < 1) continue;
          await applyFboReserveDelta({
            productId: pid,
            warehouseId: home,
            supplyId: row.fbo_supply_id,
            supplyItemId: row.supply_item_id,
            delta: -release,
            fromOnHand: adj.releaseOnHand,
            fromIncoming: adj.releaseIncoming,
            reason: fboReserveReason('rebalance', row.fbo_supply_id, row.external_shipment_number),
            extraMeta: unreserveMeta,
          }).catch((err) => logFboReserveFailure(`fbo release item ${itemId}`, err));
        }
        nonKitPlan = await planNonKitFboQueue(pid, queue, profileDeductionWh).catch((err) => {
          logFboReserveFailure(`non-kit replan product ${pid}`, err);
          return nonKitPlan;
        });
        const byItem = nonKitPlan?.byItem instanceof Map ? nonKitPlan.byItem : null;
        const freeByWarehouse =
          nonKitPlan?.freeByWarehouse instanceof Map ? nonKitPlan.freeByWarehouse : new Map();
        const rowsByWh = new Map();
        for (const row of queue) {
          const home = byItem?.get(String(row.supply_item_id))?.warehouseId ?? null;
          if (home == null) continue;
          if (!rowsByWh.has(home)) rowsByWh.set(home, []);
          rowsByWh.get(home).push(row);
        }
        for (const [home, whRows] of rowsByWh) {
          const free = freeByWarehouse.get(home) || { onHand: 0, incoming: 0 };
          const ordered = [...whRows].sort(compareFboSupplyChronological);
          const adds = allocateFboReserveTopUp(
            ordered.map((row) => {
              const cell = byItem.get(String(row.supply_item_id));
              const held =
                (cell?.currentOnHand || 0) + (cell?.currentIncoming || 0) + (cell?.foreign || 0);
              return { supply_item_id: row.supply_item_id, quantity: row.quantity, held };
            }),
            { freeOnHand: free.onHand, freeIncoming: free.incoming }
          );
          for (const add of adds) {
            const total = add.addOnHand + add.addIncoming;
            if (total < 1) continue;
            const row = ordered.find((r) => String(r.supply_item_id) === add.supplyItemId);
            if (!row) continue;
            try {
              await applyFboReserveDelta({
                productId: pid,
                warehouseId: home,
                supplyId: row.fbo_supply_id,
                supplyItemId: row.supply_item_id,
                delta: total,
                fromOnHand: add.addOnHand,
                fromIncoming: add.addIncoming,
                reason: fboReserveReason('reserve', row.fbo_supply_id, row.external_shipment_number),
                extraMeta: applyMeta,
              });
            } catch (err) {
              logFboReserveFailure(`product ${pid} item ${add.supplyItemId} wh ${home}`, err);
            }
          }
        }
      }
    }

  }

  async rebalanceReservesForSupply(supplyId, { profileId, skipMarketplaceSync = false } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) return;
    const r = await query(
      `SELECT DISTINCT product_id FROM fbo_supply_items
       WHERE fbo_supply_id = $1 AND product_id IS NOT NULL`,
      [supplyId]
    );
    for (const row of r.rows || []) {
      await this.rebalanceReservesForProduct(row.product_id, { profileId, skipMarketplaceSync });
    }
  }

  /**
   * Снять нетто-резерв FBO, у которого строка удалена или поставка уже неактивна.
   * releaseReservesForSupply по текущим items такие хвосты не видит.
   */
  async releaseOrphanReservesForProfile(profileId, { skipMarketplaceSync = true } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) return { productIds: [], units: 0 };
    const pid = normalizeProfileId(profileId);
    if (pid == null) return { productIds: [], units: 0 };

    const stuckR = await query(
      `SELECT sm.product_id,
              sm.meta->>'fbo_supply_item_id' AS supply_item_id,
              sm.meta->>'fbo_supply_id' AS supply_id,
              sm.warehouse_id,
              GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
       FROM stock_movements sm
       LEFT JOIN fbo_supply_items si ON si.id = (sm.meta->>'fbo_supply_item_id')::bigint
       LEFT JOIN fbo_supplies s ON s.id = COALESCE(si.fbo_supply_id, NULLIF(sm.meta->>'fbo_supply_id', '')::bigint)
       WHERE sm.type IN ('reserve', 'unreserve')
         AND sm.meta ? 'fbo_supply_item_id'
         AND sm.meta->>'fbo_supply_item_id' ~ '^[0-9]+$'
         AND (
           si.id IS NULL
           OR s.id IS NULL
           OR s.status IS NULL
           OR NOT (s.status = ANY($2::text[]))
         )
         AND (
           s.profile_id = $1
           OR (
             s.id IS NULL
             AND EXISTS (
               SELECT 1 FROM products p WHERE p.id = sm.product_id AND p.profile_id = $1
             )
           )
         )
       GROUP BY sm.product_id, sm.meta->>'fbo_supply_item_id', sm.meta->>'fbo_supply_id', sm.warehouse_id
       HAVING GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0)) > 0`,
      [pid, FBO_RESERVE_ACTIVE_STATUSES]
    );

    const extraMeta = skipMarketplaceSync
      ? { skip_marketplace_sync: true, fbo_bulk_rebalance: true }
      : {};
    const releaseMeta = {
      ...extraMeta,
      manual_unreserve: true,
      orphan_cleanup: true,
      fbo_terminal_release: true,
    };
    const affected = new Set();
    let units = 0;
    for (const row of stuckR.rows || []) {
      const net = parseInt(row.net ?? 0, 10) || 0;
      if (net <= 0) continue;
      const productId = Number(row.product_id);
      if (Number.isFinite(productId) && productId > 0) affected.add(productId);
      await applyFboReserveDelta({
        productId: row.product_id,
        warehouseId: row.warehouse_id,
        supplyId: row.supply_id,
        supplyItemId: row.supply_item_id,
        delta: -net,
        reason: 'Снятие резерва FBO (поставка закрыта или строка удалена)',
        extraMeta: releaseMeta,
      }).catch((err) => {
        console.warn(
          `[FBO reserve] orphan release item ${row.supply_item_id} product ${row.product_id}:`,
          err?.message || err
        );
      });
      units += net;
    }

    if (skipMarketplaceSync && affected.size > 0) {
      try {
        const { syncProductReservedQuantityFromJournal } = await import('./sellableQuantity.service.js');
        for (const productId of affected) {
          await syncProductReservedQuantityFromJournal(productId).catch(() => {});
        }
      } catch {
        /* ignore */
      }
    }
    if (units > 0) {
      console.log(`[FBO reserve] orphan cleanup profile=${pid}: products=${affected.size}, units=${units}`);
    }
    return { productIds: [...affected], units };
  }

  /** Пересчёт резерва по всем товарам активных поставок аккаунта. */
  async rebalanceReservesForProfile(profileId, { skipMarketplaceSync = true } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) return { products: 0, movements: 0 };
    const pid = normalizeProfileId(profileId);
    if (pid == null) return { products: 0, movements: 0 };

    const releaseLock = await trySessionAdvisoryLock(900_000_000 + pid);
    if (!releaseLock) {
      console.warn(`[FBO rebalance] profile ${pid}: пересчёт уже выполняется, пропуск`);
      return { products: 0, movements: 0, skipped: true };
    }

    try {
      // Сначала хвосты на закрытых/удалённых строках — иначе товары без активных FBO никогда не чистятся.
      const orphan = await this.releaseOrphanReservesForProfile(pid, { skipMarketplaceSync });

      const r = await query(
        `SELECT DISTINCT si.product_id
         FROM fbo_supply_items si
         INNER JOIN fbo_supplies s ON s.id = si.fbo_supply_id
         WHERE s.profile_id = $1
           AND s.deduction_warehouse_id IS NOT NULL
           AND COALESCE(s.deduct_stock, false) = true
           AND s.status = ANY($2::text[])
           AND si.product_id IS NOT NULL
         ORDER BY si.product_id`,
        [pid, FBO_RESERVE_ACTIVE_STATUSES]
      );
      const productIds = [
        ...new Set([
          ...(r.rows || [])
            .map((row) => Number(row.product_id))
            .filter((id) => Number.isFinite(id) && id > 0),
          ...(orphan.productIds || []).map((id) => Number(id)).filter((id) => id > 0),
        ]),
      ];

      const movBeforeR = await query(
        `SELECT COUNT(*)::int AS cnt FROM stock_movements WHERE meta ? 'fbo_supply_item_id'`
      );
      const movBefore = Number(movBeforeR.rows[0]?.cnt) || 0;

      let done = 0;
      for (const productId of productIds) {
        await this.rebalanceReservesForProduct(productId, { profileId: pid, skipMarketplaceSync });
        done += 1;
        if (done % 25 === 0 || done === productIds.length) {
          console.log(`[FBO rebalance] ${done}/${productIds.length} товаров`);
        }
      }

      const movAfterR = await query(
        `SELECT COUNT(*)::int AS cnt FROM stock_movements WHERE meta ? 'fbo_supply_item_id'`
      );
      const movAfter = Number(movAfterR.rows[0]?.cnt) || 0;

      return { products: productIds.length, movements: movAfter - movBefore };
    } finally {
      await releaseLock();
    }
  }

  async releaseReservesForSupplyItemIds(
    supplyId,
    itemIds,
    { profileId, skipMarketplaceSync = false } = {}
  ) {
    if (!repositoryFactory.isUsingPostgreSQL()) return { productIds: [] };
    const ids = [...new Set((itemIds || []).map((id) => String(id)).filter(Boolean))];
    if (!ids.length) return { productIds: [] };

    const [netsR, supplyR] = await Promise.all([
      query(
        `SELECT meta->>'fbo_supply_item_id' AS supply_item_id,
                product_id,
                warehouse_id,
                GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
         FROM stock_movements
         WHERE meta->>'fbo_supply_item_id' = ANY($1::text[])
           AND type IN ('reserve', 'unreserve')
         GROUP BY meta->>'fbo_supply_item_id', product_id, warehouse_id
         HAVING GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0)) > 0`,
        [ids]
      ),
      query(
        `SELECT id, external_shipment_number FROM fbo_supplies WHERE id = $1`,
        [supplyId]
      ),
    ]);

    const externalShipmentNumber = supplyR.rows?.[0]?.external_shipment_number ?? null;
    const label = fboReserveReason('release', supplyId, externalShipmentNumber);
    const extraMeta = skipMarketplaceSync
      ? { skip_marketplace_sync: true, fbo_bulk_rebalance: true }
      : {};
    const affectedProducts = new Set();

    const releaseMeta = {
      ...extraMeta,
      manual_unreserve: true,
      orphan_cleanup: true,
      fbo_terminal_release: true,
    };
    for (const row of netsR.rows || []) {
      const net = parseInt(row.net ?? 0, 10) || 0;
      if (net <= 0) continue;
      const productId = Number(row.product_id);
      if (Number.isFinite(productId) && productId > 0) affectedProducts.add(productId);
      await applyFboReserveDelta({
        productId: row.product_id,
        warehouseId: row.warehouse_id,
        supplyId,
        supplyItemId: row.supply_item_id,
        delta: -net,
        reason: label,
        extraMeta: releaseMeta,
      }).catch((err) => {
        console.warn(
          `[FBO reserve] release item ${row.supply_item_id} product ${row.product_id}:`,
          err?.message || err
        );
      });
    }

    if (skipMarketplaceSync && affectedProducts.size > 0) {
      try {
        const { syncProductReservedQuantityFromJournal } = await import('./sellableQuantity.service.js');
        for (const productId of affectedProducts) {
          await syncProductReservedQuantityFromJournal(productId).catch(() => {});
        }
      } catch {
        /* ignore */
      }
    }
    return { productIds: [...affectedProducts] };
  }

  async releaseReservesForSupply(supplyId, { profileId, skipMarketplaceSync = false } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) return { productIds: [] };
    const pid = normalizeProfileId(profileId);
    const itemsR = await query(
      `SELECT si.id
       FROM fbo_supply_items si
       INNER JOIN fbo_supplies s ON s.id = si.fbo_supply_id
       WHERE si.fbo_supply_id = $1
         AND ($2::bigint IS NULL OR s.profile_id = $2)
         AND si.product_id IS NOT NULL`,
      [supplyId, pid]
    );
    // Строки могли удалить при синхронизации с МП — подтягиваем item_id из журнала.
    const movItemsR = await query(
      `SELECT DISTINCT meta->>'fbo_supply_item_id' AS id
       FROM stock_movements
       WHERE meta->>'fbo_supply_id' = $1
         AND type IN ('reserve', 'unreserve')
         AND meta->>'fbo_supply_item_id' ~ '^[0-9]+$'`,
      [String(supplyId)]
    );
    const itemIds = [
      ...new Set([
        ...(itemsR.rows || []).map((row) => String(row.id)),
        ...(movItemsR.rows || []).map((row) => String(row.id)).filter(Boolean),
      ]),
    ];
    return this.releaseReservesForSupplyItemIds(supplyId, itemIds, {
      profileId,
      skipMarketplaceSync,
    });
  }

  /**
   * Свободное наличие и «в пути» для расчёта закупки по выбранным поставкам.
   * Вычитаем резерв на складе и покрытие из закупок, уже занятые другими активными поставками FBO
   * (не из excludeSupplyIds). Резерв/путь самих выбранных поставок остаётся доступным для них.
   *
   * @returns {Promise<Map<number, { onHand: number, incoming: number }>>}
   */
  async getAvailableStockAndIncomingForPurchaseCalc(
    productIds,
    { profileId = null, warehouseId = null, excludeSupplyIds = [] } = {}
  ) {
    const pids = [
      ...new Set((productIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)),
    ];
    const result = new Map();
    for (const pid of pids) result.set(pid, { onHand: 0, incoming: 0 });
    if (!pids.length) return result;

    const wid = normalizeWarehouseId(warehouseId);
    const excludeSet = new Set(
      (excludeSupplyIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
    );
    const excludeList = [...excludeSet];

    const parentKitsR = await query(
      `SELECT DISTINCT kit_product_id
       FROM kit_components
       WHERE component_product_id = ANY($1::bigint[])`,
      [pids]
    );
    const parentKitIds = (parentKitsR.rows || [])
      .map((r) => Number(r.kit_product_id))
      .filter((id) => Number.isFinite(id) && id > 0);
    const queueProductIds = [...new Set([...pids, ...parentKitIds])];

    const fboIncomingWhs =
      wid != null
        ? [...new Set([wid, ...(await getFboSourceWarehouseIds(profileId))])]
        : await getFboSourceWarehouseIds(profileId);

    const [onHandByWh, reservedByWh, incomingByProduct, queuesByProduct, kitFlags] =
      await Promise.all([
        wid != null ? batchGetWarehouseOnHand(pids, [wid]) : Promise.resolve(new Map()),
        wid != null ? batchGetNetReservedOnWarehouses(pids, [wid]) : Promise.resolve(new Map()),
        batchGetIncomingPoolForFboProducts(queueProductIds, { warehouseIds: fboIncomingWhs }),
        findFboReserveQueuesByProducts(queueProductIds, profileId),
        batchIsKitProductIds(queueProductIds),
      ]);

    /** Резерв выбранных поставок на складе (по product_id) — его не вычитаем из доступного. */
    const reservedForExcludedByProduct = new Map();
    if (wid != null && excludeList.length) {
      const ownR = await query(
        `SELECT sm.product_id,
                GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS net
         FROM stock_movements sm
         WHERE sm.product_id = ANY($1::bigint[])
           AND sm.warehouse_id = $2
           AND sm.type IN ('reserve', 'unreserve')
           AND (
             (sm.meta->>'fbo_supply_id' ~ '^[0-9]+$' AND (sm.meta->>'fbo_supply_id')::bigint = ANY($3::bigint[]))
             OR (
               sm.meta->>'fbo_supply_item_id' ~ '^[0-9]+$'
               AND EXISTS (
                 SELECT 1 FROM fbo_supply_items si
                 WHERE si.id = (sm.meta->>'fbo_supply_item_id')::bigint
                   AND si.fbo_supply_id = ANY($3::bigint[])
               )
             )
           )
         GROUP BY sm.product_id`,
        [pids, wid, excludeList]
      );
      for (const row of ownR.rows || []) {
        reservedForExcludedByProduct.set(Number(row.product_id), Math.max(0, Number(row.net) || 0));
      }
    }

    for (const pid of pids) {
      const onHand = wid != null ? onHandByWh.get(pid)?.get(wid) || 0 : 0;
      const totalReserved = wid != null ? reservedByWh.get(pid)?.get(wid) || 0 : 0;
      const ownReserved = reservedForExcludedByProduct.get(pid) || 0;
      // Свободный остаток на складе (как «Доступно»): весь резерв вычтен.
      const freeOnHand = Math.max(0, onHand - totalReserved);
      // Для «к закупке»: свободные + резерв выбранных поставок (уже покрыто под них).
      const availableForPurchase = Math.max(
        0,
        onHand - Math.max(0, totalReserved - ownReserved)
      );
      result.set(pid, {
        onHand: freeOnHand,
        availableForPurchase,
        incoming: 0,
      });
    }

    const kitIds = queueProductIds.filter((id) => kitFlags.get(id) === true);
    const kitComponentsByKit = await batchGetKitComponentsMap(kitIds);
    const componentIds = [];
    for (const comps of kitComponentsByKit.values()) {
      for (const c of comps) componentIds.push(Number(c.component_product_id));
    }
    const incomingLookupIds = [...new Set([...queueProductIds, ...componentIds.filter((id) => id > 0)])];
    const incomingFull =
      incomingLookupIds.length === queueProductIds.length
        ? incomingByProduct
        : await batchGetIncomingPoolForFboProducts(incomingLookupIds, { warehouseIds: fboIncomingWhs });

    /** Один пул «в пути» на product_id — и для прямых строк, и для комплектующих комплектов. */
    const incomingPools = new Map();
    const incomingOriginal = new Map();
    for (const id of incomingLookupIds) {
      const pending = Math.max(0, Number(incomingFull.get(id)) || 0);
      incomingPools.set(id, pending);
      incomingOriginal.set(id, pending);
    }

    // Уже зарезервированный «путь» выбранных поставок не отдаём чужим gap:
    // вычитаем до обхода, затем возвращаем в ответ, чтобы «к закупке» его учитывало.
    const excludedIncomingByProduct = new Map();
    if (excludeList.length) {
      const lockedR = await query(
        `SELECT sm.product_id,
                GREATEST(0, COALESCE(${FBO_META_INCOMING_SUM_SQL.replaceAll('meta', 'sm.meta').replaceAll('type', 'sm.type')}, 0))::int AS inc
         FROM stock_movements sm
         WHERE sm.product_id = ANY($1::bigint[])
           AND sm.type IN ('reserve', 'unreserve')
           AND (
             (sm.meta->>'fbo_supply_id' ~ '^[0-9]+$' AND (sm.meta->>'fbo_supply_id')::bigint = ANY($2::bigint[]))
             OR (
               sm.meta->>'fbo_supply_item_id' ~ '^[0-9]+$'
               AND EXISTS (
                 SELECT 1 FROM fbo_supply_items si
                 WHERE si.id = (sm.meta->>'fbo_supply_item_id')::bigint
                   AND si.fbo_supply_id = ANY($2::bigint[])
               )
             )
           )
         GROUP BY sm.product_id`,
        [pids, excludeList]
      );
      for (const row of lockedR.rows || []) {
        const locked = Math.max(0, Number(row.inc) || 0);
        const pid = Number(row.product_id);
        if (!Number.isFinite(pid) || locked <= 0) continue;
        excludedIncomingByProduct.set(pid, locked);
        const pool = incomingPools.get(pid) || 0;
        incomingPools.set(pid, Math.max(0, pool - locked));
      }
    }

    const kitQueueEntries = [];
    for (const productId of kitIds) {
      for (const row of queuesByProduct.get(productId) || []) {
        if (excludeSet.has(Number(row.fbo_supply_id))) continue;
        kitQueueEntries.push({
          kitProductId: productId,
          fboSupplyItemId: row.supply_item_id,
          lineQty: row.quantity,
        });
      }
    }
    const kitReservedByItem = await batchGetReservedKitUnitsForFboItems(kitQueueEntries);
    const netReservedByItem = await getNetReservedForFboItemsBatch(queueProductIds);

    /** Очередь покрытия: сначала самые ранние поставки. */
    const flatQueue = [];
    for (const productId of queueProductIds) {
      for (const row of queuesByProduct.get(productId) || []) {
        if (excludeSet.has(Number(row.fbo_supply_id))) continue;
        flatQueue.push({ productId, row });
      }
    }
    flatQueue.sort((a, b) => {
      const ta = a.row.ready_at ? new Date(a.row.ready_at).getTime() : Number.POSITIVE_INFINITY;
      const tb = b.row.ready_at ? new Date(b.row.ready_at).getTime() : Number.POSITIVE_INFINITY;
      if (ta !== tb) return ta - tb;
      const sa = Number(a.row.fbo_supply_id) || 0;
      const sb = Number(b.row.fbo_supply_id) || 0;
      if (sa !== sb) return sa - sb;
      return (Number(a.row.supply_item_id) || 0) - (Number(b.row.supply_item_id) || 0);
    });

    for (const { productId, row } of flatQueue) {
      const isKit = kitFlags.get(productId) === true;
      const components = isKit ? kitComponentsByKit.get(productId) || [] : [];
      const itemId = String(row.supply_item_id);
      const qty = Math.max(0, parseInt(row.quantity, 10) || 0);
      const reservedFromStock = isKit
        ? kitReservedByItem.get(itemId) || 0
        : netReservedByItem.get(itemId) || 0;
      const gap = Math.max(0, qty - reservedFromStock);
      if (gap <= 0) continue;

      if (isKit && components.length) {
        const directPool = incomingPools.get(productId) || 0;
        const fromDirect = Math.min(gap, directPool);
        if (fromDirect > 0) {
          incomingPools.set(productId, Math.max(0, directPool - fromDirect));
        }
        const still = gap - fromDirect;
        if (still > 0) {
          // Не assemblable: в расчёте закупки считаем штучную потребность комплектующих.
          claimComponentIncomingForKitGap(components, incomingPools, still);
        }
      } else {
        const pool = incomingPools.get(productId) || 0;
        const take = Math.min(gap, pool);
        if (take > 0) incomingPools.set(productId, Math.max(0, pool - take));
      }
    }

    for (const pid of pids) {
      const prev = result.get(pid) || { onHand: 0, incoming: 0 };
      const locked = excludedIncomingByProduct.get(pid) || 0;
      const original = incomingOriginal.get(pid) || 0;
      const incoming = Math.min(
        original,
        Math.max(0, (Number(incomingPools.get(pid)) || 0) + locked)
      );
      result.set(pid, {
        ...prev,
        incoming,
      });
    }

    return result;
  }

  /**
   * @param {{ profileId?: number|null, immediate?: boolean }} [opts]
   * immediate — дождаться пересчёта (экспресс-приёмка перед сборкой); иначе debounce.
   */
  /** История остатков: пересчитать резерв только если по товару есть активная поставка. */
  /**
   * Закупка из расчёта: сразу зарезервировать купленное количество под строки этих поставок.
   * lines: [{ productId, quantity, targets: [{ supplyId, supplyItemId, demand, kitProductId }] }]
   */
  async reservePurchasedQtyForSupplies({ profileId, purchaseId, warehouseId, lines } = {}) {
    const purchaseWh = normalizeWarehouseId(warehouseId);
    const purchaseLabel = Number(purchaseId) > 0 ? `закупка №${purchaseId}` : 'закупка';
    const reservedByProduct = new Map();
    for (const line of lines || []) {
      const productId = Number(line?.productId);
      let left = Math.max(0, Math.floor(Number(line?.quantity) || 0));
      const wanted = left;
      if (!Number.isFinite(productId) || productId < 1 || left < 1) continue;
      const targets = Array.isArray(line?.targets) ? line.targets : [];
      const protectItemIds = targets
        .map((t) => Number(t?.supplyItemId))
        .filter((id) => Number.isFinite(id) && id > 0);
      await this._withFboRebalanceLock(productId, async () => {
        for (const target of targets) {
          if (left < 1) break;
          const supplyItemId = Number(target?.supplyItemId);
          const supplyId = Number(target?.supplyId);
          const demand = Math.max(0, Math.floor(Number(target?.demand) || 0));
          if (!Number.isFinite(supplyItemId) || supplyItemId < 1 || demand < 1) continue;
          const sup = await query(
            `SELECT si.quantity::int AS quantity,
                    si.product_id,
                    s.id AS supply_id,
                    s.status,
                    COALESCE(s.deduct_stock, false) AS deduct_stock,
                    s.deduction_warehouse_id,
                    s.external_shipment_number,
                    s.profile_id
             FROM fbo_supply_items si
             INNER JOIN fbo_supplies s ON s.id = si.fbo_supply_id
             WHERE si.id = $1`,
            [supplyItemId]
          );
          const row = sup.rows?.[0];
          const debug = process.env.FBO_RESERVE_DEBUG === '1';
          if (!row || row.deduct_stock !== true) {
            if (debug) console.log('[FBO reserve dbg] skip supply', supplyItemId, row?.deduct_stock);
            continue;
          }
          if (!FBO_RESERVE_ACTIVE_STATUSES.includes(String(row.status || ''))) {
            if (debug) console.log('[FBO reserve dbg] skip status', supplyItemId, row.status);
            continue;
          }
          if (profileId != null && Number(row.profile_id) !== Number(profileId)) {
            if (debug) console.log('[FBO reserve dbg] skip profile', supplyItemId, row.profile_id, profileId);
            continue;
          }
          const kitProductId = Number(target?.kitProductId);
          const isComponent = Number.isFinite(kitProductId) && kitProductId > 0;
          const lineQty = Math.max(0, parseInt(row.quantity, 10) || 0);
          const cap = isComponent ? demand : Math.min(demand, lineQty);
          const home = resolveFboDeductionWarehouseIdForRow(null, row.deduction_warehouse_id);
          const gapWarehouse = purchaseWh ?? home;
          const warehouses = [];
          if (purchaseWh != null) warehouses.push(purchaseWh);
          if (home != null && !warehouses.includes(home)) warehouses.push(home);
          if (!warehouses.length) continue;
          const held = await readFboItemReserveSplit(productId, supplyItemId, gapWarehouse);
          const assign = Math.min(left, cap);
          if (assign < 1) continue;
          const already = Math.min(held.net || 0, assign);
          const label = formatFboSupplyMovementLabel(
            supplyId || row.supply_id,
            row.external_shipment_number
          );
          const reserveReason = `Резерв FBO под ${purchaseLabel} (${label})`;
          const extraMeta = {
            fbo_purchase_lock: true,
            ...(Number(purchaseId) > 0 ? { purchase_id: Number(purchaseId) } : {}),
            ...(isComponent
              ? { kit_product_id: kitProductId, kit_reserve_scope: 'component' }
              : {}),
          };
          if (already > 0 && gapWarehouse != null) {
            const locks = await loadFboPurchaseLocksByItems([String(supplyItemId)]);
            const lockedHere = locks.get(`${supplyItemId}:${productId}:${gapWarehouse}`) || 0;
            const stamp = Math.max(0, already - Math.min(already, lockedHere));
            if (stamp > 0) {
              try {
                await relockHeldAsPurchase({
                  productId,
                  warehouseId: gapWarehouse,
                  supplyId: supplyId || row.supply_id,
                  supplyItemId,
                  held,
                  stamp,
                  reason: reserveReason,
                  extraMeta,
                });
              } catch (err) {
                if (debug) console.log('[FBO reserve dbg] relock', supplyItemId, err?.message || err);
                logFboReserveFailure(`purchase relock product ${productId} item ${supplyItemId}`, err);
              }
            }
          }
          left -= already;
          const need = assign - already;
          if (need < 1) {
            if (debug) console.log('[FBO reserve dbg] covered', { supplyItemId, cap, held, assign });
            continue;
          }
          if (debug) console.log('[FBO reserve dbg] try', { productId, supplyItemId, need, warehouses });
          let placed = 0;
          try {
            placed = Math.max(
              0,
              Number(
                await applySplitReserveAcrossWarehouses({
                  productId,
                  need,
                  warehouses,
                  supplyId: supplyId || row.supply_id,
                  supplyItemId,
                  reason: reserveReason,
                  extraMeta,
                })
              ) || 0
            );
            if (debug) console.log('[FBO reserve dbg] placed', { productId, supplyItemId, placed });
          } catch (err) {
            console.log('[FBO reserve dbg] error', productId, supplyItemId, err?.message || err);
            logFboReserveFailure(
              `purchase reserve product ${productId} item ${supplyItemId}`,
              err
            );
          }
          left -= placed;
          const short = need - placed;
          if (short < 1) continue;
          try {
            const moved = Math.max(
              0,
              Number(
                await reclaimFboReserveForPurchase({
                  productId,
                  quantity: short,
                  warehouses,
                  protectItemIds,
                  supplyId: supplyId || row.supply_id,
                  supplyItemId,
                  profileId,
                  unreserveReason: `Перенос резерва FBO под ${purchaseLabel} (${label})`,
                  reserveReason,
                  extraMeta,
                })
              ) || 0
            );
            if (debug) console.log('[FBO reserve dbg] reclaimed', { productId, supplyItemId, moved });
            left -= moved;
          } catch (err) {
            console.log('[FBO reserve dbg] reclaim', productId, supplyItemId, err?.message || err);
            logFboReserveFailure(
              `purchase reclaim product ${productId} item ${supplyItemId}`,
              err
            );
          }
        }
      });
      const reservedNow = Math.max(0, wanted - left);
      if (reservedNow > 0) {
        reservedByProduct.set(productId, (reservedByProduct.get(productId) || 0) + reservedNow);
      }
      console.log(
        `[FBO purchase reserve] товар ${productId}: зарезервировано ${reservedNow} из ${wanted}`
      );
    }
    // Закупка комплектующей пишет резерв только на неё. Комплект на карточке
    // считается по полному составу, поэтому сразу добираем остальные детали.
    const touched = [
      ...new Set(
        (lines || [])
          .map((line) => Number(line?.productId))
          .filter((id) => Number.isFinite(id) && id > 0)
      ),
    ];
    for (const productId of touched) {
      await this.onSupplyStockEvent(productId, purchaseWh, {
        profileId,
        immediate: true,
      }).catch((err) => logFboReserveFailure(`purchase kit rebalance product ${productId}`, err));
    }
    return [...reservedByProduct.entries()].map(([productId, quantity]) => ({ productId, quantity }));
  }

  async rebalanceIfActiveQueue(productId, warehouseId, { profileId } = {}) {
    const queue = await findFboReserveQueueByProduct(productId, profileId);
    if (queue.length) {
      await this.onSupplyStockEvent(productId, warehouseId, { profileId, immediate: true });
      return;
    }
    const pid = Number(productId);
    if (!Number.isFinite(pid) || pid < 1) return;
    // Комплектующая без своей поставки: резерв с пути пишется на строки комплекта.
    const parents = await query(
      `SELECT DISTINCT kit_product_id FROM kit_components WHERE component_product_id = $1`,
      [pid]
    );
    for (const row of parents.rows || []) {
      const kitId = Number(row.kit_product_id);
      if (!Number.isFinite(kitId) || kitId < 1) continue;
      const kitQueue = await findFboReserveQueueByProduct(kitId, profileId);
      if (!kitQueue.length) continue;
      await this.rebalanceReservesForProduct(kitId, { profileId });
    }
  }

  async onSupplyStockEvent(productId, warehouseId, { profileId, immediate = false } = {}) {
    const pid = Number(productId);
    if (!Number.isFinite(pid) || pid < 1) return;
    const profKey = profileId != null ? String(profileId) : '';
    const debounceKey = `${profKey}:${pid}`;

    if (immediate === true) {
      const prev = stockEventDebounce.get(debounceKey);
      if (prev?.timer) clearTimeout(prev.timer);
      stockEventDebounce.delete(debounceKey);
      await this._runSupplyStockEvent(pid, warehouseId, { profileId });
      return;
    }

    const run = () => {
      this._runSupplyStockEvent(pid, warehouseId, { profileId }).catch((err) => {
        console.warn(`[FBO reserve] stock event product ${pid}:`, err?.message || err);
      });
    };

    const prev = stockEventDebounce.get(debounceKey);
    if (prev?.timer) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      stockEventDebounce.delete(debounceKey);
      run();
    }, STOCK_EVENT_DEBOUNCE_MS);
    stockEventDebounce.set(debounceKey, { timer });
  }

  async _runSupplyStockEvent(pid, warehouseId, { profileId } = {}) {
    const parentKitIds = await recalculateKitsForComponent(pid, { profileId });
    const ownFboQueue = await findFboReserveQueueByProduct(pid, profileId);
    const hasOwnFboLines = ownFboQueue.length > 0;

    // Комплектующее без собственных строк FBO: резерв ведётся на SKU комплекта.
    if (!hasOwnFboLines && parentKitIds.length > 0) {
      for (const kitId of parentKitIds) {
        await this.rebalanceReservesForProduct(kitId, { profileId });
      }
      return;
    }

    await this.rebalanceReservesForProduct(pid, { profileId });
    for (const kitId of parentKitIds) {
      await this.rebalanceReservesForProduct(kitId, { profileId });
    }
  }
}

const fboSupplyReserveService = new FboSupplyReserveService();
fboSupplyReserveServiceRef = fboSupplyReserveService;
export default fboSupplyReserveService;

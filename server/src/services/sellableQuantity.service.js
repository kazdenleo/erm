/**
 * Расчёт «Доступно».
 * Формула (таблица остатков): наличие + в пути + поставщики − резерв.
 * - Маркетплейсы (forMarketplace): для комплектов — число в скобках «Доступно» (целые + собираемость), для SKU — «Доступно».
 */

import { query } from '../config/database.js';
import repositoryFactory from '../config/repository-factory.js';
import {
  batchOrderAttributedReservedMap,
  mergeJournalAndOrderAttributedReserved,
} from './orderAttributedReserve.service.js';
import {
  FBO_RESERVE_BUCKET_KEY_SQL,
  NET_RESERVED_MOVEMENT_ROW_CASE_SQL,
  NET_RESERVED_SUM_EXPR_SQL,
  RAW_RESERVED_SUM_EXPR_SQL,
  INCOMING_NET_SUM_EXPR_SQL,
  allocateWarehouseScopedIncoming,
  clampStockMetric,
  parseStockMovementWarehouseId,
  reconcileWarehouseIncomingWithPurchasePending,
  warehouseScopedOnHandForAllocation,
} from '../constants/netReservedStockSql.js';

/**
 * Непринятое ожидание открытых закупок и нетто incoming по purchase_id
 * только открытых закупок (для согласования «в пути» с строками закупок).
 */
async function readOpenPurchaseIncomingMaps(run, productId, warehouseId = null) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return { pending: 0, docNet: 0 };
  const wh =
    warehouseId != null && Number.isFinite(Number(warehouseId)) && Number(warehouseId) > 0
      ? Number(warehouseId)
      : null;

  const pendingR =
    wh != null
      ? await run(
          `SELECT COALESCE(SUM(
             GREATEST(0, COALESCE(pi.expected_quantity, 0) - COALESCE(pi.received_quantity, 0))
           ), 0)::int AS pending
           FROM purchase_items pi
           INNER JOIN purchases p ON p.id = pi.purchase_id
           WHERE pi.product_id = $1
             AND p.status = 'open'
             AND p.warehouse_id = $2`,
          [pid, wh]
        )
      : await run(
          `SELECT COALESCE(SUM(
             GREATEST(0, COALESCE(pi.expected_quantity, 0) - COALESCE(pi.received_quantity, 0))
           ), 0)::int AS pending
           FROM purchase_items pi
           INNER JOIN purchases p ON p.id = pi.purchase_id
           WHERE pi.product_id = $1
             AND p.status = 'open'`,
          [pid]
        );

  // Нетто журнала только по открытым закупкам (как pending) — иначе исторические
  // +1/−1 и сиротские сторно обнуляют docNet и pending двойным счётом раздувает incoming.
  const docNetR =
    wh != null
      ? await run(
          `SELECT ${INCOMING_NET_SUM_EXPR_SQL}::int AS net
           FROM stock_movements sm
           INNER JOIN purchases p
             ON p.id = (NULLIF(TRIM(sm.meta->>'purchase_id'), ''))::bigint
            AND p.status = 'open'
            AND p.warehouse_id = $2
           WHERE sm.product_id = $1
             AND LOWER(TRIM(sm.type::text)) = 'incoming'
             AND COALESCE(sm.meta->>'purchase_id', '') ~ '^[0-9]+$'`,
          [pid, wh]
        )
      : await run(
          `SELECT ${INCOMING_NET_SUM_EXPR_SQL}::int AS net
           FROM stock_movements sm
           INNER JOIN purchases p
             ON p.id = (NULLIF(TRIM(sm.meta->>'purchase_id'), ''))::bigint
            AND p.status = 'open'
           WHERE sm.product_id = $1
             AND LOWER(TRIM(sm.type::text)) = 'incoming'
             AND COALESCE(sm.meta->>'purchase_id', '') ~ '^[0-9]+$'`,
          [pid]
        );

  let closedNet = 0;
  if (wh != null) {
    const closedR = await run(
      `SELECT ${INCOMING_NET_SUM_EXPR_SQL}::int AS net
       FROM stock_movements sm
       LEFT JOIN purchases p
         ON p.id::text = TRIM(sm.meta->>'purchase_id')
       WHERE sm.product_id = $1
         AND sm.warehouse_id = $2
         AND LOWER(TRIM(sm.type::text)) = 'incoming'
         AND COALESCE(sm.meta->>'purchase_id', '') ~ '^[0-9]+$'
         AND (p.id IS NULL OR p.status IS DISTINCT FROM 'open')`,
      [pid, wh]
    );
    closedNet = Number(closedR.rows?.[0]?.net ?? 0) || 0;
  }

  return {
    pending: Number(pendingR.rows?.[0]?.pending ?? 0) || 0,
    docNet: Number(docNetR.rows?.[0]?.net ?? 0) || 0,
    closedNet,
  };
}

function applyOpenPurchaseIncomingReconcile(journalIncoming, maps) {
  return reconcileWarehouseIncomingWithPurchasePending({
    journalIncoming,
    purchaseDocNet: maps?.docNet ?? 0,
    purchasePending: maps?.pending ?? 0,
    purchaseClosedNet: maps?.closedNet ?? 0,
  });
}

export { NET_RESERVED_MOVEMENT_ROW_CASE_SQL, NET_RESERVED_SUM_EXPR_SQL, RAW_RESERVED_SUM_EXPR_SQL };
export { batchOrderAttributedReservedMap, mergeJournalAndOrderAttributedReserved };

/**
 * Привести products.reserved_quantity к журналу (или к правилу отображения комплекта).
 * Вызывается при загрузке истории и списка остатков, если колонка «устарела».
 */
export async function syncProductReservedQuantityFromJournal(productId, opts = {}) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return 0;

  let rv =
    opts.reserved != null && Number.isFinite(Number(opts.reserved))
      ? Math.max(0, Math.floor(Number(opts.reserved)))
      : null;

  if (rv == null) {
    const { isKitProductId, readKitSkuNetReserved } = await import('./kitStock.service.js');
    if (await isKitProductId(pid)) {
      rv = await readKitSkuNetReserved(pid, opts);
    } else {
      rv = await getReservedQuantityFromMovements(pid);
    }
  }

  try {
    await query(
      `UPDATE products SET reserved_quantity = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [rv, pid]
    );
  } catch {
    /* ignore */
  }
  return rv;
}

async function queryWarehouseScopedReservedFromMovements(run, productId, whId) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  const strictR = await run(
    `SELECT COALESCE(SUM(bucket_rv), 0)::int AS rv
     FROM (
       SELECT GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS bucket_rv
       FROM stock_movements
       WHERE product_id = $1
         AND type IN ('reserve', 'unreserve')
         AND warehouse_id = $2
       GROUP BY ${FBO_RESERVE_BUCKET_KEY_SQL}
     ) buckets`,
    [pid, whId]
  );
  return Number(strictR.rows[0]?.rv ?? 0) || 0;
}

async function readWarehouseScopedIncomingWithClient(run, productId, whId) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  const wh = Number(whId);
  if (!Number.isFinite(pid) || pid < 1 || !Number.isFinite(wh) || wh < 1) return 0;

  const [strictR, nullR, whOnHandR, totalOnHandR, globalR, journalR, stockJournalR, whJournalR, globalNetR, snapshotR] =
    await Promise.all([
    run(
      `SELECT ${INCOMING_NET_SUM_EXPR_SQL}::int AS inc
       FROM stock_movements
       WHERE product_id = $1 AND LOWER(TRIM(type::text)) = 'incoming' AND warehouse_id = $2`,
      [pid, wh]
    ),
    run(
      `SELECT ${INCOMING_NET_SUM_EXPR_SQL}::int AS inc
       FROM stock_movements sm
       LEFT JOIN purchases p ON p.id::text = TRIM(sm.meta->>'purchase_id')
       WHERE sm.product_id = $1 AND LOWER(TRIM(sm.type::text)) = 'incoming' AND sm.warehouse_id IS NULL
         AND NOT (
           COALESCE(sm.meta->>'purchase_id', '') ~ '^[0-9]+$'
           AND (p.id IS NULL OR p.status IS DISTINCT FROM 'open')
         )`,
      [pid]
    ),
    run(
      `SELECT COALESCE(quantity, 0)::int AS qty
       FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2`,
      [pid, wh]
    ),
    run(
      `SELECT COALESCE(SUM(quantity), 0)::int AS qty
       FROM product_warehouse_stock WHERE product_id = $1`,
      [pid]
    ),
    run(
      `SELECT COALESCE(incoming_quantity, 0)::int AS inc, COALESCE(quantity, 0)::int AS legacy_qty
       FROM products WHERE id = $1`,
      [pid]
    ),
    run(
      `SELECT 1 AS ok
       FROM stock_movements
       WHERE product_id = $1 AND LOWER(TRIM(type::text)) = 'incoming'
       LIMIT 1`,
      [pid]
    ),
    run(
      `SELECT 1 AS ok FROM stock_movements WHERE product_id = $1 LIMIT 1`,
      [pid]
    ),
    run(
      `SELECT 1 AS ok
       FROM stock_movements
       WHERE product_id = $1
         AND LOWER(TRIM(type::text)) = 'incoming'
         AND warehouse_id = $2
       LIMIT 1`,
      [pid, wh]
    ),
    run(
      `SELECT ${INCOMING_NET_SUM_EXPR_SQL}::int AS inc
       FROM stock_movements
       WHERE product_id = $1 AND LOWER(TRIM(type::text)) = 'incoming'`,
      [pid]
    ),
    run(
      `SELECT COALESCE(wh_incoming_after, incoming_after)::int AS inc
       FROM stock_movements
       WHERE product_id = $1 AND warehouse_id = $2
         AND LOWER(TRIM(type::text)) = 'incoming'
         AND COALESCE(wh_incoming_after, incoming_after) IS NOT NULL
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [pid, wh]
    )
  ]);

  const totalOnHand = Number(totalOnHandR.rows[0]?.qty ?? 0) || 0;
  const legacyProductQty = Number(globalR.rows[0]?.legacy_qty ?? 0) || 0;
  const whOnHand = warehouseScopedOnHandForAllocation({
    whOnHand: Number(whOnHandR.rows[0]?.qty ?? 0) || 0,
    totalOnHand,
    legacyProductQty
  });

  const allocated = clampStockMetric(
    allocateWarehouseScopedIncoming({
      strictRaw: Number(strictR.rows[0]?.inc ?? 0) || 0,
      nullRaw: Number(nullR.rows[0]?.inc ?? 0) || 0,
      whOnHand,
      totalOnHand: totalOnHand > 0 ? totalOnHand : legacyProductQty,
      legacyProductQty,
      globalIncoming: Number(globalR.rows[0]?.inc ?? 0) || 0,
      globalJournalNet: Number(globalNetR.rows[0]?.inc ?? 0) || 0,
      hasIncomingJournal: (journalR.rows?.length ?? 0) > 0,
      hasStockJournal: (stockJournalR.rows?.length ?? 0) > 0,
      hasWarehouseIncomingJournal: (whJournalR.rows?.length ?? 0) > 0,
      warehouseIncomingSnapshot:
        snapshotR.rows?.[0]?.inc != null ? Number(snapshotR.rows[0].inc) || 0 : null
    })
  );
  try {
    const purchaseMaps = await readOpenPurchaseIncomingMaps(run, pid, wh);
    return applyOpenPurchaseIncomingReconcile(allocated, purchaseMaps);
  } catch {
    return allocated;
  }
}

/**
 * Остатки одного склада после движения (наличие / в пути / резерв) — те же расчёты, что в таблице по складу.
 * @param {Function} run — query или client.query (внутри транзакции движения)
 */
export async function computeWarehouseMovementSnapshotWithClient(run, productId, warehouseId) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  const wh = parseStockMovementWarehouseId(warehouseId);
  if (!Number.isFinite(pid) || pid < 1 || wh == null) return null;
  const balR = await run(
    `SELECT COALESCE(quantity, 0)::int AS qty
     FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2`,
    [pid, wh]
  );
  const incoming = await readWarehouseScopedIncomingWithClient(run, pid, wh);
  const reserved = await queryWarehouseScopedReservedFromMovements(run, pid, wh);
  return {
    balance: clampStockMetric(Number(balR.rows?.[0]?.qty ?? 0) || 0),
    incoming: clampStockMetric(incoming),
    reserved: clampStockMetric(reserved),
  };
}

/** Резерв из журнала (как в таблице остатков на клиенте), а не устаревший products.reserved_quantity. */
export async function getReservedQuantityFromMovements(productId, opts = {}) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return 0;
  const whId = parseStockMovementWarehouseId(opts.warehouseId ?? opts.warehouse_id);
  try {
    let journalNet = 0;
    if (whId != null) {
      journalNet = await queryWarehouseScopedReservedFromMovements(query, pid, whId);
    } else {
    const r = await query(
        `SELECT ${NET_RESERVED_SUM_EXPR_SQL}::int AS rv
       FROM stock_movements
       WHERE product_id = $1 AND type IN ('reserve', 'unreserve')`,
      [pid]
    );
      journalNet = Number(r.rows[0]?.rv ?? 0) || 0;
    }
    const orderMap = await batchOrderAttributedReservedMap([pid], opts);
    return mergeJournalAndOrderAttributedReserved(journalNet, orderMap.get(pid) ?? 0);
  } catch {
    const pr = await query(
      `SELECT COALESCE(reserved_quantity, 0)::int AS reserved FROM products WHERE id = $1`,
      [pid]
    );
    return Number(pr.rows[0]?.reserved ?? 0) || 0;
  }
}

/**
 * @param {number|string} productId
 * @param {{ warehouseId?: number|string|null, profileId?: number|string|null, forMarketplace?: boolean }} [opts]
 * @returns {Promise<{ available: number, onHand: number, suppliers: number, reserved?: number }>}
 */
export async function computeAvailableQuantity(productId, opts = {}) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  if (!Number.isFinite(pid) || pid < 1) {
    return { available: 0, onHand: 0, suppliers: 0 };
  }

  const { isKitProductId, readKitMarketplaceStockFromDb, readKitStockFromDb } =
    await import('./kitStock.service.js');
  if (await isKitProductId(pid)) {
    if (opts.forMarketplace === true) {
      const mp = await readKitMarketplaceStockFromDb(pid, opts);
      return {
        available: mp.available,
        onHand: mp.onHand,
        suppliers: mp.suppliers,
        reserved: mp.reserved,
        displayAvailable: mp.displayAvailable
      };
    }
    const ui = await readKitStockFromDb(pid, opts);
    return {
      available: ui.available,
      onHand: ui.onHand,
      suppliers: ui.suppliers,
      reserved: ui.reserved
    };
  }

  const warehouseId =
    opts.warehouseId != null && String(opts.warehouseId).trim() !== ''
      ? typeof opts.warehouseId === 'string'
        ? parseInt(opts.warehouseId, 10)
        : Number(opts.warehouseId)
      : null;

  let onHand = 0;
  if (warehouseId != null && Number.isFinite(warehouseId) && warehouseId > 0) {
    const r = await query(
      `SELECT COALESCE(quantity, 0)::int AS quantity
       FROM product_warehouse_stock
       WHERE product_id = $1 AND warehouse_id = $2`,
      [pid, warehouseId]
    );
    onHand = Number(r.rows[0]?.quantity ?? 0) || 0;
  } else {
    const r = await query(
      `SELECT COALESCE(SUM(quantity), 0)::int AS pws_qty,
              (SELECT COALESCE(quantity, 0)::int FROM products WHERE id = $1) AS product_qty
       FROM product_warehouse_stock
       WHERE product_id = $1`,
      [pid]
    );
    const pwsOnHand = Number(r.rows[0]?.pws_qty ?? 0) || 0;
    const productQty = Number(r.rows[0]?.product_qty ?? 0) || 0;
    onHand = clampStockMetric(Math.max(pwsOnHand, productQty));
  }

  let incoming = 0;
  try {
    if (warehouseId != null && Number.isFinite(warehouseId) && warehouseId > 0) {
      incoming = await readWarehouseScopedIncomingWithClient(query, pid, warehouseId);
    } else {
      const ir = await query(
        `SELECT COALESCE(incoming_quantity, 0)::int AS incoming_quantity FROM products WHERE id = $1`,
        [pid]
      );
      incoming = Number(ir.rows[0]?.incoming_quantity ?? 0) || 0;
      const purchaseMaps = await readOpenPurchaseIncomingMaps(query, pid, null);
      incoming = applyOpenPurchaseIncomingReconcile(incoming, purchaseMaps);
    }
  } catch {
    incoming = 0;
  }

  let suppliers = 0;
  const supplierSyncOn = opts.supplierSyncEnabled !== false;
  if (supplierSyncOn && repositoryFactory.isUsingPostgreSQL()) {
    const repo = repositoryFactory.getSupplierStocksRepository();
    if (repo && typeof repo.findBreakdownByProductIds === 'function') {
      const mainWarehouseId =
        warehouseId != null && Number.isFinite(warehouseId) && warehouseId > 0
          ? String(warehouseId)
          : null;
      const rows = await repo.findBreakdownByProductIds([pid], {
        mainWarehouseId,
        profileId: opts.profileId ?? null,
        // Как в таблице остатков: к закупке, без обнуления после вечерней отсечки.
        availabilityMode: 'purchasable',
      });
      // На МП — только остаток по цене дешёвого со свободным qty (не сумма всех поставщиков).
      if (opts.forMarketplace === true) {
        const { marketplaceSupplierQtyFromBreakdown } = await import(
          './effectiveSupplierCost.service.js'
        );
        suppliers = marketplaceSupplierQtyFromBreakdown(rows || []);
      } else {
        suppliers = (rows || []).reduce((s, row) => s + (Number(row.stock) || 0), 0);
      }
    }
  }

  const reserved =
    opts.forMarketplace === true ? await getReservedQuantityFromMovements(pid, opts) : 0;

  const available = Math.max(0, Math.floor(onHand + incoming + suppliers - reserved));
  return {
    available,
    onHand: clampStockMetric(onHand),
    incoming: clampStockMetric(incoming),
    suppliers: clampStockMetric(suppliers),
    ...(opts.forMarketplace
      ? {
          reserved,
          displayAvailable: available
        }
      : {})
  };
}

/**
 * «Доступно» без поставщиков — как в таблице остатков: (наличие + в пути + поставщики − резерв) − поставщики.
 */
export function computeOwnWarehouseAvailable({ onHand = 0, incoming = 0, reserved = 0 } = {}) {
  return Math.max(
    0,
    Math.floor((Number(onHand) || 0) + (Number(incoming) || 0) - (Number(reserved) || 0))
  );
}

/** Резерв из журнала в рамках открытой транзакции (для проверки перед записью движения). */
export async function getReservedQuantityFromMovementsWithClient(client, productId, opts = {}) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return 0;
  const run = client && typeof client.query === 'function' ? client.query.bind(client) : query;
  const whId = parseStockMovementWarehouseId(opts.warehouseId ?? opts.warehouse_id);
  try {
    if (whId != null) {
      return await queryWarehouseScopedReservedFromMovements(run, pid, whId);
    }
    const r = await run(
      `SELECT ${NET_RESERVED_SUM_EXPR_SQL}::int AS rv
       FROM stock_movements
       WHERE product_id = $1 AND type IN ('reserve', 'unreserve')`,
      [pid]
    );
    return Number(r.rows[0]?.rv ?? 0) || 0;
  } catch {
    return 0;
  }
}

/** Сырой нетто-резерв из журнала (без GREATEST) в рамках транзакции. */
export async function getRawReservedQuantityFromMovementsWithClient(client, productId) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return 0;
  const run = client && typeof client.query === 'function' ? client.query.bind(client) : query;
  try {
    const r = await run(
      `SELECT ${RAW_RESERVED_SUM_EXPR_SQL}::numeric AS rv
       FROM stock_movements
       WHERE product_id = $1 AND type IN ('reserve', 'unreserve')`,
      [pid]
    );
    return Math.max(0, Math.floor(Number(r.rows[0]?.rv ?? 0) || 0));
  } catch {
    return 0;
  }
}

/**
 * Снимок поставки товара: наличие и резерв по одному складу (warehouseId) или сумма по складам для legacy-экранов без фильтра.
 * Операции (резерв, отгрузка, приёмка) всегда передают warehouseId — расчёт только по этому складу.
 * @param {{ warehouseId?: number|string|null, reservedMap?: Map }} [opts]
 */
export async function getProductSupplySnapshotWithClient(client, productId, opts = {}) {
  const pid = typeof productId === 'string' ? parseInt(productId, 10) : Number(productId);
  if (!Number.isFinite(pid) || pid < 1) {
    return { onHand: 0, incoming: 0, reserved: 0, reservedRaw: 0, available: 0, supplyCap: 0 };
  }

  const run = client && typeof client.query === 'function' ? client.query.bind(client) : query;

  const whRaw = opts.warehouseId ?? opts.warehouse_id ?? null;
  const whId =
    whRaw != null && String(whRaw).trim() !== ''
      ? typeof whRaw === 'string'
        ? parseInt(whRaw, 10)
        : Number(whRaw)
      : null;
  const warehouseScoped = Number.isFinite(whId) && whId > 0;

  let onHand = 0;
  if (warehouseScoped) {
    const onHandR = await run(
      `SELECT COALESCE(quantity, 0)::int AS pws_qty
       FROM product_warehouse_stock
       WHERE product_id = $1 AND warehouse_id = $2`,
      [pid, whId]
    );
    onHand = clampStockMetric(Number(onHandR.rows[0]?.pws_qty ?? 0) || 0);
  } else {
    const onHandR = await run(
      `SELECT COALESCE(SUM(quantity), 0)::int AS pws_qty
       FROM product_warehouse_stock
       WHERE product_id = $1`,
      [pid]
    );
    const pwsOnHand = Number(onHandR.rows[0]?.pws_qty ?? 0) || 0;
    let productQty = 0;
    try {
      const pq = await run(`SELECT COALESCE(quantity, 0)::int AS quantity FROM products WHERE id = $1`, [
        pid
      ]);
      productQty = Number(pq.rows[0]?.quantity ?? 0) || 0;
    } catch {
      productQty = 0;
    }
    onHand = clampStockMetric(Math.max(pwsOnHand, productQty));
  }

  let incoming = 0;
  try {
    if (warehouseScoped) {
      incoming = await readWarehouseScopedIncomingWithClient(run, pid, whId);
    } else {
      const pr = await run(
        `SELECT COALESCE(incoming_quantity, 0)::int AS incoming_quantity FROM products WHERE id = $1`,
        [pid]
      );
      incoming = Number(pr.rows[0]?.incoming_quantity ?? 0) || 0;
      const purchaseMaps = await readOpenPurchaseIncomingMaps(run, pid, null);
      incoming = applyOpenPurchaseIncomingReconcile(incoming, purchaseMaps);
    }
  } catch {
    incoming = 0;
  }

  const whReserveOpts = warehouseScoped ? { warehouseId: whId } : {};
  const reservedWarehouseScoped = warehouseScoped
    ? await getReservedQuantityFromMovementsWithClient(client, pid, whReserveOpts)
    : null;
  const reserved =
    opts.reservedMap instanceof Map
      ? opts.reservedMap.get(pid) || 0
      : warehouseScoped
        ? reservedWarehouseScoped
        : await getReservedQuantityFromMovementsWithClient(client, pid);
  const reservedRaw =
    opts.reservedMap instanceof Map
      ? reserved
      : await getRawReservedQuantityFromMovementsWithClient(client, pid);

  const supplyCap = clampStockMetric(onHand) + clampStockMetric(incoming);
  // На конкретном складе «доступно» — по резерву, привязанному к этому складу (не глобальному).
  const reservedForAvailable = warehouseScoped ? reservedWarehouseScoped : reservedRaw;
  const available = computeOwnWarehouseAvailable({
    onHand: clampStockMetric(onHand),
    incoming: clampStockMetric(incoming),
    reserved: clampStockMetric(reservedForAvailable)
  });

  return {
    onHand: clampStockMetric(onHand),
    incoming: clampStockMetric(incoming),
    reserved: clampStockMetric(reserved),
    reservedRaw,
    available,
    supplyCap
  };
}

/**
 * Доступно под резерв: PWS (по складу, если указан) + «в пути» − резерв.
 * При warehouseId резерв считается по движениям этого склада (+ доля legacy без склада).
 */
export async function getReservableSupplyUnitsWithClient(client, productId, opts = {}) {
  const snap = await getProductSupplySnapshotWithClient(client, productId, opts);
  return snap.available;
}

/**
 * Доступно под резерв заказа: наличие на складе (PWS) + «в пути» − резерв из журнала.
 * Без остатков поставщиков (= «Доступно» в таблице остатков минус поставщики).
 */
export async function getReservableSupplyUnits(productId, opts = {}) {
  return getReservableSupplyUnitsWithClient(null, productId, opts);
}

/** Сколько единиц можно зарезервировать сейчас (0 — без записи в журнал). */
export async function getReserveableUnitsWithClient(client, productId, opts = {}) {
  const snap = await getProductSupplySnapshotWithClient(client, productId, opts);
  return Math.max(0, Math.floor(snap.available));
}

export default {
  computeAvailableQuantity,
  computeOwnWarehouseAvailable,
  syncProductReservedQuantityFromJournal,
  getReservedQuantityFromMovements,
  getReservedQuantityFromMovementsWithClient,
  getRawReservedQuantityFromMovementsWithClient,
  getProductSupplySnapshotWithClient,
  getReservableSupplyUnits,
  getReservableSupplyUnitsWithClient,
  getReserveableUnitsWithClient,
  batchOrderAttributedReservedMap,
  mergeJournalAndOrderAttributedReserved,
  NET_RESERVED_MOVEMENT_ROW_CASE_SQL,
  NET_RESERVED_SUM_EXPR_SQL,
  RAW_RESERVED_SUM_EXPR_SQL
};

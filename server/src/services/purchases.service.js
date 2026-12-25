/**
 * Purchases Service
 * Закупки (ожидание) и приёмки по закупке со сканированием.
 *
 * Важное правило: stock_actual = products.quantity (как сейчас),
 * stock_reserved = products.reserved_quantity (как сейчас),
 * stock_incoming = products.incoming_quantity (новое).
 *
 * Изменения actual/incoming выполняются только транзакционно и всегда пишутся в stock_movements.
 */

import { query, transaction } from '../config/database.js';
import repositoryFactory from '../config/repository-factory.js';
import stockMovementsRepositoryPG from '../repositories/stock_movements.repository.pg.js';
import ordersService from './orders.service.js';
import {
  trySubmitPurchaseToSupplier,
  supplierPreSubmitRequired,
  cleanupSupplierBasketOnRollback,
} from './supplierOrderPlacement.service.js';
import {
  supplierSubmitNeedsRollback,
  rollbackItemsForSupplierSubmit,
} from '../utils/supplierSubmitRollback.js';
import {
  enrichProcurementNote,
  upgradeLegacyPurchaseArrivalNote,
  resolveArrivalBucketForSupplier,
  findOpenAutoPurchaseId,
  tryOpenPurchaseBucketLock,
  normalizeArrivalBucket,
} from '../utils/openPurchaseLookup.js';
import { loadWarehouseWeekendDays } from '../utils/warehouseProcurementCalendar.js';
import { parseArrivalBucketFromPurchaseNote } from '../utils/supplierProcurementArrival.js';
import { orderIdsForPurchaseLookup } from '../utils/orderPurchaseLookup.js';
import { addRuntimeNotification } from '../utils/runtime-notifications.js';
import logger from '../utils/logger.js';
import { runWithDbRetry } from '../utils/dbRetry.js';
import { enqueueProcurementReserveJob } from '../utils/procurementReserveQueue.js';
import { NET_RESERVED_MOVEMENT_ROW_CASE_SQL } from '../constants/netReservedStockSql.js';
import { requireWarehouseDocumentScope } from '../utils/stockDocumentScope.js';
import {
  readDocumentIncomingNetOnWarehouse,
  transferIncomingBetweenWarehouses,
} from '../utils/stockWarehouseReassign.js';
import { looksLikeCis } from '../utils/chestnyZnak.js';
import { findProductIdByScanCode } from '../utils/scanProductLookup.js';
import { capDemandLineToSupplierFreeStock } from '../utils/supplierStockReservation.js';
import addressStorageService from './addressStorage.service.js';
import chestnyZnakOps from './chestnyZnakOps.service.js';

/** Подпись склада: в БД есть address и wb_warehouse_name, колонок name/city нет. */
const WAREHOUSE_LABEL_SQL = `NULLIF(TRIM(COALESCE(NULLIF(TRIM(w.name), ''), w.address, w.wb_warehouse_name, '')), '')`;
const PURCHASE_LOCK_TIMEOUT_MS = 60000;
/** Один документ приёмки на закупку для всех сканов экспресса FBO (purchase_receipts.note). */
const EXPRESS_FBO_RECEIPT_NOTE = 'Экспресс FBO';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function scheduleMarketplaceStockAfterSupplierReserve(productIds) {
  const ids = [
    ...new Set(
      (Array.isArray(productIds) ? productIds : [])
        .map((id) => Number(id))
        .filter((n) => Number.isFinite(n) && n > 0)
    ),
  ];
  if (!ids.length) return;
  import('./marketplaceWarehouseStockSync.service.js')
    .then(({ scheduleWarehouseStockMarketplaceSync }) => {
      for (const id of ids) {
        scheduleWarehouseStockMarketplaceSync(id, { source: 'supplier_stock_reserve' });
      }
    })
    .catch((e) => {
      logger.warn('[Purchases] не удалось обновить остаток на маркетплейсе после резерва поставщика', {
        message: e?.message || String(e),
      });
    });
  import('./effectiveSupplierCost.service.js')
    .then(({ scheduleEffectiveCostPriceRecalc }) => {
      for (const id of ids) {
        scheduleEffectiveCostPriceRecalc(id, 3500);
      }
    })
    .catch(() => {});
}

function demandProductIds(items) {
  return (Array.isArray(items) ? items : [])
    .filter((it) => Array.isArray(it?.sourceOrders) && it.sourceOrders.length > 0)
    .map((it) => Number(it.productId ?? it.product_id))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function sourceOrderMatchKeys(marketplace, orderId) {
  const id = String(orderId ?? '').trim().toLowerCase();
  if (!id) return [];
  const raw = String(marketplace ?? '').trim().toLowerCase();
  const db = String(orderMarketplaceToDb(marketplace) || '').trim().toLowerCase();
  return [...new Set([raw, db].filter(Boolean).map((mp) => `${mp}|${id}`))];
}

async function filterRefsLinkedOnPurchase(purchaseId, refs) {
  const list = Array.isArray(refs) ? refs : [];
  if (!list.length || !purchaseId) return [];
  const r = await query(`SELECT source_orders FROM purchase_items WHERE purchase_id = $1`, [purchaseId]);
  const linked = new Set();
  for (const row of r.rows || []) {
    for (const order of parseSourceOrdersJson(row.source_orders)) {
      for (const key of sourceOrderMatchKeys(order?.marketplace, order?.orderId)) linked.add(key);
    }
  }
  return list.filter((ref) =>
    sourceOrderMatchKeys(ref?.marketplace, ref?.orderId).some((key) => linked.has(key))
  );
}

function purchaseTransaction(callback) {
  return transaction(callback, {
    lockTimeoutMs: PURCHASE_LOCK_TIMEOUT_MS,
    statementTimeoutMs: 180000,
  });
}

async function runWithLockRetry(fn, { attempts = 4, delayMs = 2500 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (e?.statusCode !== 503 || i >= attempts - 1) throw e;
      await sleep(delayMs * (i + 1));
    }
  }
  throw lastErr;
}

async function getPurchaseWarehouseId(client, purchaseId) {
  const purId = parseInt(purchaseId, 10);
  if (!Number.isFinite(purId) || purId < 1) return null;
  const run = client && typeof client.query === 'function' ? client.query.bind(client) : query;
  const r = await run('SELECT warehouse_id FROM purchases WHERE id = $1', [purId]);
  const wh = r.rows?.[0]?.warehouse_id;
  if (wh == null || wh === '') return null;
  const n = Number(wh);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Записи журнала «Закупка — ожидание» после увеличения incoming (lightIncoming). */
async function writePurchaseIncomingJournalEntries(
  client,
  purchaseId,
  incomingDeltas,
  profileId,
  warehouseId = undefined
) {
  if (!incomingDeltas?.size || purchaseId == null) return;
  const purId = parseInt(purchaseId, 10);
  if (!Number.isFinite(purId) || purId < 1) return;
  let whId = warehouseId;
  if (whId === undefined) {
    whId = await getPurchaseWarehouseId(client, purchaseId);
  }
  for (const [productId, qty] of incomingDeltas.entries()) {
    const d = Math.max(0, parseInt(qty, 10) || 0);
    const pid = Number(productId);
    if (d <= 0 || !Number.isFinite(pid) || pid < 1) continue;
    await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
      productId: pid,
      type: 'incoming',
      quantityChange: d,
      reason: `Закупка №${purId} — ожидание`,
      meta: { purchase_id: purId },
      warehouseId: whId,
      profileId,
    });
  }
}

/** «В пути» после commit — один запрос, одно соединение из пула (без N× advisory lock). */
async function applyIncomingDeltasAfterCommit(deltas, { purchaseId = null, profileId = null } = {}) {
  if (!deltas || deltas.size === 0) return;
  const batchIds = [];
  const batchQtys = [];
  for (const [productId, qty] of deltas.entries()) {
    const d = Math.max(0, parseInt(qty, 10) || 0);
    if (d <= 0) continue;
    batchIds.push(Number(productId));
    batchQtys.push(d);
  }
  if (batchIds.length === 0) return;
  await query(
    `UPDATE products p
     SET incoming_quantity = GREATEST(0, COALESCE(p.incoming_quantity, 0) + v.qty),
         updated_at = CURRENT_TIMESTAMP
     FROM unnest($1::bigint[], $2::int[]) AS v(product_id, qty)
     WHERE p.id = v.product_id`,
    [batchIds, batchQtys]
  );
  const warehouseId = purchaseId != null ? await getPurchaseWarehouseId(null, purchaseId) : null;
  await writePurchaseIncomingJournalEntries(null, purchaseId, deltas, profileId, warehouseId);
  if (purchaseId != null && profileId != null) {
    await transaction(async (client) => {
      for (const productId of batchIds) {
        await reconcilePurchasePendingIncomingOnWarehouseInTx(client, purchaseId, productId, profileId);
      }
    });
  }
  scheduleProcurementReserveReapply(batchIds, {
    label: 'background reserve after incoming batch update',
  });
  if (purchaseId != null) {
    const items = await query(
      'SELECT product_id, source_orders FROM purchase_items WHERE purchase_id = $1',
      [purchaseId]
    );
    scheduleReapplyReserveForPurchaseSourceOrders(items.rows || [], {
      label: 'reapply reserve for linked orders after incoming batch update',
    });
  }
}

// Anti-duplicate scans (in-memory): receiptId|barcode -> ts.
// Один физический скан иногда даёт 2-3 HTTP запроса (\\n + Enter, или повтор в драйвере).
const _scanRecent = new Map();
function scanKey(receiptId, barcode, sku, scannerId = null) {
  const rid = Number(receiptId);
  const b = barcode != null ? String(barcode).trim() : '';
  const s = sku != null ? String(sku).trim() : '';
  const digits = b ? b.replace(/\\D+/g, '') : '';
  const sc = scannerId != null ? String(scannerId).trim() : '';
  // Важно: несколько сканеров могут сканировать одну общую приёмку. Анти-дубликат должен быть "на сканер",
  // иначе один сканер будет подавлять легитимные сканы другого.
  return `${rid}|${sc || 'no-scanner'}|${digits || b || s}`;
}
function shouldIgnoreDuplicateScan(key, windowMs = 800) {
  const now = Date.now();
  const prev = _scanRecent.get(key) || 0;
  if (prev && now - prev < windowMs) return true;
  _scanRecent.set(key, now);
  if (_scanRecent.size > 5000) {
    for (const [k, t] of _scanRecent.entries()) {
      if (now - t > 5 * 60 * 1000) _scanRecent.delete(k);
    }
  }
  return false;
}

function normalizeReceiptScanMeta(existingMeta) {
  if (existingMeta == null || existingMeta === '') return {};
  if (typeof existingMeta === 'string') {
    try {
      const parsed = JSON.parse(existingMeta);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : {};
    } catch {
      return {};
    }
  }
  if (typeof existingMeta === 'object' && !Array.isArray(existingMeta)) {
    return { ...existingMeta };
  }
  return {};
}

function touchReceiptScanMeta(existingMeta, scannerOrOpts = null, userIdArg = null) {
  let scannerId = scannerOrOpts;
  let userId = userIdArg;
  if (scannerOrOpts && typeof scannerOrOpts === 'object' && !Array.isArray(scannerOrOpts)) {
    scannerId = scannerOrOpts.scannerId ?? null;
    userId = scannerOrOpts.userId ?? null;
  }
  const sc = scannerId != null && String(scannerId).trim() !== '' ? String(scannerId).trim() : '_default';
  const now = Date.now();
  const base = normalizeReceiptScanMeta(existingMeta);
  const byScanner =
    base.byScanner && typeof base.byScanner === 'object' && !Array.isArray(base.byScanner)
      ? { ...base.byScanner }
      : {};
  byScanner[sc] = now;
  const byUser =
    base.byUser && typeof base.byUser === 'object' && !Array.isArray(base.byUser)
      ? { ...base.byUser }
      : {};
  const uidRaw = userId != null && userId !== '' ? Number(userId) : null;
  if (uidRaw != null && Number.isFinite(uidRaw)) {
    byUser[String(uidRaw)] = now;
  }
  return { ...base, byScanner, byUser, lastScannerId: sc, lastScanAt: now };
}

async function upsertReceiptItemQuantityInTx(
  client,
  receiptId,
  productId,
  { delta = 0, absoluteQty = null, scannerId = null, userId = null } = {}
) {
  const rid = Number(receiptId);
  const pid = Number(productId);
  if (!Number.isFinite(rid) || rid < 1 || !Number.isFinite(pid) || pid < 1) {
    const err = new Error('Некорректные параметры строки приёмки');
    err.statusCode = 400;
    throw err;
  }
  const existing = await client.query(
    `SELECT id, scanned_quantity, scan_meta FROM purchase_receipt_items WHERE receipt_id = $1 AND product_id = $2 FOR UPDATE`,
    [rid, pid]
  );
  const row = existing.rows?.[0];
  const prevQty = row ? Math.max(0, parseInt(row.scanned_quantity, 10) || 0) : 0;
  let nextQty;
  if (absoluteQty != null && absoluteQty !== '') {
    nextQty = Math.max(0, Math.floor(Number(absoluteQty) || 0));
  } else {
    nextQty = Math.max(0, prevQty + Math.floor(Number(delta) || 0));
  }
  const meta = touchReceiptScanMeta(row?.scan_meta, { scannerId, userId });
  if (row?.id) {
    const up = await client.query(
      `UPDATE purchase_receipt_items
       SET scanned_quantity = $2, scan_meta = $3::jsonb, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING scanned_quantity, scan_meta`,
      [row.id, nextQty, JSON.stringify(meta)]
    );
    return {
      scannedQuantity: up.rows?.[0]?.scanned_quantity ?? nextQty,
      scanMeta: up.rows?.[0]?.scan_meta ?? meta,
    };
  }
  const ins = await client.query(
    `INSERT INTO purchase_receipt_items (receipt_id, product_id, scanned_quantity, scan_meta)
     VALUES ($1, $2, $3, $4::jsonb)
     RETURNING scanned_quantity, scan_meta`,
    [rid, pid, nextQty, JSON.stringify(meta)]
  );
  return {
    scannedQuantity: ins.rows?.[0]?.scanned_quantity ?? nextQty,
    scanMeta: ins.rows?.[0]?.scan_meta ?? meta,
  };
}

let _hasPurchasePriceCol = null;
async function hasPurchasePriceColumn(executor = query) {
  if (_hasPurchasePriceCol != null) return _hasPurchasePriceCol;
  const r = await executor(
    `SELECT 1
     FROM information_schema.columns
     WHERE table_name = 'purchase_items' AND column_name = 'purchase_price'
     LIMIT 1`
  );
  _hasPurchasePriceCol = (r.rows?.length ?? 0) > 0;
  return _hasPurchasePriceCol;
}

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isNaN(n) ? null : n;
}

const RECEIPT_CALENDAR_TZ = 'Europe/Moscow';

function receiptCalendarDayKey(isoOrDate) {
  const d = isoOrDate != null ? new Date(isoOrDate) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-CA', { timeZone: RECEIPT_CALENDAR_TZ });
}

async function getDefaultWarehouseIdForTx(client, profileId = null) {
  const pid = normalizeProfileId(profileId);
  const r = pid
    ? await client.query(
        `SELECT id FROM warehouses
         WHERE type = 'warehouse' AND supplier_id IS NULL AND profile_id = $1
         ORDER BY id ASC LIMIT 1`,
        [pid]
      )
    : await client.query(
    `SELECT id FROM warehouses WHERE type = 'warehouse' AND supplier_id IS NULL ORDER BY id ASC LIMIT 1`
  );
  return r.rows?.[0]?.id ?? null;
}

async function resolveReceiptWarehouseIdForTx(client, warehouseId, profileId = null) {
  if (warehouseId == null || warehouseId === '') return await getDefaultWarehouseIdForTx(client, profileId);
  const wid = typeof warehouseId === 'string' ? parseInt(warehouseId, 10) : Number(warehouseId);
  if (!wid || Number.isNaN(wid)) {
    const err = new Error('Некорректный склад приёмки');
    err.statusCode = 400;
    throw err;
  }
  const r = await client.query(
    `SELECT id FROM warehouses WHERE id = $1 AND type = 'warehouse' AND supplier_id IS NULL LIMIT 1`,
    [wid]
  );
  if (!r.rows?.length) {
    const err = new Error('Склад приёмки не найден');
    err.statusCode = 404;
    throw err;
  }
  return r.rows[0].id;
}

/** Увеличить свободный остаток на складе по умолчанию (дельта); products.quantity синхронизируется триггером. */
async function addToDefaultWarehouseStock(client, productId, delta, profileId = null) {
  const d = Math.max(0, parseInt(delta, 10) || 0);
  if (d <= 0) return;
  const dwId = await getDefaultWarehouseIdForTx(client, profileId);
  if (!dwId) return;
  await client.query(
    `INSERT INTO product_warehouse_stock (product_id, warehouse_id, quantity)
     VALUES ($1, $2, GREATEST(0, COALESCE((SELECT quantity FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2 FOR UPDATE), 0) + $3::int))
     ON CONFLICT (product_id, warehouse_id) DO UPDATE SET quantity = GREATEST(0, product_warehouse_stock.quantity + $3::int)`,
    [productId, dwId, d]
  );
}

async function assertPurchaseInProfile(client, purchaseId, profileId) {
  const pid = normalizeProfileId(profileId);
  if (pid == null) return;
  const r = await client.query(
    `SELECT 1 FROM purchases WHERE id = $1 AND profile_id = $2 LIMIT 1`,
    [purchaseId, pid]
  );
  if (!r.rows?.length) {
    const err = new Error('Закупка не найдена');
    err.statusCode = 404;
    throw err;
  }
}

/** marketplace как в API заказов → значение в колонке orders.marketplace */
function orderMarketplaceToDb(marketplace) {
  const m = String(marketplace || '').toLowerCase();
  if (m === 'wildberries' || m === 'wb') return 'wb';
  if (m === 'yandex' || m === 'ym' || m === 'yandexmarket') return 'ym';
  if (m === 'manual') return 'manual';
  return m === 'ozon' ? 'ozon' : 'ozon';
}

function normalizeSourceOrderList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const x of arr) {
    if (!x || x.marketplace == null || x.orderId == null) continue;
    const marketplace = String(x.marketplace).trim();
    const orderId = String(x.orderId).trim();
    if (!marketplace || !orderId) continue;
    const entry = { marketplace, orderId };
    const qtyRaw = x.quantity ?? x.qty ?? null;
    if (qtyRaw != null && String(qtyRaw).trim() !== '') {
      const q = Math.max(1, Math.floor(Number(qtyRaw)) || 1);
      entry.quantity = q;
    }
    const submittedAt = x.supplierSubmittedAt ?? x.supplier_submitted_at ?? null;
    if (submittedAt != null && String(submittedAt).trim() !== '') {
      entry.supplierSubmittedAt = submittedAt;
    }
    const basketId = x.supplierBasketItemId ?? x.supplier_basket_item_id ?? null;
    if (basketId != null && String(basketId).trim() !== '') {
      entry.supplierBasketItemId = basketId;
    }
    out.push(entry);
  }
  return out;
}

function sumSourceOrderQuantities(raw) {
  const list = parseSourceOrdersJson(raw);
  let total = 0;
  for (const entry of list) {
    const qty = Math.floor(Number(entry?.quantity) || 0);
    if (qty > 0) total += qty;
  }
  if (total > 0) return total;
  return list.length;
}

/** Нетто резерва FBO, поставленного этой закупкой, по товару. */
async function loadFboPurchaseReserveByProduct(purchaseId, productIds) {
  const id = Number(purchaseId);
  const pids = [...new Set((productIds || []).map((pid) => Number(pid)).filter((pid) => pid > 0))];
  const result = new Map();
  if (!id || !pids.length) return result;
  try {
    const locked = await query(
      `SELECT product_id,
              GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))::int AS qty
       FROM stock_movements
       WHERE product_id = ANY($2::bigint[])
         AND type IN ('reserve', 'unreserve')
         AND meta->>'purchase_id' = $1::text
         AND COALESCE(meta->>'fbo_purchase_lock', '') IN ('true', '1')
       GROUP BY product_id`,
      [String(id), pids]
    );
    for (const row of locked.rows || []) {
      const pid = Number(row.product_id);
      const qty = Math.max(0, Math.floor(Number(row.qty) || 0));
      if (pid > 0 && qty > 0) result.set(pid, qty);
    }
  } catch (err) {
    logger.warn('[Purchases] FBO reserve lookup failed', { purchaseId: id, message: err?.message });
  }
  const missing = pids.filter((pid) => !result.has(pid));
  if (!missing.length) return result;
  try {
    const links = await query(
      `SELECT items FROM fbo_purchase_calc_purchase_links WHERE purchase_id = $1`,
      [id]
    );
    const linked = new Map();
    for (const row of links.rows || []) {
      const items = Array.isArray(row.items) ? row.items : [];
      for (const it of items) {
        const pid = Number(it?.productId ?? it?.product_id);
        const qty = Math.max(0, Math.floor(Number(it?.quantity) || 0));
        if (!missing.includes(pid) || qty < 1) continue;
        linked.set(pid, (linked.get(pid) || 0) + qty);
      }
    }
    for (const [pid, qty] of linked) {
      if (!result.has(pid)) result.set(pid, qty);
    }
  } catch (err) {
    logger.warn('[Purchases] FBO purchase link lookup failed', { purchaseId: id, message: err?.message });
  }
  return result;
}

function parseSourceOrdersJson(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return normalizeSourceOrderList(raw);
  if (typeof raw === 'string') {
    try {
      const j = JSON.parse(raw);
      return normalizeSourceOrderList(Array.isArray(j) ? j : []);
    } catch {
      return [];
    }
  }
  return [];
}

function collectProductIdsFromPurchaseItems(items) {
  const ids = new Set();
  for (const it of items || []) {
    const pid = parseInt(it.productId ?? it.product_id, 10);
    if (Number.isFinite(pid) && pid > 0) ids.add(pid);
  }
  return ids;
}

function collectSourceOrdersFromPurchaseItems(items) {
  const map = new Map();
  for (const it of items || []) {
    for (const o of normalizeSourceOrderList(it?.sourceOrders)) {
      const dbMp = orderMarketplaceToDb(o.marketplace);
      const oid = String(o.orderId ?? '').trim();
      if (!dbMp || !oid) continue;
      map.set(`${dbMp}|${oid}`, { marketplace: dbMp, orderId: oid });
    }
  }
  return [...map.values()];
}

function formatSourceOrderIdsForMessage(refs, limit = 12) {
  const ids = (refs || []).map((r) => String(r.orderId || '').trim()).filter(Boolean);
  if (!ids.length) return '';
  const head = ids.slice(0, limit);
  return head.join(', ') + (ids.length > limit ? '…' : '');
}

async function notifySupplierSubmitFailed({
  supplierSubmit,
  orderRefs,
  purchaseId,
  supplierName,
  profileId,
}) {
  const refs = Array.isArray(orderRefs) ? orderRefs : [];
  const orderLabel = formatSourceOrderIdsForMessage(refs) || '—';
  const reason =
    String(supplierSubmit?.message || '').trim() ||
    'Поставщик не принял позиции (ошибка API или блок заказа)';
  const name = supplierName || supplierSubmit?.supplierName || 'поставщик';
  const orderKey = refs
    .map((r) => String(r.orderId || '').trim())
    .filter(Boolean)
    .sort()
    .join(',');
  try {
    await addRuntimeNotification({
      type: 'supplier_order_submit_failed',
      severity: 'error',
      source: 'supplier_order_placement',
      dedupeKey: orderKey ? `supplier_order_submit_failed|${name}|${orderKey}` : null,
      title: 'Заказы не отправлены поставщику',
      message:
        `${name}: ${reason}. Заказы остались в статусе «Новый»: ${orderLabel}.` +
        (purchaseId ? ` Локальная закупка №${purchaseId} откачена.` : ''),
      meta: {
        url: '/orders?status=new',
        purchase_id: purchaseId || null,
        profile_id: profileId ?? null,
        supplier_name: name,
        order_ids: refs.map((r) => r.orderId),
        reason: supplierSubmit?.reason || null,
      },
    });
  } catch (e) {
    logger.warn('[Purchases] notifySupplierSubmitFailed failed', {
      message: e?.message || String(e),
    });
  }
}

async function loadOrderRowsForSourceOrders(sourceOrders) {
  const rows = [];
  for (const ref of sourceOrders || []) {
    const r = await query(
      `SELECT id, marketplace, order_id, order_group_id, product_id, offer_id, marketplace_sku,
              product_name, quantity, price, status, delivery_address, created_at
       FROM orders
       WHERE marketplace = $1 AND order_id = $2
       LIMIT 1`,
      [ref.marketplace, ref.orderId]
    );
    const row = r.rows?.[0];
    if (!row) continue;
    rows.push({
      id: row.id,
      marketplace: row.marketplace,
      orderId: row.order_id,
      order_id: row.order_id,
      productId: row.product_id,
      product_id: row.product_id,
      offerId: row.offer_id,
      offer_id: row.offer_id,
      marketplaceSku: row.marketplace_sku,
      marketplace_sku: row.marketplace_sku,
      productName: row.product_name,
      product_name: row.product_name,
      quantity: row.quantity,
      status: row.status,
      deliveryAddress: row.delivery_address,
      delivery_address: row.delivery_address,
      createdAt: row.created_at,
    });
  }
  return rows;
}

/**
 * После закупки — дозарезервировать заказы из source_orders (не только FIFO по product_id).
 */
function scheduleReapplyReserveForPurchaseSourceOrders(items, { label = 'purchase-source-reserve' } = {}) {
  const refs = collectSourceOrdersFromPurchaseItems(items);
  if (!refs.length) return;
  setImmediate(() => {
    enqueueProcurementReserveJob(async () => {
      const rows = await runWithDbRetry(() => loadOrderRowsForSourceOrders(refs), {
        label: `${label}-load`,
        attempts: 3,
        delayMs: 2000,
      });
      if (!rows.length) return;
      await runWithDbRetry(
        () =>
          ordersService._reapplyReserveForOrderRows(rows, {
            allowDespiteManualUnreserve: true
          }),
        {
        label,
        attempts: 3,
        delayMs: 2000,
      }).catch((e) => {
        logger.warn(`[Purchases] ${label}`, { message: e?.message || String(e) });
      });
    }, { label });
  });
}

/**
 * После закупки / «в пути»: дозарезервировать заказы «В закупке» по FIFO (наличие + incoming − резерв).
 * Отдельно от начисления incoming — иначе в UI «в пути» есть, а колонка «Резерв» = 0.
 */
function scheduleProcurementReserveReapply(productIds, { label = 'procurement-reserve' } = {}) {
  const pids = [...(productIds instanceof Set ? productIds : new Set(productIds || []))].filter(
    (id) => Number.isFinite(id) && id > 0
  );
  if (!pids.length) return;
  setImmediate(() => {
    enqueueProcurementReserveJob(async () => {
      for (const productId of pids) {
        await runWithDbRetry(
          () => ordersService.ensureReservesForProductIfSupplyAvailable(productId),
          { label: `${label}-p${productId}`, attempts: 3, delayMs: 2000 }
        ).catch((e) => {
          logger.warn(`[Purchases] ${label}`, {
            productId,
            message: e?.message || String(e),
          });
        });
      }
      // После заказов: остаток «в пути» резервируем под поставки FBO (нал и путь).
      try {
        const { default: fboSupplyReserveService } = await import('./fboSupplyReserve.service.js');
        for (const productId of pids) {
          await fboSupplyReserveService.onSupplyStockEvent(productId, null, { immediate: true });
        }
      } catch (e) {
        logger.warn(`[Purchases] ${label} FBO`, { message: e?.message || String(e) });
      }
    }, { label });
  });
}

function sourceOrderEntryKey(o) {
  return sourceOrderKey(o?.marketplace, o?.orderId);
}

function sourceOrderQty(o) {
  return Math.max(1, Math.floor(Number(o?.quantity)) || 1);
}

/**
 * Приёмка отдаёт товар по FIFO — бывает, более старому заказу из другой открытой закупки.
 * Тогда меняем заказы местами в source_orders: иначе ждущий заказ этой закупки не числится
 * ни в одной открытой (в списке заказов нет поставщика), а в чужой висит уже обеспеченный.
 */
async function swapSourceOrdersAfterForeignPromotion(purchaseId, profileId, promoted) {
  const byProduct = new Map();
  for (const p of promoted || []) {
    const productId = Number(p?.productId);
    const orderId = String(p?.orderId ?? '').trim();
    if (!Number.isFinite(productId) || productId < 1 || !orderId) continue;
    if (!byProduct.has(productId)) byProduct.set(productId, []);
    byProduct.get(productId).push({ marketplace: orderMarketplaceToDb(p.marketplace), orderId });
  }
  let swapped = 0;
  for (const [productId, promotedRefs] of byProduct) {
    await transaction(async (client) => {
      const own = await client.query(
        `SELECT id, source_orders FROM purchase_items WHERE purchase_id = $1 AND product_id = $2 LIMIT 1 FOR UPDATE`,
        [purchaseId, productId]
      );
      const ownItem = own.rows?.[0];
      if (!ownItem) return;
      const ownList = parseSourceOrdersJson(ownItem.source_orders);
      const ownKeys = new Set(ownList.map(sourceOrderEntryKey));
      const promotedKeys = new Set(promotedRefs.map(sourceOrderEntryKey));
      const foreign = promotedRefs.filter((r) => !ownKeys.has(sourceOrderEntryKey(r)));
      if (!foreign.length) return;

      const notPromoted = ownList.filter((o) => !promotedKeys.has(sourceOrderEntryKey(o)));
      if (!notPromoted.length) return;
      const waitingR = await client.query(
        `SELECT marketplace, order_id FROM orders
          WHERE profile_id = $1 AND product_id = $2 AND order_id = ANY($3::text[])
            AND status IN ('new', 'in_procurement')`,
        [profileId, productId, notPromoted.map((o) => String(o.orderId).trim())]
      );
      const waitingKeys = new Set(
        (waitingR.rows || []).map((r) => sourceOrderKey(r.marketplace, r.order_id))
      );
      const waiting = notPromoted.filter((o) => waitingKeys.has(sourceOrderEntryKey(o)));

      let ownChanged = false;
      for (const f of foreign) {
        const other = await client.query(
          `SELECT pi.id, pi.purchase_id, pi.source_orders
             FROM purchase_items pi
             JOIN purchases p ON p.id = pi.purchase_id
            WHERE p.profile_id = $1 AND p.status = 'open' AND pi.product_id = $2 AND pi.purchase_id <> $3
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(COALESCE(pi.source_orders, '[]'::jsonb)) e
                 WHERE LOWER(TRIM(e->>'orderId')) = $4
              )
            ORDER BY p.id
            LIMIT 1
            FOR UPDATE OF pi`,
          [profileId, productId, purchaseId, f.orderId.toLowerCase()]
        );
        const otherItem = other.rows?.[0];
        if (!otherItem) continue;
        const otherList = parseSourceOrdersJson(otherItem.source_orders);
        const idxF = otherList.findIndex((o) => sourceOrderEntryKey(o) === sourceOrderEntryKey(f));
        if (idxF < 0) continue;
        const fEntry = otherList[idxF];
        const wIdx = waiting.findIndex((o) => sourceOrderQty(o) === sourceOrderQty(fEntry));
        if (wIdx < 0) continue;
        const dEntry = waiting.splice(wIdx, 1)[0];
        const idxD = ownList.findIndex((o) => sourceOrderEntryKey(o) === sourceOrderEntryKey(dEntry));
        if (idxD < 0) continue;

        ownList[idxD] = { ...ownList[idxD], marketplace: fEntry.marketplace, orderId: fEntry.orderId };
        otherList[idxF] = { ...fEntry, marketplace: dEntry.marketplace, orderId: dEntry.orderId };
        await client.query(`UPDATE purchase_items SET source_orders = $2::jsonb WHERE id = $1`, [
          otherItem.id,
          JSON.stringify(otherList),
        ]);
        ownChanged = true;
        swapped += 1;
        logger.info('[Purchases] source_orders: обмен заказами после приёмки', {
          purchaseId,
          otherPurchaseId: Number(otherItem.purchase_id),
          productId,
          receivedBy: fEntry.orderId,
          movedToOther: dEntry.orderId,
        });
      }
      if (ownChanged) {
        await client.query(`UPDATE purchase_items SET source_orders = $2::jsonb WHERE id = $1`, [
          ownItem.id,
          JSON.stringify(ownList),
        ]);
      }
    });
  }
  return swapped;
}

/** После приёмки/заказа у поставщика: дозарезервировать и перевести покрытие «в пути» → «со склада». */
async function reapplyInProcurementReservesForPurchase(purchaseId, profileId) {
  const purId = parseInt(purchaseId, 10);
  const pid = normalizeProfileId(profileId);
  if (!purId || Number.isNaN(purId) || pid == null) return;
  const items = await query(
    'SELECT product_id FROM purchase_items WHERE purchase_id = $1',
    [purId]
  );
  const productIds = new Set();
  for (const row of items.rows || []) {
    const p = parseInt(row.product_id, 10);
    if (Number.isFinite(p) && p > 0) productIds.add(p);
  }
  if (productIds.size > 0) {
    try {
      // Без фильтра sourceOrders: иначе резерв «с пути» у нового заказа (не из source_orders
      // этой закупки) не переводится на наличие, когда на склад пришла единица от
      // отменённого/другого заказа. Бюджет on_hand по FIFO и так безопасен.
      const promotion = await ordersService.promoteIncomingOrderReservesToOnHand({
        productIds: [...productIds],
        profileId: pid,
        reason: `Приёмка по закупке №${purId}: резерв «в пути» → со склада`,
      });
      if (promotion?.promoted?.length) {
        await swapSourceOrdersAfterForeignPromotion(purId, pid, promotion.promoted).catch((e) => {
          logger.warn('[Purchases] swapSourceOrdersAfterForeignPromotion failed', {
            purchaseId: purId,
            message: e?.message || String(e),
          });
        });
      }
    } catch (e) {
      logger.warn('[Purchases] promoteIncomingOrderReservesToOnHand failed', {
        purchaseId: purId,
        message: e?.message || String(e),
      });
    }
  }
  scheduleProcurementReserveReapply(productIds, {
    label: 'background reapply reserve after purchase',
  });
}

async function mergeSourceOrdersInTx(client, purchaseId, productId, newOrders) {
  const norm = normalizeSourceOrderList(newOrders);
  if (norm.length === 0) return;
  const r = await client.query(
    `SELECT source_orders FROM purchase_items WHERE purchase_id = $1 AND product_id = $2`,
    [purchaseId, productId]
  );
  if (!r.rows?.length) return;
  const existing = parseSourceOrdersJson(r.rows[0].source_orders);
  const key = (o) => `${String(o.marketplace || '').toLowerCase()}|${String(o.orderId ?? '').toLowerCase()}`;
  const map = new Map();
  for (const o of existing) {
    const k = key(o);
    if (!k.endsWith('|')) map.set(k, { ...o, orderId: String(o.orderId) });
  }
  for (const o of norm) {
    const k = key(o);
    const prev = map.get(k);
    if (prev) {
      const prevQty =
        prev.quantity != null ? Math.max(1, Math.floor(Number(prev.quantity)) || 1) : null;
      const nextQty =
        o.quantity != null ? Math.max(1, Math.floor(Number(o.quantity)) || 1) : null;
      map.set(k, {
        ...prev,
        ...o,
        quantity:
          nextQty != null || prevQty != null
            ? Math.max(prevQty || 0, nextQty || 0)
            : undefined,
        // Не затираем факт отправки поставщику при дозаполнении закупки
        supplierSubmittedAt: prev.supplierSubmittedAt ?? o.supplierSubmittedAt ?? null,
        supplierBasketItemId: prev.supplierBasketItemId ?? o.supplierBasketItemId ?? null,
      });
    } else {
      map.set(k, { ...o });
    }
  }
  const merged = [...map.values()].map((o) => {
    const entry = { marketplace: o.marketplace, orderId: String(o.orderId) };
    if (o.quantity != null) {
      entry.quantity = Math.max(1, Math.floor(Number(o.quantity)) || 1);
    }
    if (o.supplierSubmittedAt != null && String(o.supplierSubmittedAt).trim() !== '') {
      entry.supplierSubmittedAt = o.supplierSubmittedAt;
    }
    if (o.supplierBasketItemId != null && String(o.supplierBasketItemId).trim() !== '') {
      entry.supplierBasketItemId = o.supplierBasketItemId;
    }
    return entry;
  });
  await client.query(
    `UPDATE purchase_items SET source_orders = $3::jsonb, updated_at = CURRENT_TIMESTAMP WHERE purchase_id = $1 AND product_id = $2`,
    [purchaseId, productId, JSON.stringify(merged)]
  );
}

async function assertProductAllowedInProfile(client, productId, profileId) {
  const pid = normalizeProfileId(profileId);
  if (pid == null) return;
  const res = await client.query(
    `SELECT 1 FROM products p
     WHERE p.id = $1
       AND p.profile_id = $2::bigint`,
    [productId, pid]
  );
  if (!res.rows?.length) {
    const err = new Error('Товар недоступен в вашем аккаунте');
    err.statusCode = 403;
    throw err;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function normalizePurchasePrice(raw) {
  if (raw == null || raw === '') return null;
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw).replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function mergePurchaseLinePrices(prevPrice, prevQty, nextPrice, nextQty) {
  const pq = Math.max(0, Number(prevQty) || 0);
  const nq = Math.max(0, Number(nextQty) || 0);
  const hasPrev = prevPrice != null && pq > 0;
  const hasNext = nextPrice != null && nq > 0;
  if (!hasPrev && !hasNext) return null;
  if (!hasPrev) return nextPrice;
  if (!hasNext) return prevPrice;
  const totalQty = pq + nq;
  if (totalQty <= 0) return null;
  return Math.round((Number(prevPrice) * pq + Number(nextPrice) * nq) / totalQty * 100) / 100;
}

/** Увеличить incoming на дельту по операции закупки (создание / добавление количества). */
async function addIncomingDeltaForPurchaseInTx(
  client,
  purchaseId,
  productId,
  deltaQty,
  profileId,
  { lightIncoming = false, skipProductAssert = false } = {}
) {
  const d = Math.max(0, parseInt(deltaQty, 10) || 0);
  if (d <= 0) return;
  const pid = Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return;
  if (!skipProductAssert) {
    await assertProductAllowedInProfile(client, pid, profileId);
  }
  if (lightIncoming) {
    await client.query(
      `UPDATE products
       SET incoming_quantity = GREATEST(0, COALESCE(incoming_quantity, 0) + $1),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [d, pid]
    );
    return;
  }
  await client.query('SELECT id FROM products WHERE id = $1 FOR UPDATE', [pid]);
  const pr = await client.query('SELECT COALESCE(incoming_quantity, 0) AS inc FROM products WHERE id = $1', [pid]);
  const incoming = pr.rows?.[0]?.inc != null ? Number(pr.rows[0].inc) : 0;
  const newIncoming = Math.max(0, incoming + d);
  await client.query(
    'UPDATE products SET incoming_quantity = GREATEST(0, $1::int), updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [newIncoming, pid]
  );
  const purchaseWarehouseId = await getPurchaseWarehouseId(client, purchaseId);
  await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
    productId: pid,
    type: 'incoming',
    quantityChange: d,
    reason: `Закупка №${purchaseId} — ожидание`,
    meta: { purchase_id: purchaseId },
    warehouseId: purchaseWarehouseId,
    profileId,
  });
}

/** Догнать журнал incoming до непринятого ожидания по строке закупки на складе назначения. */
async function reconcilePurchasePendingIncomingOnWarehouseInTx(
  client,
  purchaseId,
  productId,
  profileId
) {
  const purId = parseInt(purchaseId, 10);
  const pid = Number(productId);
  if (!Number.isFinite(purId) || purId < 1 || !Number.isFinite(pid) || pid < 1) return;

  const line = await client.query(
    `SELECT expected_quantity, received_quantity FROM purchase_items
     WHERE purchase_id = $1 AND product_id = $2`,
    [purId, pid]
  );
  const row = line.rows?.[0];
  if (!row) return;

  const expected = Math.max(0, Math.floor(Number(row.expected_quantity) || 0));
  const received = Math.max(0, Math.floor(Number(row.received_quantity) || 0));
  const pending = Math.max(0, expected - received);
  if (pending <= 0) return;

  const wh = await getPurchaseWarehouseId(client, purId);
  const docNet = await readDocumentIncomingNetOnWarehouse(client, pid, wh, {
    metaKey: 'purchase_id',
    documentId: purId,
  });
  const gap = pending - docNet;
  if (gap <= 0) return;

  await client.query('SELECT id FROM products WHERE id = $1 FOR UPDATE', [pid]);
  const pr = await client.query(
    'SELECT COALESCE(incoming_quantity, 0)::int AS inc FROM products WHERE id = $1',
    [pid]
  );
  const currentInc = Math.max(0, Number(pr.rows?.[0]?.inc) || 0);
  await client.query(
    'UPDATE products SET incoming_quantity = GREATEST(0, $1::int), updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [Math.max(0, currentInc + gap), pid]
  );
  await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
    productId: pid,
    type: 'incoming',
    quantityChange: gap,
    reason: `Закупка №${purId} — ожидание`,
    meta: { purchase_id: purId, incoming_reconcile: true },
    warehouseId: wh,
    profileId,
  });
}

async function mergeNormalizedPurchaseLines(normalized) {
  const byProduct = new Map();
  for (const it of normalized) {
    const pid = it.productId;
    if (!byProduct.has(pid)) {
      byProduct.set(pid, {
        productId: pid,
        qty: 0,
        sourceOrders: [],
        purchasePrice: null,
      });
    }
    const row = byProduct.get(pid);
    const oldQty = row.qty;
    row.qty += it.qty;
    row.purchasePrice = mergePurchaseLinePrices(
      row.purchasePrice,
      oldQty,
      it.purchasePrice ?? null,
      it.qty
    );
    row.sourceOrders = normalizeSourceOrderList([...row.sourceOrders, ...it.sourceOrders]);
  }
  return [...byProduct.values()];
}

/** Новая закупка: только INSERT (без ON CONFLICT — быстрее и без блокировок). */
async function insertNewPurchaseLineItemsInTx(
  client,
  purchaseId,
  normalized,
  profileId,
  { hasPrice, lightIncoming = false, deferIncomingUpdate = false } = {}
) {
  const merged = await mergeNormalizedPurchaseLines(normalized);
  return applyPurchaseLineItemsInTx(client, purchaseId, merged, profileId, {
    hasPrice,
    lightIncoming,
    insertOnly: true,
    deferIncomingUpdate,
  });
}

async function applyPurchaseLineItemsInTx(
  client,
  purchaseId,
  normalized,
  profileId,
  { hasPrice, lightIncoming = false, insertOnly = false, deferIncomingUpdate = false } = {}
) {
  if (!normalized.length) return null;

  const pidNorm = normalizeProfileId(profileId);
  const productIds = [...new Set(normalized.map((it) => it.productId).filter(Boolean))];
  if (pidNorm != null && productIds.length > 0) {
    const allowed = await client.query(
      `SELECT id FROM products WHERE id = ANY($1::bigint[]) AND profile_id = $2::bigint`,
      [productIds, pidNorm]
    );
    const ok = new Set((allowed.rows || []).map((r) => Number(r.id)));
    for (const id of productIds) {
      if (!ok.has(id)) {
        const err = new Error('Товар недоступен в вашем аккаунте');
        err.statusCode = 403;
        throw err;
      }
    }
  }

  const incomingDeltas = new Map();
  const supplierHead = await client.query(
    `SELECT supplier_id FROM purchases WHERE id = $1`,
    [purchaseId]
  );
  const lineSupplierId =
    supplierHead.rows?.[0]?.supplier_id != null ? Number(supplierHead.rows[0].supplier_id) : null;

  for (const it of normalized) {
    let incomingSources = normalizeSourceOrderList(it.sourceOrders);
    let qtyToAdd = Math.max(0, Math.floor(Number(it.qty) || 0));

    // Уже есть все source_orders на этой строке — не раздуваем expected_quantity (антидубль).
    if (!insertOnly && qtyToAdd > 0 && incomingSources.length > 0) {
      const prev = await client.query(
        `SELECT expected_quantity, source_orders
         FROM purchase_items
         WHERE purchase_id = $1 AND product_id = $2
         LIMIT 1`,
        [purchaseId, it.productId]
      );
      if (prev.rows?.length) {
        const existing = parseSourceOrdersJson(prev.rows[0].source_orders);
        const existingKeys = new Set(
          existing.map(
            (o) =>
              `${String(o.marketplace || '').toLowerCase()}|${String(o.orderId ?? '').toLowerCase()}`
          )
        );
        const allLinked = incomingSources.every((o) =>
          existingKeys.has(
            `${String(o.marketplace || '').toLowerCase()}|${String(o.orderId ?? '').toLowerCase()}`
          )
        );
        if (allLinked) {
          qtyToAdd = 0;
          await mergeSourceOrdersInTx(client, purchaseId, it.productId, incomingSources);
          continue;
        }
      }
    }

    if (qtyToAdd > 0 && incomingSources.length && Number.isFinite(lineSupplierId) && lineSupplierId > 0) {
      const capped = await capDemandLineToSupplierFreeStock(client, {
        supplierId: lineSupplierId,
        productId: it.productId,
        quantity: qtyToAdd,
        sourceOrders: incomingSources,
      });
      if (capped.capped) {
        logger.info('[Purchases] резерв остатка поставщика урезал позицию', {
          purchaseId,
          supplierId: lineSupplierId,
          productId: it.productId,
          requested: qtyToAdd,
          accepted: capped.quantity,
        });
      }
      qtyToAdd = capped.quantity;
      incomingSources = capped.sourceOrders;
    }

    if (qtyToAdd <= 0 && !insertOnly) {
      if (incomingSources.length) {
        await mergeSourceOrdersInTx(client, purchaseId, it.productId, incomingSources);
      }
      continue;
    }
    if (qtyToAdd <= 0) continue;

    const sourceJson = JSON.stringify(incomingSources);
    const qty = qtyToAdd > 0 ? qtyToAdd : Math.max(1, Math.floor(Number(it.qty) || 1));
    if (insertOnly) {
      if (hasPrice) {
        const pp = normalizePurchasePrice(it.purchasePrice);
        await client.query(
          `INSERT INTO purchase_items (purchase_id, product_id, expected_quantity, received_quantity, source_orders, purchase_price)
           VALUES ($1, $2, $3, 0, $4::jsonb, COALESCE($5::numeric, (SELECT cost FROM products WHERE id = $2)))`,
          [purchaseId, it.productId, qty, sourceJson, pp]
        );
      } else {
        await client.query(
          `INSERT INTO purchase_items (purchase_id, product_id, expected_quantity, received_quantity, source_orders)
           VALUES ($1, $2, $3, 0, $4::jsonb)`,
          [purchaseId, it.productId, qty, sourceJson]
        );
      }
    } else if (hasPrice) {
      const pp = normalizePurchasePrice(it.purchasePrice);
      await client.query(
        `INSERT INTO purchase_items (purchase_id, product_id, expected_quantity, received_quantity, source_orders, purchase_price)
         VALUES ($1, $2, $3, 0, $4::jsonb, COALESCE($5::numeric, (SELECT cost FROM products WHERE id = $2)))
         ON CONFLICT (purchase_id, product_id)
         DO UPDATE SET
           expected_quantity = purchase_items.expected_quantity + EXCLUDED.expected_quantity,
           purchase_price = COALESCE(EXCLUDED.purchase_price, purchase_items.purchase_price),
           updated_at = CURRENT_TIMESTAMP`,
        [purchaseId, it.productId, qty, sourceJson, pp]
      );
      await mergeSourceOrdersInTx(client, purchaseId, it.productId, incomingSources);
    } else {
      await client.query(
        `INSERT INTO purchase_items (purchase_id, product_id, expected_quantity, received_quantity, source_orders)
         VALUES ($1, $2, $3, 0, $4::jsonb)
         ON CONFLICT (purchase_id, product_id)
         DO UPDATE SET
           expected_quantity = purchase_items.expected_quantity + EXCLUDED.expected_quantity,
           updated_at = CURRENT_TIMESTAMP`,
        [purchaseId, it.productId, qty, sourceJson]
      );
      await mergeSourceOrdersInTx(client, purchaseId, it.productId, incomingSources);
    }
    if (lightIncoming) {
      incomingDeltas.set(it.productId, (incomingDeltas.get(it.productId) || 0) + qty);
    } else {
      await addIncomingDeltaForPurchaseInTx(client, purchaseId, it.productId, qty, profileId, {
        lightIncoming: false,
        skipProductAssert: true,
      });
    }
  }

  if (lightIncoming && incomingDeltas.size > 0) {
    if (deferIncomingUpdate) {
      return incomingDeltas;
    }
    const batchIds = [...incomingDeltas.keys()];
    const batchQtys = batchIds.map((id) => incomingDeltas.get(id));
    await client.query(
      `UPDATE products p
       SET incoming_quantity = GREATEST(0, COALESCE(p.incoming_quantity, 0) + v.qty),
           updated_at = CURRENT_TIMESTAMP
       FROM unnest($1::bigint[], $2::int[]) AS v(product_id, qty)
       WHERE p.id = v.product_id`,
      [batchIds, batchQtys]
    );
    await writePurchaseIncomingJournalEntries(client, purchaseId, incomingDeltas, profileId);
  }

  if (!deferIncomingUpdate) {
    const uniqueProductIds = [...new Set(normalized.map((it) => it.productId).filter(Boolean))];
    for (const productId of uniqueProductIds) {
      await reconcilePurchasePendingIncomingOnWarehouseInTx(client, purchaseId, productId, profileId);
    }
  }
  return null;
}

/** Снять incoming по ещё не принятой части строки закупки. */
async function subtractIncomingForPurchaseLineRemovalInTx(
  client,
  purchaseId,
  productId,
  remainderQty,
  { reason: reasonOverride } = {}
) {
  const rem = Math.max(0, parseInt(remainderQty, 10) || 0);
  if (rem <= 0) return;
  const pid = Number(productId);
  if (!Number.isFinite(pid) || pid < 1) return;
  const purProf = await client.query(
    'SELECT profile_id, warehouse_id FROM purchases WHERE id = $1',
    [purchaseId]
  );
  const profileIdForMove = purProf.rows?.[0]?.profile_id ?? null;
  const purchaseWarehouseId = purProf.rows?.[0]?.warehouse_id ?? null;
  const netOnPurchaseWh = await readDocumentIncomingNetOnWarehouse(client, pid, purchaseWarehouseId, {
    metaKey: 'purchase_id',
    documentId: purchaseId,
  });
  // Только остаток по ЭТОМУ документу. Нельзя fallback на rem при net=0 —
  // иначе списываем «в пути» чужих открытых закупок.
  if (netOnPurchaseWh <= 0) return;
  const actualRem = Math.min(rem, netOnPurchaseWh);
  if (actualRem <= 0) return;

  // База — products.incoming_quantity, не SUM(журнала): исторический нетто журнала
  // часто отрицательный (старые перекосы) и Math.max(0, journal) обнуляет чужое «в пути».
  await client.query('SELECT id FROM products WHERE id = $1 FOR UPDATE', [pid]);
  const pr = await client.query(
    'SELECT COALESCE(incoming_quantity, 0)::int AS inc FROM products WHERE id = $1',
    [pid]
  );
  const currentInc = Math.max(0, Number(pr.rows?.[0]?.inc) || 0);
  const newIncoming = Math.max(0, currentInc - actualRem);
  await client.query(
    'UPDATE products SET incoming_quantity = GREATEST(0, $1::int), updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [newIncoming, pid]
  );
  await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
    productId: pid,
    type: 'incoming',
    quantityChange: -actualRem,
    reason:
      reasonOverride ||
      `Снятие ожидания при изменении строки закупки №${purchaseId}`,
    meta: {
      purchase_id: purchaseId,
      line_removed: true,
      warehouse_incoming_before: netOnPurchaseWh,
      warehouse_incoming_after: Math.max(0, netOnPurchaseWh - actualRem),
    },
    warehouseId: purchaseWarehouseId,
    profileId: profileIdForMove,
  });
}

/** Перенос непринятого ожидания (в пути) на новый склад назначения закупки. */
async function reassignPurchasePendingIncomingWarehouseInTx(
  client,
  purchaseId,
  oldWarehouseId,
  newWarehouseId,
  profileId
) {
  const purId = parseInt(purchaseId, 10);
  if (!Number.isFinite(purId) || purId < 1) return;
  const oldWh =
    oldWarehouseId != null && oldWarehouseId !== ''
      ? Number(oldWarehouseId)
      : null;
  const newWh =
    newWarehouseId != null && newWarehouseId !== ''
      ? Number(newWarehouseId)
      : null;
  if (!Number.isFinite(newWh) || newWh < 1) return;
  if (Number.isFinite(oldWh) && oldWh > 0 && oldWh === newWh) return;

  const lines = await client.query(
    `SELECT product_id, expected_quantity, received_quantity
     FROM purchase_items
     WHERE purchase_id = $1`,
    [purId]
  );
  const reason = `Закупка №${purId} — смена склада назначения`;

  for (const row of lines.rows || []) {
    const productId = Number(row.product_id);
    if (!Number.isFinite(productId) || productId < 1) continue;
    await assertProductAllowedInProfile(client, productId, profileId);

    const expected = row.expected_quantity != null ? Number(row.expected_quantity) : 0;
    const received = row.received_quantity != null ? Number(row.received_quantity) : 0;
    const pending = Math.max(0, Math.floor(expected) - Math.floor(received));
    if (pending <= 0) continue;

    const documentNet = await readDocumentIncomingNetOnWarehouse(client, productId, oldWh, {
      metaKey: 'purchase_id',
      documentId: purId,
    });

    await transferIncomingBetweenWarehouses(client, {
      productId,
      fromWarehouseId: oldWh,
      toWarehouseId: newWh,
      quantity: pending,
      reason,
      meta: { purchase_id: purId },
      profileId,
      documentNetOnSource: documentNet,
    });
  }
}

async function createWarehouseReceiptHeaderInTx(
  client,
  { supplierId, organizationId, warehouseId = null, documentType = 'receipt' } = {}
) {
  let warehouseReceiptId = null;
  try {
    const docIns = await client.query(
      `INSERT INTO warehouse_receipts (supplier_id, organization_id, document_type, warehouse_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [supplierId, organizationId, documentType, warehouseId]
    );
    warehouseReceiptId = docIns.rows?.[0]?.id ?? null;
  } catch (e) {
    const msg = String(e?.message || '');
    if (/column.*does not exist|organization_id|document_type|warehouse_id/i.test(msg)) {
      try {
        const docIns = await client.query(
          `INSERT INTO warehouse_receipts (supplier_id, organization_id, document_type)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [supplierId, organizationId, documentType]
        );
        warehouseReceiptId = docIns.rows?.[0]?.id ?? null;
      } catch {
      const docIns = await client.query(
        `INSERT INTO warehouse_receipts (supplier_id) VALUES ($1) RETURNING id`,
        [supplierId]
      );
      warehouseReceiptId = docIns.rows?.[0]?.id ?? null;
      }
    } else {
      throw e;
    }
  }

  if (warehouseReceiptId) {
    const prefix = documentType === 'return' ? 'ВН' : documentType === 'customer_return' ? 'ВК' : 'ПТ';
    const receiptNumber = `${prefix}-${String(warehouseReceiptId).padStart(6, '0')}`;
    try {
      await client.query(`UPDATE warehouse_receipts SET receipt_number = $1 WHERE id = $2`, [
        receiptNumber,
        warehouseReceiptId,
      ]);
    } catch {
      // ignore
    }
  }

  return warehouseReceiptId;
}

/**
 * Разделить складской документ, если к нему привязано несколько purchase_receipts.
 * У каждой приёмки по закупке — свой warehouse_receipts и свои строки.
 */
async function splitMergedWarehouseReceiptGroupInTx(client, warehouseReceiptId) {
  const whId = Number(warehouseReceiptId);
  if (!Number.isFinite(whId) || whId < 1) return false;

  const prs = await client.query(
    `SELECT pr.id, pr.purchase_id, pr.status,
            (SELECT COUNT(*)::int FROM purchase_receipt_items ri WHERE ri.receipt_id = pr.id) AS items_count
     FROM purchase_receipts pr
     WHERE pr.warehouse_receipt_id = $1
     ORDER BY pr.id ASC
     FOR UPDATE`,
    [whId]
  );
  if ((prs.rows?.length ?? 0) <= 1) return false;

  const head = await client.query(
    `SELECT supplier_id, organization_id, warehouse_id, document_type
     FROM warehouse_receipts WHERE id = $1`,
    [whId]
  );
  const whHead = head.rows?.[0];
  if (!whHead) return false;

  const keepPr = prs.rows[0];
  const keepPrId = Number(keepPr.id);
  const keepPurchaseId = Number(keepPr.purchase_id);

  for (let i = 1; i < prs.rows.length; i++) {
    const row = prs.rows[i];
    const prId = Number(row.id);
    const purchaseId = Number(row.purchase_id);
    const purWh = await client.query(`SELECT warehouse_id FROM purchases WHERE id = $1`, [purchaseId]);
    const warehouseId = purWh.rows?.[0]?.warehouse_id ?? whHead.warehouse_id ?? null;

    const newWhId = await createWarehouseReceiptHeaderInTx(client, {
      supplierId: whHead.supplier_id,
      organizationId: whHead.organization_id,
      warehouseId,
      documentType: whHead.document_type || 'receipt',
    });
    if (!newWhId) continue;

    await client.query(
      `UPDATE purchase_receipts
       SET warehouse_receipt_id = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [prId, newWhId]
    );

    if (
      String(row.status) === 'completed' ||
      (row.items_count != null && Number(row.items_count) > 0)
    ) {
      await backfillWarehouseReceiptLinesFromPurchaseReceiptInTx(client, {
        purchaseId,
        purchaseReceiptId: prId,
        warehouseReceiptId: newWhId,
      });
    }
  }

  if (
    String(keepPr.status) === 'completed' ||
    (keepPr.items_count != null && Number(keepPr.items_count) > 0)
  ) {
    await backfillWarehouseReceiptLinesFromPurchaseReceiptInTx(client, {
      purchaseId: keepPurchaseId,
      purchaseReceiptId: keepPrId,
      warehouseReceiptId: whId,
    });
  }

  return true;
}

async function ensureWarehouseReceiptForPurchaseReceiptInTx(client, { purchaseId, purchaseReceiptId } = {}) {
  const pid = Number(purchaseId);
  const rid = Number(purchaseReceiptId);
  if (!Number.isFinite(pid) || pid < 1 || !Number.isFinite(rid) || rid < 1) return null;

  const cur = await client.query(
    `SELECT warehouse_receipt_id FROM purchase_receipts WHERE id = $1 FOR UPDATE`,
    [rid]
  );
  const existing = cur.rows?.[0]?.warehouse_receipt_id ?? null;
  if (existing) return existing;

  const head = await client.query(
    `SELECT supplier_id, organization_id, warehouse_id FROM purchases WHERE id = $1`,
    [pid]
  );
  const supplierId = head.rows?.[0]?.supplier_id ?? null;
  const organizationId = head.rows?.[0]?.organization_id ?? null;
  const warehouseId = head.rows?.[0]?.warehouse_id ?? null;

  const warehouseReceiptId = await createWarehouseReceiptHeaderInTx(client, {
    supplierId,
    organizationId,
    warehouseId,
    documentType: 'receipt',
  });

  if (warehouseReceiptId) {
    await client.query(
      `UPDATE purchase_receipts SET warehouse_receipt_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [rid, warehouseReceiptId]
    );
  }

  return warehouseReceiptId;
}

async function backfillWarehouseReceiptLinesFromPurchaseReceiptInTx(client, { purchaseId, purchaseReceiptId, warehouseReceiptId } = {}) {
  const pid = Number(purchaseId);
  const rid = Number(purchaseReceiptId);
  const wid = Number(warehouseReceiptId);
  if (!Number.isFinite(pid) || pid < 1 || !Number.isFinite(rid) || rid < 1 || !Number.isFinite(wid) || wid < 1) return;

  // Берём то, что реально было отсканировано по этой приёмке.
  // Для completed-исторических приёмок этого достаточно, чтобы документ появился в списке «Приёмки» с позициями.
  const hasPrice = await hasPurchasePriceColumn((sql) => client.query(sql));
  const rows = await client.query(
    hasPrice
      ? `SELECT ri.product_id, SUM(ri.scanned_quantity)::int AS qty,
              MAX(pi.purchase_price)::numeric AS cost
         FROM purchase_receipt_items ri
         JOIN purchase_receipts r ON r.id = ri.receipt_id
         LEFT JOIN purchase_items pi ON pi.purchase_id = r.purchase_id AND pi.product_id = ri.product_id
         WHERE ri.receipt_id = $1
         GROUP BY ri.product_id
         HAVING SUM(ri.scanned_quantity) > 0`
      : `SELECT ri.product_id, SUM(ri.scanned_quantity)::int AS qty,
              NULL::numeric AS cost
         FROM purchase_receipt_items ri
         WHERE ri.receipt_id = $1
         GROUP BY ri.product_id
         HAVING SUM(ri.scanned_quantity) > 0`,
    [rid]
  );

  // Перезаписываем строки документа (идемпотентно).
  await client.query(`DELETE FROM warehouse_receipt_lines WHERE receipt_id = $1`, [wid]);
  for (const r of rows.rows || []) {
    const productId = Number(r.product_id);
    const qty = Math.max(1, parseInt(r.qty, 10) || 0);
    if (!productId || qty <= 0) continue;
    const c = r.cost != null ? Number(r.cost) : NaN;
    const cost = Number.isFinite(c) && c >= 0 ? c : null;
    await client.query(
      `INSERT INTO warehouse_receipt_lines (receipt_id, product_id, quantity, cost)
       VALUES ($1, $2, $3, $4)`,
      [wid, productId, qty, cost]
    );
  }
}

function metaIsExtraTrue(meta) {
  if (!meta || typeof meta !== 'object') return false;
  return meta.extra === true || meta.extra === 'true';
}

/** Уменьшить количества в строках warehouse_receipt_lines на totalQty (с конца). */
async function trimWarehouseReceiptLinesQtyInTx(client, whId, productId, totalQty) {
  const wid = Number(whId);
  const pid = Number(productId);
  let remaining = Math.max(0, parseInt(totalQty, 10) || 0);
  if (!Number.isFinite(wid) || wid < 1 || !Number.isFinite(pid) || pid < 1 || remaining <= 0) return;
  while (remaining > 0) {
    const line = await client.query(
      `SELECT id, quantity FROM warehouse_receipt_lines WHERE receipt_id = $1 AND product_id = $2 ORDER BY id DESC LIMIT 1`,
      [wid, pid]
    );
    if (!line.rows?.[0]) break;
    const lid = line.rows[0].id;
    const lq = Math.max(0, parseInt(line.rows[0].quantity, 10) || 0);
    if (lq <= 0) {
      await client.query(`DELETE FROM warehouse_receipt_lines WHERE id = $1`, [lid]);
      continue;
    }
    if (lq <= remaining) {
      await client.query(`DELETE FROM warehouse_receipt_lines WHERE id = $1`, [lid]);
      remaining -= lq;
    } else {
      await client.query(`UPDATE warehouse_receipt_lines SET quantity = $1 WHERE id = $2`, [lq - remaining, lid]);
      remaining = 0;
    }
  }
}

async function maybeDeleteOrphanWarehouseReceiptInTx(client, whId) {
  const wid = Number(whId);
  if (!Number.isFinite(wid) || wid < 1) return;
  const cnt = await client.query(
    `SELECT COUNT(*)::int AS c FROM purchase_receipts WHERE warehouse_receipt_id = $1`,
    [wid]
  );
  if ((cnt.rows?.[0]?.c ?? 0) > 0) return;
  await client.query(`DELETE FROM warehouse_receipt_lines WHERE receipt_id = $1`, [wid]);
  await client.query(`DELETE FROM warehouse_receipts WHERE id = $1`, [wid]);
}

/**
 * Откат остатков по завершённой приёмке (по stock_movements.meta.purchase_receipt_id).
 */
async function reverseCompletedPurchaseReceiptInTx(client, rid, purchaseId, { reasonSuffix = '' } = {}) {
  const touchedProducts = new Set();
  const suffix = reasonSuffix != null ? String(reasonSuffix) : '';
  const isReceiptEdit = /изменение/i.test(suffix);
  const purProf = await client.query('SELECT profile_id FROM purchases WHERE id = $1', [purchaseId]);
  const profileIdForMove = purProf.rows?.[0]?.profile_id ?? null;
  // Только «исходные» проводки документа; сторно (reversal_of) не трогаем.
  // Уже откатанные оригиналы тоже пропускаем — иначе повторный откат (отмена + удаление закупки)
  // заново возвращает incoming и раздувает «в пути».
  const movements = await client.query(
    `SELECT sm.id, sm.product_id, sm.type, sm.quantity_change, sm.warehouse_id, sm.meta
     FROM stock_movements sm
     WHERE (sm.meta->>'purchase_receipt_id') IS NOT NULL
       AND (sm.meta->>'purchase_receipt_id')::bigint = $1
       AND (sm.meta->>'reversal_of') IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM stock_movements rev
         WHERE (rev.meta->>'reversal_of') IS NOT NULL
           AND (rev.meta->>'reversal_of') ~ '^[0-9]+$'
           AND (rev.meta->>'reversal_of')::bigint = sm.id
       )
     ORDER BY sm.id ASC`,
    [rid]
  );
  const rows = movements.rows || [];
  const byProductReceived = new Map();
  const byProductExtra = new Map();
  for (const m of rows) {
    if (m.type !== 'receipt') continue;
    const ch = Number(m.quantity_change);
    if (ch <= 0) continue;
    const pid = Number(m.product_id);
    if (!pid) continue;
    const meta = m.meta || {};
    if (metaIsExtraTrue(meta)) byProductExtra.set(pid, (byProductExtra.get(pid) || 0) + ch);
    else byProductReceived.set(pid, (byProductReceived.get(pid) || 0) + ch);
  }
  for (const m of rows) {
    const pid = Number(m.product_id);
    const ch = Number(m.quantity_change);
    const whRaw = m.warehouse_id;
    const wh = whRaw != null ? Number(whRaw) : null;
    if (m.type === 'receipt' && ch > 0) {
      touchedProducts.add(pid);
      if (wh && Number.isFinite(wh)) {
        await client.query(
          `UPDATE product_warehouse_stock
           SET quantity = GREATEST(0, COALESCE(quantity, 0) - $1::int)
           WHERE product_id = $2 AND warehouse_id = $3`,
          [ch, pid, wh]
        );
      } else {
        await client.query(
          `UPDATE products SET quantity = GREATEST(0, COALESCE(quantity, 0) - $1::int), updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
          [ch, pid]
        );
      }
      await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
        productId: pid,
        type: 'receipt',
        quantityChange: -ch,
        reason: `Отмена приёмки №${rid}${suffix}`,
        meta: {
          storno: true,
          cancelled: true,
          purchase_id: purchaseId,
          purchase_receipt_id: rid,
          reversal_of: m.id,
          ...(isReceiptEdit ? { receipt_edit: true } : {}),
        },
        warehouseId: wh && Number.isFinite(wh) ? wh : null,
        profileId: profileIdForMove,
      });
    } else if (m.type === 'incoming' && ch < 0) {
      touchedProducts.add(pid);
      const addBack = -ch;
      await client.query(`SELECT id FROM products WHERE id = $1 FOR UPDATE`, [pid]);
      await client.query(
        `UPDATE products SET incoming_quantity = GREATEST(0, COALESCE(incoming_quantity, 0) + $1::int), updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [addBack, pid]
      );
      await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
        productId: pid,
        type: 'incoming',
        quantityChange: addBack,
        reason: `Сторно: возврат ожидания (incoming) по приёмке №${rid}${suffix}`,
        meta: {
          storno: true,
          purchase_id: purchaseId,
          purchase_receipt_id: rid,
          reversal_of: m.id,
          ...(isReceiptEdit ? { receipt_edit: true } : {}),
        },
        warehouseId: wh && Number.isFinite(wh) ? wh : null,
        profileId: profileIdForMove,
      });
    }
  }
  for (const [productId, qty] of byProductReceived) {
    await client.query(
      `UPDATE purchase_items
       SET received_quantity = GREATEST(0, COALESCE(received_quantity, 0) - $1::int), updated_at = CURRENT_TIMESTAMP
       WHERE purchase_id = $2 AND product_id = $3`,
      [qty, purchaseId, productId]
    );
  }
  const whHead = await client.query(`SELECT warehouse_receipt_id FROM purchase_receipts WHERE id = $1`, [rid]);
  const whId = whHead.rows?.[0]?.warehouse_receipt_id ?? null;
  if (whId) {
    for (const [productId, qty] of byProductReceived) {
      await trimWarehouseReceiptLinesQtyInTx(client, whId, productId, qty);
    }
    for (const [productId, qty] of byProductExtra) {
      await trimWarehouseReceiptLinesQtyInTx(client, whId, productId, qty);
    }
  }
  return [...touchedProducts];
}

/** Удалить незавершённую приёмку (scanning/draft/cancelled): строки склада и документ. */
async function deleteScanningPurchaseReceiptInTx(client, rid) {
  const touchedProducts = new Set();
  const head = await client.query(`SELECT id, warehouse_receipt_id FROM purchase_receipts WHERE id = $1 FOR UPDATE`, [rid]);
  if (!head.rows?.[0]) return [];
  const whId = head.rows[0].warehouse_receipt_id ?? null;
  const items = await client.query(`SELECT product_id, scanned_quantity FROM purchase_receipt_items WHERE receipt_id = $1`, [rid]);
  if (whId) {
    for (const row of items.rows || []) {
      const pid = Number(row.product_id);
      const sq = Math.max(0, parseInt(row.scanned_quantity, 10) || 0);
      if (pid && sq > 0) {
        touchedProducts.add(pid);
        await trimWarehouseReceiptLinesQtyInTx(client, whId, pid, sq);
      }
    }
  }
  await client.query(`DELETE FROM purchase_receipts WHERE id = $1`, [rid]);
  await maybeDeleteOrphanWarehouseReceiptInTx(client, whId);
  return [...touchedProducts];
}

/** Убрать строки сканирования по товару в приёмках закупки в статусе scanning (согласовано со снятием ожидания по строке). */
async function deleteScanningReceiptItemsForPurchaseProductInTx(client, purchaseId, productId) {
  const p = Number(purchaseId);
  const pr = Number(productId);
  if (!Number.isFinite(p) || p < 1 || !Number.isFinite(pr) || pr < 1) return;
  await client.query(
    `DELETE FROM purchase_receipt_items ri
     USING purchase_receipts r
     WHERE ri.receipt_id = r.id AND r.purchase_id = $1 AND r.status = 'scanning' AND ri.product_id = $2`,
    [p, pr]
  );
}

/** Есть ли по закупке непринятые позиции. */
async function purchaseHasUnreceivedItemsInTx(client, purchaseId) {
  const r = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM purchase_items
       WHERE purchase_id = $1
         AND expected_quantity > COALESCE(received_quantity, 0)
     ) AS v`,
    [purchaseId]
  );
  return !!r.rows?.[0]?.v;
}

async function assertPurchaseNotArchivedInTx(client, purchaseId) {
  const r = await client.query(`SELECT status FROM purchases WHERE id = $1`, [purchaseId]);
  if (String(r.rows?.[0]?.status || '') === 'archived') {
    const err = new Error('Закупка в архиве (всё принято). Выберите другую закупку или создайте новую.');
    err.statusCode = 400;
    throw err;
  }
}

/**
 * Разрешить доприёмку сверх плана: архивную закупку снова открываем.
 * После completeReceipt статус пересчитается (archived, если всё покрыто ожиданием).
 */
async function reopenArchivedPurchaseForReceiptInTx(client, purchaseId) {
  const r = await client.query(`SELECT status FROM purchases WHERE id = $1 FOR UPDATE`, [purchaseId]);
  if (String(r.rows?.[0]?.status || '') !== 'archived') return false;
  await client.query(
    `UPDATE purchases
     SET status = 'open', completed_at = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [purchaseId]
  );
  return true;
}

/** После приёмки/отката: open пока есть непринятое, archived когда всё принято. */
async function recalcPurchaseStatusAfterReceiptChangeInTx(client, purchaseId) {
  const hasUnreceived = await purchaseHasUnreceivedItemsInTx(client, purchaseId);
  if (hasUnreceived) {
    await client.query(
      `UPDATE purchases
       SET status = 'open', completed_at = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [purchaseId]
    );
    return 'open';
  }
  const hasItems = await client.query(
    `SELECT EXISTS (SELECT 1 FROM purchase_items WHERE purchase_id = $1) AS v`,
    [purchaseId]
  );
  if (hasItems.rows?.[0]?.v) {
    await client.query(
      `UPDATE purchases
       SET status = 'archived',
           completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [purchaseId]
    );
    return 'archived';
  }
  await client.query(`UPDATE purchases SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [purchaseId]);
  return 'open';
}

/** Снять ожидание (incoming), которое осталось по строкам закупки (после отката приёмок). */
async function removeRemainingIncomingForPurchaseInTx(client, purchaseId) {
  const purProf = await client.query(
    'SELECT profile_id, warehouse_id FROM purchases WHERE id = $1',
    [purchaseId]
  );
  const profileIdForMove = purProf.rows?.[0]?.profile_id ?? null;
  const purchaseWarehouseId = purProf.rows?.[0]?.warehouse_id ?? null;
  const lines = await client.query(
    `SELECT product_id, expected_quantity, received_quantity FROM purchase_items WHERE purchase_id = $1 FOR UPDATE`,
    [purchaseId]
  );
  const movements = [];
  for (const row of lines.rows || []) {
    const productId = Number(row.product_id);
    const expected = row.expected_quantity != null ? Number(row.expected_quantity) : 0;
    const received = row.received_quantity != null ? Number(row.received_quantity) : 0;
    const rem = Math.max(0, expected - received);
    if (!productId || rem <= 0) continue;
    await client.query(`SELECT id FROM products WHERE id = $1 FOR UPDATE`, [productId]);
    const pr = await client.query(`SELECT COALESCE(incoming_quantity, 0) AS inc FROM products WHERE id = $1`, [productId]);
    const incoming = pr.rows?.[0]?.inc != null ? Number(pr.rows[0].inc) : 0;
    const newIncoming = Math.max(0, incoming - rem);
    await client.query(
      `UPDATE products SET incoming_quantity = GREATEST(0, $1::int), updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [newIncoming, productId]
    );
    const movement = await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
      productId,
      type: 'incoming',
      quantityChange: -rem,
      reason: `Снятие ожидания при удалении закупки №${purchaseId}`,
      meta: { storno: true, purchase_id: purchaseId, purchase_deleted: true },
      warehouseId: purchaseWarehouseId,
      profileId: profileIdForMove,
    });
    if (movement) movements.push(movement);
  }
  return movements;
}

async function collectAllSourceOrdersFromPurchaseInTx(client, purchaseId) {
  const rows = await client.query(`SELECT source_orders FROM purchase_items WHERE purchase_id = $1`, [purchaseId]);
  const out = [];
  for (const row of rows.rows || []) {
    out.push(...parseSourceOrdersJson(row.source_orders));
  }
  return out;
}

/**
 * Осталась ли привязка заказа к любой активной закупке профиля (кроме целиком исключаемой закупки).
 */
async function orderHasActivePurchaseReferenceExceptPurchase(
  client,
  profileId,
  marketplace,
  orderId,
  excludePurchaseId = null
) {
  const pid = normalizeProfileId(profileId);
  const oid = String(orderId ?? '').trim();
  if (pid == null || !oid) return false;
  const wantDbMp = orderMarketplaceToDb(marketplace);

  const res = await client.query(
    `SELECT pi.source_orders
     FROM purchase_items pi
     INNER JOIN purchases p ON p.id = pi.purchase_id
     WHERE p.profile_id = $1
       AND p.status = 'open'
       AND ($2::bigint IS NULL OR p.id IS DISTINCT FROM $2::bigint)
       AND EXISTS (
         SELECT 1 FROM purchase_items x
         WHERE x.purchase_id = p.id
           AND x.expected_quantity > COALESCE(x.received_quantity, 0)
       )`,
    [pid, excludePurchaseId]
  );
  for (const row of res.rows || []) {
    for (const ent of parseSourceOrdersJson(row.source_orders)) {
      if (String(ent.orderId ?? '').trim() !== oid) continue;
      if (orderMarketplaceToDb(ent.marketplace) === wantDbMp) return true;
    }
  }
  return false;
}

/**
 * Вернуть заказы из «В закупке» в «Новый» по списку source_orders.
 * - Не трогаем заказ, если он всё ещё фигурирует в другой активной закупке этого профиля.
 * - Для строк с общим order_group_id (WB orderUid, группы Яндекса и т.д.) откатываем всю группу.
 */
async function revertInProcurementOrdersFromSourceListInTx(client, sourceList, { profileId, excludePurchaseId } = {}) {
  const seenGroup = new Set();
  const seenSingle = new Set();
  for (const o of sourceList || []) {
    if (!o?.marketplace || o?.orderId == null) continue;
    const dbMp = orderMarketplaceToDb(o.marketplace);
    const oid = String(o.orderId);
    if (profileId != null) {
      const stillLinked = await orderHasActivePurchaseReferenceExceptPurchase(
        client,
        profileId,
        o.marketplace,
        o.orderId,
        excludePurchaseId ?? null
      );
      if (stillLinked) continue;
    }

    const found = await client.query(
      `SELECT order_group_id FROM orders WHERE marketplace = $1 AND order_id = $2 AND status = 'in_procurement' LIMIT 1`,
      [dbMp, oid]
    );
    const gidRaw = found.rows?.[0]?.order_group_id;
    const gid = gidRaw != null && String(gidRaw).trim() !== '' ? String(gidRaw).trim() : '';

    if (gid) {
      const gk = `${dbMp}|g:${gid}`;
      if (seenGroup.has(gk)) continue;
      seenGroup.add(gk);
      await client.query(
        `UPDATE orders SET
           status = 'new',
           returned_to_new_at = CURRENT_TIMESTAMP,
           assembled_at = NULL,
           assembled_by_user_id = NULL,
           updated_at = CURRENT_TIMESTAMP
         WHERE marketplace = $1 AND order_group_id = $2::text AND status = 'in_procurement'`,
        [dbMp, gid]
      );
      continue;
    }

    const sk = `${dbMp}|o:${oid}`;
    if (seenSingle.has(sk)) continue;
    seenSingle.add(sk);
    await client.query(
      `UPDATE orders SET
         status = 'new',
         returned_to_new_at = CURRENT_TIMESTAMP,
         assembled_at = NULL,
         assembled_by_user_id = NULL,
         updated_at = CURRENT_TIMESTAMP
       WHERE marketplace = $1 AND order_id = $2 AND status = 'in_procurement'`,
      [dbMp, oid]
    );
  }
}

/** Снять резерв по заказу(ам): при наличии order_group_id обходим все строки группы (WB / Яндекс). */
async function releaseReservesAfterRevertForSourceOrder(marketplace, orderId) {
  if (!repositoryFactory.isUsingPostgreSQL()) {
    await ordersService.releaseReserveIfExistsForOrder(marketplace, orderId);
    return;
  }
  const repo = repositoryFactory.getOrdersRepository();
  const row = await repo.findByMarketplaceAndOrderId(marketplace, String(orderId));
  if (!row) return;
  const gid = row.orderGroupId ?? row.order_group_id;
  const rows =
    gid != null && String(gid).trim() !== ''
      ? await repo.findByOrderGroupId(String(gid))
      : [row];
  for (const r of rows || []) {
    const st = String(r.status ?? '').trim().toLowerCase();
    // Ещё в закупке — резерв оставляем под строку.
    if (st === 'in_procurement') continue;
    // На сборке / собран: правка закупки не должна снимать резерв (даже если заказ ещё в source_orders).
    if (st === 'in_assembly' || st === 'wb_assembly' || st === 'assembled') continue;
    await ordersService.releaseReserveIfExistsForOrder(r.marketplace, r.orderId ?? r.order_id);
  }
}

/** Резервы после закупки — в фоне, чтобы HTTP не упирался в nginx 504. */
function schedulePurchaseReserveCleanup({ orders = [], productIds = [], reason, meta } = {}) {
  const orderList = Array.isArray(orders) ? orders : [];
  const prodList = [...new Set((Array.isArray(productIds) ? productIds : []).filter(Boolean))];
  if (orderList.length === 0 && prodList.length === 0) return;

  setImmediate(() => {
    void (async () => {
      const uniq = new Map();
      for (const o of orderList) {
        const k = `${String(o.marketplace || '').toLowerCase()}|${String(o.orderId ?? '')}`;
        if (!k.endsWith('|')) uniq.set(k, o);
      }
      for (const o of uniq.values()) {
        await releaseReservesAfterRevertForSourceOrder(o.marketplace, o.orderId).catch(() => {});
      }
      try {
        const { default: fboSupplyReserveService } = await import('./fboSupplyReserve.service.js');
        for (const prodId of prodList) {
          await fboSupplyReserveService.onSupplyStockEvent(prodId, null, { immediate: true });
        }
      } catch {
        /* поставка подхватит остаток «в пути» на следующем событии склада */
      }
      for (const prodId of prodList) {
        await ordersService
          .trimExcessReservesForProduct(prodId, { reason, meta })
          .catch(() => {});
      }
    })().catch((e) => {
      logger.warn('[Purchases] background reserve cleanup failed', {
        message: e?.message || String(e),
      });
    });
  });
}

function normalizeWarehouseReceiptLinesByProduct(lines) {
  const byProduct = new Map();
  for (const line of lines || []) {
    const productId =
      typeof line.productId === 'string'
        ? parseInt(line.productId, 10)
        : typeof line.product_id === 'string'
          ? parseInt(line.product_id, 10)
          : line.productId ?? line.product_id;
    if (!productId) continue;
    const quantity = Math.max(1, parseInt(line.quantity, 10) || 1);
    const cost = line.cost != null && line.cost !== '' ? parseFloat(line.cost) : null;
    const key = productId;
    if (byProduct.has(key)) {
      const prev = byProduct.get(key);
      prev.quantity += quantity;
      if (cost != null && !Number.isNaN(cost)) prev.cost = cost;
    } else {
      byProduct.set(key, {
        productId,
        quantity,
        cost: cost != null && !Number.isNaN(cost) ? cost : null,
      });
    }
  }
  return byProduct;
}

/**
 * Провести по складу отсканированные количества по закупке (как при completeReceipt).
 * byProduct: Map<productId, scannedQty>
 */
async function applyPurchaseReceiptStockByProductInTx(
  client,
  { purchaseReceiptId, purchaseId, profileId, receiptWarehouseId, byProduct, reasonSuffix = '' }
) {
  const rid = Number(purchaseReceiptId);
  const pid = profileId;
  const suffix = reasonSuffix != null ? String(reasonSuffix) : '';
  const isReceiptEdit = /изменение/i.test(suffix);
  const hasPriceCol = await hasPurchasePriceColumn((sql) => client.query(sql));
  const pWh = await client.query(`SELECT warehouse_id FROM purchases WHERE id = $1`, [purchaseId]);
  const purchaseWarehouseId = pWh.rows?.[0]?.warehouse_id ?? null;
  const dwId = receiptWarehouseId;
  const deltas = [];
  const extras = [];

  for (const [productId, scannedQtyRaw] of byProduct.entries()) {
    const scannedQty = Math.max(0, parseInt(scannedQtyRaw, 10) || 0);
    if (!productId || scannedQty <= 0) continue;
    await assertProductAllowedInProfile(client, productId, pid);

    const pi = await client.query(
      'SELECT expected_quantity, received_quantity FROM purchase_items WHERE purchase_id = $1 AND product_id = $2 FOR UPDATE',
      [purchaseId, productId]
    );
    const expected = pi.rows?.[0]?.expected_quantity != null ? Number(pi.rows[0].expected_quantity) : 0;
    const received = pi.rows?.[0]?.received_quantity != null ? Number(pi.rows[0].received_quantity) : 0;
    const remainingExpected = Math.max(0, expected - received);

    const pr = await client.query(
      'SELECT quantity, incoming_quantity FROM products WHERE id = $1 FOR UPDATE',
      [productId]
    );
    if (!pr.rows?.[0]) continue;
    const actual = pr.rows[0].quantity != null ? Number(pr.rows[0].quantity) : 0;
    const incoming = pr.rows[0].incoming_quantity != null ? Number(pr.rows[0].incoming_quantity) : 0;

    const moveFromIncoming = Math.min(scannedQty, remainingExpected);
    const extraQty = Math.max(0, scannedQty - remainingExpected);
    const stockQty = scannedQty;

    let newActual = actual + stockQty;
    let newIncoming = incoming - moveFromIncoming;
    if (newIncoming < 0) newIncoming = 0;

    // В «принято» по закупке пишем весь факт скана (в т.ч. перескан сверх плана).
    // Incoming («в пути») уменьшаем только на moveFromIncoming — в пределах ожидания.
    if (pi.rows?.[0] && stockQty > 0) {
      await client.query(
        'UPDATE purchase_items SET received_quantity = $1, updated_at = CURRENT_TIMESTAMP WHERE purchase_id = $2 AND product_id = $3',
        [received + stockQty, purchaseId, productId]
      );
    }

    if (dwId && stockQty > 0) {
      const pwsBefore = await client.query(
        `SELECT quantity FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2 FOR UPDATE`,
        [productId, dwId]
      );
      const whBefore = pwsBefore.rows?.[0] ? Number(pwsBefore.rows[0].quantity) : 0;
      const whAfter = whBefore + stockQty;
      await client.query(
        `INSERT INTO product_warehouse_stock (product_id, warehouse_id, quantity)
         VALUES ($1, $2, GREATEST(0, COALESCE((SELECT quantity FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2 FOR UPDATE), 0) + $3::int))
         ON CONFLICT (product_id, warehouse_id) DO UPDATE SET quantity = GREATEST(0, product_warehouse_stock.quantity + $3::int)`,
        [productId, dwId, stockQty]
      );
      await client.query(
        `UPDATE products SET
           quantity = COALESCE((SELECT SUM(s.quantity)::int FROM product_warehouse_stock s WHERE s.product_id = $1), 0),
           incoming_quantity = $2,
           updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [productId, newIncoming]
      );
      const receiptReasonBase =
        extraQty > 0
          ? `Приёмка №${rid} по закупке №${purchaseId} (в т.ч. +${extraQty} сверх заказа)${suffix}`
          : `Приёмка №${rid} по закупке №${purchaseId}${suffix}`;
      await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
        productId,
        type: 'receipt',
        quantityChange: stockQty,
        reason: receiptReasonBase,
        meta: {
          purchase_id: purchaseId,
          purchase_receipt_id: rid,
          warehouse_id: dwId,
          warehouse_balance_before: whBefore,
          warehouse_balance_after: whAfter,
          over_delivery_qty: extraQty > 0 ? extraQty : undefined,
          ...(isReceiptEdit ? { receipt_edit: true } : {}),
        },
        warehouseId: dwId || null,
        profileId: pid,
      });
      try {
        await addressStorageService.placeInboundToAssigned(dwId, productId, stockQty, {
          client,
          note: `Приёмка №${rid} по закупке №${purchaseId}`,
        });
      } catch (e) {
        logger.warn('[AddressStorage] placeInboundToAssigned (purchase) failed', {
          purchaseId,
          purchaseReceiptId: rid,
          productId,
          stockQty,
          message: e?.message || String(e),
        });
      }
      if (moveFromIncoming > 0) {
        await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
          productId,
          type: 'incoming',
          quantityChange: -moveFromIncoming,
          reason: `Списание incoming по приёмке №${rid}${suffix}`,
          meta: {
            purchase_id: purchaseId,
            purchase_receipt_id: rid,
            warehouse_id: dwId,
            ...(isReceiptEdit ? { receipt_edit: true } : {}),
          },
          warehouseId: dwId || null,
          profileId: pid,
        });
      }
    } else if (!dwId) {
      if (stockQty > 0) {
        await client.query(
          'UPDATE products SET quantity = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
          [newActual, productId]
        );
        await client.query(
          'UPDATE products SET incoming_quantity = GREATEST(0, $1::int), updated_at = CURRENT_TIMESTAMP WHERE id = $2',
          [newIncoming, productId]
        );
        await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
          productId,
          type: 'receipt',
          quantityChange: stockQty,
          reason: `Приёмка №${rid} по закупке №${purchaseId}${suffix}`,
          meta: {
            purchase_id: purchaseId,
            purchase_receipt_id: rid,
            ...(isReceiptEdit ? { receipt_edit: true } : {}),
          },
          warehouseId: purchaseWarehouseId,
          profileId: pid,
        });
        if (moveFromIncoming > 0) {
          await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
            productId,
            type: 'incoming',
            quantityChange: -moveFromIncoming,
            reason: `Списание incoming по приёмке №${rid}${suffix}`,
            meta: {
              purchase_id: purchaseId,
              purchase_receipt_id: rid,
              ...(isReceiptEdit ? { receipt_edit: true } : {}),
            },
            warehouseId: purchaseWarehouseId,
            profileId: pid,
          });
        }
      } else {
        await client.query(
          'UPDATE products SET quantity = $1, incoming_quantity = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
          [newActual, newIncoming, productId]
        );
      }
    } else {
      await client.query(
        'UPDATE products SET incoming_quantity = GREATEST(0, $1::int), updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [newIncoming, productId]
      );
    }

    if (stockQty > 0 && hasPriceCol && pi.rows?.[0]) {
      const prc = await client.query(
        `SELECT purchase_price FROM purchase_items WHERE purchase_id = $1 AND product_id = $2`,
        [purchaseId, productId]
      );
      const unitCost =
        prc.rows?.[0]?.purchase_price != null ? Number(prc.rows[0].purchase_price) : NaN;
      if (Number.isFinite(unitCost) && unitCost >= 0) {
        await client.query(
          'UPDATE products SET cost = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
          [unitCost, productId]
        );
      }
    }

    deltas.push({
      productId,
      scannedQty,
      movedFromIncoming: moveFromIncoming,
      stockQty,
      extraQty,
    });

    if (extraQty > 0) {
      const pinfo = await client.query('SELECT sku, name FROM products WHERE id = $1', [productId]);
      extras.push({
        productId,
        sku: pinfo.rows?.[0]?.sku ?? null,
        name: pinfo.rows?.[0]?.name ?? null,
        quantity: extraQty,
      });
    }
  }

  return { deltas, extras };
}

function sourceOrderKey(marketplace, orderId) {
  return `${orderMarketplaceToDb(marketplace)}|${String(orderId ?? '').trim().toLowerCase()}`;
}

/**
 * Склад резерва заказов из source_orders (как в ordersService), ключ — order_id и order_group_id.
 */
async function loadSourceOrderWarehouseMapInTx(client, profileId, sourceOrders) {
  const ids = [
    ...new Set(
      (sourceOrders || []).map((o) => String(o.orderId ?? '').trim()).filter((v) => v !== '')
    ),
  ];
  const map = new Map();
  if (!ids.length) return map;
  const r = await client.query(
    `SELECT *
     FROM orders
     WHERE profile_id = $1
       AND (order_id::text = ANY($2::text[]) OR order_group_id::text = ANY($2::text[]))`,
    [profileId, ids]
  );
  for (const row of r.rows || []) {
    let wh = null;
    try {
      wh = Number(await ordersService._resolveWarehouseIdForOrderReserve(row, row.product_id));
    } catch {
      wh = null;
    }
    if (!Number.isFinite(wh) || wh < 1) wh = Number(row.warehouse_id);
    if (!Number.isFinite(wh) || wh < 1) continue;
    for (const key of [row.order_id, row.order_group_id]) {
      if (key == null || String(key).trim() === '') continue;
      map.set(sourceOrderKey(row.marketplace, key), wh);
    }
  }
  return map;
}

/**
 * Закупка того же поставщика на другой склад: открытая с той же меткой окна приезда
 * ([auto-arrival:…]) или новая с копией шапки исходной закупки.
 */
async function findOrCreateWarehouseSplitPurchaseInTx(client, source, warehouseId, profileId) {
  const marker = String(source.note || '').match(/^\[auto-arrival:[^\]]+\]/)?.[0] || null;
  if (marker) {
    const existing = await client.query(
      `SELECT id FROM purchases
       WHERE profile_id = $1
         AND supplier_id IS NOT DISTINCT FROM $2
         AND warehouse_id = $3
         AND status = 'open'
         AND id <> $4
         AND note LIKE $5
       ORDER BY id DESC
       LIMIT 1
       FOR UPDATE`,
      [profileId, source.supplier_id, warehouseId, source.id, `${marker}%`]
    );
    if (existing.rows?.[0]) return { purchaseId: Number(existing.rows[0].id), created: false };
  }

  const orgRes = await client.query(`SELECT organization_id FROM warehouses WHERE id = $1`, [
    warehouseId,
  ]);
  const organizationId = orgRes.rows?.[0]?.organization_id ?? source.organization_id ?? null;
  const baseNote = String(source.note || '').trim();
  const note = `${baseNote ? `${baseNote} · ` : ''}выделено из закупки №${source.id}`;
  const ins = await client.query(
    `INSERT INTO purchases (
       status, supplier_id, organization_id, profile_id, created_by_user_id, note, warehouse_id,
       ship_date, planned_delivery_date, supplier_warehouse_name, supplier_submitted_at,
       supplier_order_ref, ordered_at, created_at
     ) VALUES ('open', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     RETURNING id`,
    [
      source.supplier_id,
      organizationId,
      profileId,
      source.created_by_user_id ?? null,
      note,
      warehouseId,
      source.ship_date ?? null,
      source.planned_delivery_date ?? null,
      source.supplier_warehouse_name ?? null,
      source.supplier_submitted_at ?? null,
      source.supplier_order_ref ?? null,
      source.ordered_at ?? null,
      source.created_at ?? new Date(),
    ]
  );
  return { purchaseId: Number(ins.rows[0].id), created: true };
}

/** Оставить в закупке только уже принятое. Непринятые строки убираем, частичные сжимаем до факта. */
async function shrinkPurchaseToReceivedInTx(client, purchaseId) {
  const lines = await client.query(
    `SELECT id, product_id, expected_quantity, received_quantity, source_orders
     FROM purchase_items WHERE purchase_id = $1 FOR UPDATE`,
    [purchaseId]
  );
  const removedSources = [];
  const droppedByProduct = new Map();
  for (const row of lines.rows || []) {
    const productId = Number(row.product_id);
    const expected = Math.max(0, Math.floor(Number(row.expected_quantity) || 0));
    const received = Math.max(0, Math.floor(Number(row.received_quantity) || 0));
    const drop = Math.max(0, expected - received);
    if (drop > 0 && Number.isFinite(productId) && productId > 0) {
      droppedByProduct.set(productId, (droppedByProduct.get(productId) || 0) + drop);
    }
    if (received <= 0) {
      removedSources.push(...parseSourceOrdersJson(row.source_orders));
      await client.query(`DELETE FROM purchase_items WHERE id = $1`, [row.id]);
      continue;
    }
    if (expected !== received) {
      await client.query(
        `UPDATE purchase_items
         SET expected_quantity = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [received, row.id]
      );
    }
  }
  return { removedSources, droppedByProduct };
}

/** Уменьшить «куплено» в расчёте FBO на снятый непринятый остаток. Принятое остаётся в прогрессе. */
async function reduceCalcPurchasedByProductDropInTx(client, purchaseId, droppedByProduct) {
  if (!droppedByProduct || droppedByProduct.size === 0) return;
  const left = new Map(droppedByProduct);
  const calcLinks = await client.query(
    `SELECT id, session_id, items
     FROM fbo_purchase_calc_purchase_links
     WHERE purchase_id = $1`,
    [purchaseId]
  );
  for (const link of calcLinks.rows || []) {
    const sessionId = Number(link.session_id);
    const items = Array.isArray(link.items) ? link.items : [];
    const nextItems = [];
    let changed = false;
    for (const it of items) {
      const rowKey = String(it?.rowKey ?? it?.row_key ?? '').trim();
      const productId = Number(it?.productId ?? it?.product_id);
      const qty = Math.max(0, parseInt(it?.quantity, 10) || 0);
      const avail = Number.isFinite(productId) ? left.get(productId) || 0 : 0;
      const reduce = Math.min(qty, avail);
      if (reduce > 0 && Number.isFinite(productId)) left.set(productId, avail - reduce);
      if (reduce > 0 && sessionId && rowKey) {
        changed = true;
        await client.query(
          `UPDATE fbo_purchase_calc_row_state
           SET purchased_qty = GREATEST(0, purchased_qty - $3),
               updated_at = CURRENT_TIMESTAMP
           WHERE session_id = $1 AND row_key = $2`,
          [sessionId, rowKey, reduce]
        );
      }
      const keep = qty - reduce;
      if (keep > 0) nextItems.push({ ...it, quantity: keep });
      else if (qty > 0) changed = true;
    }
    if (sessionId) {
      await client.query(
        `DELETE FROM fbo_purchase_calc_row_state
         WHERE session_id = $1 AND purchased_qty <= 0 AND COALESCE(unbought_qty, 0) <= 0`,
        [sessionId]
      );
    }
    if (!changed) continue;
    if (!nextItems.length) {
      await client.query(`DELETE FROM fbo_purchase_calc_purchase_links WHERE id = $1`, [link.id]);
    } else {
      await client.query(
        `UPDATE fbo_purchase_calc_purchase_links SET items = $2::jsonb WHERE id = $1`,
        [link.id, JSON.stringify(nextItems)]
      );
    }
    if (sessionId) {
      await client.query(
        `UPDATE fbo_purchase_calc_sessions
         SET status = 'open', completed_at = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'completed'`,
        [sessionId]
      );
    }
  }
}

class PurchasesService {
  async updatePurchase(
    purchaseId,
    { supplierId, organizationId, warehouseId, note } = {},
    { profileId } = {}
  ) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }

    const sets = [];
    const params = [id];
    let paramIdx = 2;

    if (supplierId !== undefined) {
    const supplier =
        supplierId === '' || supplierId == null
        ? null
          : Number.isNaN(Number(supplierId))
          ? null
            : Number(supplierId);
      if (!Number.isFinite(supplier) || supplier < 1) {
      const err = new Error('Выберите поставщика');
      err.statusCode = 400;
      throw err;
    }
      sets.push(`supplier_id = $${paramIdx++}`);
      params.push(supplier);
    }
    if (organizationId !== undefined) {
      const org =
        organizationId === '' || organizationId == null
          ? null
          : Number.isNaN(Number(organizationId))
            ? null
            : Number(organizationId);
      if (!Number.isFinite(org) || org < 1) {
      const err = new Error('Выберите организацию');
      err.statusCode = 400;
      throw err;
    }
      sets.push(`organization_id = $${paramIdx++}`);
      params.push(org);
    }
    if (warehouseId !== undefined) {
      const wid =
        warehouseId === '' || warehouseId == null
          ? null
          : Number.isNaN(Number(warehouseId))
            ? null
            : Number(warehouseId);
      if (!Number.isFinite(wid) || wid < 1) {
      const err = new Error('Выберите склад назначения');
      err.statusCode = 400;
      throw err;
      }
      sets.push(`warehouse_id = $${paramIdx++}`);
      params.push(wid);
    }
    if (note !== undefined) {
      sets.push(`note = $${paramIdx++}`);
      params.push(note);
    }

    if (sets.length === 0) {
      return { ok: true, id };
    }

    const warehousePatch =
      warehouseId !== undefined
        ? warehouseId === '' || warehouseId == null
          ? null
          : Number.isNaN(Number(warehouseId))
            ? null
            : Number(warehouseId)
        : undefined;

    return transaction(async (client) => {
      await assertPurchaseInProfile(client, id, pid);
      await assertPurchaseNotArchivedInTx(client, id);

      let oldWarehouseId = null;
      if (warehousePatch !== undefined) {
        const curWh = await client.query(
          `SELECT warehouse_id FROM purchases WHERE id = $1 FOR UPDATE`,
          [id]
        );
        oldWarehouseId = curWh.rows?.[0]?.warehouse_id ?? null;
      }

      sets.push('updated_at = CURRENT_TIMESTAMP');
      await client.query(
        `UPDATE purchases SET ${sets.join(', ')} WHERE id = $1`,
        params
      );

      if (
        warehousePatch !== undefined &&
        warehousePatch != null &&
        Number.isFinite(warehousePatch) &&
        warehousePatch > 0 &&
        Number(oldWarehouseId) !== warehousePatch
      ) {
        await reassignPurchasePendingIncomingWarehouseInTx(
          client,
          id,
          oldWarehouseId,
          warehousePatch,
          pid
        );
      }

      return { ok: true, id };
    });
  }

  /**
   * Позиции заказов, чей склад резерва отличается от склада закупки, переезжают в закупку
   * того же поставщика на склад заказа вместе с ожидаемым поступлением; резерв пересчитывается.
   * Частично принятые позиции и закупки с начатой приёмкой не трогаем.
   */
  async splitPurchaseByOrderWarehouse(purchaseId, { profileId, scheduleReserve = true } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }

    const movedForReserve = [];
    const result = await transaction(async (client) => {
      await assertPurchaseInProfile(client, id, pid);
      const head = await client.query(`SELECT * FROM purchases WHERE id = $1 FOR UPDATE`, [id]);
      const source = head.rows?.[0];
      const base = { purchaseId: id, moved: [], targets: [], skipped: null };
      if (!source || String(source.status) !== 'open') {
        return { ...base, skipped: 'Закупка не открыта' };
      }
      const sourceWarehouseId = Number(source.warehouse_id);
      if (!Number.isFinite(sourceWarehouseId) || sourceWarehouseId < 1) {
        return { ...base, skipped: 'У закупки не указан склад' };
      }
      const receipts = await client.query(
        `SELECT 1 FROM purchase_receipts
         WHERE purchase_id = $1 AND status IN ('expected', 'scanning', 'completed')
         LIMIT 1`,
        [id]
      );
      if (receipts.rows?.length) {
        return { ...base, skipped: 'По закупке уже начата приёмка' };
      }

      const withPrice = await hasPurchasePriceColumn((t, p) => client.query(t, p));
      const itemsRes = await client.query(
        `SELECT id, product_id, expected_quantity, received_quantity, source_orders
                ${withPrice ? ', purchase_price' : ''}
         FROM purchase_items
         WHERE purchase_id = $1
         ORDER BY id
         FOR UPDATE`,
        [id]
      );
      const items = (itemsRes.rows || []).map((row) => ({
        ...row,
        sources: parseSourceOrdersJson(row.source_orders),
      }));
      const warehouseByOrder = await loadSourceOrderWarehouseMapInTx(
        client,
        pid,
        items.flatMap((it) => it.sources)
      );

      const targetByWarehouse = new Map();
      for (const it of items) {
        if (Number(it.received_quantity) > 0 || !it.sources.length) continue;
        const productId = Number(it.product_id);
        let remaining = Math.max(0, parseInt(it.expected_quantity, 10) || 0);
        const stay = [];
        const byWarehouse = new Map();
        for (const s of it.sources) {
          const wh = warehouseByOrder.get(sourceOrderKey(s.marketplace, s.orderId));
          if (wh && wh !== sourceWarehouseId) {
            if (!byWarehouse.has(wh)) byWarehouse.set(wh, []);
            byWarehouse.get(wh).push(s);
          } else {
            stay.push(s);
          }
        }
        if (!byWarehouse.size) continue;

        for (const [wh, entries] of byWarehouse) {
          const wanted = entries.reduce(
            (sum, s) => sum + Math.max(1, Math.floor(Number(s.quantity)) || 1),
            0
          );
          const qty = Math.min(wanted, remaining);
          if (qty <= 0) {
            stay.push(...entries);
            continue;
          }
          let target = targetByWarehouse.get(wh);
          if (!target) {
            target = await findOrCreateWarehouseSplitPurchaseInTx(client, source, wh, pid);
            targetByWarehouse.set(wh, { ...target, warehouseId: wh });
          }

          await subtractIncomingForPurchaseLineRemovalInTx(client, id, productId, qty, {
            reason: `Закупка №${id} — перенос на склад закупки №${target.purchaseId}`,
          });
          const sourcesJson = JSON.stringify(entries);
          const targetItem = withPrice
            ? await client.query(
                `INSERT INTO purchase_items
                   (purchase_id, product_id, expected_quantity, received_quantity, source_orders, purchase_price)
                 VALUES ($1, $2, $3, 0, $4::jsonb, $5)
                 ON CONFLICT (purchase_id, product_id) DO UPDATE
                 SET expected_quantity = purchase_items.expected_quantity + EXCLUDED.expected_quantity,
                     purchase_price = COALESCE(purchase_items.purchase_price, EXCLUDED.purchase_price),
                     updated_at = CURRENT_TIMESTAMP
                 RETURNING id`,
                [target.purchaseId, productId, qty, sourcesJson, it.purchase_price ?? null]
              )
            : await client.query(
                `INSERT INTO purchase_items
                   (purchase_id, product_id, expected_quantity, received_quantity, source_orders)
                 VALUES ($1, $2, $3, 0, $4::jsonb)
                 ON CONFLICT (purchase_id, product_id) DO UPDATE
                 SET expected_quantity = purchase_items.expected_quantity + EXCLUDED.expected_quantity,
                     updated_at = CURRENT_TIMESTAMP
                 RETURNING id`,
                [target.purchaseId, productId, qty, sourcesJson]
              );
          await mergeSourceOrdersInTx(client, target.purchaseId, productId, entries);
          await client.query(
            `UPDATE order_fulfillment_lines
             SET purchase_item_id = $1, updated_at = CURRENT_TIMESTAMP
             WHERE purchase_item_id = $2
               AND order_db_id IN (
                 SELECT id FROM orders
                 WHERE profile_id = $3
                   AND (order_id::text = ANY($4::text[]) OR order_group_id::text = ANY($4::text[]))
               )`,
            [
              targetItem.rows[0].id,
              it.id,
              pid,
              entries.map((s) => String(s.orderId).trim()),
            ]
          );
          await addIncomingDeltaForPurchaseInTx(client, target.purchaseId, productId, qty, pid, {
            skipProductAssert: true,
          });

          remaining -= qty;
          base.moved.push({
            productId,
            quantity: qty,
            toPurchaseId: target.purchaseId,
            warehouseId: wh,
            orders: entries.map((s) => s.orderId),
          });
          movedForReserve.push({ productId, sourceOrders: entries });
        }

        if (remaining <= 0) {
          await client.query(
            `UPDATE order_fulfillment_lines SET purchase_item_id = NULL WHERE purchase_item_id = $1`,
            [it.id]
          );
          await client.query(`DELETE FROM purchase_items WHERE id = $1`, [it.id]);
        } else {
          await client.query(
            `UPDATE purchase_items
             SET expected_quantity = $2, source_orders = $3::jsonb, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [it.id, remaining, JSON.stringify(stay)]
          );
        }
      }

      if (!base.moved.length) return base;

      const left = await client.query(
        `SELECT EXISTS (SELECT 1 FROM purchase_items WHERE purchase_id = $1) AS v`,
        [id]
      );
      const sourceDeleted = !left.rows?.[0]?.v;
      if (sourceDeleted) {
        await client.query(`DELETE FROM purchases WHERE id = $1`, [id]);
      } else {
        await client.query(`UPDATE purchases SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id]);
      }
      for (const t of targetByWarehouse.values()) {
        await client.query(`UPDATE purchases SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [
          t.purchaseId,
        ]);
      }
      return { ...base, sourceDeleted, targets: [...targetByWarehouse.values()] };
    });

    if (movedForReserve.length) {
      if (scheduleReserve) {
        scheduleReapplyReserveForPurchaseSourceOrders(movedForReserve, {
          label: 'purchase-split-by-warehouse-reserve',
        });
      }
      logger.info('[Purchases] split by order warehouse', {
        purchaseId: id,
        moved: result.moved.length,
        targets: result.targets,
      });
    }
    return result;
  }

  /** splitPurchaseByOrderWarehouse для всех открытых закупок профиля. */
  async splitOpenPurchasesByOrderWarehouse({ profileId, scheduleReserve = true } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const r = await query(
      `SELECT id FROM purchases WHERE profile_id = $1 AND status = 'open' ORDER BY id`,
      [pid]
    );
    const results = [];
    for (const row of r.rows || []) {
      try {
        const res = await this.splitPurchaseByOrderWarehouse(row.id, {
          profileId: pid,
          scheduleReserve,
        });
        if (res.moved.length) results.push(res);
      } catch (e) {
        results.push({ purchaseId: Number(row.id), moved: [], targets: [], error: e?.message || String(e) });
      }
    }
    return {
      checked: r.rows?.length || 0,
      split: results.filter((x) => x.moved.length).length,
      results,
    };
  }

  async updatePurchaseItem(purchaseId, itemId, { purchasePrice } = {}, { profileId } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const purId = parseInt(purchaseId, 10);
    const lineId = parseInt(itemId, 10);
    if (!purId || Number.isNaN(purId) || !lineId || Number.isNaN(lineId)) {
      const err = new Error('Некорректный ID');
      err.statusCode = 400;
      throw err;
    }
    const ppRaw = purchasePrice;
    const pp = ppRaw === '' || ppRaw == null ? null : Number(ppRaw);
    if (pp != null && (Number.isNaN(pp) || pp < 0)) {
      const err = new Error('Некорректная закупочная цена');
      err.statusCode = 400;
      throw err;
    }

    return transaction(async (client) => {
      await assertPurchaseInProfile(client, purId, pid);
      await assertPurchaseNotArchivedInTx(client, purId);
      const hasPrice = await hasPurchasePriceColumn((sql) => client.query(sql));
      if (!hasPrice) {
        const err = new Error('В базе не найдено поле закупочной цены. Примените миграцию 078_add_purchase_price_to_purchase_items.sql');
        err.statusCode = 400;
        throw err;
      }
      const r = await client.query(
        `UPDATE purchase_items
         SET purchase_price = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND purchase_id = $1
         RETURNING id, purchase_id, product_id, purchase_price`,
        [purId, lineId, pp]
      );
      if (!r.rows?.length) {
        const err = new Error('Строка закупки не найдена');
        err.statusCode = 404;
        throw err;
      }
      return { ok: true, item: r.rows[0] };
    });
  }

  async list({ profileId, limit = 200, status = null, activeOnly = false, supplierId = null } = {}) {
    const lim = Math.min(Math.max(1, parseInt(limit, 10) || 200), 500);
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const st = status != null && String(status).trim() !== '' ? String(status).trim() : null;
    const params = [pid];
    let statusFilter = '';
    if (activeOnly) {
      statusFilter = ` AND p.status = 'open'`;
    } else if (st) {
      params.push(st);
      statusFilter = ` AND p.status = $${params.length}`;
    }
    const sid =
      supplierId != null && supplierId !== '' ? parseInt(supplierId, 10) : null;
    let supplierFilter = '';
    if (sid != null && !Number.isNaN(sid) && sid > 0) {
      params.push(sid);
      supplierFilter = ` AND p.supplier_id = $${params.length}`;
    }
    params.push(lim);
    const limParam = `$${params.length}`;
    const hasPrice = await hasPurchasePriceColumn(query);
    const unitPriceSql = hasPrice
      ? 'COALESCE(pi.purchase_price, pr.cost, 0)'
      : 'COALESCE(pr.cost, 0)';
    // Сначала LIMIT по закупкам профиля, затем агрегат позиций — иначе GROUP BY по всей purchase_items даёт 504.
    const r = await query(
      `WITH page AS (
         SELECT p.id
         FROM purchases p
         WHERE p.profile_id = $1${statusFilter}${supplierFilter}
         ORDER BY p.created_at ASC, p.id ASC
         LIMIT ${limParam}
       )
       SELECT p.id, p.created_at, p.updated_at, p.ordered_at, p.completed_at,
              p.status, p.supplier_id, p.organization_id, p.warehouse_id, p.note,
              p.supplier_submitted_at, p.supplier_order_ref,
              s.name AS supplier_name,
              o.name AS organization_name,
              ${WAREHOUSE_LABEL_SQL} AS warehouse_name,
              COALESCE(agg.cnt, 0)::int AS items_count,
              COALESCE(agg.exp_sum, 0)::int AS expected_total,
              COALESCE(agg.rec_sum, 0)::int AS received_total,
              COALESCE(agg.exp_amount, 0)::numeric AS expected_amount,
              draft.scanning_receipt_id,
              draft.scanning_scanned_total
       FROM page
       INNER JOIN purchases p ON p.id = page.id
       LEFT JOIN (
         SELECT pi.purchase_id,
                COUNT(*)::int AS cnt,
                COALESCE(SUM(pi.expected_quantity), 0)::int AS exp_sum,
                COALESCE(SUM(COALESCE(pi.received_quantity, 0)), 0)::int AS rec_sum,
                COALESCE(SUM(pi.expected_quantity * ${unitPriceSql}), 0)::numeric AS exp_amount
         FROM purchase_items pi
         JOIN products pr ON pr.id = pi.product_id
         WHERE pi.purchase_id IN (SELECT id FROM page)
         GROUP BY pi.purchase_id
       ) agg ON agg.purchase_id = p.id
       LEFT JOIN LATERAL (
         SELECT r.id AS scanning_receipt_id,
                COALESCE((
                  SELECT SUM(ri.scanned_quantity)::int
                  FROM purchase_receipt_items ri
                  WHERE ri.receipt_id = r.id
                ), 0) AS scanning_scanned_total
         FROM purchase_receipts r
         WHERE r.purchase_id = p.id AND r.status = 'scanning'
         ORDER BY r.started_at DESC NULLS LAST, r.id DESC
         LIMIT 1
       ) draft ON true
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN organizations o ON o.id = p.organization_id
       LEFT JOIN warehouses w ON w.id = p.warehouse_id
       ORDER BY p.created_at ASC, p.id ASC`,
      params
    );
    const rows = r.rows || [];
    return rows.map((row) => ({
      ...row,
      items_count: row.items_count != null ? Number(row.items_count) : 0,
      expected_total: row.expected_total != null ? Number(row.expected_total) : 0,
      received_total: row.received_total != null ? Number(row.received_total) : 0,
      expected_amount: row.expected_amount != null ? Number(row.expected_amount) : 0,
      expectedAmount: row.expected_amount != null ? Number(row.expected_amount) : 0,
      scanning_receipt_id:
        row.scanning_receipt_id != null ? Number(row.scanning_receipt_id) : null,
      scanning_scanned_total:
        row.scanning_scanned_total != null ? Number(row.scanning_scanned_total) : 0,
      has_receipt_draft: row.scanning_receipt_id != null,
    }));
  }

  async getById(purchaseId, { profileId } = {}) {
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const head = await query(
      `SELECT p.*,
              s.name AS supplier_name,
              o.name AS organization_name,
              ${WAREHOUSE_LABEL_SQL} AS warehouse_name
       FROM purchases p
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN organizations o ON o.id = p.organization_id
       LEFT JOIN warehouses w ON w.id = p.warehouse_id
       WHERE p.id = $1 AND p.profile_id = $2`,
      [id, pid]
    );
    const purchase = head.rows?.[0];
    if (!purchase) {
      const err = new Error('Закупка не найдена');
      err.statusCode = 404;
      throw err;
    }
    const hasPrice = await hasPurchasePriceColumn(query);
    const receiptUnitPriceSql = hasPrice
      ? `CASE
           WHEN r.status = 'expected' THEN COALESCE(ri.unit_price, pi.purchase_price, pr.cost, 0)
           ELSE COALESCE(pi.purchase_price, pr.cost, 0)
         END`
      : `CASE
           WHEN r.status = 'expected' THEN COALESCE(ri.unit_price, pr.cost, 0)
           ELSE COALESCE(pr.cost, 0)
         END`;
    const lines = await query(
      hasPrice
        ? `SELECT i.id, i.product_id, i.expected_quantity, i.received_quantity, i.source_orders,
                i.purchase_price,
                p.sku AS product_sku, p.name AS product_name, p.cost AS product_cost
           FROM purchase_items i
           JOIN products p ON p.id = i.product_id
           WHERE i.purchase_id = $1
           ORDER BY i.id ASC`
        : `SELECT i.id, i.product_id, i.expected_quantity, i.received_quantity, i.source_orders,
                NULL::numeric AS purchase_price,
                p.sku AS product_sku, p.name AS product_name, p.cost AS product_cost
           FROM purchase_items i
           JOIN products p ON p.id = i.product_id
           WHERE i.purchase_id = $1
           ORDER BY i.id ASC`,
      [id]
    );
    let receipts;
    try {
      receipts = await query(
        `SELECT r.id, r.created_at, r.status, r.started_at, r.completed_at, r.cancelled_at,
                r.warehouse_receipt_id, r.note,
                p.warehouse_id,
                ${WAREHOUSE_LABEL_SQL} AS warehouse_name,
                (SELECT COUNT(*) FROM purchase_receipt_items ri WHERE ri.receipt_id = r.id) AS items_count,
                (SELECT COALESCE(SUM(ri.scanned_quantity), 0)::int FROM purchase_receipt_items ri WHERE ri.receipt_id = r.id) AS scanned_total,
                (SELECT COALESCE(SUM(ri.expected_quantity), 0)::int FROM purchase_receipt_items ri WHERE ri.receipt_id = r.id) AS expected_total,
                (SELECT COALESCE(SUM(
                          CASE
                            WHEN r.status = 'expected' THEN COALESCE(ri.expected_quantity, 0)
                            ELSE COALESCE(ri.scanned_quantity, 0)
                          END * ${receiptUnitPriceSql}
                        ), 0)::numeric
                   FROM purchase_receipt_items ri
                   LEFT JOIN purchase_items pi
                     ON pi.purchase_id = r.purchase_id AND pi.product_id = ri.product_id
                   LEFT JOIN products pr ON pr.id = ri.product_id
                  WHERE ri.receipt_id = r.id) AS scanned_amount
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         LEFT JOIN warehouses w ON w.id = p.warehouse_id
         WHERE r.purchase_id = $1
           AND r.status IN ('completed', 'scanning', 'expected', 'cancelled')
         ORDER BY CASE WHEN r.status = 'scanning' THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC`,
        [id]
      );
    } catch (e) {
      const msg = String(e?.message || '');
      if (msg.includes('warehouse_receipt_id') && msg.includes('does not exist')) {
        receipts = await query(
          `SELECT r.id, r.created_at, r.status, r.started_at, r.completed_at, r.cancelled_at,
                  NULL::bigint AS warehouse_receipt_id,
                  p.warehouse_id,
                  ${WAREHOUSE_LABEL_SQL} AS warehouse_name,
                  (SELECT COUNT(*) FROM purchase_receipt_items ri WHERE ri.receipt_id = r.id) AS items_count
           FROM purchase_receipts r
           JOIN purchases p ON p.id = r.purchase_id
           LEFT JOIN warehouses w ON w.id = p.warehouse_id
           WHERE r.purchase_id = $1
             AND r.status IN ('completed', 'scanning', 'expected', 'cancelled')
           ORDER BY CASE WHEN r.status = 'scanning' THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC`,
          [id]
        );
      } else {
        throw e;
      }
    }

    // Backfill для старых приёмок: складской документ только у завершённых приёмок с принятыми товарами —
    // черновики, отменённые и пустые приёмки не должны попадать в раздел «Приёмки» с 0 шт.
    const receiptRows = receipts.rows || [];
    const missing = receiptRows.filter(
      (r) =>
        r?.id &&
        !r.warehouse_receipt_id &&
        String(r.status) === 'completed' &&
        Number(r.scanned_total) > 0
    );
    if (missing.length > 0) {
      try {
        await transaction(async (client) => {
          await assertPurchaseInProfile(client, id, pid);
          for (const r of missing) {
            const whId = await ensureWarehouseReceiptForPurchaseReceiptInTx(client, { purchaseId: id, purchaseReceiptId: r.id });
            if (whId) {
              await backfillWarehouseReceiptLinesFromPurchaseReceiptInTx(client, {
                purchaseId: id,
                purchaseReceiptId: r.id,
                warehouseReceiptId: whId
              });
            }
          }
        });
      } catch {
        // ignore
      }
    }

    // Перечитываем список (чтобы вернуть warehouse_receipt_id после backfill)
    let receipts2;
    try {
      receipts2 = await query(
        `SELECT r.id, r.created_at, r.status, r.started_at, r.completed_at, r.cancelled_at,
                r.warehouse_receipt_id, r.note,
                p.warehouse_id,
                ${WAREHOUSE_LABEL_SQL} AS warehouse_name,
                (SELECT COUNT(*) FROM purchase_receipt_items ri WHERE ri.receipt_id = r.id) AS items_count,
                (SELECT COALESCE(SUM(ri.scanned_quantity), 0)::int FROM purchase_receipt_items ri WHERE ri.receipt_id = r.id) AS scanned_total,
                (SELECT COALESCE(SUM(ri.expected_quantity), 0)::int FROM purchase_receipt_items ri WHERE ri.receipt_id = r.id) AS expected_total,
                (SELECT COALESCE(SUM(
                          CASE
                            WHEN r.status = 'expected' THEN COALESCE(ri.expected_quantity, 0)
                            ELSE COALESCE(ri.scanned_quantity, 0)
                          END * ${receiptUnitPriceSql}
                        ), 0)::numeric
                   FROM purchase_receipt_items ri
                   LEFT JOIN purchase_items pi
                     ON pi.purchase_id = r.purchase_id AND pi.product_id = ri.product_id
                   LEFT JOIN products pr ON pr.id = ri.product_id
                  WHERE ri.receipt_id = r.id) AS scanned_amount
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         LEFT JOIN warehouses w ON w.id = p.warehouse_id
         WHERE r.purchase_id = $1
           AND r.status IN ('completed', 'scanning', 'expected', 'cancelled')
         ORDER BY CASE WHEN r.status = 'scanning' THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC`,
        [id]
      );
    } catch (e) {
      const msg = String(e?.message || '');
      if (msg.includes('warehouse_receipt_id') && msg.includes('does not exist')) {
        receipts2 = await query(
          `SELECT r.id, r.created_at, r.status, r.started_at, r.completed_at, r.cancelled_at,
                  NULL::bigint AS warehouse_receipt_id,
                  p.warehouse_id,
                  ${WAREHOUSE_LABEL_SQL} AS warehouse_name,
                  (SELECT COUNT(*) FROM purchase_receipt_items ri WHERE ri.receipt_id = r.id) AS items_count
           FROM purchase_receipts r
           JOIN purchases p ON p.id = r.purchase_id
           LEFT JOIN warehouses w ON w.id = p.warehouse_id
           WHERE r.purchase_id = $1
           AND r.status IN ('completed', 'scanning', 'expected', 'cancelled')
           ORDER BY CASE WHEN r.status = 'scanning' THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC`,
          [id]
        );
      } else {
        throw e;
      }
    }

    const itemRows = lines.rows || [];
    const fboByProduct = await loadFboPurchaseReserveByProduct(
      id,
      itemRows.map((it) => it.product_id)
    );
    for (const it of itemRows) {
      const orders = sumSourceOrderQuantities(it.source_orders);
      const fbo = fboByProduct.get(Number(it.product_id)) || 0;
      it.reserve_orders = orders;
      it.reserve_fbo = fbo;
      it.reserve_quantity = orders + fbo;
    }

    return { purchase, items: itemRows, receipts: receipts2.rows || [] };
  }

  /** Отправить закупку поставщику по API (любой адаптер). force=true — повторная отправка. */
  async submitToSupplier(purchaseId, { profileId, force = false } = {}) {
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const own = await query(
      `SELECT 1 FROM purchases WHERE id = $1 AND profile_id = $2 LIMIT 1`,
      [id, pid]
    );
    if (!own.rows?.length) {
      const err = new Error('Закупка не найдена');
      err.statusCode = 404;
      throw err;
    }
    const head = await query(
      `SELECT supplier_id FROM purchases WHERE id = $1 AND profile_id = $2 LIMIT 1`,
      [id, pid]
    );
    const supplierId =
      head.rows?.[0]?.supplier_id != null ? Number(head.rows[0].supplier_id) : null;
    if (!Number.isFinite(supplierId) || supplierId < 1) {
      const err = new Error('У закупки не указан поставщик');
      err.statusCode = 400;
      throw err;
    }
    const result = await trySubmitPurchaseToSupplier({
      purchaseId: id,
      supplierId,
      profileId: pid,
      force: Boolean(force),
    });
    if (
      result &&
      !result.skipped &&
      result.reason !== 'already_submitted' &&
      result.submitted !== true
    ) {
      const sources = await query(
        `SELECT source_orders FROM purchase_items WHERE purchase_id = $1`,
        [id]
      );
      const orderRefs = [];
      const seen = new Set();
      for (const row of sources.rows || []) {
        for (const o of parseSourceOrdersJson(row.source_orders)) {
          const dbMp = orderMarketplaceToDb(o.marketplace);
          const oid = String(o.orderId ?? '').trim();
          const key = `${dbMp}|${oid}`;
          if (!dbMp || !oid || seen.has(key)) continue;
          seen.add(key);
          orderRefs.push({ marketplace: dbMp, orderId: oid });
        }
      }
      await notifySupplierSubmitFailed({
        supplierSubmit: result,
        orderRefs,
        purchaseId: id,
        supplierName: result.supplierName,
        profileId: pid,
      });
    }
    return result;
  }

  /**
   * Убрать заказ маркетплейса из открытой закупки и вернуть в «Новый»
   * (после отказа любого API-поставщика).
   */
  async revertMarketplaceOrderFromPurchase(
    purchaseId,
    { marketplace, orderId, profileId } = {}
  ) {
    const purId = parseInt(purchaseId, 10);
    const pid = normalizeProfileId(profileId);
    const oid = String(orderId ?? '').trim();
    if (!Number.isFinite(purId) || purId < 1 || pid == null || !oid) {
      return { ok: false, reason: 'invalid_args' };
    }

    const lookupIds = new Set(
      (await orderIdsForPurchaseLookup(pid, marketplace, oid)).map((x) =>
        String(x).toLowerCase()
      )
    );
    lookupIds.add(oid.toLowerCase());
    const wantMp = orderMarketplaceToDb(marketplace);

    let removedSources = [];
    let productIdsToTrim = [];

    await purchaseTransaction(async (client) => {
      await assertPurchaseInProfile(client, purId, pid);
      const ph = await client.query('SELECT id FROM purchases WHERE id = $1 FOR UPDATE', [purId]);
      if (!ph.rows?.[0]) {
        const err = new Error('Закупка не найдена');
        err.statusCode = 404;
        throw err;
      }
      await assertPurchaseNotArchivedInTx(client, purId);

      const items = await client.query(
        `SELECT id, product_id, source_orders, expected_quantity, received_quantity
         FROM purchase_items WHERE purchase_id = $1 FOR UPDATE`,
        [purId]
      );

      for (const row of items.rows || []) {
        const full = parseSourceOrdersJson(row.source_orders);
        const kept = [];
        const removed = [];
        for (const ent of full) {
          const entOid = String(ent.orderId ?? '').trim().toLowerCase();
          const entMp = orderMarketplaceToDb(ent.marketplace);
          if (entMp === wantMp && lookupIds.has(entOid)) {
            removed.push(ent);
          } else {
            kept.push(ent);
          }
        }
        if (!removed.length) continue;

        const productId = Number(row.product_id);
        const expected = Math.max(0, Math.floor(Number(row.expected_quantity) || 0));
        const received = Math.max(0, Math.floor(Number(row.received_quantity) || 0));
        const maxReduce = Math.max(0, expected - received);
        const reduceBy = Math.min(
          removed.reduce((s, e) => {
            const q = e.quantity != null ? Math.max(1, Math.floor(Number(e.quantity)) || 1) : 1;
            return s + q;
          }, 0),
          maxReduce
        );
        if (reduceBy <= 0) continue;

        const newExpected = expected - reduceBy;
        if (Number.isFinite(productId) && productId > 0) productIdsToTrim.push(productId);

        if (productId) {
          await subtractIncomingForPurchaseLineRemovalInTx(client, purId, productId, reduceBy, {
            reason: `Снятие ожидания: заказ не принят поставщиком (закупка №${purId})`,
          });
        }

        if (newExpected === 0 && received === 0) {
          await client.query(`DELETE FROM purchase_items WHERE id = $1`, [row.id]);
        } else {
          const keptTrimmed =
            kept.length > newExpected ? kept.slice(0, newExpected) : kept;
          await client.query(
            `UPDATE purchase_items SET expected_quantity = $1, source_orders = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
            [newExpected, JSON.stringify(keptTrimmed), row.id]
          );
        }
        removedSources.push(...removed);
      }

      if (removedSources.length) {
        await revertInProcurementOrdersFromSourceListInTx(client, removedSources, {
          profileId: pid,
          excludePurchaseId: purId,
        });
      }

      const left = await client.query(
        `SELECT COUNT(*)::int AS n FROM purchase_items WHERE purchase_id = $1`,
        [purId]
      );
      if ((left.rows?.[0]?.n || 0) === 0) {
        await client.query(`DELETE FROM purchases WHERE id = $1`, [purId]);
      } else {
        await recalcPurchaseStatusAfterReceiptChangeInTx(client, purId);
      }
    });

    if (removedSources.length || productIdsToTrim.length) {
      schedulePurchaseReserveCleanup({
        orders: removedSources,
        productIds: productIdsToTrim,
        reason: 'Откат заказа после отказа поставщика',
        meta: { purchase_id: purId },
      });
    }

    return { ok: true, removed: removedSources.length, purchaseId: purId };
  }

  /**
   * Откат только что добавленных в закупку позиций (после отказа API поставщика).
   * Новая закупка удаляется целиком; дополнение существующей — уменьшается на qty батча.
   */
  async revertProcureItemsBatch(
    purchaseId,
    items,
    { profileId, createdNew = false } = {}
  ) {
    const purId = parseInt(purchaseId, 10);
    const pid = normalizeProfileId(profileId);
    if (!Number.isFinite(purId) || purId < 1 || pid == null) {
      return { ok: false, reason: 'invalid_args' };
    }

    if (createdNew) {
      await this.deletePurchase(purId, { profileId: pid });
      return { ok: true, deleted: true, purchaseId: purId };
    }

    const list = Array.isArray(items) ? items : [];
    for (const it of list) {
      const productId = parseInt(it?.productId ?? it?.product_id, 10);
      const qty = Math.max(1, parseInt(it?.quantity ?? it?.qty, 10) || 1);
      if (!Number.isFinite(productId) || productId < 1) continue;
      const line = await query(
        `SELECT id, expected_quantity, received_quantity
         FROM purchase_items
         WHERE purchase_id = $1 AND product_id = $2
         LIMIT 1`,
        [purId, productId]
      );
      const row = line.rows?.[0];
      if (!row) continue;
      const expected = Math.max(0, Math.floor(Number(row.expected_quantity) || 0));
      const received = Math.max(0, Math.floor(Number(row.received_quantity) || 0));
      const maxReduce = Math.max(0, expected - received);
      if (maxReduce <= 0) continue;
      try {
        await this.removeDraftLineItem(purId, row.id, {
          profileId: pid,
          reduceBy: Math.min(qty, maxReduce),
        });
      } catch (e) {
        logger.warn('[Purchases] revertProcureItemsBatch line failed', {
          purchaseId: purId,
          productId,
          message: e?.message || String(e),
        });
      }
    }

    const left = await query(
      `SELECT COUNT(*)::int AS n FROM purchase_items WHERE purchase_id = $1`,
      [purId]
    );
    if ((left.rows?.[0]?.n || 0) === 0) {
      await this.deletePurchase(purId, { profileId: pid }).catch((e) => {
        logger.warn('[Purchases] revertProcureItemsBatch delete empty purchase', {
          purchaseId: purId,
          message: e?.message || String(e),
        });
      });
      return { ok: true, deleted: true, purchaseId: purId };
    }

    return { ok: true, deleted: false, purchaseId: purId };
  }

  /**
   * Из заказов: закупка в ERP → (опц.) API поставщика → статус «В закупке».
   * Если API обязателен и поставщик отказал — откат позиций, заказы остаются в «Новых», уведомление.
   */
  async procureFromOrders(
    {
      procurementItems = [],
      existingPurchaseId = null,
      supplierId = null,
      organizationId = null,
      warehouseId = null,
      items = [],
      note = null,
      supplierWarehouseName = null,
      shipDate = null,
      plannedDeliveryDate = null,
    } = {},
    { userId, profileId, submitToSupplier = false, syncReserveReapply = true } = {}
  ) {
    const initialItems = Array.isArray(items) ? items : [];
      let resolvedSupplierId =
        supplierId != null && supplierId !== '' ? Number(supplierId) : null;
    let warehouseNameForSubmit = supplierWarehouseName || null;
    const shipDateForPurchase = shipDate || null;
    const plannedDeliveryForPurchase = plannedDeliveryDate || null;
    // Может стать false, если под bucket-lock нашли уже открытую закупку.
    let createdNew =
      existingPurchaseId == null || String(existingPurchaseId).trim() === '';

    if (!createdNew) {
      const purId = parseInt(existingPurchaseId, 10);
      const head = await query(
        `SELECT supplier_id, supplier_warehouse_name FROM purchases WHERE id = $1 LIMIT 1`,
        [purId]
      );
      const headRow = head.rows?.[0];
      if (headRow) {
        if (!Number.isFinite(resolvedSupplierId) || resolvedSupplierId < 1) {
          resolvedSupplierId =
            headRow.supplier_id != null ? Number(headRow.supplier_id) : null;
        }
        if (!warehouseNameForSubmit && headRow.supplier_warehouse_name) {
          warehouseNameForSubmit = headRow.supplier_warehouse_name;
        }
      }
    }

    // Успешная отправка поставщику не должна повторяться при retry БД (503 lock timeout).
    // И создание/дописывание позиций — тоже только один раз, иначе дубли expected_quantity.
    let cachedPostSubmit = null;
    let postSubmitCompleted = false;
    let postSubmitRolledBack = false;
    let purchaseMutated = false;
    let purchaseIdCached = null;

    return runWithLockRetry(async () => {
      if (postSubmitRolledBack) {
        return {
          purchaseId: null,
          procurement: { updated: 0, skipped: 0 },
          supplierSubmit: cachedPostSubmit,
          rolledBack: true,
        };
      }

      let itemsToProcess = initialItems;
      let supplierSubmit = cachedPostSubmit;

      let purchaseId = purchaseIdCached;
      if (!purchaseMutated) {
        if (!createdNew) {
          purchaseId = parseInt(existingPurchaseId, 10);
          const prof = normalizeProfileId(profileId);
          await transaction(async (client) => {
            await assertPurchaseInProfile(client, purchaseId, prof);
            await assertPurchaseNotArchivedInTx(client, purchaseId);
          });
          await this.appendDraftItems(purchaseId, { items: itemsToProcess }, {
            profileId,
            lightIncoming: true,
          });
          const head = await query(
            `SELECT supplier_id, warehouse_id FROM purchases WHERE id = $1 LIMIT 1`,
            [purchaseId]
          );
          const headRow = head.rows?.[0];
          const sidForNote =
            Number.isFinite(resolvedSupplierId) && resolvedSupplierId > 0
              ? resolvedSupplierId
              : headRow?.supplier_id != null
                ? Number(headRow.supplier_id)
                : null;
          const widForNote =
            warehouseId != null && warehouseId !== ''
              ? Number(warehouseId)
              : headRow?.warehouse_id != null
                ? Number(headRow.warehouse_id)
                : null;
          if (sidForNote) {
            const bucket = await resolveArrivalBucketForSupplier({
              supplierId: sidForNote,
              warehouseId: widForNote,
              profileId: prof,
            });
            if (bucket) {
              await transaction(async (client) => {
                await upgradeLegacyPurchaseArrivalNote(client, purchaseId, bucket);
              });
            }
          }
          if (warehouseNameForSubmit || shipDateForPurchase || plannedDeliveryForPurchase) {
            await query(
              `UPDATE purchases SET
                 ship_date = COALESCE($2::date, ship_date),
                 planned_delivery_date = COALESCE($3::date, planned_delivery_date),
                 supplier_warehouse_name = COALESCE($4, supplier_warehouse_name),
                 updated_at = CURRENT_TIMESTAMP
               WHERE id = $1`,
              [
                purchaseId,
                shipDateForPurchase || null,
                plannedDeliveryForPurchase || null,
                warehouseNameForSubmit || null,
              ]
            );
          }
        } else {
          const prof = normalizeProfileId(profileId);
          const sidForNote =
            Number.isFinite(resolvedSupplierId) && resolvedSupplierId > 0
              ? resolvedSupplierId
              : supplierId != null && supplierId !== ''
                ? Number(supplierId)
                : null;
          const enrichedNote = await enrichProcurementNote(note, {
            supplierId: sidForNote,
            warehouseId,
            profileId: prof,
          });
          const bucket =
            parseArrivalBucketFromPurchaseNote(enrichedNote) ||
            (await resolveArrivalBucketForSupplier({
              supplierId: sidForNote,
              warehouseId,
              profileId: prof,
            }));
          const widNum =
            warehouseId != null && warehouseId !== '' ? Number(warehouseId) : null;
          let releaseBucketLock = null;
          try {
            if (sidForNote && bucket && Number.isFinite(prof)) {
              // Ждём слот: параллельные автозакупки не должны создать две open.
              for (let attempt = 0; attempt < 40 && !releaseBucketLock; attempt += 1) {
                releaseBucketLock = await tryOpenPurchaseBucketLock({
                  profileId: prof,
                  supplierId: sidForNote,
                  arrivalBucket: bucket,
                  warehouseId: widNum,
                });
                if (!releaseBucketLock) {
                  await new Promise((r) => setTimeout(r, 50 + attempt * 25));
                }
              }
              if (releaseBucketLock) {
                const weekendDays =
                  Number.isFinite(widNum) && widNum > 0
                    ? await loadWarehouseWeekendDays(widNum, prof)
                    : null;
                const openId = await transaction(async (client) =>
                  findOpenAutoPurchaseId(client, {
                    profileId: prof,
                    supplierId: sidForNote,
                    arrivalBucket: normalizeArrivalBucket(bucket),
                    warehouseId: widNum,
                    warehouseWeekendDays: weekendDays,
                  })
                );
                if (openId) {
                  purchaseId = openId;
                  createdNew = false;
                  await transaction(async (client) => {
                    await assertPurchaseInProfile(client, purchaseId, prof);
                    await assertPurchaseNotArchivedInTx(client, purchaseId);
                  });
                  await this.appendDraftItems(purchaseId, { items: itemsToProcess }, {
                    profileId,
                    lightIncoming: true,
                  });
                  if (
                    warehouseNameForSubmit ||
                    shipDateForPurchase ||
                    plannedDeliveryForPurchase
                  ) {
                    await query(
                      `UPDATE purchases SET
                         ship_date = COALESCE($2::date, ship_date),
                         planned_delivery_date = COALESCE($3::date, planned_delivery_date),
                         supplier_warehouse_name = COALESCE($4, supplier_warehouse_name),
                         updated_at = CURRENT_TIMESTAMP
                       WHERE id = $1`,
                      [
                        purchaseId,
                        shipDateForPurchase || null,
                        plannedDeliveryForPurchase || null,
                        warehouseNameForSubmit || null,
                      ]
                    );
                  }
                }
              }
            }
            if (!purchaseId) {
              const created = await this.create(
                {
                  supplierId,
                  organizationId,
                  warehouseId,
                  items: itemsToProcess,
                  note: enrichedNote,
                  supplierWarehouseName: warehouseNameForSubmit,
                  shipDate: shipDateForPurchase,
                  plannedDeliveryDate: plannedDeliveryForPurchase,
                },
                { userId, profileId, lightIncoming: true }
              );
              purchaseId = created?.id;
            }
          } finally {
            if (releaseBucketLock) {
              await releaseBucketLock().catch(() => {});
            }
          }
        }
        purchaseIdCached = purchaseId;
        purchaseMutated = true;
      }

      const refsFromItems = collectSourceOrdersFromPurchaseItems(itemsToProcess);
      const refsRequested =
        refsFromItems.length > 0
          ? refsFromItems
          : (Array.isArray(procurementItems) ? procurementItems : [])
              .filter((it) => it?.marketplace != null && it?.orderId != null)
              .map((it) => ({
                marketplace: orderMarketplaceToDb(it.marketplace),
                orderId: String(it.orderId).trim(),
              }))
              .filter((it) => it.marketplace && it.orderId);
      const refsForProcurement = refsFromItems.length
        ? await filterRefsLinkedOnPurchase(purchaseId, refsRequested)
        : refsRequested;

      let apiSubmitRequired = false;
      if (submitToSupplier && purchaseId) {
        if (!Number.isFinite(resolvedSupplierId) || resolvedSupplierId < 1) {
          const head = await query(`SELECT supplier_id FROM purchases WHERE id = $1 LIMIT 1`, [
            purchaseId,
          ]);
          resolvedSupplierId =
            head.rows?.[0]?.supplier_id != null ? Number(head.rows[0].supplier_id) : null;
        }
        if (Number.isFinite(resolvedSupplierId) && resolvedSupplierId > 0) {
          const pre = await supplierPreSubmitRequired(resolvedSupplierId, profileId);
          apiSubmitRequired = Boolean(pre.required);
          if (!postSubmitCompleted) {
          supplierSubmit = await trySubmitPurchaseToSupplier({
            purchaseId,
            supplierId: resolvedSupplierId,
            profileId,
          }).catch((e) => ({
            submitted: false,
            reason: 'submit_error',
            message: e?.message || String(e),
              supplierName: pre.supplierName || pre.supplier?.name,
            }));
            cachedPostSubmit = supplierSubmit;
            postSubmitCompleted = true;
          } else {
            supplierSubmit = cachedPostSubmit;
          }
        }
      }

      // Поставщик не принял (блок / ошибка) — убираем из локальной закупки, статус «Новый».
      // Успешный Basket_Add / partial accepted — не откатываем принятые позиции.
      if (
        submitToSupplier &&
        purchaseId &&
        supplierSubmitNeedsRollback(supplierSubmit, { apiSubmitRequired })
      ) {
        const rollbackItems = rollbackItemsForSupplierSubmit(itemsToProcess, supplierSubmit);

        if (rollbackItems.length > 0) {
          await cleanupSupplierBasketOnRollback({
            supplierId: resolvedSupplierId,
            profileId,
            supplierSubmit,
            rollbackItems,
          }).catch((e) => {
            logger.warn('[Purchases] cleanupSupplierBasketOnRollback failed', {
              purchaseId,
              message: e?.message || String(e),
            });
          });
        }

        const rollbackRefs = collectSourceOrdersFromPurchaseItems(rollbackItems);
        if (rollbackItems.length > 0) {
          await this.revertProcureItemsBatch(purchaseId, rollbackItems, {
            profileId,
            createdNew:
              createdNew &&
              !(
                (supplierSubmit?.partial && supplierSubmit?.submitted) ||
                (Array.isArray(supplierSubmit?.lines) && supplierSubmit.lines.length > 0)
              ),
          });
        }

        await notifySupplierSubmitFailed({
          supplierSubmit,
          orderRefs: rollbackRefs.length ? rollbackRefs : refsForProcurement,
          purchaseId,
          supplierName: supplierSubmit?.supplierName,
          profileId,
        });

        const keptAccepted =
          (supplierSubmit?.partial && supplierSubmit?.submitted) ||
          (Array.isArray(supplierSubmit?.lines) && supplierSubmit.lines.length > 0);
        postSubmitRolledBack = !keptAccepted;
        const keptPurchase = keptAccepted ? purchaseId : null;

        let procurement = { updated: 0, skipped: 0 };
        if (keptPurchase && Array.isArray(supplierSubmit.lines)) {
          const okIds = new Set(
            supplierSubmit.lines
              .map((l) => Number(l.productId))
              .filter((id) => Number.isFinite(id) && id > 0)
          );
          const okItems = itemsToProcess.filter((it) => okIds.has(Number(it.productId)));
          const okRefs = collectSourceOrdersFromPurchaseItems(okItems);
          if (okRefs.length > 0) {
            const bulk = await ordersService.bulkSetToProcurement(okRefs, profileId, {
              skipReserveReapply: true,
            });
            procurement = { updated: bulk.updated, skipped: bulk.skipped };
          }
          if (syncReserveReapply && okRefs.length) {
            const rows = await loadOrderRowsForSourceOrders(okRefs);
            if (rows.length > 0) await ordersService._reapplyReserveForOrderRows(rows);
          }
        }

        scheduleMarketplaceStockAfterSupplierReserve(
          rollbackItems.map((it) => it.productId ?? it.product_id)
        );

        return {
          purchaseId: keptPurchase,
          procurement,
          supplierSubmit,
          rolledBack: true,
          rollbackItems,
        };
      }

      let procurement = { updated: 0, skipped: 0 };
      if (refsForProcurement.length > 0) {
        const bulk = await ordersService.bulkSetToProcurement(refsForProcurement, profileId, {
          skipReserveReapply: true,
        });
        procurement = { updated: bulk.updated, skipped: bulk.skipped };
      }

      if (syncReserveReapply) {
        const refs = refsFromItems.length > 0 ? refsFromItems : refsForProcurement;
        if (refs.length > 0) {
          const rows = await loadOrderRowsForSourceOrders(refs);
          if (rows.length > 0) {
            await ordersService._reapplyReserveForOrderRows(rows);
          }
        }
        const productIds = collectProductIdsFromPurchaseItems(itemsToProcess);
        for (const productId of productIds) {
          await ordersService
            .ensureReservesForProductIfSupplyAvailable(productId)
            .catch((e) => {
              logger.warn('[Purchases] reserve after procure-from-orders', {
                productId,
                message: e?.message || String(e),
              });
            });
        }
      } else {
        const productIds = collectProductIdsFromPurchaseItems(itemsToProcess);
        if (productIds.size > 0) {
          scheduleProcurementReserveReapply(productIds, {
            label: 'background reserve after procure-from-orders',
          });
        }
        scheduleReapplyReserveForPurchaseSourceOrders(itemsToProcess, {
          label: 'reapply reserve for linked orders after procure-from-orders',
        });
      }

      scheduleMarketplaceStockAfterSupplierReserve(demandProductIds(itemsToProcess));

      return { purchaseId, procurement, supplierSubmit };
    });
  }

  async create(
    {
      supplierId = null,
      organizationId = null,
      warehouseId = null,
      items = [],
      note = null,
      supplierWarehouseName = null,
      shipDate = null,
      plannedDeliveryDate = null,
    } = {},
    { userId, profileId, lightIncoming = false } = {}
  ) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const uid = userId != null ? parseInt(userId, 10) : null;
    const supplier = supplierId != null && supplierId !== '' ? Number(supplierId) : null;
    const org = organizationId != null && organizationId !== '' ? Number(organizationId) : null;
    const wid = warehouseId != null && warehouseId !== '' ? Number(warehouseId) : null;
    if (!Number.isFinite(supplier) || supplier < 1) {
      const err = new Error('Выберите поставщика');
      err.statusCode = 400;
      throw err;
    }
    if (!Number.isFinite(org) || org < 1) {
      const err = new Error('Выберите организацию');
      err.statusCode = 400;
      throw err;
    }
    if (!Number.isFinite(wid) || wid < 1) {
      const err = new Error('Выберите склад назначения');
      err.statusCode = 400;
      throw err;
    }
    const list = Array.isArray(items) ? items : [];
    const normalized = list
      .map((it) => ({
        productId: parseInt(it?.productId, 10),
        qty: Math.max(1, parseInt(it?.quantity ?? it?.qty, 10) || 1),
        sourceOrders: normalizeSourceOrderList(it?.sourceOrders),
        purchasePrice: normalizePurchasePrice(it?.purchasePrice ?? it?.purchase_price),
      }))
      .filter((it) => it.productId && !Number.isNaN(it.productId));
    if (normalized.length === 0) {
      const err = new Error('Добавьте хотя бы одну позицию (items)');
      err.statusCode = 400;
      throw err;
    }

    const whName =
      supplierWarehouseName != null && String(supplierWarehouseName).trim() !== ''
        ? String(supplierWarehouseName).trim()
        : null;

    let incomingDeltas = null;
    const result = await purchaseTransaction(async (client) => {
      const ins = await client.query(
        `INSERT INTO purchases (
           supplier_id, organization_id, warehouse_id, profile_id, created_by_user_id,
           status, ordered_at, note, ship_date, planned_delivery_date, supplier_warehouse_name
         )
         VALUES ($1, $2, $3, $4, $5, 'open', CURRENT_TIMESTAMP, $6, $7::date, $8::date, $9)
         RETURNING id`,
        [
          supplier,
          org,
          wid,
          pid,
          uid && !Number.isNaN(uid) ? uid : null,
          note || null,
          shipDate || null,
          plannedDeliveryDate || null,
          whName,
        ]
      );
      const purchaseId = ins.rows[0].id;
      const hasPrice = await hasPurchasePriceColumn((sql) => client.query(sql));
      incomingDeltas = await insertNewPurchaseLineItemsInTx(client, purchaseId, normalized, pid, {
        hasPrice,
        lightIncoming,
        deferIncomingUpdate: lightIncoming,
      });

      return { id: purchaseId };
    });
    const itemCount = await query(
      `SELECT COUNT(*)::int AS c FROM purchase_items WHERE purchase_id = $1`,
      [result.id]
    );
    if (demandProductIds(normalized).length && !Number(itemCount.rows?.[0]?.c)) {
      await query(`DELETE FROM purchases WHERE id = $1`, [result.id]);
      const err = new Error('У поставщика не осталось свободного остатка под эти заказы');
      err.statusCode = 409;
      throw err;
    }
    if (lightIncoming && incomingDeltas?.size) {
      await applyIncomingDeltasAfterCommit(incomingDeltas, {
        purchaseId: result.id,
        profileId: pid,
      });
      scheduleReapplyReserveForPurchaseSourceOrders(normalized, {
        label: 'reapply reserve for linked orders after purchase create',
      });
    } else {
      scheduleProcurementReserveReapply(
        normalized.map((it) => it.productId),
        { label: 'background reserve after purchase create' }
      );
      scheduleReapplyReserveForPurchaseSourceOrders(normalized, {
        label: 'reapply reserve for linked orders after purchase create',
      });
    }
    scheduleMarketplaceStockAfterSupplierReserve(demandProductIds(normalized));
    return result;
  }

  /**
   * Добавить позиции в закупку (суммируя количество при совпадении товара); incoming — по добавленной дельте.
   * @param {number} purchaseId
   * @param {{ items: { productId, quantity|qty }[] }} payload
   */
  async appendDraftItems(purchaseId, { items = [] } = {}, { profileId, lightIncoming = false } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }
    const list = Array.isArray(items) ? items : [];
    const normalized = list
      .map((it) => ({
        productId: parseInt(it?.productId, 10),
        qty: Math.max(1, parseInt(it?.quantity ?? it?.qty, 10) || 1),
        sourceOrders: normalizeSourceOrderList(it?.sourceOrders),
        purchasePrice: normalizePurchasePrice(it?.purchasePrice ?? it?.purchase_price),
      }))
      .filter((it) => it.productId && !Number.isNaN(it.productId));
    if (normalized.length === 0) {
      const err = new Error('Добавьте хотя бы одну позицию (items)');
      err.statusCode = 400;
      throw err;
    }

    let incomingDeltas = null;
    const result = await purchaseTransaction(async (client) => {
      await assertPurchaseInProfile(client, id, pid);
      const head = await client.query('SELECT id FROM purchases WHERE id = $1 FOR UPDATE', [id]);
      if (!head.rows?.[0]) {
        const err = new Error('Закупка не найдена');
        err.statusCode = 404;
        throw err;
      }
      await assertPurchaseNotArchivedInTx(client, id);

      const hasPrice = await hasPurchasePriceColumn((sql) => client.query(sql));
      incomingDeltas = await applyPurchaseLineItemsInTx(client, id, normalized, pid, {
        hasPrice,
        lightIncoming,
        deferIncomingUpdate: lightIncoming,
      });

      await recalcPurchaseStatusAfterReceiptChangeInTx(client, id);
      return { ok: true, id };
    });
    if (lightIncoming && incomingDeltas?.size) {
      await applyIncomingDeltasAfterCommit(incomingDeltas, {
        purchaseId: id,
        profileId: pid,
      });
      scheduleReapplyReserveForPurchaseSourceOrders(normalized, {
        label: 'reapply reserve for linked orders after purchase append',
      });
    } else {
      scheduleProcurementReserveReapply(
        normalized.map((it) => it.productId),
        { label: 'background reserve after purchase append items' }
      );
      scheduleReapplyReserveForPurchaseSourceOrders(normalized, {
        label: 'reapply reserve for linked orders after purchase append',
      });
    }
    scheduleMarketplaceStockAfterSupplierReserve(demandProductIds(normalized));
    return result;
  }

  /**
   * Уменьшить ожидание по строке на reduceBy шт. (целое, не больше непринятого).
   * Без reduceBy — снимается всё непринятое (принято без изменений).
   * incoming −= reduceBy; expected −= reduceBy; source_orders обрезается до нового expected, хвост заказов → «Новый».
   * Черновик сканирования по товару очищается только если ожидание сравнялось с принятым или строка удалена.
   */
  async removeDraftLineItem(purchaseId, itemId, { profileId, reduceBy: reduceByRaw } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const purId = parseInt(purchaseId, 10);
    const lineId = parseInt(itemId, 10);
    if (!purId || Number.isNaN(purId) || !lineId || Number.isNaN(lineId)) {
      const err = new Error('Некорректный ID');
      err.statusCode = 400;
      throw err;
    }

    let sourceListDeleted = [];
    let ordersToRelease = [];
    let mode = 'deleted';
    let reduceByFinal = 0;
    let newExpectedOut = 0;
    let productIdToTrim = null;

    await transaction(async (client) => {
      await assertPurchaseInProfile(client, purId, pid);
      const ph = await client.query('SELECT id FROM purchases WHERE id = $1 FOR UPDATE', [purId]);
      if (!ph.rows?.[0]) {
        const err = new Error('Закупка не найдена');
        err.statusCode = 404;
        throw err;
      }
      await assertPurchaseNotArchivedInTx(client, purId);

      const line = await client.query(
        `SELECT id, product_id, source_orders, expected_quantity, received_quantity FROM purchase_items WHERE id = $1 AND purchase_id = $2 FOR UPDATE`,
        [lineId, purId]
      );
      const row = line.rows?.[0];
      if (!row) {
        const err = new Error('Строка закупки не найдена');
        err.statusCode = 404;
        throw err;
      }
      const rec = Math.max(0, Math.floor(Number(row.received_quantity) || 0));
      const expected = Math.max(0, Math.floor(Number(row.expected_quantity) || 0));

      if (rec > expected) {
        const err = new Error(
          'По строке «принято» больше, чем «ожидалось» (излишек или рассинхрон). Увеличьте в учёте «ожидалось» до количества принятого или обратитесь к администратору — уменьшить ожидание нельзя, пока принято не ≤ ожидаемого.'
        );
        err.statusCode = 400;
        throw err;
      }

      const maxReduce = Math.max(0, expected - rec);

      if (maxReduce <= 0) {
        const err = new Error('Нет непринятого количества по строке — снимать ожидание нечего');
        err.statusCode = 400;
        throw err;
      }

      let reduceBy = maxReduce;
      if (reduceByRaw != null && reduceByRaw !== '') {
        const n =
          typeof reduceByRaw === 'number'
            ? reduceByRaw
            : parseFloat(String(reduceByRaw).replace(',', '.'));
        const ni = Math.floor(Number.isFinite(n) ? n : 0);
        if (ni <= 0) {
          const err = new Error('Укажите целое положительное число — на сколько уменьшить ожидание');
          err.statusCode = 400;
          throw err;
        }
        reduceBy = Math.min(ni, maxReduce);
      } else {
        reduceBy = maxReduce;
      }

      reduceBy = Math.floor(Math.min(Math.max(1, reduceBy), maxReduce));

      const newExpected = expected - reduceBy;
      if (newExpected < rec) {
        const err = new Error(
          'Нельзя уменьшить ожидание ниже уже принятого по строке. Обновите страницу: «ожидалось» должно быть не меньше «принято».'
        );
        err.statusCode = 400;
        throw err;
      }

      reduceByFinal = reduceBy;
      newExpectedOut = newExpected;

      const productId = Number(row.product_id);
      if (Number.isFinite(productId) && productId > 0) productIdToTrim = productId;
      const fullSource = parseSourceOrdersJson(row.source_orders);

      let keptSource = fullSource;
      let revertSlice = [];
      if (fullSource.length > newExpected) {
        keptSource = fullSource.slice(0, newExpected);
        revertSlice = fullSource.slice(newExpected);
      }

      const clearScanning = productId && (newExpected === 0 || newExpected === rec);
      if (clearScanning) {
        await deleteScanningReceiptItemsForPurchaseProductInTx(client, purId, productId);
      }

      if (productId) {
        const incomingReason =
          newExpected === 0 && rec === 0
            ? `Снятие ожидания при удалении строки закупки №${purId}`
            : `Снятие ожидания при уменьшении строки закупки №${purId}`;
        await subtractIncomingForPurchaseLineRemovalInTx(client, purId, productId, reduceBy, {
          reason: incomingReason,
        });
      }

      if (newExpected === 0 && rec === 0) {
        mode = 'deleted';
        sourceListDeleted = fullSource;
        ordersToRelease = fullSource;
        await client.query(`DELETE FROM purchase_items WHERE id = $1`, [lineId]);
        await revertInProcurementOrdersFromSourceListInTx(client, fullSource, {
          profileId: pid,
          excludePurchaseId: purId,
        });
      } else {
        mode = newExpected === rec ? 'shrink' : 'reduce';
        await client.query(
          `UPDATE purchase_items SET expected_quantity = $1, source_orders = $2::jsonb, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
          [newExpected, JSON.stringify(keptSource), lineId]
        );
        if (revertSlice.length > 0) {
          await revertInProcurementOrdersFromSourceListInTx(client, revertSlice, {
            profileId: pid,
            excludePurchaseId: purId,
          });
        }
        ordersToRelease = revertSlice;
      }

      // После уменьшения/удаления строки: если всё принято — в архив (как после приёмки).
      await recalcPurchaseStatusAfterReceiptChangeInTx(client, purId);
    });

    schedulePurchaseReserveCleanup({
      orders: ordersToRelease,
      productIds: productIdToTrim ? [productIdToTrim] : [],
      reason: 'Уменьшение ожидания по строке закупки',
      meta: { purchase_id: purId, purchase_item_id: lineId },
    });

    return {
      ok: true,
      mode,
      reduceBy: reduceByFinal,
      newExpected: newExpectedOut,
      returnedOrders: mode === 'deleted' ? sourceListDeleted : ordersToRelease
    };
  }

  /**
   * Актуализировать резервы по заказам из строк закупки.
   * Incoming начисляется при создании/добавлении строк; для старых БД без ordered_at — однократный догон по остатку строк.
   */
  async markOrdered(purchaseId, { userId, profileId } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }

    let ensureReserves = [];
    const res = await transaction(async (client) => {
      await assertPurchaseInProfile(client, id, pid);
      const head = await client.query(
        'SELECT id, ordered_at FROM purchases WHERE id = $1 FOR UPDATE',
        [id]
      );
      if (!head.rows?.[0]) {
        const err = new Error('Закупка не найдена');
        err.statusCode = 404;
        throw err;
      }
      const orderedAt = head.rows[0].ordered_at;
      const items = await client.query(
        'SELECT product_id, expected_quantity, received_quantity, source_orders FROM purchase_items WHERE purchase_id = $1',
        [id]
      );

      const ordersToReserve = [];
      for (const row of items.rows || []) {
        const list = parseSourceOrdersJson(row.source_orders);
        for (const o of list) {
          if (!o?.marketplace || o?.orderId == null) continue;
          ordersToReserve.push({ marketplace: o.marketplace, orderId: String(o.orderId) });
        }
      }
      ensureReserves = ordersToReserve;

      if (!orderedAt) {
        for (const row of items.rows || []) {
          const productId = Number(row.product_id);
          const expected = Math.max(0, parseInt(row.expected_quantity, 10) || 0);
          const received = Math.max(0, parseInt(row.received_quantity, 10) || 0);
          const remaining = Math.max(0, expected - received);
          if (remaining === 0) continue;
          await addIncomingDeltaForPurchaseInTx(client, id, productId, remaining, pid);
          await reconcilePurchasePendingIncomingOnWarehouseInTx(client, id, productId, pid);
        }
        await client.query(
          `UPDATE purchases SET ordered_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [id]
        );
      }

      return { ok: true, status: 'open', ensuredReserveOrders: ordersToReserve.length };
    });
    setImmediate(() => {
      reapplyInProcurementReservesForPurchase(id, pid).catch((e) => {
        logger.warn('[Purchases] background reapply reserve after markOrdered', {
          message: e?.message || String(e),
        });
      });
    });
    return res;
  }

  /** Создать или вернуть черновик «Ожидается» по закупке (один активный на закупку). */
  async createOrGetExpectedReceipt(purchaseId, { userId, profileId } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }
    const uid = userId != null ? parseInt(userId, 10) : null;

    return transaction(async (client) => {
      await assertPurchaseInProfile(client, id, pid);
      await assertPurchaseNotArchivedInTx(client, id);

      const existing = await client.query(
        `SELECT id FROM purchase_receipts
         WHERE purchase_id = $1 AND status = 'expected'
         ORDER BY id DESC LIMIT 1`,
        [id]
      );
      if (existing.rows?.[0]?.id) {
        return { id: existing.rows[0].id, reused: true };
      }

      const ins = await client.query(
        `INSERT INTO purchase_receipts (purchase_id, status, created_by_user_id)
         VALUES ($1, 'expected', $2)
         RETURNING id`,
        [id, uid && !Number.isNaN(uid) ? uid : null]
      );
      return { id: ins.rows[0].id, reused: false };
    });
  }

  /** Сохранить строки черновика «Ожидается» (полная замена списка). */
  async saveExpectedReceiptItems(receiptId, { items = [] } = {}, { profileId } = {}) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }

    const normalized = (Array.isArray(items) ? items : [])
      .map((it) => ({
        productId: parseInt(it?.productId ?? it?.product_id, 10),
        qty: Math.max(1, parseInt(it?.quantity ?? it?.qty ?? it?.expectedQuantity, 10) || 1),
        unitPrice: normalizePurchasePrice(it?.unitPrice ?? it?.unit_price ?? it?.purchasePrice),
      }))
      .filter((it) => it.productId && !Number.isNaN(it.productId));

    return transaction(async (client) => {
      const r = await client.query(
        `SELECT r.id, r.status, r.purchase_id
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2
         FOR UPDATE`,
        [rid, pid]
      );
      const receipt = r.rows?.[0];
      if (!receipt) {
        const err = new Error('Приёмка не найдена');
        err.statusCode = 404;
        throw err;
      }
      if (String(receipt.status) !== 'expected') {
        const err = new Error('Редактировать можно только черновик «Ожидается»');
        err.statusCode = 400;
        throw err;
      }

      for (const it of normalized) {
        await assertProductAllowedInProfile(client, it.productId, pid);
      }

      await client.query(`DELETE FROM purchase_receipt_items WHERE receipt_id = $1`, [rid]);

      for (const it of normalized) {
        await client.query(
          `INSERT INTO purchase_receipt_items (receipt_id, product_id, expected_quantity, unit_price, scanned_quantity)
           VALUES ($1, $2, $3, $4, 0)`,
          [rid, it.productId, it.qty, it.unitPrice]
        );
      }

      await client.query(
        `UPDATE purchase_receipts SET updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [rid]
      );

      return { ok: true, id: rid, itemsCount: normalized.length };
    });
  }

  /** Применить черновик «Ожидается» к строкам закупки (установить ожидаемые кол-ва и цены). */
  async applyExpectedReceiptToPurchase(purchaseId, { profileId, userId } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }

    let incomingDeltas = null;
    const result = await purchaseTransaction(async (client) => {
      await assertPurchaseInProfile(client, id, pid);
      await assertPurchaseNotArchivedInTx(client, id);

      const expR = await client.query(
        `SELECT id FROM purchase_receipts
         WHERE purchase_id = $1 AND status = 'expected'
         ORDER BY id DESC LIMIT 1`,
        [id]
      );
      const expectedReceiptId = expR.rows?.[0]?.id;
      if (!expectedReceiptId) {
        const err = new Error('Сначала создайте черновик «Ожидается» и добавьте позиции');
        err.statusCode = 400;
        throw err;
      }

      const linesR = await client.query(
        `SELECT product_id, expected_quantity, unit_price
         FROM purchase_receipt_items
         WHERE receipt_id = $1 AND COALESCE(expected_quantity, 0) > 0`,
        [expectedReceiptId]
      );
      const lines = linesR.rows || [];
      if (lines.length === 0) {
        const err = new Error('В черновике «Ожидается» нет позиций');
        err.statusCode = 400;
        throw err;
      }

      const hasPrice = await hasPurchasePriceColumn((sql) => client.query(sql));
      incomingDeltas = new Map();

      for (const row of lines) {
        const productId = Number(row.product_id);
        const newQty = Math.max(1, Number(row.expected_quantity) || 1);
        const unitPrice = normalizePurchasePrice(row.unit_price);

        const cur = await client.query(
          `SELECT expected_quantity, received_quantity FROM purchase_items
           WHERE purchase_id = $1 AND product_id = $2`,
          [id, productId]
        );
        const prevExpected = cur.rows?.[0] ? Number(cur.rows[0].expected_quantity) || 0 : 0;
        const received = cur.rows?.[0] ? Number(cur.rows[0].received_quantity) || 0 : 0;
        if (newQty < received) {
          const err = new Error(
            `Нельзя уменьшить ожидание ниже уже принятого (${productId}: принято ${received}, в черновике ${newQty})`
          );
          err.statusCode = 400;
          throw err;
        }

        const delta = newQty - prevExpected;
        if (delta !== 0) incomingDeltas.set(productId, (incomingDeltas.get(productId) || 0) + delta);

        if (cur.rows?.[0]) {
          if (hasPrice) {
            await client.query(
              `UPDATE purchase_items
               SET expected_quantity = $3,
                   purchase_price = COALESCE($4::numeric, purchase_price),
                   updated_at = CURRENT_TIMESTAMP
               WHERE purchase_id = $1 AND product_id = $2`,
              [id, productId, newQty, unitPrice]
            );
          } else {
            await client.query(
              `UPDATE purchase_items
               SET expected_quantity = $3, updated_at = CURRENT_TIMESTAMP
               WHERE purchase_id = $1 AND product_id = $2`,
              [id, productId, newQty]
            );
          }
        } else if (hasPrice) {
          await client.query(
            `INSERT INTO purchase_items (purchase_id, product_id, expected_quantity, received_quantity, source_orders, purchase_price)
             VALUES ($1, $2, $3, 0, '[]'::jsonb, COALESCE($4::numeric, (SELECT cost FROM products WHERE id = $2)))`,
            [id, productId, newQty, unitPrice]
          );
        } else {
          await client.query(
            `INSERT INTO purchase_items (purchase_id, product_id, expected_quantity, received_quantity, source_orders)
             VALUES ($1, $2, $3, 0, '[]'::jsonb)`,
            [id, productId, newQty]
          );
        }
      }

      await recalcPurchaseStatusAfterReceiptChangeInTx(client, id);
      return { ok: true, purchaseId: id, expectedReceiptId, itemsApplied: lines.length };
    });

    if (incomingDeltas?.size) {
      await applyIncomingDeltasAfterCommit(incomingDeltas, { purchaseId: id, profileId: pid });
      scheduleProcurementReserveReapply([...incomingDeltas.keys()], {
        label: 'background reserve after apply expected receipt',
      });
    }

    return result;
  }

  /** Создать приёмку по закупке (scanning) */
  async createReceiptFromPurchase(purchaseId, { userId, profileId, forceNew = false } = {}) {
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }
    const uid = userId != null ? parseInt(userId, 10) : null;

    return transaction(async (client) => {
      await assertPurchaseInProfile(client, id, pid);
      // Доприёмка сверх плана: архив не мешает создать новую приёмку.
      await reopenArchivedPurchaseForReceiptInTx(client, id);

      const existing = await client.query(
        `SELECT r.id, r.warehouse_receipt_id, r.started_at, r.created_at
         FROM purchase_receipts r
         WHERE r.purchase_id = $1
           AND r.status = 'scanning'
         ORDER BY r.id DESC`,
        [id]
      );
      const scanningRows = existing.rows || [];
      const todayKey = receiptCalendarDayKey(new Date());

      const draftsWithScan = [];
      for (const row of scanningRows) {
        if (!row?.id) continue;
        const sumR = await client.query(
          `SELECT COALESCE(SUM(scanned_quantity), 0)::int AS scanned
           FROM purchase_receipt_items WHERE receipt_id = $1`,
          [row.id]
        );
        draftsWithScan.push({
          row,
          scanned: Math.max(0, Number(sumR.rows?.[0]?.scanned) || 0),
        });
      }

      if (forceNew === true || forceNew === 'true' || forceNew === '1') {
        for (const { row } of draftsWithScan) {
          await deleteScanningPurchaseReceiptInTx(client, row.id);
        }
      } else {
        // Сначала черновик за сегодня, иначе любой с отсканированным товаром
        // (после dailyLogout / смены дня нельзя терять приёмку).
        const todayDraft = draftsWithScan.find(({ row }) => {
          const dayKey = receiptCalendarDayKey(row?.started_at || row?.created_at);
          return dayKey && dayKey === todayKey;
        });
        if (todayDraft?.row?.id) {
          return {
            id: todayDraft.row.id,
            reused: true,
            sameDay: true,
            warehouseReceiptId: todayDraft.row.warehouse_receipt_id ?? null,
          };
        }
        const withItems = draftsWithScan.find((d) => d.scanned > 0);
        if (withItems?.row?.id) {
          return {
            id: withItems.row.id,
            reused: true,
            sameDay: false,
            warehouseReceiptId: withItems.row.warehouse_receipt_id ?? null,
          };
        }
        // Пустые чужие дни — можно убрать; с товаром не трогаем.
        for (const { row, scanned } of draftsWithScan) {
          if (scanned > 0) continue;
          const dayKey = receiptCalendarDayKey(row.started_at || row.created_at);
          if (dayKey && dayKey !== todayKey) {
            await deleteScanningPurchaseReceiptInTx(client, row.id);
          }
        }
      }

      const ins = await client.query(
        `INSERT INTO purchase_receipts (purchase_id, status, started_at, created_by_user_id)
         VALUES ($1, 'scanning', CURRENT_TIMESTAMP, $2)
         RETURNING id`,
        [id, uid && !Number.isNaN(uid) ? uid : null]
      );
      return { id: ins.rows[0].id, warehouseReceiptId: null };
    });
  }

  /** Обновить черновик приёмки (комментарий и пр.). */
  async updatePurchaseReceipt(receiptId, { note, profileId } = {}) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const noteVal = note != null && String(note).trim() !== '' ? String(note).trim() : null;

    return transaction(async (client) => {
      const r = await client.query(
        `SELECT r.id, r.status
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2
         FOR UPDATE`,
        [rid, pid]
      );
      const row = r.rows?.[0];
      if (!row) {
        const err = new Error('Приёмка не найдена');
        err.statusCode = 404;
        throw err;
      }
      if (String(row.status) !== 'scanning') {
        const err = new Error('Редактировать можно только приёмку в статусе сканирования');
        err.statusCode = 400;
        throw err;
      }
      await client.query(
        `UPDATE purchase_receipts SET note = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [rid, noteVal]
      );
      return { ok: true, id: rid, note: noteVal };
    });
  }

  /** Получить приёмку с позициями */
  async getReceiptById(receiptId, { profileId } = {}) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const head = await query(
      `SELECT r.*,
              p.profile_id,
              p.supplier_id,
              s.name AS supplier_name,
              p.organization_id,
              o.name AS organization_name,
              p.warehouse_id,
              ${WAREHOUSE_LABEL_SQL} AS warehouse_name
       FROM purchase_receipts r
       JOIN purchases p ON p.id = r.purchase_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN organizations o ON o.id = p.organization_id
       LEFT JOIN warehouses w ON w.id = p.warehouse_id
       WHERE r.id = $1 AND p.profile_id = $2`,
      [rid, pid]
    );
    const receipt = head.rows?.[0];
    if (!receipt) {
      const err = new Error('Приёмка не найдена');
      err.statusCode = 404;
      throw err;
    }

    const receiptStatus = String(receipt.status || '');

    if (receiptStatus === 'expected') {
      const hasPrice = await hasPurchasePriceColumn(query);
      const expectedLines = await query(
        `SELECT pri.id,
                pri.id AS receipt_item_id,
                pri.product_id,
                0::int AS scanned_quantity,
                pri.expected_quantity,
                ${hasPrice ? 'pri.unit_price AS purchase_price' : 'NULL::numeric AS purchase_price'},
                NULL::bigint AS purchase_item_id,
                pri.expected_quantity AS draft_expected_quantity,
                0 AS received_quantity,
                pr.sku AS product_sku,
                pr.name AS product_name,
                pr.cost AS product_cost,
                '{}'::jsonb AS scan_meta,
                true AS is_scanned_row
         FROM purchase_receipt_items pri
         JOIN products pr ON pr.id = pri.product_id
         WHERE pri.receipt_id = $1
         ORDER BY pr.sku ASC NULLS LAST, pri.id ASC`,
        [rid]
      );
      return {
        receipt,
        purchase: {
          id: receipt.purchase_id,
          supplierId: receipt.supplier_id,
          supplierName: receipt.supplier_name,
          organizationId: receipt.organization_id,
          organizationName: receipt.organization_name,
          warehouseId: receipt.warehouse_id,
          warehouseName: receipt.warehouse_name,
        },
        items: expectedLines.rows || [],
      };
    }

    const hasPrice = await hasPurchasePriceColumn(query);
    const purchaseId = Number(receipt.purchase_id);
    const lines = await query(
      `WITH purchase_lines AS (
         SELECT pi.id AS id,
                pri.id AS receipt_item_id,
                pi.product_id,
                COALESCE(pri.scanned_quantity, 0)::int AS scanned_quantity,
                pi.id AS purchase_item_id,
                ${hasPrice ? 'pi.purchase_price' : 'NULL::numeric AS purchase_price'},
                pi.expected_quantity,
                pi.received_quantity,
                COALESCE((
                  SELECT SUM(opri.scanned_quantity)::int
                  FROM purchase_receipt_items opri
                  JOIN purchase_receipts opr ON opr.id = opri.receipt_id
                  WHERE opr.purchase_id = pi.purchase_id
                    AND opr.status = 'completed'
                    AND opr.id <> $1
                    AND opri.product_id = pi.product_id
                    AND (
                      $3::timestamptz IS NULL
                      OR opr.completed_at < $3::timestamptz
                      OR (opr.completed_at = $3::timestamptz AND opr.id < $1)
                      OR (opr.completed_at IS NULL AND opr.id < $1)
                    )
                ), 0) AS prior_received_quantity,
                pr.sku AS product_sku,
                pr.name AS product_name,
                pr.cost AS product_cost,
                COALESCE(pri.scan_meta, '{}'::jsonb) AS scan_meta,
                CASE WHEN pri.id IS NOT NULL THEN true ELSE false END AS is_scanned_row
         FROM purchase_items pi
         JOIN products pr ON pr.id = pi.product_id
         LEFT JOIN purchase_receipt_items pri
           ON pri.receipt_id = $1 AND pri.product_id = pi.product_id
         WHERE pi.purchase_id = $2
       ),
       extra_lines AS (
         SELECT pri.id AS id,
                pri.id AS receipt_item_id,
                pri.product_id,
                pri.scanned_quantity,
                NULL::bigint AS purchase_item_id,
                NULL::numeric AS purchase_price,
                0 AS expected_quantity,
                0 AS received_quantity,
                0 AS prior_received_quantity,
                pr.sku AS product_sku,
                pr.name AS product_name,
                pr.cost AS product_cost,
                COALESCE(pri.scan_meta, '{}'::jsonb) AS scan_meta,
                true AS is_scanned_row
         FROM purchase_receipt_items pri
         JOIN products pr ON pr.id = pri.product_id
         WHERE pri.receipt_id = $1
           AND NOT EXISTS (
             SELECT 1 FROM purchase_items pi
             WHERE pi.purchase_id = $2 AND pi.product_id = pri.product_id
           )
       )
       SELECT * FROM purchase_lines
       UNION ALL
       SELECT * FROM extra_lines
       ORDER BY is_scanned_row DESC, product_sku ASC NULLS LAST, id ASC`,
      [
        rid,
        purchaseId,
        receiptStatus === 'scanning' ? null : receipt.completed_at || null,
      ]
    );

    const draftMap = new Map();
    if (receiptStatus === 'scanning') {
      const draftR = await query(
        `SELECT pri.product_id, pri.expected_quantity, pri.unit_price
         FROM purchase_receipt_items pri
         JOIN purchase_receipts pr ON pr.id = pri.receipt_id
         WHERE pr.purchase_id = $1 AND pr.status = 'expected'
         ORDER BY pr.id DESC`,
        [purchaseId]
      );
      for (const row of draftR.rows || []) {
        const pidNum = Number(row.product_id);
        if (!draftMap.has(pidNum)) {
          draftMap.set(pidNum, {
            expectedQuantity: Number(row.expected_quantity) || 0,
            unitPrice: row.unit_price != null ? Number(row.unit_price) : null,
          });
        }
      }
    }

    const itemsWithDraft = (lines.rows || []).map((row) => {
      const draft = draftMap.get(Number(row.product_id));
      return {
        ...row,
        draft_expected_quantity: draft?.expectedQuantity ?? null,
        draft_unit_price: draft?.unitPrice ?? null,
      };
    });

    return {
      receipt,
      purchase: {
        id: receipt.purchase_id,
        supplierId: receipt.supplier_id,
        supplierName: receipt.supplier_name,
        organizationId: receipt.organization_id,
        organizationName: receipt.organization_name,
        warehouseId: receipt.warehouse_id,
        warehouseName: receipt.warehouse_name,
      },
      items: itemsWithDraft,
      hasExpectedDraft: draftMap.size > 0,
    };
  }

  /**
   * Сканирование в приёмку.
   * Обычный ШК / артикул: ±1 шт.
   * ШК упаковки (product_box_packagings / legacy box_barcode): ± units_per_box шт.
   * mode: 'add' | 'remove'
   */
  async scanToReceipt(
    receiptId,
    { productId = null, barcode = null, sku = null, scannerId = null, mode = 'add' } = {},
    { profileId, userId = null } = {}
  ) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const pidNum = productId != null ? parseInt(productId, 10) : null;
    const bc = barcode != null ? String(barcode).trim() : '';
    const skuStr = sku != null ? String(sku).trim() : '';
    const sc = scannerId != null ? String(scannerId).trim() : '';

    const removeMode = String(mode || 'add').trim().toLowerCase() === 'remove';

    // Серверная защита от дублей
    const k = scanKey(rid, `${removeMode ? 'rm:' : ''}${bc}`, skuStr || String(pidNum || ''), sc || null);
    if (shouldIgnoreDuplicateScan(k)) {
      return { ok: true, ignoredDuplicate: true };
    }

    let cisMeta = null;
    let cisProductId = null;
    if (!removeMode && looksLikeCis(bc)) {
      const head = await query(
        `SELECT r.id, r.status, p.organization_id, p.warehouse_id
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2`,
        [rid, pid]
      );
      const headRow = head.rows?.[0];
      if (headRow) {
        cisProductId = pidNum || (await chestnyZnakOps.findProductIdByScanCode(bc, { profileId: pid }));
        cisMeta = await chestnyZnakOps.tryBindCis({
          code: bc,
          kind: 'purchase_accept',
          sourceType: 'purchase_receipt',
          sourceId: rid,
          productId: cisProductId,
          warehouseId: headRow.warehouse_id,
          profileId: pid,
          organizationId: headRow.organization_id,
        });
        if (cisMeta.duplicate) {
          return { ok: true, ignoredDuplicate: true, cis: true };
        }
      }
    }

    return transaction(async (client) => {
      // lock receipt row
      const r = await client.query(
        `SELECT r.id, r.status, r.purchase_id
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2
         FOR UPDATE`,
        [rid, pid]
      );
      const receipt = r.rows?.[0];
      if (!receipt) {
        const err = new Error('Приёмка не найдена');
        err.statusCode = 404;
        throw err;
      }
      if (receipt.status !== 'scanning') {
        const err = new Error('Сканирование доступно только для приёмки в статусе scanning');
        err.statusCode = 400;
        throw err;
      }

      let resolvedProductId = pidNum || cisProductId;
      let matchedBoxBarcode = false;
      let matchedBoxUnits = null;
      if (!resolvedProductId && (bc || skuStr)) {
        resolvedProductId = await findProductIdByScanCode(client, bc || skuStr);
      }
      if (!resolvedProductId && skuStr && skuStr !== bc) {
        resolvedProductId = await findProductIdByScanCode(client, skuStr);
      }
      if (!resolvedProductId) {
        const err = new Error(
          looksLikeCis(bc)
            ? 'Товар не найден по GTIN из кода маркировки'
            : 'Товар не найден по скану'
        );
        err.statusCode = 404;
        throw err;
      }
      await assertProductAllowedInProfile(client, resolvedProductId, pid);

      // Если товар нашли по productId, но скан совпал с его ШК упаковки — тоже коробка.
      if (!matchedBoxBarcode && bc) {
        let boxCheck;
        try {
          boxCheck = await client.query(
            `SELECT units_per_box FROM product_box_packagings
             WHERE product_id = $1
               AND (
                 LOWER(TRIM(barcode)) = LOWER(TRIM($2))
                 OR REGEXP_REPLACE(barcode, '\\D', '', 'g') = REGEXP_REPLACE($2, '\\D', '', 'g')
               )
             LIMIT 1`,
            [resolvedProductId, bc]
          );
        } catch (_) {
          boxCheck = { rows: [] };
        }
        if (!boxCheck.rows?.length) {
          boxCheck = await client.query(
            `SELECT units_per_box FROM products
             WHERE id = $1
               AND NULLIF(TRIM(COALESCE(box_barcode, '')), '') IS NOT NULL
               AND (
                 LOWER(TRIM(box_barcode)) = LOWER(TRIM($2))
                 OR REGEXP_REPLACE(box_barcode, '\\D', '', 'g') = REGEXP_REPLACE($2, '\\D', '', 'g')
               )
             LIMIT 1`,
            [resolvedProductId, bc]
          );
        }
        if (boxCheck.rows?.length) {
          matchedBoxBarcode = true;
          matchedBoxUnits = Math.floor(Number(boxCheck.rows[0].units_per_box) || 0);
        }
      }

      let delta = 1;
      if (matchedBoxBarcode) {
        let units = matchedBoxUnits;
        if (!Number.isFinite(units) || units <= 0) {
          const qtyR = await client.query(
            `SELECT units_per_box FROM products WHERE id = $1 LIMIT 1`,
            [resolvedProductId]
          );
          units = Math.floor(Number(qtyR.rows?.[0]?.units_per_box) || 0);
        }
        if (!Number.isFinite(units) || units <= 0) {
          const err = new Error(
            'У товара указан ШК упаковки, но не задано количество штук. Заполните упаковку в карточке товара.'
          );
          err.statusCode = 400;
          throw err;
        }
        delta = units;
      }
      if (removeMode) delta = -delta;

      const { scannedQuantity } = await upsertReceiptItemQuantityInTx(client, rid, resolvedProductId, {
        delta,
        scannerId: sc || null,
        userId,
      });
      return {
        ok: true,
        productId: resolvedProductId,
        scannedQuantity,
        quantityDelta: delta,
        isBox: matchedBoxBarcode,
        removed: removeMode,
        cis: Boolean(cisMeta?.bound),
      };
    });
  }

  /** Ручной ввод: прибавить количество из коробки к уже отсканированному. */
  async addQuantityToReceipt(
    receiptId,
    { productId = null, barcode = null, sku = null, quantity = 0, scannerId = null } = {},
    { profileId, userId = null } = {}
  ) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const qty = Math.floor(Number(quantity) || 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      const err = new Error('Количество должно быть больше 0');
      err.statusCode = 400;
      throw err;
    }

    // Разрешаем ввод пачкой только в режиме scanning.
    return transaction(async (client) => {
      const r = await client.query(
        `SELECT r.id, r.status, r.purchase_id
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2
         FOR UPDATE`,
        [rid, pid]
      );
      const receipt = r.rows?.[0];
      if (!receipt) {
        const err = new Error('Приёмка не найдена');
        err.statusCode = 404;
        throw err;
      }
      if (receipt.status !== 'scanning') {
        const err = new Error('Ручной ввод доступен только для приёмки в статусе scanning');
        err.statusCode = 400;
        throw err;
      }

      // Разрешаем идентификацию товара так же, как и в scanToReceipt.
      const pidNum = productId != null ? parseInt(productId, 10) : null;
      const bc = barcode != null ? String(barcode).trim() : '';
      const skuStr = sku != null ? String(sku).trim() : '';
      let resolvedProductId = pidNum;
      if (!resolvedProductId && bc) {
        const bcDigits = bc.replace(/\D+/g, '');
        const br = await client.query(
          `SELECT product_id
           FROM barcodes
           WHERE TRIM(barcode) = TRIM($1)
              OR REGEXP_REPLACE(barcode, '\\D', '', 'g') = $2
           LIMIT 1`,
          [bc, bcDigits]
        );
        if (br.rows?.[0]?.product_id) resolvedProductId = Number(br.rows[0].product_id);
      }
      if (!resolvedProductId && skuStr) {
        const pr = await client.query('SELECT id FROM products WHERE sku = $1 LIMIT 1', [skuStr]);
        if (pr.rows?.[0]?.id) resolvedProductId = Number(pr.rows[0].id);
      }
      if (!resolvedProductId && bc) {
        const pr = await client.query('SELECT id FROM products WHERE sku = $1 LIMIT 1', [bc]);
        if (pr.rows?.[0]?.id) resolvedProductId = Number(pr.rows[0].id);
      }
      if (!resolvedProductId) {
        const err = new Error('Товар не найден');
        err.statusCode = 404;
        throw err;
      }
      await assertProductAllowedInProfile(client, resolvedProductId, pid);

      const sc = scannerId != null ? String(scannerId).trim() : '';
      const { scannedQuantity } = await upsertReceiptItemQuantityInTx(client, rid, resolvedProductId, {
        delta: qty,
        scannerId: sc || null,
        userId,
      });
      return {
        ok: true,
        productId: resolvedProductId,
        scannedQuantity,
        addedQuantity: qty,
        scannerId: sc || null,
      };
    });
  }

  /** Ручная установка отсканированного количества по строке приёмки. */
  async setReceiptItemQuantity(
    receiptId,
    { productId, quantity, scannerId = null } = {},
    { profileId, userId = null } = {}
  ) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pidNum = productId != null ? parseInt(productId, 10) : null;
    if (!pidNum || Number.isNaN(pidNum)) {
      const err = new Error('Укажите товар');
      err.statusCode = 400;
      throw err;
    }
    const qty = Math.max(0, Math.floor(Number(quantity) || 0));
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const sc = scannerId != null ? String(scannerId).trim() : '';

    return transaction(async (client) => {
      const r = await client.query(
        `SELECT r.id, r.status
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2
         FOR UPDATE`,
        [rid, pid]
      );
      if (!r.rows?.[0]) {
        const err = new Error('Приёмка не найдена');
        err.statusCode = 404;
        throw err;
      }
      if (r.rows[0].status !== 'scanning') {
        const err = new Error('Редактирование доступно только для приёмки в статусе scanning');
        err.statusCode = 400;
        throw err;
      }
      await assertProductAllowedInProfile(client, pidNum, pid);
      const { scannedQuantity } = await upsertReceiptItemQuantityInTx(client, rid, pidNum, {
        absoluteQty: qty,
        scannerId: sc || null,
        userId,
      });
      return { ok: true, productId: pidNum, scannedQuantity };
    });
  }

  /** Приглашение коллеги в совместную приёмку (черновик в БД, общий для устройств). */
  async getPurchaseReceiptForInvite(receiptId, { profileId } = {}) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const r = await query(
      `SELECT r.id, r.status, r.purchase_id, r.created_by_user_id
       FROM purchase_receipts r
       JOIN purchases p ON p.id = r.purchase_id
       WHERE r.id = $1 AND p.profile_id = $2`,
      [rid, pid]
    );
    const row = r.rows?.[0];
    if (!row) {
      const err = new Error('Приёмка не найдена');
      err.statusCode = 404;
      throw err;
    }
    if (String(row.status) !== 'scanning') {
      const err = new Error('Приглашать можно только в приёмку в статусе сканирования');
      err.statusCode = 400;
      throw err;
    }
    return row;
  }

  /** Завершить приёмку: перенести incoming→actual по факту, обновить purchase_items.received_quantity и статусы */
  async completeReceipt(receiptId, { profileId, userId, warehouseId } = {}) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }

    const result = await transaction(async (client) => {
      const r = await client.query(
        `SELECT r.id, r.status, r.purchase_id, r.created_by_user_id
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2
         FOR UPDATE`,
        [rid, pid]
      );
      const receipt = r.rows?.[0];
      if (!receipt) {
        const err = new Error('Приёмка не найдена');
        err.statusCode = 404;
        throw err;
      }
      if (receipt.status !== 'scanning') {
        const err = new Error('Приёмку можно завершить только из статуса scanning');
        err.statusCode = 400;
        throw err;
      }
      // Завершать может любой с доступом к профилю/закупке (после dailyLogout и повторного входа тоже).

      const purchaseId = Number(receipt.purchase_id);
      await assertPurchaseInProfile(client, purchaseId, pid);
      // Приёмка могла стартовать до архивации / доприёмка сверх плана.
      await reopenArchivedPurchaseForReceiptInTx(client, purchaseId);

      // lock purchase
      const pHead = await client.query(
        'SELECT id, organization_id FROM purchases WHERE id = $1 FOR UPDATE',
        [purchaseId]
      );
      if (!pHead.rows?.[0]) {
        const err = new Error('Закупка не найдена');
        err.statusCode = 404;
        throw err;
      }
      const purchaseOrganizationId = pHead.rows[0].organization_id ?? null;

      const scanLines = await client.query(
        'SELECT product_id, scanned_quantity FROM purchase_receipt_items WHERE receipt_id = $1',
        [rid]
      );

      await chestnyZnakOps.assertReceiptCisQty({
        receiptId: rid,
        profileId: pid,
        organizationId: purchaseOrganizationId,
        scanLines: scanLines.rows || [],
      });

      const byProduct = new Map();
      for (const row of scanLines.rows || []) {
        const productId = Number(row.product_id);
        const qty = Math.max(0, parseInt(row.scanned_quantity, 10) || 0);
        if (!productId || qty <= 0) continue;
        byProduct.set(productId, qty);
      }
      if (byProduct.size === 0) {
        const err = new Error('В приёмке нет отсканированных товаров — сохранить пустую приёмку нельзя. Отсканируйте товары или удалите приёмку.');
        err.statusCode = 400;
        throw err;
      }

      const pWh = await client.query(`SELECT warehouse_id FROM purchases WHERE id = $1`, [purchaseId]);
      const purchaseWarehouseId = pWh.rows?.[0]?.warehouse_id ?? null;
      let whArg = warehouseId;
      if (whArg == null || whArg === '') {
        whArg = purchaseWarehouseId;
      }
      const receiptWarehouseId = await resolveReceiptWarehouseIdForTx(client, whArg, pid);

      const { deltas, extras } = await applyPurchaseReceiptStockByProductInTx(client, {
        purchaseReceiptId: rid,
        purchaseId,
            profileId: pid,
        receiptWarehouseId,
        byProduct,
      });

      let purchaseStatus = 'open';
      purchaseStatus = await recalcPurchaseStatusAfterReceiptChangeInTx(client, purchaseId);

      await client.query(
        `UPDATE purchase_receipts
         SET status = 'completed',
             completed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP,
             extras_resolved = true
         WHERE id = $1`,
        [rid]
      );

      // Складская приёмка (единая сущность для пользователя): создаём документ warehouse_receipts + строки,
      // но НЕ делаем движений остатков (они уже записаны выше в stock_movements).
      let warehouseReceiptId = null;
      try {
        const moved = deltas.filter((d) => (d?.stockQty ?? d?.movedFromIncoming ?? 0) > 0);
        if (moved.length > 0) {
          // если документ уже был создан на этапе createReceiptFromPurchase — используем его
          const wh = await client.query(
            `SELECT warehouse_receipt_id FROM purchase_receipts WHERE id = $1 FOR UPDATE`,
            [rid]
          );
          warehouseReceiptId = wh.rows?.[0]?.warehouse_receipt_id ?? null;

          if (!warehouseReceiptId) {
            const head = await client.query(
              `SELECT supplier_id, organization_id, warehouse_id FROM purchases WHERE id = $1`,
              [purchaseId]
            );
            const supplierId = head.rows?.[0]?.supplier_id ?? null;
            const organizationId = head.rows?.[0]?.organization_id ?? null;
            const purchaseWarehouseId = head.rows?.[0]?.warehouse_id ?? receiptWarehouseId ?? null;
            warehouseReceiptId = await createWarehouseReceiptHeaderInTx(client, {
              supplierId,
              organizationId,
              warehouseId: purchaseWarehouseId,
              documentType: 'receipt',
            });
            if (warehouseReceiptId) {
              await client.query(
                `UPDATE purchase_receipts SET warehouse_receipt_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
                [rid, warehouseReceiptId]
              );
            }
          }

          if (warehouseReceiptId) {
            await client.query(`DELETE FROM warehouse_receipt_lines WHERE receipt_id = $1`, [
              warehouseReceiptId,
            ]);
            const hasPrice = await hasPurchasePriceColumn((sql) => client.query(sql));
            for (const d of moved) {
              const productId = Number(d.productId);
              const qty = Math.max(1, parseInt(d.stockQty ?? d.movedFromIncoming, 10) || 0);
              if (!productId || qty <= 0) continue;
              let cost = null;
              if (hasPrice) {
                const prc = await client.query(
                  `SELECT purchase_price FROM purchase_items WHERE purchase_id = $1 AND product_id = $2`,
                  [purchaseId, productId]
                );
                if (prc.rows?.[0]?.purchase_price != null) {
                  const c = Number(prc.rows[0].purchase_price);
                  cost = Number.isFinite(c) && c >= 0 ? c : null;
                }
              }
              await client.query(
                `INSERT INTO warehouse_receipt_lines (receipt_id, product_id, quantity, cost)
                 VALUES ($1, $2, $3, $4)`,
                [warehouseReceiptId, productId, qty, cost]
              );
            }
          }
        }
      } catch {
        warehouseReceiptId = null;
      }

      // problems: products where actual + incoming < reserved
      const problems = await client.query(
        `SELECT id AS product_id, sku, name,
                COALESCE(quantity, 0) AS actual,
                COALESCE(incoming_quantity, 0) AS incoming,
                COALESCE(reserved_quantity, 0) AS reserved
         FROM products
         WHERE (COALESCE(quantity,0) + COALESCE(incoming_quantity,0)) < COALESCE(reserved_quantity,0)
         ORDER BY sku ASC
         LIMIT 200`
      );

      return {
        ok: true,
        purchaseId,
        purchaseStatus,
        receiptId: rid,
        warehouseReceiptId,
        applied: deltas,
        extras,
        stockProblems: problems.rows || [],
        warehouseId: receiptWarehouseId,
        organizationId: purchaseOrganizationId,
        completedAt: nowIso(),
      };
    });
    await reapplyInProcurementReservesForPurchase(result.purchaseId, pid).catch(() => {});
    if (String(result.purchaseStatus || '') === 'completed') {
      import('./supplierReliability.service.js')
        .then(({ recordDeliveryTimingForPurchase }) =>
          recordDeliveryTimingForPurchase({
            purchaseId: result.purchaseId,
            profileId: pid,
            completedAt: result.completedAt || new Date(),
          })
        )
        .catch(() => {});
    }
    // Приёмка пишет остатки напрямую в транзакции (мимо stockMovements.applyChange),
    // поэтому поставки FBO (и комплекты из принятых комплектующих) дозарезервируем здесь.
    try {
      const { default: fboSupplyReserveService } = await import('./fboSupplyReserve.service.js');
      for (const d of result.applied || []) {
        const productId = Number(d?.productId);
        if (!Number.isFinite(productId) || productId < 1 || !(Number(d?.stockQty) > 0)) continue;
        await fboSupplyReserveService.onSupplyStockEvent(productId, result.warehouseId ?? null, {
          profileId: pid,
        });
      }
    } catch (err) {
      logger.warn('[Purchases] FBO reserve after receipt', { message: err?.message || String(err) });
    }
    if (result.organizationId) {
      await chestnyZnakOps
        .maybeCreateDocument({
          kind: 'purchase_accept',
          sourceType: 'purchase_receipt',
          sourceId: result.receiptId,
          profileId: pid,
          organizationId: result.organizationId,
        })
        .catch((err) => {
          logger.warn('[ChestnyZnak] purchase_accept after receipt:', err?.message || err);
        });
    }
    return result;
  }

  /**
   * Удалить приёмку по закупке.
   * Завершённая (completed): откат движений по meta.purchase_receipt_id, корректировка received и статуса закупки.
   * Активное сканирование: удаление строк склада и документа приёмки.
   */
  async deleteReceipt(receiptId, { profileId } = {}) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }

    let purchaseIdOut = null;
    const trimProducts = new Set();
    await transaction(async (client) => {
      const r = await client.query(
        `SELECT r.id, r.status, r.purchase_id, r.warehouse_receipt_id
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2
         FOR UPDATE`,
        [rid, pid]
      );
      const row = r.rows?.[0];
      if (!row) {
        const err = new Error('Приёмка не найдена');
        err.statusCode = 404;
        throw err;
      }
      const purchaseId = Number(row.purchase_id);
      purchaseIdOut = purchaseId;
      const st = String(row.status || '');
      const whId = row.warehouse_receipt_id != null ? Number(row.warehouse_receipt_id) : null;

      if (st === 'completed') {
        const pids = await reverseCompletedPurchaseReceiptInTx(client, rid, purchaseId);
        for (const x of pids) trimProducts.add(x);
        // Снимаем связь со складским документом, иначе он остаётся в списке приёмок
        // после «успешного» удаления (остатки уже откатили, документ — нет).
        await client.query(
          `UPDATE purchase_receipts
           SET status = 'cancelled',
               warehouse_receipt_id = NULL,
               cancelled_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [rid]
        );
        await recalcPurchaseStatusAfterReceiptChangeInTx(client, purchaseId);
        if (whId) {
          await maybeDeleteOrphanWarehouseReceiptInTx(client, whId);
        }
      } else {
        const pids = await deleteScanningPurchaseReceiptInTx(client, rid);
        for (const x of pids) trimProducts.add(x);
      }
    });

    schedulePurchaseReserveCleanup({
      productIds: [...trimProducts],
      reason: `Откат/удаление приёмки по закупке`,
      meta: { purchase_receipt_id: rid },
    });

    return { ok: true, purchaseId: purchaseIdOut };
  }

  /**
   * Разделить складской документ, если к нему ошибочно привязано несколько purchase_receipts.
   */
  async ensureWarehouseReceiptNotMerged(warehouseReceiptId) {
    const whId = parseInt(warehouseReceiptId, 10);
    if (!whId || Number.isNaN(whId)) return false;
    return transaction(async (client) => splitMergedWarehouseReceiptGroupInTx(client, whId));
  }

  /**
   * Редактирование складской приёмки, связанной с закупкой (warehouse_receipts ← purchase_receipts).
   * Откатывает проводки завершённых приёмок, обновляет строки и повторно проводит остатки.
   */
  async updateWarehouseReceiptLinkedToPurchase(
    warehouseReceiptId,
    {
      organizationId = null,
      supplierId = null,
      warehouseId = null,
      lines = [],
      profileId = null,
      purchaseReceiptId = null,
    } = {}
  ) {
    const whId = parseInt(warehouseReceiptId, 10);
    if (!whId || Number.isNaN(whId)) {
      const err = new Error('Некорректный ID документа');
      err.statusCode = 400;
      throw err;
    }
    if (!Array.isArray(lines) || !lines.length) {
      const err = new Error('Добавьте хотя бы одну позицию');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }

    const scope = requireWarehouseDocumentScope({
      documentType: 'receipt',
      organizationId,
      supplierId,
      warehouseId,
    });
    const byProduct = normalizeWarehouseReceiptLinesByProduct(lines);
    if (!byProduct.size) {
      const err = new Error('Добавьте хотя бы одну позицию');
      err.statusCode = 400;
      throw err;
    }

    let purchaseIdOut = null;
    const trimProducts = new Set();
    const hasPrice = await hasPurchasePriceColumn();

    await transaction(async (client) => {
      await splitMergedWarehouseReceiptGroupInTx(client, whId);

      const prs = await client.query(
        `SELECT pr.id, pr.status, pr.purchase_id
         FROM purchase_receipts pr
         JOIN purchases p ON p.id = pr.purchase_id
         WHERE pr.warehouse_receipt_id = $1 AND p.profile_id = $2
         ORDER BY pr.id ASC
         FOR UPDATE`,
        [whId, pid]
      );
      if (!prs.rows?.length) {
        const err = new Error('Приёмка по закупке не найдена');
        err.statusCode = 404;
        throw err;
      }

      const targetPrId = purchaseReceiptId != null ? Number(purchaseReceiptId) : null;
      let targetPr = null;
      if (targetPrId != null && Number.isFinite(targetPrId) && targetPrId > 0) {
        targetPr = (prs.rows || []).find((r) => Number(r.id) === targetPrId) || null;
        if (!targetPr) {
          const err = new Error('Приёмка по закупке не найдена для этого документа');
          err.statusCode = 404;
          throw err;
        }
      } else if ((prs.rows || []).length === 1) {
        targetPr = prs.rows[0];
      } else {
        const err = new Error('Несколько приёмок по закупке — укажите конкретную приёмку');
        err.statusCode = 409;
        throw err;
      }

      if (String(targetPr.status) === 'scanning') {
        const err = new Error('Приёмка в процессе сканирования — редактируйте в разделе «Закупки»');
        err.statusCode = 409;
        throw err;
      }
      if (String(targetPr.status) !== 'completed') {
        const err = new Error('Нет завершённых приёмок для редактирования');
        err.statusCode = 400;
        throw err;
      }

      const purchaseId = Number(targetPr.purchase_id);
      purchaseIdOut = purchaseId;
      await assertPurchaseInProfile(client, purchaseId, pid);
      await reopenArchivedPurchaseForReceiptInTx(client, purchaseId);
      await client.query('SELECT id FROM purchases WHERE id = $1 FOR UPDATE', [purchaseId]);

      const receiptWarehouseId = await resolveReceiptWarehouseIdForTx(client, scope.warehouseId, pid);

      const targetReceiptId = Number(targetPr.id);
      const editSuffix = ' — изменение';
      const pids = await reverseCompletedPurchaseReceiptInTx(client, targetReceiptId, purchaseId, {
        reasonSuffix: editSuffix,
      });
      for (const x of pids) trimProducts.add(x);

      await client.query(`DELETE FROM warehouse_receipt_lines WHERE receipt_id = $1`, [whId]);
      await client.query(`DELETE FROM purchase_receipt_items WHERE receipt_id = $1`, [targetReceiptId]);
      for (const [productId, entry] of byProduct.entries()) {
        await client.query(
          `INSERT INTO purchase_receipt_items (receipt_id, product_id, scanned_quantity)
           VALUES ($1, $2, $3)`,
          [targetReceiptId, productId, entry.quantity]
        );
      }

      const byProductQty = new Map([...byProduct.entries()].map(([k, v]) => [k, v.quantity]));
      await applyPurchaseReceiptStockByProductInTx(client, {
        purchaseReceiptId: targetReceiptId,
        purchaseId,
        profileId: pid,
        receiptWarehouseId,
        byProduct: byProductQty,
        reasonSuffix: editSuffix,
      });

      try {
        await client.query(
          `UPDATE warehouse_receipts SET supplier_id = $2, organization_id = $3 WHERE id = $1`,
          [whId, scope.supplierId, scope.organizationId]
        );
      } catch (e) {
        if (e.message && /column.*does not exist|organization_id/i.test(e.message)) {
          await client.query(`UPDATE warehouse_receipts SET supplier_id = $2 WHERE id = $1`, [
            whId,
            scope.supplierId,
          ]);
        } else {
          throw e;
        }
      }

      await client.query(
        `UPDATE purchases
         SET supplier_id = $2, organization_id = $3, warehouse_id = $4, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [purchaseId, scope.supplierId, scope.organizationId, receiptWarehouseId]
      );

      for (const [productId, entry] of byProduct.entries()) {
        let cost = entry.cost;
        if (cost == null && hasPrice) {
          const prc = await client.query(
            `SELECT purchase_price FROM purchase_items WHERE purchase_id = $1 AND product_id = $2`,
            [purchaseId, productId]
          );
          if (prc.rows?.[0]?.purchase_price != null) {
            const c = Number(prc.rows[0].purchase_price);
            cost = Number.isFinite(c) && c >= 0 ? c : null;
          }
        }
        await client.query(
          `INSERT INTO warehouse_receipt_lines (receipt_id, product_id, quantity, cost)
           VALUES ($1, $2, $3, $4)`,
          [whId, productId, entry.quantity, cost]
        );
      }

      await recalcPurchaseStatusAfterReceiptChangeInTx(client, purchaseId);
    });

    schedulePurchaseReserveCleanup({
      productIds: [...trimProducts],
      reason: 'Редактирование приёмки по закупке',
      meta: { warehouse_receipt_id: whId, purchase_id: purchaseIdOut },
    });
    await reapplyInProcurementReservesForPurchase(purchaseIdOut, pid).catch(() => {});

    return { ok: true, purchaseId: purchaseIdOut, warehouseReceiptId: whId };
  }

  /**
   * Удалить закупку.
   * Проведённые приёмки и товар на складе не трогаем: снимается только непринятое «в пути».
   * Закупка с такими приёмками остаётся. Без проведённых приёмок документ удаляется,
   * заказы из «В закупке» возвращаются в «Новый».
   */
  async deletePurchase(purchaseId, { profileId } = {}) {
    const id = parseInt(purchaseId, 10);
    if (!id || Number.isNaN(id)) {
      const err = new Error('Некорректный ID закупки');
      err.statusCode = 400;
      throw err;
    }
    const prof = normalizeProfileId(profileId);
    if (prof == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }

    let sourceList = [];
    let productIdsToTrim = [];
    let keptReceipts = false;
    await transaction(async (client) => {
      await assertPurchaseInProfile(client, id, prof);
      const ph = await client.query('SELECT id FROM purchases WHERE id = $1 FOR UPDATE', [id]);
      if (!ph.rows?.[0]) {
        const err = new Error('Закупка не найдена');
        err.statusCode = 404;
        throw err;
      }

      const piRows = await client.query(
        `SELECT DISTINCT product_id FROM purchase_items WHERE purchase_id = $1`,
        [id]
      );
      productIdsToTrim = (piRows.rows || [])
        .map((row) => Number(row.product_id))
        .filter((n) => Number.isFinite(n) && n > 0);

      const receipts = await client.query(
        `SELECT id, status FROM purchase_receipts WHERE purchase_id = $1 ORDER BY id ASC`,
        [id]
      );
      for (const rec of receipts.rows || []) {
        const rId = Number(rec.id);
        const rst = String(rec.status || '');
        if (rst === 'completed') {
          // Товар уже на складе. Удаление закупки не отменяет приёмку и не списывает остаток.
          keptReceipts = true;
          continue;
        } else if (rst === 'cancelled') {
          // Уже откатанная приёмка: только удаляем документ, без повторного сторно остатков.
          const whRow = await client.query(
            `SELECT warehouse_receipt_id FROM purchase_receipts WHERE id = $1 FOR UPDATE`,
            [rId]
          );
          const whId = whRow.rows?.[0]?.warehouse_receipt_id ?? null;
          await client.query(`DELETE FROM purchase_receipt_items WHERE receipt_id = $1`, [rId]);
          await client.query(`DELETE FROM purchase_receipts WHERE id = $1`, [rId]);
          await maybeDeleteOrphanWarehouseReceiptInTx(client, whId);
        } else {
          await deleteScanningPurchaseReceiptInTx(client, rId);
        }
      }

      const removalMovements = await removeRemainingIncomingForPurchaseInTx(client, id);

      if (keptReceipts) {
        // Документ и приёмки остаются. Снимаем только то, что ещё не принято.
        const shrunk = await shrinkPurchaseToReceivedInTx(client, id);
        await reduceCalcPurchasedByProductDropInTx(client, id, shrunk.droppedByProduct);
        sourceList = shrunk.removedSources;
        await revertInProcurementOrdersFromSourceListInTx(client, sourceList, {
          profileId: prof,
          excludePurchaseId: id,
        });
        await recalcPurchaseStatusAfterReceiptChangeInTx(client, id);
      } else {
        // Откат прогресса FBO-расчёта: иначе row_state остаётся «куплено», а документа уже нет.
        const calcLinks = await client.query(
          `SELECT session_id, items
           FROM fbo_purchase_calc_purchase_links
           WHERE purchase_id = $1`,
          [id]
        );
        for (const link of calcLinks.rows || []) {
          const sessionId = Number(link.session_id);
          const items = Array.isArray(link.items) ? link.items : [];
          for (const it of items) {
            const rowKey = String(it?.rowKey ?? it?.row_key ?? '').trim();
            const qty = Math.max(0, parseInt(it?.quantity, 10) || 0);
            if (!sessionId || !rowKey || qty < 1) continue;
            await client.query(
              `UPDATE fbo_purchase_calc_row_state
               SET purchased_qty = GREATEST(0, purchased_qty - $3),
                   updated_at = CURRENT_TIMESTAMP
               WHERE session_id = $1 AND row_key = $2`,
              [sessionId, rowKey, qty]
            );
          }
          await client.query(
            `DELETE FROM fbo_purchase_calc_row_state
             WHERE session_id = $1 AND purchased_qty <= 0 AND COALESCE(unbought_qty, 0) <= 0`,
            [sessionId]
          );
          await client.query(
            `UPDATE fbo_purchase_calc_sessions
             SET status = 'open', completed_at = NULL, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND status = 'completed'`,
            [sessionId]
          );
        }

        sourceList = await collectAllSourceOrdersFromPurchaseInTx(client, id);
        await revertInProcurementOrdersFromSourceListInTx(client, sourceList, {
          profileId: prof,
          excludePurchaseId: id,
        });
        await client.query(`DELETE FROM purchases WHERE id = $1`, [id]);
      }
      // Пока закупка не удалена, её непринятое ожидание ещё считается «в пути» склада.
      for (const m of removalMovements) {
        await stockMovementsRepositoryPG.refreshWarehouseSnapshot(client, m);
      }
    });

    schedulePurchaseReserveCleanup({
      orders: sourceList,
      productIds: productIdsToTrim,
      reason: 'Удаление закупки и снятие ожидания (incoming)',
      meta: { purchase_id: id },
    });

    const uniq = new Map();
    for (const o of sourceList || []) {
      const k = `${String(o.marketplace || '').toLowerCase()}|${String(o.orderId ?? '')}`;
      if (!k.endsWith('|')) uniq.set(k, o);
    }

    return { ok: true, keptReceipts, releasedOrders: [...uniq.values()] };
  }

  /**
   * Разрулить излишки по приёмке: принять на склад (увеличить stock_actual) ИЛИ создать возврат поставщику.
   * action: 'accept' | 'return'
   */
  async resolveReceiptExtras(
    receiptId,
    { action, supplierId = null, note = null, warehouseId } = {},
    { profileId, userId } = {}
  ) {
    const rid = parseInt(receiptId, 10);
    if (!rid || Number.isNaN(rid)) {
      const err = new Error('Некорректный ID приёмки');
      err.statusCode = 400;
      throw err;
    }
    const pid = normalizeProfileId(profileId);
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    const act = String(action || '').trim().toLowerCase();
    if (act !== 'accept' && act !== 'return') {
      const err = new Error("action должен быть 'accept' или 'return'");
      err.statusCode = 400;
      throw err;
    }
    const uid = userId != null ? parseInt(userId, 10) : null;
    const supplier = supplierId != null && supplierId !== '' ? Number(supplierId) : null;

    const result = await transaction(async (client) => {
      const r = await client.query(
        `SELECT r.id, r.status, r.extras_resolved, r.purchase_id
         FROM purchase_receipts r
         JOIN purchases p ON p.id = r.purchase_id
         WHERE r.id = $1 AND p.profile_id = $2
         FOR UPDATE`,
        [rid, pid]
      );
      const receipt = r.rows?.[0];
      if (!receipt) {
        const err = new Error('Приёмка не найдена');
        err.statusCode = 404;
        throw err;
      }
      if (receipt.status !== 'completed') {
        const err = new Error('Излишки можно разрулить только после завершения приёмки');
        err.statusCode = 400;
        throw err;
      }
      if (receipt.extras_resolved) {
        const err = new Error('Излишки уже разрулены');
        err.statusCode = 400;
        throw err;
      }

      const purchaseId = Number(receipt.purchase_id);
      await assertPurchaseInProfile(client, purchaseId, pid);

      // recompute extras from receipt vs remainingExpected at current state
      const scanLines = await client.query(
        'SELECT product_id, scanned_quantity FROM purchase_receipt_items WHERE receipt_id = $1',
        [rid]
      );
      const extras = [];
      for (const row of scanLines.rows || []) {
        const productId = Number(row.product_id);
        const scannedQty = Math.max(0, parseInt(row.scanned_quantity, 10) || 0);
        if (!productId || scannedQty <= 0) continue;
        await assertProductAllowedInProfile(client, productId, pid);
        const pi = await client.query(
          'SELECT expected_quantity, received_quantity FROM purchase_items WHERE purchase_id = $1 AND product_id = $2',
          [purchaseId, productId]
        );
        const expected = pi.rows?.[0]?.expected_quantity != null ? Number(pi.rows[0].expected_quantity) : 0;
        const received = pi.rows?.[0]?.received_quantity != null ? Number(pi.rows[0].received_quantity) : 0;
        const remainingExpected = Math.max(0, expected - received);
        const moveQty = Math.min(scannedQty, remainingExpected);
        const extraQty = Math.max(0, scannedQty - moveQty);
        if (extraQty > 0) extras.push({ productId, quantity: extraQty });
      }
      if (extras.length === 0) {
        await client.query('UPDATE purchase_receipts SET extras_resolved = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [rid]);
        return { ok: true, action: act, extras: [], message: 'Излишков нет' };
      }

      if (act === 'accept') {
        const receiptWarehouseId = await resolveReceiptWarehouseIdForTx(client, warehouseId, pid);
        for (const line of extras) {
          const pr = await client.query('SELECT quantity FROM products WHERE id = $1 FOR UPDATE', [line.productId]);
          if (!pr.rows?.[0]) continue;
          const d = Math.max(0, parseInt(line.quantity, 10) || 0);
          if (receiptWarehouseId && d > 0) {
            await client.query(
              `INSERT INTO product_warehouse_stock (product_id, warehouse_id, quantity)
               VALUES ($1, $2, GREATEST(0, COALESCE((SELECT quantity FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2 FOR UPDATE), 0) + $3::int))
               ON CONFLICT (product_id, warehouse_id) DO UPDATE SET quantity = GREATEST(0, product_warehouse_stock.quantity + $3::int)`,
              [line.productId, receiptWarehouseId, d]
            );
            await client.query(
              `UPDATE products SET
                 quantity = COALESCE((SELECT SUM(s.quantity)::int FROM product_warehouse_stock s WHERE s.product_id = $1), 0),
                 updated_at = CURRENT_TIMESTAMP
               WHERE id = $1`,
              [line.productId]
            );
          } else {
            await addToDefaultWarehouseStock(client, line.productId, d, pid);
            await client.query(
              `UPDATE products SET
                 quantity = COALESCE((SELECT SUM(s.quantity)::int FROM product_warehouse_stock s WHERE s.product_id = $1), 0),
                 updated_at = CURRENT_TIMESTAMP
               WHERE id = $1`,
              [line.productId]
            );
          }
          await stockMovementsRepositoryPG.insertSnapshotAfterProduct(client, {
            productId: line.productId,
            type: 'receipt',
            quantityChange: line.quantity,
            reason: `Излишки по закупке №${purchaseId}`,
            meta: { purchase_id: purchaseId, purchase_receipt_id: rid, extra: true },
            warehouseId: receiptWarehouseId || null,
            profileId: pid,
          });
        }
        await client.query('UPDATE purchase_receipts SET extras_resolved = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [rid]);
        return { ok: true, action: 'accept', extras, receiptWarehouseId };
      }

      // act === 'return' → создаём supplier_returns и строки, не меняя stock_actual (излишек не был принят)
      const ins = await client.query(
        `INSERT INTO supplier_returns (status, supplier_id, profile_id, created_by_user_id, purchase_id, purchase_receipt_id, note)
         VALUES ('draft', $1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [supplier, pid, uid && !Number.isNaN(uid) ? uid : null, purchaseId, rid, note || null]
      );
      const returnId = ins.rows[0].id;
      for (const line of extras) {
        await client.query(
          `INSERT INTO supplier_return_items (supplier_return_id, product_id, quantity)
           VALUES ($1, $2, $3)
           ON CONFLICT (supplier_return_id, product_id)
           DO UPDATE SET quantity = EXCLUDED.quantity`,
          [returnId, line.productId, line.quantity]
        );
      }
      await client.query('UPDATE purchase_receipts SET extras_resolved = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [rid]);
      return { ok: true, action: 'return', supplierReturnId: returnId, extras };
    });

    // После принятия излишков появляется свободный остаток на складе — нужно сразу дозарезервировать:
    // - заказы "В закупке" (ordersService.ensureReservesForProductIfSupplyAvailable)
    // - поставки FBO (fboSupplyReserveService.rebalanceReservesForProduct) по FIFO ready_at
    if (result?.ok && result.action === 'accept' && Array.isArray(result.extras) && result.extras.length > 0) {
      try {
        const { default: fboSupplyReserveService } = await import('./fboSupplyReserve.service.js');
        const wh = result.receiptWarehouseId ?? null;
        for (const line of result.extras) {
          const pid = Number(line?.productId);
          if (!Number.isFinite(pid) || pid < 1) continue;
          await ordersService.ensureReservesForProductIfSupplyAvailable(pid);
          await fboSupplyReserveService.onSupplyStockEvent(pid, wh, { profileId });
        }
      } catch {
        /* ignore */
      }
    }

    return result;
  }

  /**
   * Импорт закупки с колонкой «Цена»: обновить себестоимость в каталоге.
   * Без цены в файле позиция не попадает сюда — cost товара не меняется.
   */
  async applyProductCostsFromImport(items, { profileId } = {}) {
    const pid = normalizeProfileId(profileId);
    const list = Array.isArray(items) ? items : [];
    const toUpdate = [];
    for (const it of list) {
      const productId = Number(it?.productId);
      const cost = normalizePurchasePrice(it?.purchasePrice ?? it?.purchase_price);
      if (!Number.isFinite(productId) || productId < 1 || cost == null) continue;
      toUpdate.push({ productId, cost });
    }
    if (!toUpdate.length) return { costsUpdated: 0 };

    const repo = repositoryFactory.getProductsRepository();
    let costsUpdated = 0;
    for (const { productId, cost } of toUpdate) {
      const r = await query(
        `UPDATE products
         SET cost = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
           AND ($3::bigint IS NULL OR profile_id = $3)
         RETURNING id`,
        [cost, productId, pid]
      );
      if ((r.rowCount ?? 0) > 0) {
        costsUpdated += 1;
        if (repo && typeof repo.recalcKitsContainingProduct === 'function') {
          try {
            await repo.recalcKitsContainingProduct(productId);
          } catch {
            /* ignore */
          }
        }
      }
    }
    return { costsUpdated };
  }

  /**
   * Экспресс FBO: принять 1 шт. с «в пути» по открытой закупке на указанный склад.
   * Если передан purchaseId — только из этой закупки; иначе FIFO по открытым.
   * Все сканы экспресса по одной закупке пишутся в один документ приёмки «Экспресс FBO»
   * (не трогает обычный черновик scanning) и сразу отражаются в складском ПТ-…
   * @returns {Promise<{ ok: boolean, purchaseId: number, receiptId: number, warehouseId: number|null }|null>}
   */
  async receiveOneUnitFromOpenPurchase({
    productId,
    warehouseId,
    profileId,
    userId = null,
    meta = null,
    purchaseId: purchaseIdRaw = null,
  } = {}) {
    const pid = normalizeProfileId(profileId);
    const productIdNum = Number(productId);
    const whId = Number(warehouseId);
    const preferredPurchaseId =
      purchaseIdRaw != null && purchaseIdRaw !== '' ? Number(purchaseIdRaw) : null;
    if (pid == null) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    if (!Number.isFinite(productIdNum) || productIdNum < 1) {
      const err = new Error('Некорректный товар');
      err.statusCode = 400;
      throw err;
    }
    if (!Number.isFinite(whId) || whId < 1) {
      const err = new Error('Не указан склад приёмки');
      err.statusCode = 400;
      throw err;
    }

    let row = null;
    if (Number.isFinite(preferredPurchaseId) && preferredPurchaseId > 0) {
      const preferred = await query(
        `SELECT p.id AS purchase_id,
                pi.expected_quantity::int AS expected,
                COALESCE(pi.received_quantity, 0)::int AS received
         FROM purchases p
         LEFT JOIN purchase_items pi
           ON pi.purchase_id = p.id AND pi.product_id = $1
         WHERE p.id = $2
           AND p.profile_id = $3
           AND p.warehouse_id = $4
           AND p.status = 'open'
         LIMIT 1`,
        [productIdNum, preferredPurchaseId, pid, whId]
      );
      const pref = preferred.rows?.[0];
      if (!pref) {
        const err = new Error(
          `Закупка №${preferredPurchaseId} не найдена, закрыта или склад не совпадает со складом поставки`
        );
        err.statusCode = 409;
        err.code = 'EXPRESS_PURCHASE_INVALID';
        throw err;
      }
      if (pref.expected == null) {
        const err = new Error(
          `В закупке №${preferredPurchaseId} нет этого товара — выберите другую закупку`
        );
        err.statusCode = 409;
        err.code = 'EXPRESS_PURCHASE_NO_PRODUCT';
        throw err;
      }
      if (Number(pref.received) >= Number(pref.expected)) {
        const err = new Error(
          `В закупке №${preferredPurchaseId} товар уже принят полностью (${pref.received}/${pref.expected})`
        );
        err.statusCode = 409;
        err.code = 'EXPRESS_PURCHASE_FULL';
        throw err;
      }
      row = pref;
    } else {
      const fifo = await query(
        `SELECT p.id AS purchase_id,
                pi.expected_quantity::int AS expected,
                COALESCE(pi.received_quantity, 0)::int AS received
         FROM purchase_items pi
         JOIN purchases p ON p.id = pi.purchase_id
         WHERE pi.product_id = $1
           AND p.profile_id = $2
           AND p.warehouse_id = $3
           AND p.status = 'open'
           AND pi.expected_quantity > COALESCE(pi.received_quantity, 0)
         ORDER BY p.id ASC
         LIMIT 1`,
        [productIdNum, pid, whId]
      );
      row = fifo.rows?.[0] || null;
    }
    if (!row) return null;

    const purchaseId = Number(row.purchase_id);
    const uid = userId != null && userId !== '' ? Number(userId) : null;
    const scanMetaJson = JSON.stringify({
      express_fbo: true,
      ...(meta && typeof meta === 'object' ? meta : {}),
    });

    const result = await transaction(async (client) => {
      await assertPurchaseInProfile(client, purchaseId, pid);
      await assertPurchaseNotArchivedInTx(client, purchaseId);

      const locked = await client.query(
        `SELECT expected_quantity::int AS expected, COALESCE(received_quantity, 0)::int AS received
         FROM purchase_items
         WHERE purchase_id = $1 AND product_id = $2
         FOR UPDATE`,
        [purchaseId, productIdNum]
      );
      const pi = locked.rows?.[0];
      if (!pi || Number(pi.received) >= Number(pi.expected)) {
        return null;
      }

      // Один документ на закупку: ищем существующую приёмку «Экспресс FBO».
      const existing = await client.query(
        `SELECT id, warehouse_receipt_id
         FROM purchase_receipts
         WHERE purchase_id = $1
           AND status = 'completed'
           AND note = $2
         ORDER BY id ASC
         LIMIT 1
         FOR UPDATE`,
        [purchaseId, EXPRESS_FBO_RECEIPT_NOTE]
      );

      let receiptId = existing.rows?.[0]?.id != null ? Number(existing.rows[0].id) : null;
      if (!Number.isFinite(receiptId) || receiptId < 1) {
        const ins = await client.query(
          `INSERT INTO purchase_receipts (purchase_id, status, started_at, created_by_user_id, note)
           VALUES ($1, 'scanning', CURRENT_TIMESTAMP, $2, $3)
           RETURNING id`,
          [purchaseId, Number.isFinite(uid) && uid > 0 ? uid : null, EXPRESS_FBO_RECEIPT_NOTE]
        );
        receiptId = Number(ins.rows[0].id);
      }

      await client.query(
        `INSERT INTO purchase_receipt_items (receipt_id, product_id, scanned_quantity, scan_meta)
         VALUES ($1, $2, 1, $3::jsonb)
         ON CONFLICT (receipt_id, product_id) DO UPDATE
         SET scanned_quantity = purchase_receipt_items.scanned_quantity + 1,
             scan_meta = EXCLUDED.scan_meta,
             updated_at = CURRENT_TIMESTAMP`,
        [receiptId, productIdNum, scanMetaJson]
      );

      const receiptWarehouseId = await resolveReceiptWarehouseIdForTx(client, whId, pid);
      const byProduct = new Map([[productIdNum, 1]]);
      const { deltas } = await applyPurchaseReceiptStockByProductInTx(client, {
        purchaseReceiptId: receiptId,
        purchaseId,
        profileId: pid,
        receiptWarehouseId,
        byProduct,
        reasonSuffix: ' (экспресс FBO)',
      });

      const purchaseStatus = await recalcPurchaseStatusAfterReceiptChangeInTx(client, purchaseId);

      await client.query(
        `UPDATE purchase_receipts
         SET status = 'completed',
             completed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP,
             extras_resolved = true,
             note = COALESCE(NULLIF(TRIM(note), ''), $2)
         WHERE id = $1`,
        [receiptId, EXPRESS_FBO_RECEIPT_NOTE]
      );

      // Сразу складской документ ПТ-… со всеми строками этой экспресс-приёмки.
      const warehouseReceiptId = await ensureWarehouseReceiptForPurchaseReceiptInTx(client, {
        purchaseId,
        purchaseReceiptId: receiptId,
      });
      if (warehouseReceiptId) {
        await backfillWarehouseReceiptLinesFromPurchaseReceiptInTx(client, {
          purchaseId,
          purchaseReceiptId: receiptId,
          warehouseReceiptId,
        });
      }

      return {
        ok: true,
        purchaseId,
        receiptId,
        warehouseId: receiptWarehouseId,
        warehouseReceiptId: warehouseReceiptId || null,
        purchaseStatus,
        applied: deltas,
      };
    });

    if (!result) return null;

    try {
      const { default: fboSupplyReserveService } = await import('./fboSupplyReserve.service.js');
      // Сразу (без debounce): иначе экспресс успевает вызвать сборку со старым stockCover
      // и первый скан падает с «можно собрать только N шт», а второй уже проходит.
      await fboSupplyReserveService.onSupplyStockEvent(productIdNum, result.warehouseId ?? whId, {
        profileId: pid,
        immediate: true,
      });
    } catch (err) {
      logger.warn('[Purchases] FBO reserve after express receive', {
        message: err?.message || String(err),
      });
    }

    return result;
  }
}

export default new PurchasesService();


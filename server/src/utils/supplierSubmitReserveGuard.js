/**
 * Не отправлять поставщику позиции, уже закрытые резервом со склада (on_hand).
 * Защита от гонки: дефицит посчитали раньше, а резерв успел встать до Basket_Add.
 */

import { query } from '../config/database.js';
import { queryOrderProductReserveMetaMap } from '../services/orders.service.js';
import { orderMarketplaceToDb } from './orderPurchaseLookup.js';
import {
  parseSourceOrdersEntries,
  sourceEntryUnitQty,
  isSourceEntrySupplierSubmitted,
} from './orderSupplierSubmitScope.js';

function normalizeProductId(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * order_db_id по (profile, marketplace, orderId) — с учётом order_group_id.
 */
async function resolveOrderDbId(profileId, marketplace, orderId) {
  const pid = Number(profileId);
  const oid = String(orderId ?? '').trim();
  const mp = orderMarketplaceToDb(marketplace);
  if (!Number.isFinite(pid) || pid < 1 || !oid || !mp) return null;

  const head = await query(
    `SELECT id, order_group_id
     FROM orders
     WHERE profile_id = $1 AND marketplace = $2 AND order_id = $3
     LIMIT 1`,
    [pid, mp, oid]
  );
  const row = head.rows?.[0];
  if (row?.id) return Number(row.id);

  const byGroup = await query(
    `SELECT id
     FROM orders
     WHERE profile_id = $1
       AND marketplace = $2
       AND order_group_id IS NOT NULL
       AND LOWER(TRIM(order_group_id)) = LOWER(TRIM($3))
     ORDER BY id ASC
     LIMIT 1`,
    [pid, mp, oid]
  );
  const gid = Number(byGroup.rows?.[0]?.id);
  return Number.isFinite(gid) && gid > 0 ? gid : null;
}

/**
 * source_orders.quantity — уже посчитанный дефицит (потребность минус резерв со склада).
 * Повторно вычитать тот же резерв нельзя: заказ 10 при 1 шт на складе должен дать 9, не 8.
 * Если резерв успел вырасти после расчёта, оставляем только ещё не закрытый остаток потребности.
 */
export function pendingQtyCoveredByOnHandReserve({
  plannedQty = 0,
  needQty = null,
  reservedOnHand = 0,
} = {}) {
  const planned = Math.max(0, Math.floor(Number(plannedQty) || 0));
  if (planned <= 0) return 0;
  const need = Math.floor(Number(needQty));
  if (!Number.isFinite(need) || need <= 0) return planned;
  const reserved = Math.max(0, Math.floor(Number(reservedOnHand) || 0));
  const stillNeeded = Math.max(0, need - reserved);
  return Math.min(planned, stillNeeded);
}

/**
 * Потребность заказа по товару закупки: сам товар или комплектующая комплекта.
 */
async function orderProductNeedQty(orderDbId, productId) {
  const oid = Number(orderDbId);
  const prod = normalizeProductId(productId);
  if (!Number.isFinite(oid) || oid < 1 || !prod) return null;

  const r = await query(
    `SELECT COALESCE(quantity, 1)::int AS order_qty, product_id
     FROM orders
     WHERE id = $1`,
    [oid]
  );
  const row = r.rows?.[0];
  if (!row) return null;

  const orderQty = Math.max(1, parseInt(row.order_qty, 10) || 1);
  const orderProductId = Number(row.product_id);
  if (orderProductId === prod) return orderQty;
  if (!Number.isFinite(orderProductId) || orderProductId < 1) return null;

  const kit = await query(
    `SELECT COALESCE(quantity, 1)::int AS per_kit
     FROM kit_components
     WHERE kit_product_id = $1 AND component_product_id = $2
     LIMIT 1`,
    [orderProductId, prod]
  );
  if (!kit.rows?.[0]) return null;
  const perKit = Math.max(1, parseInt(kit.rows[0].per_kit, 10) || 1);
  return orderQty * perKit;
}

/**
 * Сколько ещё нужно отправить поставщику по source_orders с учётом on_hand-резерва.
 * Резерв «с входящего» дефицит не закрывает (как в autoProcurement).
 */
export async function pendingQtyAfterOnHandReserve({
  profileId,
  productId,
  sourceOrders,
  fallbackQty = null,
} = {}) {
  const prod = normalizeProductId(productId);
  if (!prod) return Math.max(0, Math.floor(Number(fallbackQty) || 0));

  const entries = parseSourceOrdersEntries(sourceOrders).filter(
    (e) => !isSourceEntrySupplierSubmitted(e)
  );
  if (!entries.length) {
    return Math.max(0, Math.floor(Number(fallbackQty) || 0));
  }

  let pending = 0;
  for (const ent of entries) {
    const planned = sourceEntryUnitQty(ent);
    const orderDbId = await resolveOrderDbId(profileId, ent.marketplace, ent.orderId);
    if (!orderDbId) {
      pending += planned;
      continue;
    }
    const needQty = await orderProductNeedQty(orderDbId, prod);
    const metaMap = await queryOrderProductReserveMetaMap(prod, [orderDbId]);
    const meta = metaMap.get(orderDbId) || { fromOnHand: 0 };
    const reservedOnHand = Math.max(0, Math.floor(Number(meta.fromOnHand) || 0));
    pending += pendingQtyCoveredByOnHandReserve({
      plannedQty: planned,
      needQty,
      reservedOnHand,
    });
  }
  return pending;
}

/**
 * Уменьшить quantity в source_orders до остатка, который ещё не закрыт резервом со склада.
 * Иначе перед Basket_Add количество снова берётся из source_orders и урезка пропадает.
 */
async function trimSourceOrdersToOnHandReserve(sourceOrders, { profileId, productId } = {}) {
  const entries = parseSourceOrdersEntries(sourceOrders);
  const next = [];
  for (const ent of entries) {
    if (isSourceEntrySupplierSubmitted(ent)) {
      next.push(ent);
      continue;
    }
    const left = await pendingQtyAfterOnHandReserve({
      profileId,
      productId,
      sourceOrders: [ent],
      fallbackQty: sourceEntryUnitQty(ent),
    });
    if (left > 0) next.push({ ...ent, quantity: left });
  }
  return next;
}

/**
 * Подрезать lines перед Basket_Add: убрать/уменьшить то, что уже закрыто on_hand-резервом.
 * @returns {{ lines: object[], skipped: object[] }}
 */
export async function filterLinesNotCoveredByOnHandReserve(
  lines,
  { profileId, force = false } = {}
) {
  const list = Array.isArray(lines) ? lines : [];
  if (force || !list.length) return { lines: list, skipped: [] };

  const out = [];
  const skipped = [];

  for (const line of list) {
    const productId = normalizeProductId(line?.product_id ?? line?.productId);
    const sourceOrders = line?.source_orders ?? line?.sourceOrders;
    const entries = parseSourceOrdersEntries(sourceOrders);
    if (!productId || !entries.length) {
      out.push(line);
      continue;
    }

    const expected = Math.max(
      1,
      parseInt(line?.expected_quantity ?? line?.quantity, 10) || 1
    );
    const pending = await pendingQtyAfterOnHandReserve({
      profileId,
      productId,
      sourceOrders,
      fallbackQty: expected,
    });

    if (pending <= 0) {
      skipped.push({
        productId,
        reason: 'covered_by_on_hand_reserve',
        orderIds: entries.map((e) => e.orderId).filter(Boolean),
      });
      continue;
    }

    if (pending < expected) {
      const trimmedSources = await trimSourceOrdersToOnHandReserve(sourceOrders, {
        profileId,
        productId,
      });
      out.push({
        ...line,
        expected_quantity: pending,
        quantity: pending,
        source_orders: trimmedSources,
        sourceOrders: trimmedSources,
      });
    } else {
      out.push(line);
    }
  }

  return { lines: out, skipped };
}

/**
 * Пересчитать qty позиций автозакупки перед procureFromOrders.
 */
export async function filterProcurementItemsNotCoveredByOnHandReserve(
  items,
  { profileId } = {}
) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { items: [], skipped: [] };

  const out = [];
  const skipped = [];

  for (const it of list) {
    const productId = normalizeProductId(it?.productId ?? it?.product_id);
    const qty = Math.max(1, Math.floor(Number(it?.quantity) || 1));
    const sourceOrders = it?.sourceOrders ?? it?.source_orders ?? [];
    if (!productId) continue;

    const pending = await pendingQtyAfterOnHandReserve({
      profileId,
      productId,
      sourceOrders,
      fallbackQty: qty,
    });

    if (pending <= 0) {
      skipped.push({
        productId,
        reason: 'covered_by_on_hand_reserve',
        quantity: qty,
        sourceOrders,
      });
      continue;
    }

    const trimmedSources = [];
    if (Array.isArray(sourceOrders) && sourceOrders.length) {
      for (const so of sourceOrders) {
        const soQty = Math.max(1, Math.floor(Number(so?.quantity) || 1));
        const left = await pendingQtyAfterOnHandReserve({
          profileId,
          productId,
          sourceOrders: [so],
          fallbackQty: soQty,
        });
        if (left > 0) {
          trimmedSources.push({ ...so, quantity: left });
        }
      }
    }

    out.push({
      ...it,
      productId,
      quantity: pending,
      sourceOrders: trimmedSources.length ? trimmedSources : sourceOrders,
    });
  }

  return { items: out, skipped };
}

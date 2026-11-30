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
import { computeProcurementDeficit } from './orderProcurementCoverage.js';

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
    const need = sourceEntryUnitQty(ent);
    const orderDbId = await resolveOrderDbId(profileId, ent.marketplace, ent.orderId);
    if (!orderDbId) {
      pending += need;
      continue;
    }
    const metaMap = await queryOrderProductReserveMetaMap(prod, [orderDbId]);
    const meta = metaMap.get(orderDbId) || { fromOnHand: 0 };
    const reservedOnHand = Math.max(0, Math.floor(Number(meta.fromOnHand) || 0));
    const coverage = computeProcurementDeficit({
      quantityNeeded: need,
      quantityReserved: reservedOnHand,
      quantityPurchased: 0,
    });
    pending += coverage.deficit;
  }
  return pending;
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
      out.push({
        ...line,
        expected_quantity: pending,
        quantity: pending,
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

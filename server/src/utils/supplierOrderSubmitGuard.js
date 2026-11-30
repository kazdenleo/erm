/**
 * Долговременный антидубль отправки заказа МП поставщику.
 * Claim ДО Basket_Add; submitted_at после успеха. Не зависит от жизни purchase_items.
 */

import { query, transaction } from '../config/database.js';
import { orderMarketplaceToDb } from './orderPurchaseLookup.js';
import {
  parseSourceOrdersEntries,
  isSourceEntrySupplierSubmitted,
} from './orderSupplierSubmitScope.js';

/** Старый claim без submitted_at можно перехватить (упавший процесс). */
export const CLAIM_STALE_MS = 15 * 60 * 1000;

function normalizeProfileId(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeProductId(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeOrderId(v) {
  return String(v ?? '').trim();
}

function submissionKey(marketplace, orderId, productId) {
  return `${orderMarketplaceToDb(marketplace)}|${normalizeOrderId(orderId).toLowerCase()}|${Number(productId)}`;
}

/**
 * Ключи (marketplace, orderId, productId) из строк закупки, которые ещё не отмечены в source_orders.
 */
export function pendingSubmissionKeysFromLines(lines, { force = false } = {}) {
  const keys = new Map();
  for (const line of lines || []) {
    const productId = normalizeProductId(line?.product_id ?? line?.productId);
    if (!productId) continue;
    const entries = parseSourceOrdersEntries(line?.source_orders ?? line?.sourceOrders);
    if (!entries.length) continue;
    for (const ent of entries) {
      if (!force && isSourceEntrySupplierSubmitted(ent)) continue;
      const orderId = normalizeOrderId(ent.orderId);
      if (!orderId) continue;
      const marketplace = orderMarketplaceToDb(ent.marketplace);
      const key = submissionKey(marketplace, orderId, productId);
      if (!keys.has(key)) {
        keys.set(key, { marketplace, orderId, productId });
      }
    }
  }
  return [...keys.values()];
}

/**
 * Атомарно занять слоты отправки. Уже отправленные / свеже занятые — пропускаем.
 * @returns {{ claimed: object[], blocked: object[] }}
 */
export async function claimSupplierOrderSubmissions({
  profileId,
  purchaseId = null,
  keys,
  force = false,
  now = new Date(),
}) {
  const pid = normalizeProfileId(profileId);
  const list = Array.isArray(keys) ? keys : [];
  if (!pid || !list.length) return { claimed: [], blocked: [] };

  const staleBefore = new Date(now.getTime() - CLAIM_STALE_MS);
  const claimed = [];
  const blocked = [];

  await transaction(async (client) => {
    for (const raw of list) {
      const productId = normalizeProductId(raw.productId);
      const orderId = normalizeOrderId(raw.orderId);
      const marketplace = orderMarketplaceToDb(raw.marketplace);
      if (!productId || !orderId || !marketplace) continue;

      if (force) {
        await client.query(
          `INSERT INTO supplier_order_submissions
             (profile_id, marketplace, order_id, product_id, purchase_id, claimed_at, submitted_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, NULL, $6)
           ON CONFLICT (profile_id, marketplace, order_id, product_id) DO UPDATE SET
             purchase_id = EXCLUDED.purchase_id,
             claimed_at = EXCLUDED.claimed_at,
             submitted_at = NULL,
             basket_item_id = NULL,
             updated_at = EXCLUDED.updated_at`,
          [pid, marketplace, orderId, productId, purchaseId, now]
        );
        claimed.push({ marketplace, orderId, productId });
        continue;
      }

      const ins = await client.query(
        `INSERT INTO supplier_order_submissions
           (profile_id, marketplace, order_id, product_id, purchase_id, claimed_at, submitted_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, $6)
         ON CONFLICT (profile_id, marketplace, order_id, product_id) DO NOTHING
         RETURNING id`,
        [pid, marketplace, orderId, productId, purchaseId, now]
      );
      if (ins.rows?.length) {
        claimed.push({ marketplace, orderId, productId });
        continue;
      }

      // Перехват протухшего claim без успешной отправки.
      const steal = await client.query(
        `UPDATE supplier_order_submissions SET
           purchase_id = $5,
           claimed_at = $6,
           submitted_at = NULL,
           basket_item_id = NULL,
           updated_at = $6
         WHERE profile_id = $1
           AND marketplace = $2
           AND order_id = $3
           AND product_id = $4
           AND submitted_at IS NULL
           AND claimed_at < $7
         RETURNING id`,
        [pid, marketplace, orderId, productId, purchaseId, now, staleBefore]
      );
      if (steal.rows?.length) {
        claimed.push({ marketplace, orderId, productId });
      } else {
        blocked.push({ marketplace, orderId, productId, reason: 'already_claimed_or_submitted' });
      }
    }
  });

  return { claimed, blocked };
}

/** После успеха API — зафиксировать отправку. */
export async function finalizeSupplierOrderSubmissions({
  profileId,
  keys,
  basketByProduct = new Map(),
  now = new Date(),
}) {
  const pid = normalizeProfileId(profileId);
  if (!pid) return;
  for (const raw of keys || []) {
    const productId = normalizeProductId(raw.productId);
    const orderId = normalizeOrderId(raw.orderId);
    const marketplace = orderMarketplaceToDb(raw.marketplace);
    if (!productId || !orderId || !marketplace) continue;
    const basket =
      basketByProduct.get(productId) ??
      basketByProduct.get(String(productId)) ??
      null;
    await query(
      `UPDATE supplier_order_submissions SET
         submitted_at = COALESCE(submitted_at, $5),
         basket_item_id = COALESCE($6, basket_item_id),
         updated_at = $5
       WHERE profile_id = $1
         AND marketplace = $2
         AND order_id = $3
         AND product_id = $4`,
      [pid, marketplace, orderId, productId, now, basket != null ? String(basket) : null]
    );
  }
}

/** Откат claim при ошибке API (не ambiguous). */
export async function releaseSupplierOrderSubmissionClaims({ profileId, keys }) {
  const pid = normalizeProfileId(profileId);
  if (!pid) return;
  for (const raw of keys || []) {
    const productId = normalizeProductId(raw.productId);
    const orderId = normalizeOrderId(raw.orderId);
    const marketplace = orderMarketplaceToDb(raw.marketplace);
    if (!productId || !orderId || !marketplace) continue;
    await query(
      `DELETE FROM supplier_order_submissions
       WHERE profile_id = $1
         AND marketplace = $2
         AND order_id = $3
         AND product_id = $4
         AND submitted_at IS NULL`,
      [pid, marketplace, orderId, productId]
    );
  }
}

/** Есть ли уже claim/отправка по заказу+товару (для покрытия дефицита автозакупки). */
export async function hasSupplierOrderSubmission(profileId, marketplace, orderId, productId) {
  const pid = normalizeProfileId(profileId);
  const prod = normalizeProductId(productId);
  const oid = normalizeOrderId(orderId);
  const mp = orderMarketplaceToDb(marketplace);
  if (!pid || !prod || !oid || !mp) return false;
  const r = await query(
    `SELECT 1
     FROM supplier_order_submissions
     WHERE profile_id = $1
       AND marketplace = $2
       AND order_id = $3
       AND product_id = $4
       AND (
         submitted_at IS NOT NULL
         OR claimed_at > NOW() - ($5::bigint * INTERVAL '1 millisecond')
       )
     LIMIT 1`,
    [pid, mp, oid, prod, CLAIM_STALE_MS]
  );
  return (r.rows?.length ?? 0) > 0;
}

/**
 * Есть ли durable claim/отправка по orderDbId + product (через orders.order_id).
 */
export async function hasSupplierOrderSubmissionForOrderDb(
  profileId,
  orderDbId,
  productId
) {
  const pid = normalizeProfileId(profileId);
  const oid = Number(orderDbId);
  const prod = normalizeProductId(productId);
  if (!pid || !Number.isFinite(oid) || oid < 1 || !prod) return false;
  const r = await query(
    `SELECT 1
     FROM supplier_order_submissions s
     INNER JOIN orders o ON o.profile_id = s.profile_id
       AND o.marketplace = s.marketplace
       AND (
         LOWER(TRIM(o.order_id)) = LOWER(TRIM(s.order_id))
         OR (
           o.order_group_id IS NOT NULL
           AND LOWER(TRIM(o.order_group_id)) = LOWER(TRIM(s.order_id))
         )
       )
     WHERE s.profile_id = $1
       AND o.id = $2
       AND s.product_id = $3
       AND (
         s.submitted_at IS NOT NULL
         OR s.claimed_at > NOW() - ($4::bigint * INTERVAL '1 millisecond')
       )
     LIMIT 1`,
    [pid, oid, prod, CLAIM_STALE_MS]
  );
  return (r.rows?.length ?? 0) > 0;
}

/**
 * Оставить в lines только позиции с claimed ключами; подрезать source_orders и qty.
 */
export function filterLinesToClaimedKeys(lines, claimedKeys) {
  const set = new Set(
    (claimedKeys || []).map((k) => submissionKey(k.marketplace, k.orderId, k.productId))
  );
  if (!set.size) return [];
  const out = [];
  for (const line of lines || []) {
    const productId = normalizeProductId(line?.product_id ?? line?.productId);
    if (!productId) continue;
    const entries = parseSourceOrdersEntries(line?.source_orders ?? line?.sourceOrders);
    if (!entries.length) {
      // Legacy без source_orders — оставляем (durable claim на них не ставится).
      out.push(line);
      continue;
    }
    const claimedEntries = entries.filter((e) =>
      set.has(submissionKey(e.marketplace, e.orderId, productId))
    );
    if (!claimedEntries.length) continue;
    const qty = claimedEntries.reduce((s, e) => {
      const q = e.quantity != null ? Math.max(1, Math.floor(Number(e.quantity)) || 1) : 1;
      return s + q;
    }, 0);
    out.push({
      ...line,
      source_orders: claimedEntries,
      expected_quantity: Math.max(1, qty),
    });
  }
  return out;
}

/** Map productId → basketItemId из результата адаптера. */
export function basketByProductFromAdapterLines(adapterLines) {
  const map = new Map();
  for (const sl of adapterLines || []) {
    const productId = normalizeProductId(sl?.productId ?? sl?.product_id);
    const basket = sl?.basketItemId ?? sl?.basket_item_id ?? null;
    if (!productId || basket == null || String(basket).trim() === '') continue;
    map.set(productId, String(basket));
  }
  return map;
}

/** Ключи claimed, относящиеся к принятым productId. */
export function keysForAcceptedProducts(keys, acceptedProductIds) {
  const set = new Set(
    [...(acceptedProductIds || [])].map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0)
  );
  if (!set.size) return [...(keys || [])];
  return (keys || []).filter((k) => set.has(normalizeProductId(k.productId)));
}

export { submissionKey };

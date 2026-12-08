/**
 * Кандидаты на перевод с FBS на склад маркетплейса.
 * Продажа FBS за окно дней, порог числа заказов, без открытой поставки FBO.
 */

import { query } from '../config/database.js';
import { wbClusterFromPvzName } from '../utils/wbBuyerCluster.js';

const SQL_SALE = `(
  (LOWER(TRIM(l.marketplace)) IN ('wb', 'wildberries') AND l.operation_type = 'Продажа')
  OR (LOWER(TRIM(l.marketplace)) = 'ozon' AND l.operation_type = 'OperationAgentDeliveredToCustomer')
  OR (LOWER(TRIM(l.marketplace)) IN ('ym', 'yandex', 'yandexmarket') AND (
    l.operation_type ILIKE '%Плат%покупателя%'
    OR l.operation_type ILIKE '%платеж покупателя%'
  ))
)`;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeMarketplace(value) {
  const s = String(value || '').trim().toLowerCase();
  if (s === 'ozon' || s === 'wb' || s === 'ym') return s;
  return null;
}

function pickDominantCluster(clusterStats) {
  const ranked = [...clusterStats.entries()]
    .map(([cluster, stat]) => ({
      cluster,
      orders: stat.orders.size,
      qty: stat.qty,
    }))
    .sort((a, b) => b.orders - a.orders || b.qty - a.qty || a.cluster.localeCompare(b.cluster, 'ru'));
  if (!ranked.length) {
    return { cluster: null, clusterOrders: 0, clusterHint: null };
  }
  const hint = ranked
    .slice(0, 3)
    .map((item) => `${item.cluster}: ${item.orders}`)
    .join(' · ');
  return {
    cluster: ranked[0].cluster,
    clusterOrders: ranked[0].orders,
    clusterHint: hint,
  };
}

/** Главный кластер WB по адресу ПВЗ в тех же продажах, что попали в список. */
async function loadWbClusters(profileId, windowDays, productIds) {
  const ids = [...new Set(productIds.map((id) => Number(id)).filter((id) => Number.isFinite(id)))];
  const byProduct = new Map();
  if (!ids.length) return byProduct;

  const res = await query(
    `SELECT
       l.product_id,
       COALESCE(
         NULLIF(TRIM(l.posting_number), ''),
         NULLIF(TRIM(l.order_id), ''),
         l.id::text
       ) AS order_key,
       GREATEST(COALESCE(l.quantity, 0), 0)::int AS qty,
       NULLIF(TRIM(COALESCE(
         l.raw_json->>'ppvz_office_name',
         l.raw_json->>'ppvzOfficeName',
         ''
       )), '') AS pvz
     FROM marketplace_fbs_report_lines l
     WHERE l.profile_id = $1
       AND l.product_id = ANY($3::int[])
       AND LOWER(TRIM(l.marketplace)) IN ('wb', 'wildberries')
       AND l.operation_type = 'Продажа'
       AND l.operation_date >= (CURRENT_DATE - ($2::int - 1))`,
    [profileId, windowDays, ids]
  );

  for (const row of res.rows || []) {
    const cluster = wbClusterFromPvzName(row.pvz);
    if (!cluster) continue;
    const productId = Number(row.product_id);
    let stats = byProduct.get(productId);
    if (!stats) {
      stats = new Map();
      byProduct.set(productId, stats);
    }
    let stat = stats.get(cluster);
    if (!stat) {
      stat = { orders: new Set(), qty: 0 };
      stats.set(cluster, stat);
    }
    if (row.order_key) stat.orders.add(String(row.order_key));
    stat.qty += Number(row.qty) || 0;
  }

  const picked = new Map();
  for (const [productId, stats] of byProduct) {
    picked.set(productId, pickDominantCluster(stats));
  }
  return picked;
}

export function isAvtolyubitelAccountName(name) {
  return String(name || '').trim().toLowerCase() === 'автолюбитель';
}

/** Функция включена только у аккаунта «Автолюбитель» и только при флаге суперадмина. */
export async function isProfileFbsToFboEnabled(profileId) {
  const id = Number(profileId);
  if (!Number.isFinite(id)) return false;
  const r = await query(
    `SELECT name, COALESCE(fbs_to_fbo_enabled, false) AS fbs_to_fbo_enabled
     FROM profiles WHERE id = $1`,
    [id]
  );
  const row = r.rows[0];
  if (!row) return false;
  return isAvtolyubitelAccountName(row.name) && row.fbs_to_fbo_enabled === true;
}

export async function listFbsToFboCandidates({
  profileId,
  days = 30,
  minOrders = 2,
  marketplace = null,
} = {}) {
  const pid = Number(profileId);
  if (!Number.isFinite(pid) || pid <= 0) {
    return { days: 30, minOrders: 2, marketplace: null, rows: [], suggestCount: 0 };
  }

  const windowDays = clampInt(days, 7, 90, 30);
  const minOrdersN = clampInt(minOrders, 2, 20, 2);
  const mp = normalizeMarketplace(marketplace);

  const params = [pid, windowDays, minOrdersN];
  let mpClause = '';
  if (mp) {
    params.push(mp);
    mpClause = `AND sales.marketplace = $${params.length}`;
  }

  const res = await query(
    `WITH sales AS (
       SELECT
         l.product_id,
         CASE
           WHEN LOWER(TRIM(l.marketplace)) IN ('wb', 'wildberries') THEN 'wb'
           WHEN LOWER(TRIM(l.marketplace)) IN ('ym', 'yandex', 'yandexmarket') THEN 'ym'
           ELSE 'ozon'
         END AS marketplace,
         COUNT(DISTINCT COALESCE(
           NULLIF(TRIM(l.posting_number), ''),
           NULLIF(TRIM(l.order_id), ''),
           l.id::text
         ))::int AS orders_count,
         COALESCE(SUM(GREATEST(l.quantity, 0)), 0)::int AS qty,
         MAX(l.operation_date) AS last_sale_date
       FROM marketplace_fbs_report_lines l
       WHERE l.profile_id = $1
         AND l.product_id IS NOT NULL
         AND l.operation_date >= (CURRENT_DATE - ($2::int - 1))
         AND ${SQL_SALE}
       GROUP BY l.product_id, 2
       HAVING COUNT(DISTINCT COALESCE(
         NULLIF(TRIM(l.posting_number), ''),
         NULLIF(TRIM(l.order_id), ''),
         l.id::text
       )) >= $3
     )
     SELECT
       sales.product_id,
       sales.marketplace,
       sales.orders_count,
       sales.qty,
       sales.last_sale_date,
       p.sku,
       p.name,
       p.cost,
       pr.min_price_fbs,
       pr.min_price_fbo,
       pr.active_price_scheme,
       sup.name AS supplier_name,
       open_supply.id AS open_supply_id,
       open_supply.status AS open_supply_status,
       open_supply.external_shipment_number AS open_supply_number
     FROM sales
     JOIN products p ON p.id = sales.product_id
     LEFT JOIN product_marketplace_prices pr
       ON pr.product_id = sales.product_id
      AND lower(trim(pr.marketplace)) = sales.marketplace
     LEFT JOIN suppliers sup ON sup.id = p.supplier_id
     LEFT JOIN LATERAL (
       SELECT fs.id, fs.status, fs.external_shipment_number
       FROM fbo_supply_items i
       JOIN fbo_supplies fs ON fs.id = i.fbo_supply_id
       WHERE i.product_id = sales.product_id
         AND fs.profile_id = $1
         AND fs.marketplace = sales.marketplace
         AND fs.status NOT IN ('closed', 'return')
       ORDER BY fs.created_at DESC
       LIMIT 1
     ) open_supply ON TRUE
     WHERE 1 = 1
       ${mpClause}
     ORDER BY sales.orders_count DESC, sales.qty DESC, p.sku ASC
     LIMIT 500`,
    params
  );

  const rows = (res.rows || []).map((row) => {
    const inSupply = row.open_supply_id != null;
    return {
      productId: Number(row.product_id),
      marketplace: row.marketplace,
      sku: row.sku || '',
      name: row.name || '',
      supplierName: row.supplier_name || '',
      ordersCount: Number(row.orders_count) || 0,
      qty: Number(row.qty) || 0,
      suggestedQty: Math.max(Number(row.qty) || 0, 1),
      lastSaleDate: row.last_sale_date,
      cost: row.cost != null ? Number(row.cost) : null,
      minPriceFbs: row.min_price_fbs != null ? Number(row.min_price_fbs) : null,
      minPriceFbo: row.min_price_fbo != null ? Number(row.min_price_fbo) : null,
      priceScheme:
        row.active_price_scheme === 'fbs' || row.active_price_scheme === 'fbo'
          ? row.active_price_scheme
          : null,
      inOpenSupply: inSupply,
      openSupplyId: inSupply ? Number(row.open_supply_id) : null,
      openSupplyStatus: inSupply ? row.open_supply_status : null,
      openSupplyNumber: inSupply ? row.open_supply_number : null,
      recommendation: inSupply ? 'already_in_supply' : 'send_to_fbo',
    };
  });

  const wbIds = rows.filter((row) => row.marketplace === 'wb').map((row) => row.productId);
  const clusters = await loadWbClusters(pid, windowDays, wbIds);
  for (const row of rows) {
    if (row.marketplace !== 'wb') {
      row.cluster = null;
      row.clusterOrders = 0;
      row.clusterHint = 'В отчёте FBS этой площадки нет региона покупателя';
      continue;
    }
    const picked = clusters.get(row.productId);
    row.cluster = picked?.cluster || null;
    row.clusterOrders = picked?.clusterOrders || 0;
    row.clusterHint = picked?.clusterHint || 'В отчёте WB нет адреса пункта выдачи за это окно';
  }

  return {
    days: windowDays,
    minOrders: minOrdersN,
    marketplace: mp,
    rows,
    suggestCount: rows.filter((r) => r.recommendation === 'send_to_fbo').length,
  };
}

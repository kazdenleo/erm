/**
 * Прогноз закупки: расход за период → срок запаса и потребность на период закупки.
 * Расход = заказы FBS и частные + товары в поставках FBO (комплекты разложены на комплектующие).
 */

import { query } from '../config/database.js';
import repositoryFactory from '../config/repository-factory.js';
import { NET_RESERVED_SUM_EXPR_SQL } from '../constants/netReservedStockSql.js';
import { batchWarehouseScopedIncomingMap } from './kitStock.service.js';
import {
  batchOrderAttributedReservedMap,
  mergeJournalAndOrderAttributedReserved,
} from './orderAttributedReserve.service.js';
import { loadOwnStockOosDays } from '../utils/stockAvailability.js';
import { addDaysYmd } from '../utils/analyticsCommon.js';
import { sqlOrderOfferMapCte, sqlOrderOfferJoin, sqlOrderProductId } from '../utils/orderProductSql.js';
import { orderMultipleFromKits, toOrderRounded } from '../utils/stockRunwayMath.js';

const CANCELLED_STATUSES = ['cancelled', 'canceled', 'заказ удалён'];
const CRITICAL_DAYS = 3;
const DAY_MS = 86400000;

function parseDateYmd(raw) {
  const s = String(raw || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function defaultSalesRange(days = 7) {
  const n = Math.max(1, Math.floor(Number(days) || 7));
  const to = new Date();
  const from = new Date(to);
  from.setDate(from.getDate() - (n - 1));
  const fmt = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  return { salesDateFrom: fmt(from), salesDateTo: fmt(to) };
}

function daysInclusive(fromYmd, toYmd) {
  const [y1, m1, d1] = fromYmd.split('-').map((x) => parseInt(x, 10));
  const [y2, m2, d2] = toYmd.split('-').map((x) => parseInt(x, 10));
  const start = Date.UTC(y1, m1 - 1, d1);
  const end = Date.UTC(y2, m2 - 1, d2);
  return Math.max(1, Math.floor((end - start) / 86400000) + 1);
}

function mskYmd(date) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(date);
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function addPerWarehouse(map, warehouseIds, loader) {
  for (const wid of warehouseIds) {
    const part = await loader(wid);
    for (const [pid, qty] of part) map.set(pid, (map.get(pid) || 0) + (Number(qty) || 0));
  }
}

async function batchKitComponentQtys(productIds) {
  const map = new Map();
  const ids = [...new Set((productIds || []).filter((n) => Number.isFinite(n) && n > 0))];
  if (!ids.length) return map;
  const r = await query(
    `SELECT component_product_id, array_agg(DISTINCT GREATEST(COALESCE(quantity, 1), 1)::int) AS qtys
       FROM kit_components
      WHERE component_product_id = ANY($1::bigint[])
      GROUP BY 1`,
    [ids]
  );
  for (const row of r.rows || []) {
    map.set(Number(row.component_product_id), (row.qtys || []).map((q) => Number(q) || 1));
  }
  return map;
}

/**
 * Сколько штук комплектующей уже лежит на складе внутри собранных комплектов.
 * Пример: 3 комплекта по 2 наконечника → 6 шт. «в комплектах».
 * @returns {Promise<Map<number, number>>} componentId → qty
 */
export async function batchComponentQtyInKitsOnWarehouse(componentIds, warehouseId) {
  const ids = [...new Set((componentIds || []).filter((n) => Number.isFinite(n) && n > 0))];
  const map = new Map();
  if (!ids.length || !Number.isFinite(warehouseId) || warehouseId < 1) return map;

  const r = await query(
    `
    SELECT
      kc.component_product_id AS component_id,
      COALESCE(
        SUM(
          GREATEST(COALESCE(pws.quantity, 0), 0)::bigint
          * GREATEST(COALESCE(kc.quantity, 1), 1)::bigint
        ),
        0
      )::int AS qty_in_kits
    FROM kit_components kc
    INNER JOIN product_warehouse_stock pws
      ON pws.product_id = kc.kit_product_id
     AND pws.warehouse_id = $2
    WHERE kc.component_product_id = ANY($1::bigint[])
      AND COALESCE(pws.quantity, 0) > 0
    GROUP BY kc.component_product_id
    `,
    [ids, warehouseId]
  );

  for (const row of r.rows || []) {
    const cid = Number(row.component_id);
    const qty = Math.max(0, Number(row.qty_in_kits) || 0);
    if (Number.isFinite(cid) && cid > 0) map.set(cid, qty);
  }
  return map;
}

/**
 * Нетто-резерв по складу (журнал + атрибуция заказов), как в остатках.
 * @returns {Promise<Map<number, number>>}
 */
export async function batchWarehouseReservedMap(productIds, warehouseId) {
  const ids = [...new Set((productIds || []).map((id) => Number(id)).filter((id) => id > 0))];
  const wh = Number(warehouseId);
  const map = new Map();
  if (!ids.length || !Number.isFinite(wh) || wh < 1) return map;

  const journalR = await query(
    `SELECT product_id, ${NET_RESERVED_SUM_EXPR_SQL}::int AS rv
     FROM stock_movements
     WHERE product_id = ANY($1::bigint[])
       AND type IN ('reserve', 'unreserve')
       AND warehouse_id = $2
     GROUP BY product_id`,
    [ids, wh]
  );
  const journalMap = new Map(
    (journalR.rows || []).map((row) => [Number(row.product_id), Number(row.rv) || 0])
  );
  const orderMap = await batchOrderAttributedReservedMap(ids, { warehouseId: wh });

  for (const id of ids) {
    map.set(
      id,
      mergeJournalAndOrderAttributedReserved(journalMap.get(id) ?? 0, orderMap.get(id) ?? 0)
    );
  }
  return map;
}

/** Расход по дням (МСК): заказы и поставки FBO, комплекты разложены на комплектующие. */
async function batchSalesByProductDay(profileId, productIds, fromYmd, toYmd, scope = {}) {
  const ids = [...new Set((productIds || []).filter((n) => Number.isFinite(n) && n > 0))];
  const map = new Map();
  if (!ids.length) return map;
  const countOrders = scope.countOrders !== false;
  const countSupplies = scope.countSupplies !== false;
  const singleFboWh = scope.singleFboWh ?? null;
  const r = await query(
    `
    WITH ${sqlOrderOfferMapCte()},
    raw AS (
      SELECT ${sqlOrderProductId('o')} AS product_id,
             to_char(o.created_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS d,
             SUM(GREATEST(COALESCE(o.quantity, 1), 1))::numeric AS q
        FROM orders o
        ${sqlOrderOfferJoin('o')}
       WHERE $5::boolean
         AND o.profile_id = $1
         AND ${sqlOrderProductId('o')} IS NOT NULL
         AND LOWER(TRIM(COALESCE(o.status, ''))) <> ALL($7::text[])
         AND o.created_at >= ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow'
         AND o.created_at < ($3::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
       GROUP BY 1, 2
      UNION ALL
      SELECT i.product_id,
             to_char(s.created_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS d,
             SUM(i.quantity)::numeric AS q
        FROM fbo_supply_items i
        JOIN fbo_supplies s ON s.id = i.fbo_supply_id
       WHERE $6::boolean
         AND s.profile_id = $1
         AND i.product_id IS NOT NULL
         AND s.status <> 'return'
         AND s.created_at >= ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow'
         AND s.created_at < ($3::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
         AND ($8::bigint IS NULL OR s.deduction_warehouse_id IS NULL OR s.deduction_warehouse_id = $8::bigint)
       GROUP BY 1, 2
    ),
    exploded AS (
      SELECT kc.component_product_id AS product_id, r.d, SUM(r.q * kc.quantity) AS q
        FROM raw r JOIN kit_components kc ON kc.kit_product_id = r.product_id
       GROUP BY 1, 2
      UNION ALL
      SELECT r.product_id, r.d, r.q FROM raw r
       WHERE NOT EXISTS (SELECT 1 FROM kit_components kc WHERE kc.kit_product_id = r.product_id)
    )
    SELECT product_id, d, SUM(q)::numeric AS q FROM exploded
     WHERE product_id = ANY($4::bigint[])
     GROUP BY 1, 2
    `,
    [profileId, fromYmd, toYmd, ids, countOrders, countSupplies, CANCELLED_STATUSES, singleFboWh]
  );
  for (const row of r.rows || []) {
    const id = Number(row.product_id);
    if (!map.has(id)) map.set(id, new Map());
    map.get(id).set(row.d, Number(row.q) || 0);
  }
  return map;
}

const SEASON_MIN_CATEGORY_UNITS = 30;
const SEASON_MIN_PROFILE_UNITS = 80;
const SEASON_COEF_MIN = 0.5;
const SEASON_COEF_MAX = 3;
const SEASON_MIN_FUTURE_WINDOW_DAYS = 28;

/**
 * Сезонный коэффициент: темп продаж год назад в окне будущей закупки / темп год назад в окне продаж.
 * Только по категории товара при достаточном объёме год назад; иначе 1.
 * Общий коэффициент по профилю больше не подставляем в строки — из‑за роста продаж
 * или тонкой базы он часто упирался в ×3 и раздувал весь ассортимент.
 */
async function seasonalCoefficients(profileId, productIds, fromYmd, toYmd, procDays) {
  const salesDays = daysInclusive(fromYmd, toYmd);
  // Короткое окно закупки (7–14 дн.) год назад слишком шумное — берём не меньше 4 недель
  const futureDays = Math.max(procDays, SEASON_MIN_FUTURE_WINDOW_DAYS);
  const salesLyFrom = addDaysYmd(fromYmd, -365);
  const salesLyTo = addDaysYmd(toYmd, -365);
  const futureLyFrom = addDaysYmd(toYmd, 1 - 365);
  const futureLyTo = addDaysYmd(toYmd, futureDays - 365);
  const rangeFrom = salesLyFrom < futureLyFrom ? salesLyFrom : futureLyFrom;
  const rangeTo = salesLyTo > futureLyTo ? salesLyTo : futureLyTo;

  const [demandRes, catRes] = await Promise.all([
    query(
      `WITH ${sqlOrderOfferMapCte()},
       demand AS (
         SELECT ${sqlOrderProductId('o')} AS product_id,
                o.created_at AS at,
                GREATEST(COALESCE(o.quantity, 1), 1)::numeric AS q
           FROM orders o
           ${sqlOrderOfferJoin('o')}
          WHERE o.profile_id = $1
            AND ${sqlOrderProductId('o')} IS NOT NULL
            AND LOWER(TRIM(COALESCE(o.status, ''))) <> ALL($8::text[])
            AND o.created_at >= ($6::date)::timestamp AT TIME ZONE 'Europe/Moscow'
            AND o.created_at < ($7::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
         UNION ALL
         SELECT i.product_id, s.created_at AS at, i.quantity::numeric AS q
           FROM fbo_supply_items i
           JOIN fbo_supplies s ON s.id = i.fbo_supply_id
          WHERE s.profile_id = $1
            AND i.product_id IS NOT NULL
            AND s.status <> 'return'
            AND s.created_at >= ($6::date)::timestamp AT TIME ZONE 'Europe/Moscow'
            AND s.created_at < ($7::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
       ),
       exploded AS (
         SELECT kc.component_product_id AS product_id, d.at, d.q * GREATEST(COALESCE(kc.quantity, 1), 1) AS q
           FROM demand d
           JOIN kit_components kc ON kc.kit_product_id = d.product_id
         UNION ALL
         SELECT d.product_id, d.at, d.q
           FROM demand d
          WHERE NOT EXISTS (SELECT 1 FROM kit_components kc WHERE kc.kit_product_id = d.product_id)
       )
       SELECT COALESCE(p.user_category_id, p.category_id) AS cat,
              SUM(e.q) FILTER (
                WHERE e.at >= ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow'
                  AND e.at < ($3::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
              )::numeric AS sales_qty,
              SUM(e.q) FILTER (
                WHERE e.at >= ($4::date)::timestamp AT TIME ZONE 'Europe/Moscow'
                  AND e.at < ($5::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
              )::numeric AS future_qty
         FROM exploded e
         LEFT JOIN products p ON p.id = e.product_id
        GROUP BY 1`,
      [profileId, salesLyFrom, salesLyTo, futureLyFrom, futureLyTo, rangeFrom, rangeTo, CANCELLED_STATUSES]
    ),
    query(
      `SELECT id, COALESCE(user_category_id, category_id) AS cat FROM products WHERE id = ANY($1::bigint[])`,
      [productIds]
    ),
  ]);

  const coefOf = (salesQty, futureQty, minUnits) => {
    if (salesQty < minUnits || futureQty < minUnits) return null;
    const baseRate = salesQty / salesDays;
    const futureRate = futureQty / futureDays;
    if (!(baseRate > 0) || !Number.isFinite(futureRate)) return null;
    const raw = futureRate / baseRate;
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // Тонкая база год назад + упор в потолок ×3 = шум, а не сезон → не применяем.
    if (raw >= SEASON_COEF_MAX && salesQty < minUnits * 3) return null;
    return Math.min(SEASON_COEF_MAX, Math.max(SEASON_COEF_MIN, raw));
  };

  const byCat = new Map();
  let totalSales = 0;
  let totalFuture = 0;
  for (const row of demandRes.rows || []) {
    const s = Number(row.sales_qty) || 0;
    const f = Number(row.future_qty) || 0;
    totalSales += s;
    totalFuture += f;
    if (row.cat != null) byCat.set(String(row.cat), coefOf(s, f, SEASON_MIN_CATEGORY_UNITS));
  }
  // Только для справки в UI; в строки товаров не подставляем.
  const profileCoef = coefOf(totalSales, totalFuture, SEASON_MIN_PROFILE_UNITS);

  const result = new Map();
  for (const row of catRes.rows || []) {
    const catCoef = row.cat != null ? byCat.get(String(row.cat)) : null;
    if (catCoef != null) result.set(Number(row.id), { coef: catCoef, source: 'category' });
    else result.set(Number(row.id), { coef: 1, source: 'none' });
  }
  return {
    byProduct: result,
    profileCoef,
    lastYear: { sales: { from: salesLyFrom, to: salesLyTo }, future: { from: futureLyFrom, to: futureLyTo } },
  };
}

const MIN_IN_STOCK_SHARE = 0.3;

class ProcurementForecastService {
  async getFbsForecast({
    profileId,
    organizationId = null,
    warehouseId = null,
    salesDateFrom = null,
    salesDateTo = null,
    procurementDays = 7,
    bufferPercent = 0,
    excludeStockoutDays = true,
    seasonality = true,
    alertDays = 14,
    limit = 2000,
  } = {}) {
    const pid = Number(profileId);
    if (!Number.isFinite(pid) || pid < 1) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    if (!repositoryFactory.isUsingPostgreSQL()) {
      const err = new Error('Доступно только с PostgreSQL');
      err.statusCode = 501;
      throw err;
    }

    const orgRaw = organizationId != null && String(organizationId).trim() !== '' ? Number(organizationId) : null;
    const orgId = Number.isFinite(orgRaw) && orgRaw > 0 ? orgRaw : null;
    const wantWh =
      warehouseId != null && String(warehouseId).trim() !== '' ? Number(warehouseId) : null;
    if (wantWh != null && (!Number.isFinite(wantWh) || wantWh < 1)) {
      const err = new Error('Склад не найден');
      err.statusCode = 404;
      throw err;
    }

    const defaults = defaultSalesRange(7);
    const fromYmd = parseDateYmd(salesDateFrom) || defaults.salesDateFrom;
    const toYmd = parseDateYmd(salesDateTo) || defaults.salesDateTo;
    const salesPeriodDays = daysInclusive(fromYmd, toYmd);
    const procDays = clampInt(procurementDays, 1, 365, 7);
    const alert = clampInt(alertDays, 1, 120, 14);
    const criticalDays = Math.min(CRITICAL_DAYS, Math.max(1, alert - 1));
    const lim = clampInt(limit, 1, 5000, 2000);
    const bufferPctRaw = Number(bufferPercent);
    const bufferPct = Number.isFinite(bufferPctRaw)
      ? Math.max(0, Math.min(500, bufferPctRaw))
      : 0;
    const bufferFactor = 1 + bufferPct / 100;

    const whRes = await query(
      `SELECT id, name, COALESCE(is_fbo_stock, false) AS is_fbo_stock
         FROM warehouses WHERE profile_id = $1 ORDER BY id`,
      [pid]
    );
    const allWarehouses = (whRes.rows || []).map((w) => ({
      id: Number(w.id),
      name: w.name,
      isFbo: Boolean(w.is_fbo_stock),
    }));
    const scope = wantWh ? allWarehouses.filter((w) => w.id === wantWh) : allWarehouses;
    if (wantWh && !scope.length) {
      const err = new Error('Склад не найден');
      err.statusCode = 404;
      throw err;
    }
    const scopeIds = scope.map((w) => w.id);
    const countOrders = !wantWh || scope.some((w) => !w.isFbo);
    const singleFboWh = wantWh && scope[0]?.isFbo ? wantWh : null;
    const countSupplies = !wantWh || scope[0]?.isFbo || allWarehouses.every((w) => !w.isFbo);
    const demandScope = { countOrders, countSupplies, singleFboWh };

    const sql = `
      WITH ${sqlOrderOfferMapCte()},
      demand_raw AS (
        SELECT ${sqlOrderProductId('o')} AS product_id, 'orders' AS src,
               SUM(GREATEST(COALESCE(o.quantity, 1), 1))::numeric AS q
          FROM orders o
          ${sqlOrderOfferJoin('o')}
         WHERE $4::boolean
           AND o.profile_id = $1
           AND ${sqlOrderProductId('o')} IS NOT NULL
           AND LOWER(TRIM(COALESCE(o.status, ''))) <> ALL($7::text[])
           AND o.created_at >= ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow'
           AND o.created_at < ($3::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
         GROUP BY 1
        UNION ALL
        SELECT i.product_id, 'fbo' AS src, SUM(i.quantity)::numeric AS q
          FROM fbo_supply_items i
          JOIN fbo_supplies s ON s.id = i.fbo_supply_id
         WHERE $5::boolean
           AND s.profile_id = $1
           AND i.product_id IS NOT NULL
           AND s.status <> 'return'
           AND s.created_at >= ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow'
           AND s.created_at < ($3::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
           AND ($6::bigint IS NULL OR s.deduction_warehouse_id IS NULL OR s.deduction_warehouse_id = $6::bigint)
         GROUP BY i.product_id
      ),
      exploded AS (
        SELECT kc.component_product_id AS product_id, d.src,
               SUM(d.q * GREATEST(COALESCE(kc.quantity, 1), 1)) AS q
          FROM demand_raw d
          JOIN kit_components kc ON kc.kit_product_id = d.product_id
         GROUP BY 1, 2
        UNION ALL
        SELECT d.product_id, d.src, SUM(d.q)
          FROM demand_raw d
         WHERE NOT EXISTS (SELECT 1 FROM kit_components kc WHERE kc.kit_product_id = d.product_id)
         GROUP BY 1, 2
      ),
      sales_by_product AS (
        SELECT e.product_id,
               COALESCE(SUM(e.q) FILTER (WHERE e.src = 'orders'), 0)::numeric AS orders_qty,
               COALESCE(SUM(e.q) FILTER (WHERE e.src = 'fbo'), 0)::numeric AS fbo_qty,
               COALESCE(SUM(e.q), 0)::numeric AS sold_qty,
               COALESCE((
                 SELECT SUM(d.q) FROM demand_raw d WHERE d.product_id = e.product_id
               ), 0)::numeric AS direct_qty
          FROM exploded e
         GROUP BY e.product_id
      )
      SELECT
        p.id AS product_id,
        p.name AS product_name,
        p.sku AS product_sku,
        p.cost,
        p.supplier_id,
        s.name AS supplier_name,
        COALESCE(p.user_category_id, p.category_id) AS category_id,
        p.product_type,
        COALESCE(sb.orders_qty, 0)::numeric AS orders_qty,
        COALESCE(sb.fbo_qty, 0)::numeric AS fbo_qty,
        COALESCE(sb.sold_qty, 0)::numeric AS sold_qty,
        COALESCE(sb.direct_qty, 0)::numeric AS direct_qty,
        COALESCE((
          SELECT SUM(pws.quantity)
            FROM product_warehouse_stock pws
           WHERE pws.product_id = p.id
             AND pws.warehouse_id = ANY($8::bigint[])
        ), 0)::int AS on_hand,
        CASE
          WHEN EXISTS (SELECT 1 FROM kit_components kc WHERE kc.component_product_id = p.id)
          THEN true ELSE false
        END AS is_component
      FROM sales_by_product sb
      INNER JOIN products p ON p.id = sb.product_id AND p.profile_id = $1
      LEFT JOIN suppliers s ON s.id = p.supplier_id
      WHERE COALESCE(sb.sold_qty, 0) > 0
        AND NOT EXISTS (SELECT 1 FROM kit_components kc WHERE kc.kit_product_id = p.id)
      ORDER BY COALESCE(sb.sold_qty, 0) DESC, p.name ASC
      LIMIT $9
    `;

    const r = await query(sql, [
      pid,
      fromYmd,
      toYmd,
      countOrders,
      countSupplies,
      singleFboWh,
      CANCELLED_STATUSES,
      scopeIds,
      lim,
    ]);

    const rows = r.rows || [];
    const productIds = rows
      .map((row) => Number(row.product_id))
      .filter((n) => Number.isFinite(n) && n > 0);

    const incomingByProduct = new Map();
    const inKitsByProduct = new Map();
    const reservedByProduct = new Map();
    let kitQtys = new Map();
    if (productIds.length && scopeIds.length) {
      await addPerWarehouse(incomingByProduct, scopeIds, (wid) =>
        batchWarehouseScopedIncomingMap(productIds, { warehouseId: wid, profileId: pid })
      );
      await addPerWarehouse(inKitsByProduct, scopeIds, (wid) =>
        batchComponentQtyInKitsOnWarehouse(productIds, wid)
      );
      await addPerWarehouse(reservedByProduct, scopeIds, (wid) =>
        batchWarehouseReservedMap(productIds, wid)
      );
      kitQtys = await batchKitComponentQtys(productIds);
    }

    let oosByProduct = new Map();
    if (excludeStockoutDays && productIds.length) {
      const salesByDay = await batchSalesByProductDay(pid, productIds, fromYmd, toYmd, demandScope);
      oosByProduct = await loadOwnStockOosDays({
        profileId: pid,
        productIds,
        fromYmd,
        toYmd,
        salesByProductDay: salesByDay,
      });
    }
    const season =
      seasonality && productIds.length
        ? await seasonalCoefficients(pid, productIds, fromYmd, toYmd, procDays)
        : null;

    const today = new Date(`${mskYmd(new Date())}T12:00:00Z`);
    const items = rows.map((row) => {
      const productId = Number(row.product_id);
      const ordersQty = Number(row.orders_qty) || 0;
      const fboQty = Number(row.fbo_qty) || 0;
      const soldQty = Number(row.sold_qty) || 0;
      const onHand = Math.max(0, Number(row.on_hand) || 0);
      const reserved = Math.max(0, Number(reservedByProduct.get(productId)) || 0);
      const available = Math.max(0, onHand - Math.min(reserved, onHand));
      const incoming = Math.max(0, Number(incomingByProduct.get(productId)) || 0);
      const onHandInKits = Math.max(0, Number(inKitsByProduct.get(productId)) || 0);
      const stockCover = available + onHandInKits;
      const stockoutDays = oosByProduct.get(productId)?.oosDays?.size || 0;
      const inStockDays = Math.max(0, salesPeriodDays - stockoutDays);
      const effectiveDays =
        stockoutDays > 0 && inStockDays >= salesPeriodDays * MIN_IN_STOCK_SHARE ? inStockDays : salesPeriodDays;
      const seasonInfo = season?.byProduct.get(productId) || { coef: 1, source: 'none' };
      const dailyRate = effectiveDays > 0 ? (soldQty / effectiveDays) * seasonInfo.coef : 0;
      const projectedNeed = Math.ceil(dailyRate * procDays * bufferFactor);
      const orderMultiple = orderMultipleFromKits(Number(row.direct_qty) || 0, kitQtys.get(productId));
      const toPurchase = toOrderRounded({
        need: projectedNeed,
        available: stockCover,
        incoming,
        orderMultiple,
      });
      const daysLeft = dailyRate > 0 ? stockCover / dailyRate : null;
      const daysLeftWithIncoming = dailyRate > 0 ? (stockCover + incoming) / dailyRate : null;
      let urgency = 'ok';
      if (dailyRate > 0) {
        if (stockCover <= 0) urgency = 'out';
        else if (daysLeft <= criticalDays) urgency = 'critical';
        else if (daysLeft <= alert) urgency = 'soon';
      }
      const runOut =
        daysLeft != null && stockCover > 0
          ? mskYmd(new Date(today.getTime() + Math.floor(daysLeft) * DAY_MS))
          : null;
      const costRaw = row.cost != null && row.cost !== '' ? Number(row.cost) : null;
      const cost = costRaw != null && Number.isFinite(costRaw) ? costRaw : null;
      const lineCostTotal =
        cost != null && toPurchase > 0 ? Math.round(toPurchase * cost * 100) / 100 : null;
      const productType = String(row.product_type || '').toLowerCase() === 'kit' ? 'kit' : 'product';
      return {
        productId,
        productName: row.product_name || '',
        productSku: row.product_sku || '',
        cost,
        lineCostTotal,
        supplierId: row.supplier_id != null ? Number(row.supplier_id) : null,
        supplierName: row.supplier_name || '',
        categoryId: row.category_id != null ? Number(row.category_id) : null,
        productType,
        isComponent: Boolean(row.is_component),
        ordersQty: Math.round(ordersQty),
        fboQty: Math.round(fboQty),
        soldQty: Math.round(soldQty),
        salesPeriodDays,
        inStockDays,
        stockoutDays,
        effectiveDays,
        seasonalCoef: Math.round(seasonInfo.coef * 100) / 100,
        seasonalSource: seasonInfo.source,
        dailyRate: Math.round(dailyRate * 100) / 100,
        procurementDays: procDays,
        bufferPercent: bufferPct,
        projectedNeed,
        onHand,
        reserved: Math.min(reserved, onHand),
        available,
        incoming,
        onHandInKits,
        stockCover,
        daysLeft: daysLeft != null ? round1(daysLeft) : null,
        daysLeftWithIncoming: daysLeftWithIncoming != null ? round1(daysLeftWithIncoming) : null,
        runOutDate: runOut,
        coveredByIncoming: daysLeftWithIncoming != null ? daysLeftWithIncoming > alert : false,
        toPurchase,
        orderMultiple,
        urgency,
      };
    });

    const summary = items.reduce(
      (acc, row) => {
        acc.soldQty += row.soldQty;
        acc.projectedNeed += row.projectedNeed;
        acc.onHand += row.onHand;
        acc.available += row.available;
        acc.incoming += row.incoming;
        acc.onHandInKits += row.onHandInKits;
        acc.toPurchase += row.toPurchase;
        if (row.toPurchase > 0) acc.linesToPurchase += 1;
        if (row.lineCostTotal != null) acc.costSum += row.lineCostTotal;
        else if (row.toPurchase > 0) acc.linesWithoutCost += 1;
        if (row.urgency === 'out' || row.urgency === 'critical' || row.urgency === 'soon') {
          acc[row.urgency] += 1;
        }
        if (row.coveredByIncoming && row.urgency !== 'ok') acc.coveredByIncoming += 1;
        return acc;
      },
      {
        soldQty: 0,
        projectedNeed: 0,
        onHand: 0,
        available: 0,
        incoming: 0,
        onHandInKits: 0,
        toPurchase: 0,
        linesToPurchase: 0,
        costSum: 0,
        linesWithoutCost: 0,
        out: 0,
        critical: 0,
        soon: 0,
        coveredByIncoming: 0,
      }
    );
    summary.costSum = Math.round(summary.costSum * 100) / 100;

    return {
      organizationId: orgId,
      warehouseId: wantWh,
      salesPeriod: { dateFrom: fromYmd, dateTo: toYmd, days: salesPeriodDays },
      procurementDays: procDays,
      alertDays: alert,
      criticalDays,
      bufferPercent: bufferPct,
      sources: { orders: countOrders, fboSupplies: countSupplies },
      warehouses: allWarehouses,
      options: {
        excludeStockoutDays: Boolean(excludeStockoutDays),
        seasonality: Boolean(seasonality),
        profileSeasonalCoef: season?.profileCoef != null ? Math.round(season.profileCoef * 100) / 100 : null,
        seasonLastYear: season?.lastYear || null,
      },
      summary,
      items,
    };
  }
}

export default new ProcurementForecastService();

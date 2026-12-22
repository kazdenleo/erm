/**
 * Прогноз закупки по продажам FBS: продажи за период → потребность на период закупки.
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

const FBS_MARKETPLACES = ['ozon', 'wb', 'wildberries', 'ym', 'yandex', 'yandexmarket'];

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

function toExclusiveEnd(dateToYmd) {
  const [y, mo, d] = dateToYmd.split('-').map((x) => parseInt(x, 10));
  return new Date(Date.UTC(y, mo - 1, d + 1, 0, 0, 0)).toISOString();
}

function toInclusiveStart(dateFromYmd) {
  const [y, mo, d] = dateFromYmd.split('-').map((x) => parseInt(x, 10));
  return new Date(Date.UTC(y, mo - 1, d, 0, 0, 0)).toISOString();
}

function daysInclusive(fromYmd, toYmd) {
  const [y1, m1, d1] = fromYmd.split('-').map((x) => parseInt(x, 10));
  const [y2, m2, d2] = toYmd.split('-').map((x) => parseInt(x, 10));
  const start = Date.UTC(y1, m1 - 1, d1);
  const end = Date.UTC(y2, m2 - 1, d2);
  return Math.max(1, Math.floor((end - start) / 86400000) + 1);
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

/** Продажи по дням (МСК), комплекты разложены на комплектующие. */
async function batchSalesByProductDay(profileId, productIds, fromYmd, toYmd) {
  const ids = [...new Set((productIds || []).filter((n) => Number.isFinite(n) && n > 0))];
  const map = new Map();
  if (!ids.length) return map;
  const r = await query(
    `
    WITH raw AS (
      SELECT o.product_id,
             to_char(o.created_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS d,
             SUM(GREATEST(COALESCE(o.quantity, 1), 1))::numeric AS q
        FROM orders o
       WHERE o.profile_id = $1
         AND o.product_id IS NOT NULL
         AND LOWER(TRIM(COALESCE(o.status, ''))) <> 'cancelled'
         AND o.created_at >= ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow'
         AND o.created_at < ($3::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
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
    [profileId, fromYmd, toYmd, ids]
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
      `WITH ${sqlOrderOfferMapCte()}
       SELECT COALESCE(p.user_category_id, p.category_id) AS cat,
              SUM(GREATEST(COALESCE(o.quantity, 1), 1)) FILTER (
                WHERE o.created_at >= ($2::date)::timestamp AT TIME ZONE 'Europe/Moscow'
                  AND o.created_at < ($3::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
              )::numeric AS sales_qty,
              SUM(GREATEST(COALESCE(o.quantity, 1), 1)) FILTER (
                WHERE o.created_at >= ($4::date)::timestamp AT TIME ZONE 'Europe/Moscow'
                  AND o.created_at < ($5::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
              )::numeric AS future_qty
         FROM orders o
         ${sqlOrderOfferJoin('o')}
         LEFT JOIN products p ON p.id = ${sqlOrderProductId('o')}
        WHERE o.profile_id = $1
          AND LOWER(TRIM(COALESCE(o.status, ''))) <> 'cancelled'
          AND o.created_at >= ($6::date)::timestamp AT TIME ZONE 'Europe/Moscow'
          AND o.created_at < ($7::date)::timestamp AT TIME ZONE 'Europe/Moscow' + INTERVAL '1 day'
        GROUP BY 1`,
      [profileId, salesLyFrom, salesLyTo, futureLyFrom, futureLyTo, rangeFrom, rangeTo]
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
    organizationId,
    warehouseId,
    salesDateFrom = null,
    salesDateTo = null,
    procurementDays = 7,
    bufferPercent = 0,
    excludeStockoutDays = true,
    seasonality = true,
  } = {}) {
    const pid = Number(profileId);
    const orgId = Number(organizationId);
    const whId = Number(warehouseId);
    if (!Number.isFinite(pid) || pid < 1) {
      const err = new Error('Профиль не определён');
      err.statusCode = 403;
      throw err;
    }
    if (!Number.isFinite(orgId) || orgId < 1) {
      const err = new Error('Выберите организацию');
      err.statusCode = 400;
      throw err;
    }
    if (!Number.isFinite(whId) || whId < 1) {
      const err = new Error('Выберите склад');
      err.statusCode = 400;
      throw err;
    }
    if (!repositoryFactory.isUsingPostgreSQL()) {
      const err = new Error('Доступно только с PostgreSQL');
      err.statusCode = 501;
      throw err;
    }

    const defaults = defaultSalesRange(7);
    const fromYmd = parseDateYmd(salesDateFrom) || defaults.salesDateFrom;
    const toYmd = parseDateYmd(salesDateTo) || defaults.salesDateTo;
    const salesStart = toInclusiveStart(fromYmd);
    const salesEnd = toExclusiveEnd(toYmd);
    const salesPeriodDays = daysInclusive(fromYmd, toYmd);
    const procDays = Math.max(1, Math.floor(Number(procurementDays) || 7));
    const bufferPctRaw = Number(bufferPercent);
    const bufferPct = Number.isFinite(bufferPctRaw)
      ? Math.max(0, Math.min(500, bufferPctRaw))
      : 0;
    const bufferFactor = 1 + bufferPct / 100;

    const sql = `
      WITH raw_sales AS (
        SELECT
          o.product_id,
          SUM(GREATEST(COALESCE(o.quantity, 1), 1))::int AS sold_qty
        FROM orders o
        WHERE o.profile_id = $1
          AND o.product_id IS NOT NULL
          AND LOWER(TRIM(o.status)) = 'delivered'
          AND LOWER(TRIM(COALESCE(o.marketplace, ''))) = ANY($5::text[])
          AND COALESCE(o.terminal_status_at, o.created_at) >= $3::timestamptz
          AND COALESCE(o.terminal_status_at, o.created_at) < $4::timestamptz
        GROUP BY o.product_id
      ),
      exploded_sales AS (
        SELECT kc.component_product_id AS product_id, SUM(rs.sold_qty * kc.quantity)::int AS sold_qty
        FROM raw_sales rs
        INNER JOIN kit_components kc ON kc.kit_product_id = rs.product_id
        GROUP BY kc.component_product_id
        UNION ALL
        SELECT rs.product_id, SUM(rs.sold_qty)::int AS sold_qty
        FROM raw_sales rs
        INNER JOIN products pk ON pk.id = rs.product_id AND pk.profile_id = $1
        WHERE NOT EXISTS (
          SELECT 1 FROM kit_components kc2 WHERE kc2.kit_product_id = rs.product_id
        )
        GROUP BY rs.product_id
      ),
      sales_by_product AS (
        SELECT product_id, SUM(sold_qty)::int AS sold_qty
        FROM exploded_sales
        GROUP BY product_id
      ),
      eligible AS (
        SELECT p.id AS product_id
        FROM products p
        WHERE p.profile_id = $1
          AND NOT EXISTS (SELECT 1 FROM kit_components kc WHERE kc.kit_product_id = p.id)
      )
      SELECT
        p.id AS product_id,
        p.name AS product_name,
        p.sku AS product_sku,
        p.cost,
        p.supplier_id,
        s.name AS supplier_name,
        COALESCE(p.user_category_id, p.category_id) AS category_id,
        COALESCE(sb.sold_qty, 0)::int AS sold_qty,
        COALESCE(pws.quantity, 0)::int AS on_hand,
        CASE
          WHEN EXISTS (SELECT 1 FROM kit_components kc WHERE kc.component_product_id = p.id)
          THEN true ELSE false
        END AS is_component
      FROM eligible e
      INNER JOIN products p ON p.id = e.product_id
      LEFT JOIN suppliers s ON s.id = p.supplier_id
      LEFT JOIN sales_by_product sb ON sb.product_id = p.id
      LEFT JOIN product_warehouse_stock pws ON pws.product_id = p.id AND pws.warehouse_id = $2
      WHERE COALESCE(sb.sold_qty, 0) > 0
      ORDER BY COALESCE(sb.sold_qty, 0) DESC, p.name ASC
      LIMIT 2000
    `;

    const r = await query(sql, [
      pid,
      whId,
      salesStart,
      salesEnd,
      FBS_MARKETPLACES,
    ]);

    const rows = r.rows || [];
    const productIds = rows
      .map((row) => Number(row.product_id))
      .filter((n) => Number.isFinite(n) && n > 0);
    // «В пути» — как на странице остатков: журнал incoming + закупки по выбранному складу
    // (не глобальный products.incoming_quantity, иначе чужие склады занижают «Закупить»).
    const incomingByProduct = await batchWarehouseScopedIncomingMap(productIds, {
      warehouseId: whId,
      profileId: pid,
    });
    // Наличие внутри собранных комплектов на этом складе (не только свободные комплектующие).
    const inKitsByProduct = await batchComponentQtyInKitsOnWarehouse(productIds, whId);
    // Резерв (в т.ч. собранные, но не отгруженные заказы) — чтобы колонка была «доступно», не «наличие».
    const reservedByProduct = await batchWarehouseReservedMap(productIds, whId);

    // Дни без товара занижают темп: считаем его только по дням наличия
    let oosByProduct = new Map();
    if (excludeStockoutDays && productIds.length) {
      const salesByDay = await batchSalesByProductDay(pid, productIds, fromYmd, toYmd);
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

    const items = rows.map((row) => {
      const productId = Number(row.product_id);
      const soldQty = Number(row.sold_qty) || 0;
      const onHand = Math.max(0, Number(row.on_hand) || 0);
      const reserved = Math.max(0, Number(reservedByProduct.get(productId)) || 0);
      // Свободное наличие на складе: наличие − резерв (без «в пути» — оно отдельной колонкой).
      const available = Math.max(0, onHand - Math.min(reserved, onHand));
      const incoming = Math.max(0, Number(incomingByProduct.get(productId)) || 0);
      const onHandInKits = Math.max(0, Number(inKitsByProduct.get(productId)) || 0);
      const stockoutDays = oosByProduct.get(productId)?.oosDays?.size || 0;
      const inStockDays = Math.max(0, salesPeriodDays - stockoutDays);
      // Почти весь период без товара — по таким дням темп не восстановить, считаем по всему периоду.
      const effectiveDays =
        stockoutDays > 0 && inStockDays >= salesPeriodDays * MIN_IN_STOCK_SHARE ? inStockDays : salesPeriodDays;
      const seasonInfo = season?.byProduct.get(productId) || { coef: 1, source: 'none' };
      const dailyRate = (soldQty / effectiveDays) * seasonInfo.coef;
      // Запас % увеличивает потребность относительно темпа продаж (не обязательно).
      const projectedNeed = Math.ceil(dailyRate * procDays * bufferFactor);
      const toPurchase = Math.max(0, projectedNeed - available - incoming - onHandInKits);
      const costRaw = row.cost != null && row.cost !== '' ? Number(row.cost) : null;
      const cost = costRaw != null && Number.isFinite(costRaw) ? costRaw : null;
      const lineCostTotal =
        cost != null && toPurchase > 0 ? Math.round(toPurchase * cost * 100) / 100 : null;
      return {
        productId,
        productName: row.product_name || '',
        productSku: row.product_sku || '',
        cost,
        lineCostTotal,
        supplierId: row.supplier_id != null ? Number(row.supplier_id) : null,
        supplierName: row.supplier_name || '',
        categoryId: row.category_id != null ? Number(row.category_id) : null,
        isComponent: Boolean(row.is_component),
        soldQty,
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
        reserved,
        available,
        incoming,
        onHandInKits,
        toPurchase,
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
      }
    );
    summary.costSum = Math.round(summary.costSum * 100) / 100;

    return {
      organizationId: orgId,
      warehouseId: whId,
      salesPeriod: { dateFrom: fromYmd, dateTo: toYmd, days: salesPeriodDays },
      procurementDays: procDays,
      bufferPercent: bufferPct,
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

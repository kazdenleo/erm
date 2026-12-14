/**
 * SQL-фрагменты нетто-резерва из stock_movements.
 * Отдельный модуль без импортов — чтобы репозитории не тянули services (цикл с repository-factory).
 */

export const NET_RESERVED_MOVEMENT_ROW_CASE_SQL = `
          CASE
            WHEN type = 'reserve' THEN
              CASE
                WHEN quantity_change < 0 THEN -(quantity_change::numeric)
                ELSE (quantity_change::numeric)
              END
            WHEN type = 'unreserve' THEN
              CASE
                WHEN quantity_change > 0 THEN -(quantity_change::numeric)
                ELSE (quantity_change::numeric)
              END
            ELSE 0
          END`;

/** GREATEST(0, SUM(...)) для агрегата по product_id. */
export const NET_RESERVED_SUM_EXPR_SQL = `GREATEST(0, COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0))`;

/**
 * Ключ корзины резерва: строка поставки FBO отдельно, всё остальное (заказы) — одной корзиной.
 * Минус по одной строке FBO не должен обнулять плюс по другой.
 */
export const FBO_RESERVE_BUCKET_KEY_SQL = `
  CASE
    WHEN COALESCE(meta->>'fbo_supply_item_id', '') ~ '^[0-9]+$'
      THEN meta->>'fbo_supply_item_id'
    ELSE ''
  END`;

/** Нетто «в пути» по журналу incoming (не ниже нуля в отображении и снимках). */
export const INCOMING_NET_SUM_EXPR_SQL = 'GREATEST(0, COALESCE(SUM(quantity_change), 0))';

/** Метрики остатков в UI и API: наличие, в пути, резерв, доступно — не отрицательные. */
export function clampStockMetric(value) {
  const n = Math.floor(Number(value) || 0);
  return n < 0 ? 0 : n;
}

/** Сырой нетто-резерв без GREATEST(0, …) — для жёсткой проверки лимита резерва. */
export const RAW_RESERVED_SUM_EXPR_SQL = `COALESCE(SUM(${NET_RESERVED_MOVEMENT_ROW_CASE_SQL}), 0)`;

/** Нормализованный id склада для фильтра резерва в журнале (как в истории остатков). */
export function parseStockMovementWarehouseId(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const n = typeof raw === 'string' ? parseInt(raw, 10) : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * SQL-фрагмент: движения резерва по выбранному складу + legacy без warehouse_id.
 * @param {string} [alias=''] — префикс таблицы, например `sm.`
 * @param {number} whId
 * @param {number} paramIndex — номер плейсхолдера $N для whId
 */
export function stockMovementWarehouseReserveSql(alias = '', whId, paramIndex) {
  if (!Number.isFinite(whId) || whId < 1) return '';
  const a = alias ? `${alias}` : '';
  return ` AND (${a}warehouse_id = $${paramIndex} OR ${a}warehouse_id IS NULL)`;
}

/** Только движения с явным warehouse_id — склады изолированы, без доли legacy NULL. */
export function stockMovementWarehouseStrictSql(alias = '', whId, paramIndex) {
  if (!Number.isFinite(whId) || whId < 1) return '';
  const a = alias ? `${alias}` : '';
  return ` AND ${a}warehouse_id = $${paramIndex}`;
}

/**
 * Резерв по складу: строго по warehouse_id + доля legacy (warehouse_id IS NULL) по наличию на складе.
 */
export function allocateWarehouseScopedReserved({
  strict = 0,
  nullReserve = 0,
  whOnHand = 0,
  totalOnHand = 0,
  legacyProductQty = 0
} = {}) {
  const s = Math.max(0, Math.floor(Number(strict) || 0));
  const nr = Math.max(0, Math.floor(Number(nullReserve) || 0));
  const wh = Math.max(0, Math.floor(Number(whOnHand) || 0));
  const total = Math.max(0, Math.floor(Number(totalOnHand) || 0));
  const legacy = Math.max(0, Math.floor(Number(legacyProductQty) || 0));

  if (total > 0) {
    return clampStockMetric(s + Math.floor(nr * (wh / total)));
  }
  if (legacy > 0 && wh > 0) {
    return clampStockMetric(s + nr);
  }
  return s;
}

/**
 * «В пути» по складу: нетто по журналу incoming (склад + доля legacy без warehouse_id).
 * Если на складе есть свои движения incoming — как в истории остатков, только warehouse_id = склад.
 * Если в журнале нет incoming — доля products.incoming_quantity по наличию на складе.
 */
export function allocateWarehouseScopedIncoming({
  strictRaw = 0,
  nullRaw = 0,
  whOnHand = 0,
  totalOnHand = 0,
  legacyProductQty = 0,
  globalIncoming = 0,
  globalJournalNet = null,
  hasIncomingJournal = false,
  hasStockJournal = false,
  hasWarehouseIncomingJournal = false,
  warehouseIncomingSnapshot = null
} = {}) {
  const strict = Math.floor(Number(strictRaw) || 0);
  const nullSum = Math.floor(Number(nullRaw) || 0);
  const wh = Math.max(0, Math.floor(Number(whOnHand) || 0));
  const total = Math.max(0, Math.floor(Number(totalOnHand) || 0));
  const legacy = Math.max(0, Math.floor(Number(legacyProductQty) || 0));
  const globalInc = Math.max(0, Math.floor(Number(globalIncoming) || 0));
  const journalNetGlobal =
    globalJournalNet != null && Number.isFinite(Number(globalJournalNet))
      ? Math.floor(Number(globalJournalNet))
      : strict + nullSum;
  const snapshotInc =
    warehouseIncomingSnapshot != null && Number.isFinite(Number(warehouseIncomingSnapshot))
      ? Math.max(0, Math.floor(Number(warehouseIncomingSnapshot)))
      : null;

  if (hasIncomingJournal) {
    if (hasWarehouseIncomingJournal) {
      const strictPositive = Math.max(0, strict);
      const globalCap = Math.max(0, journalNetGlobal, globalInc);
      if (snapshotInc == null) return strictPositive;
      // incoming_after пишется глобальным (сумма по всем складам): при неотрицательном журнале склада
      // снимок может добавить только legacy-движения без склада, иначе на склад попадает «в пути» других складов.
      if (strict < 0) {
        return clampStockMetric(Math.min(snapshotInc, globalCap));
      }
      const legacyNullPositive = Math.max(0, nullSum);
      const extraFromSnap = Math.min(Math.max(0, snapshotInc - strictPositive), legacyNullPositive);
      return clampStockMetric(Math.min(strictPositive + extraFromSnap, Math.max(strictPositive, globalCap)));
    }
    if (journalNetGlobal <= 0) return 0;
    const whPositive = Math.max(0, strict);
    const nullPositive = Math.max(0, nullSum);
    if (nullPositive <= 0) return whPositive;
    if (total > 0) return clampStockMetric(whPositive + Math.floor(nullPositive * (wh / total)));
    if (legacy > 0 && wh > 0) return clampStockMetric(whPositive + nullPositive);
    if (whPositive > 0) return whPositive;
    return 0;
  }

  if (!hasIncomingJournal && hasStockJournal) {
    return 0;
  }

  if (globalInc <= 0) return 0;
  if (total > 0) {
    return clampStockMetric(Math.floor(globalInc * (wh / total)));
  }
  if (legacy > 0 && wh > 0) {
    return globalInc;
  }
  return globalInc;
}

/**
 * Согласовать «в пути» с непринятыми строками открытых закупок:
 * прочий incoming (журнал минус нетто по открытым закупкам) + ожидание по открытым закупкам.
 *
 * purchaseDocNet должен быть нетто incoming только по открытым закупкам
 * (не по всей истории purchase_id — иначе закрытые +1/−1 обнуляют docNet и pending
 * двойным счётом раздувает «в пути»).
 *
 * purchaseClosedNet — нетто incoming по закрытым/удалённым закупкам: ожидания по ним уже нет,
 * а остаток в журнале склада (сиротские сторно) иначе висит фантомным «в пути».
 */
export function reconcileWarehouseIncomingWithPurchasePending({
  journalIncoming = 0,
  purchaseDocNet = 0,
  purchasePending = 0,
  purchaseClosedNet = 0,
} = {}) {
  const journal = Math.max(0, clampStockMetric(journalIncoming) - clampStockMetric(purchaseClosedNet));
  const docNet = clampStockMetric(purchaseDocNet);
  const pending = clampStockMetric(purchasePending);
  const otherIncoming = Math.max(0, journal - docNet);
  return clampStockMetric(otherIncoming + pending);
}

/** Наличие на выбранном складе для доли legacy; не подставляем products.quantity, если остаток на других складах. */
export function warehouseScopedOnHandForAllocation({
  whOnHand = 0,
  totalOnHand = 0,
  legacyProductQty = 0
} = {}) {
  const wh = Math.max(0, Math.floor(Number(whOnHand) || 0));
  const total = Math.max(0, Math.floor(Number(totalOnHand) || 0));
  const legacy = Math.max(0, Math.floor(Number(legacyProductQty) || 0));
  if (wh > 0) return wh;
  if (total > 0) return 0;
  if (legacy > 0) return legacy;
  return 0;
}

/**
 * SQL-фрагмент: движения резерва по заказу (orders.id и/или номер на МП в meta).
 * @param {string} [alias=''] — префикс таблицы, например `sm.`
 * @param {number} orderDbIdParam — индекс $N для orders.id
 * @param {number} mpOrderIdParam — индекс $N для marketplace order_id (nullable)
 */
export function orderReserveMovementMatchSql(alias = '', orderDbIdParam, mpOrderIdParam) {
  const a = alias ? `${alias}` : '';
  const metaOrderExpr = stockMovementMetaOrderKeySql(a);
  const numericMatch = `(${metaOrderExpr} ~ '^[0-9]+$' AND (${metaOrderExpr})::bigint = $${orderDbIdParam}::bigint)`;
  const mpMatch = `($${mpOrderIdParam}::text IS NOT NULL AND TRIM($${mpOrderIdParam}::text) <> '' AND TRIM(${metaOrderExpr}) = TRIM($${mpOrderIdParam}::text))`;
  return `(${numericMatch} OR ${mpMatch})`;
}

/** Ключ заказа в meta движения (orders.id или номер на МП). */
export function stockMovementMetaOrderKeySql(alias = '') {
  const a = alias ? `${alias}` : '';
  return `COALESCE(NULLIF(TRIM(${a}meta->>'order_id'), ''), NULLIF(TRIM(${a}meta->>'orderId'), ''))`;
}

/**
 * Сопоставление движения резерва со строкой orders (коррелированный подзапрос).
 * @param {string} [smAlias='sm.'] — префикс stock_movements
 * @param {string} [oAlias='o.'] — префикс orders
 */
export function orderReserveMovementMatchOrderRowSql(smAlias = 'sm.', oAlias = 'o.') {
  const sm = smAlias.endsWith('.') ? smAlias : `${smAlias}.`;
  const o = oAlias.endsWith('.') ? oAlias : `${oAlias}.`;
  const metaOrderExpr = stockMovementMetaOrderKeySql(sm);
  const numericMatch = `(${metaOrderExpr} ~ '^[0-9]+$' AND (${metaOrderExpr})::bigint = ${o}id::bigint)`;
  const mpMatch = `(${o}order_id IS NOT NULL AND TRIM(${o}order_id) <> '' AND TRIM(${metaOrderExpr}) = TRIM(${o}order_id))`;
  return `(${numericMatch} OR ${mpMatch})`;
}

/** Нетто-резерв по заказу (коррелированный подзапрос для списка заказов). */
export function orderReservedQtyCorrelatedSubquerySql(smAlias = 'sm', oAlias = 'o') {
  const sm = smAlias.endsWith('.') ? smAlias : `${smAlias}.`;
  const match = orderReserveMovementMatchOrderRowSql(sm, oAlias.endsWith('.') ? oAlias : `${oAlias}.`);
  return `COALESCE((
    SELECT ${NET_RESERVED_SUM_EXPR_SQL}::int
    FROM stock_movements ${smAlias.replace(/\.$/, '')}
    WHERE ${sm}type IN ('reserve', 'unreserve')
      AND (${sm}meta ? 'order_id' OR ${sm}meta ? 'orderId')
      AND ${match}
  ), 0)`;
}

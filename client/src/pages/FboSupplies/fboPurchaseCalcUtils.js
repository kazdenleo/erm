/**
 * «Доступно» (onHand) = свободный остаток FBO (наличие − весь резерв), как в остатках.
 * «Резерв» = с наличия по поставкам этой строки, как на карточке поставки.
 * «Путь» под резервом — сколько из строки закрыто открытой закупкой.
 * «К закупке» = max(0, в поставках − stockForPurchase − в пути), где stockForPurchase =
 * свободные + резерв этих поставок (чтобы не закупать уже зарезервированное под них).
 * Один артикул в нескольких строках делит общий остаток и путь, а не получает их целиком.
 */

/** Резерв строк этой позиции. Не общий резерв артикула по всему расчёту. */
export function reservedForPurchaseSupplies(row) {
  if (!row || row.rowType === 'kit' || row.isKitHeader) return 0;
  if (row.reserveIsRowTotal) {
    return Math.max(0, Number(row.reservedForSupplies) || 0);
  }
  const cells = row.supplyCells;
  if (cells && typeof cells === 'object') {
    let sum = 0;
    let seen = false;
    for (const cell of Object.values(cells)) {
      if (!cell || cell.reserved == null || cell.reserved === '') continue;
      seen = true;
      sum += Math.max(0, Number(cell.reserved) || 0);
    }
    if (seen) return sum;
  }
  const explicit = Number(row.reservedForSupplies);
  return Number.isFinite(explicit) ? Math.max(0, explicit) : 0;
}

/** Сколько строки закрыто открытой закупкой. Не входит в «к закупке». */
export function incomingForPurchaseSupplies(row) {
  if (!row || row.rowType === 'kit' || row.isKitHeader) return 0;
  const cells = row.supplyCells;
  if (cells && typeof cells === 'object') {
    let sum = 0;
    let seen = false;
    for (const cell of Object.values(cells)) {
      if (!cell || cell.reservedIncoming == null || cell.reservedIncoming === '') continue;
      seen = true;
      sum += Math.max(0, Number(cell.reservedIncoming) || 0);
    }
    if (seen) return sum;
  }
  const explicit = Number(row.reservedFromIncoming);
  return Number.isFinite(explicit) ? Math.max(0, explicit) : 0;
}

export function sumSupplyQty(supplyQty = {}) {
  return Object.values(supplyQty).reduce((s, v) => s + (Number(v) || 0), 0);
}

function rowPerKit(row) {
  let max = Math.max(1, Number(row?.perKit) || 1);
  for (const cell of Object.values(row?.supplyCells || {})) {
    if (cell?.isKitComponent && cell.perKit) {
      max = Math.max(max, Number(cell.perKit) || 1);
    }
  }
  return max;
}

/**
 * Сколько штук комплектующей закрывают готовые комплекты на складе списания.
 * Эти комплекты уже можно отдать в поставку, детали под них не закупаем.
 */
export function coveredComponentQtyByWholeKits(row) {
  if (!row || (row.rowType !== 'component' && row.kitProductId == null)) return 0;
  const kitsAvailable = Math.max(0, Math.floor(Number(row.wholeKitAvailable) || 0));
  if (kitsAvailable <= 0) return 0;
  const perKit = rowPerKit(row);
  const componentNeed = Math.max(0, computeSupplyComponentQtyTotal(row));
  const kitNeed = Math.floor(componentNeed / perKit);
  return Math.min(kitNeed, kitsAvailable) * perKit;
}

/** Сумма потребности в штуках комплектующего (не в комплектах). */
export function computeSupplyComponentQtyTotal(row) {
  const supplyQty = row.supplyQty || {};
  const supplyCells = row.supplyCells || {};
  let total = 0;
  for (const [supplyId, raw] of Object.entries(supplyQty)) {
    const cell = supplyCells[supplyId];
    if (cell?.isKitComponent) {
      const perKit = Math.max(1, Number(cell.perKit) || 1);
      const kitUnits = Number(cell.quantity) || 0;
      const componentFromKit = kitUnits * perKit;
      const stored = Number(raw) || 0;
      if (perKit > 1 && stored > 0 && stored === kitUnits) {
        total += componentFromKit;
      } else {
        total += stored > 0 ? stored : componentFromKit;
      }
    } else {
      total += Number(raw) || 0;
    }
  }
  return total;
}

function isSharedStockPurchaseRow(row) {
  return Boolean(row) && row.rowType !== 'kit' && !row.isKitHeader && row.productId != null;
}

function purchaseStockPool(row) {
  const onHand = Number(row.onHand) || 0;
  const stockForPurchase = Math.max(
    onHand,
    Number(row.stockForPurchase != null ? row.stockForPurchase : onHand) || 0
  );
  const incoming = Number(row.incoming) || 0;
  return {
    stockForPurchase,
    incoming,
    pool: Math.max(0, stockForPurchase + incoming),
  };
}

function withPurchaseNeed(row, available) {
  const cost = Number(row.cost) || 0;
  const toPurchase = Math.max(0, (Number(row.supplyQtyTotal) || 0) - Math.max(0, Number(available) || 0));
  return {
    ...row,
    toPurchase,
    lineCostTotal: Math.round(toPurchase * cost * 100) / 100,
  };
}

export function recalcPurchaseRow(row) {
  if (row.rowType === 'kit' || row.isKitHeader) {
    const supplyQtyTotal = Object.values(row.supplyQty || {}).reduce(
      (s, v) => s + (Number(v) || 0),
      0
    );
    return {
      ...row,
      supplyQtyTotal,
      toPurchase: 0,
      lineCostTotal: 0,
    };
  }
  const supplyQty = { ...(row.supplyQty || {}) };
  const supplyQtyTotal = computeSupplyComponentQtyTotal({ ...row, supplyQty });
  const { stockForPurchase, incoming } = purchaseStockPool(row);
  const reservedForSupplies = reservedForPurchaseSupplies(row);
  const coveredByWholeKits = coveredComponentQtyByWholeKits({
    ...row,
    supplyQty,
    supplyQtyTotal,
  });
  return withPurchaseNeed(
    {
      ...row,
      supplyQty,
      supplyQtyTotal,
      stockForPurchase,
      reservedForSupplies,
      coveredByWholeKits,
    },
    stockForPurchase + incoming + coveredByWholeKits
  );
}

/** Делит общий остаток и путь одного артикула между всеми его строками. */
function allocateSharedPurchaseStock(rows) {
  const byPid = new Map();
  rows.forEach((row, index) => {
    if (!isSharedStockPurchaseRow(row)) return;
    const pid = Number(row.productId);
    if (!Number.isFinite(pid) || pid < 1) return;
    if (!byPid.has(pid)) byPid.set(pid, []);
    byPid.get(pid).push(index);
  });

  const next = rows.slice();
  for (const indexes of byPid.values()) {
    if (indexes.length <= 1) continue;
    const ordered = indexes.slice().sort((ia, ib) => {
      const a = next[ia];
      const b = next[ib];
      const ka = Number(a.kitProductId) || 0;
      const kb = Number(b.kitProductId) || 0;
      if (ka !== kb) return ka - kb;
      return String(a.key || '').localeCompare(String(b.key || ''));
    });
    let remaining = purchaseStockPool(next[ordered[0]]).pool;
    for (const index of ordered) {
      const covered = coveredComponentQtyByWholeKits(next[index]);
      const need = Math.max(0, (Number(next[index].supplyQtyTotal) || 0) - covered);
      const take = Math.min(need, remaining);
      remaining -= take;
      next[index] = withPurchaseNeed(
        { ...next[index], coveredByWholeKits: covered },
        covered + take
      );
    }
  }
  return next;
}

export function recalcPurchaseRows(rows) {
  return allocateSharedPurchaseStock((rows || []).map(recalcPurchaseRow));
}

export function isPurchasablePurchaseRow(row) {
  return row?.rowType !== 'kit' && !row?.isKitHeader;
}

export function calcPurchaseTotals(rows) {
  return rows.filter(isPurchasablePurchaseRow).reduce(
    (acc, r) => {
      const rem = Number(r.remainingToPurchase ?? r.toPurchase) || 0;
      acc.toPurchaseQty += rem;
      acc.supplyQtyTotal += Number(r.supplyQtyTotal) || 0;
      acc.costSum += r.lineCostTotal || 0;
      if (r.purchasedQty != null) acc.purchasedQty += Number(r.purchasedQty) || 0;
      return acc;
    },
    { toPurchaseQty: 0, supplyQtyTotal: 0, costSum: 0, purchasedQty: 0 }
  );
}

/** После пересчёта потребности сохранить прогресс закупок по сессии. */
export function mergePurchasedProgress(rows, prevRows = []) {
  const purchasedByKey = new Map(
    (prevRows || []).map((r) => [r.key, Math.max(0, Number(r.purchasedQty) || 0)])
  );
  const unboughtByKey = new Map(
    (prevRows || []).map((r) => [r.key, Math.max(0, Number(r.unboughtQty) || 0)])
  );
  const purchasedByProduct = new Map();
  const unboughtByProduct = new Map();
  for (const r of prevRows || []) {
    if (!r?.productId) continue;
    const pid = Number(r.productId);
    purchasedByProduct.set(pid, (purchasedByProduct.get(pid) || 0) + (Number(r.purchasedQty) || 0));
    unboughtByProduct.set(pid, (unboughtByProduct.get(pid) || 0) + (Number(r.unboughtQty) || 0));
  }
  const productRowCount = new Map();
  for (const row of rows || []) {
    if (!isPurchasablePurchaseRow(row) || !row.productId) continue;
    const pid = Number(row.productId);
    productRowCount.set(pid, (productRowCount.get(pid) || 0) + 1);
  }

  const merged = rows.map((row) => {
    if (!isPurchasablePurchaseRow(row)) {
      return {
        ...row,
        purchasedQty: 0,
        unboughtQty: 0,
        remainingToPurchase: 0,
        needsSupplyFix: false,
        lineCostTotal: 0,
        purchaseComplete: true,
      };
    }
    let purchasedQty = Math.max(0, Number(purchasedByKey.get(row.key)) || 0);
    if (!purchasedQty && row.productId) {
      const pid = Number(row.productId);
      const legacyKey = `p:${pid}`;
      if (purchasedByKey.has(legacyKey)) {
        purchasedQty = Math.max(0, Number(purchasedByKey.get(legacyKey)) || 0);
      } else if ((productRowCount.get(pid) || 0) === 1) {
        purchasedQty = Math.max(0, Number(purchasedByProduct.get(pid)) || 0);
      }
    }
    if (!purchasedQty) {
      purchasedQty = Math.max(0, Number(row.purchasedQty) || 0);
    }
    let unboughtQty = Math.max(0, Number(unboughtByKey.get(row.key)) || 0);
    if (!unboughtQty && row.productId) {
      const pid = Number(row.productId);
      const legacyKey = `p:${pid}`;
      if (unboughtByKey.has(legacyKey)) {
        unboughtQty = Math.max(0, Number(unboughtByKey.get(legacyKey)) || 0);
      } else if ((productRowCount.get(pid) || 0) === 1) {
        unboughtQty = Math.max(0, Number(unboughtByProduct.get(pid)) || 0);
      }
    }
    if (!unboughtQty) {
      unboughtQty = Math.max(0, Number(row.unboughtQty) || 0);
    }
    const needQty = Math.max(0, Number(row.toPurchase) || 0);
    const remainingToPurchase = Math.max(0, needQty - purchasedQty);
    const cost = Number(row.cost) || 0;
    return {
      ...row,
      purchasedQty,
      remainingToPurchase,
      unboughtQty,
      needsSupplyFix: unboughtQty > 0 && remainingToPurchase > 0,
      lineCostTotal: Math.round(remainingToPurchase * cost * 100) / 100,
      purchaseComplete: needQty === 0 || remainingToPurchase === 0,
    };
  });
  return markKitHeadersSupplyFix(merged);
}

function markKitHeadersSupplyFix(rows) {
  const groups = partitionPurchaseGroups(rows);
  const headerKeys = new Set();
  for (const g of groups) {
    if (g.header && groupNeedsSupplyFix(g)) headerKeys.add(g.header.key);
  }
  if (!headerKeys.size) return rows;
  return rows.map((row) =>
    headerKeys.has(row.key) ? { ...row, needsSupplyFix: true } : row
  );
}

/** Позиция уходит вниз только когда во всех поставках 0 (и к закупке тоже 0). */
export function isRowFullyCleared(row) {
  if (!row) return true;
  return (Number(row.supplyQtyTotal) || 0) === 0;
}

function partitionPurchaseGroups(rows) {
  const groups = [];
  let current = null;
  for (const row of rows) {
    if (row.rowType === 'kit' || row.isKitHeader) {
      current = { header: row, components: [] };
      groups.push(current);
      continue;
    }
    if (row.rowType === 'component' && current) {
      current.components.push(row);
      continue;
    }
    current = null;
    groups.push({ header: null, components: [row] });
  }
  return groups;
}

function groupFullyCleared(group) {
  if (group.header) {
    const headerClear = isRowFullyCleared(group.header);
    const compsClear = (group.components || []).every(isRowFullyCleared);
    return headerClear && compsClear;
  }
  const row = group.components?.[0];
  return row ? isRowFullyCleared(row) : true;
}

const nameCollator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

function skuSortKey(row) {
  return String(row?.sku ?? '').trim();
}

/** По артикулу; пустой артикул в конце, при равенстве — по названию. */
export function comparePurchaseRowsBySku(a, b) {
  const as = skuSortKey(a);
  const bs = skuSortKey(b);
  if (!as && bs) return 1;
  if (as && !bs) return -1;
  return (
    nameCollator.compare(as, bs) ||
    nameCollator.compare(getPurchaseRowDisplayName(a), getPurchaseRowDisplayName(b))
  );
}

function compareGroupsBySku(a, b) {
  return comparePurchaseRowsBySku(a.header || a.components[0], b.header || b.components[0]);
}

/**
 * Очищенные группы (все поставки = 0) вниз, внутри активных/очищенных — по артикулу.
 * Комплектующие остаются под своим комплектом и тоже сортируются по артикулу.
 */
function groupNeedsSupplyFix(group) {
  const rows = group?.header ? group.components || [] : group?.components || [];
  return rows.some((row) => rowNeedsSupplyFix(row));
}

export function rowNeedsSupplyFix(row) {
  if (!row) return false;
  if (row.rowType === 'kit' || row.isKitHeader) return row.needsSupplyFix === true;
  if (row.needsSupplyFix === true) return true;
  const unbought = Math.max(0, Number(row.unboughtQty) || 0);
  const remaining = Math.max(0, Number(row.remainingToPurchase ?? row.toPurchase) || 0);
  return unbought > 0 && remaining > 0;
}

export function sortPurchaseRowsWithProgress(rows) {
  const groups = partitionPurchaseGroups(rows);
  const fix = [];
  const active = [];
  const cleared = [];
  for (const g of groups) {
    if (groupNeedsSupplyFix(g)) fix.push(g);
    else if (groupFullyCleared(g)) cleared.push(g);
    else active.push(g);
  }
  fix.sort(compareGroupsBySku);
  active.sort(compareGroupsBySku);
  cleared.sort(compareGroupsBySku);

  const out = [];
  for (const g of [...fix, ...active, ...cleared]) {
    if (g.header) out.push(g.header);
    out.push(...[...g.components].sort(comparePurchaseRowsBySku));
  }
  return out;
}

function normalizeSearchText(v) {
  return String(v ?? '').toLowerCase().replace(/ё/g, 'е');
}

function pushBarcodeValues(values, list) {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (item == null) continue;
    if (typeof item === 'string' || typeof item === 'number') {
      values.push(item);
      continue;
    }
    if (typeof item === 'object') values.push(item.barcode);
  }
}

function collectSearchHaystack(row, extra = null) {
  const values = [
    row?.productName,
    row?.sku,
    row?.supplySku,
    row?.barcode,
    extra?.name,
    extra?.sku,
    extra?.barcode,
  ];
  pushBarcodeValues(values, row?.barcodes);
  pushBarcodeValues(values, extra?.barcodes);
  return values;
}

export function rowMatchesPurchaseSearch(row, search, extra = null) {
  const needle = normalizeSearchText(search).trim();
  if (!needle) return true;
  return collectSearchHaystack(row, extra).some((v) => normalizeSearchText(v).includes(needle));
}

function rowSupplierId(row) {
  if (row?.supplierId == null || row.supplierId === '') return null;
  const n = Number(row.supplierId);
  return Number.isFinite(n) ? n : null;
}

/**
 * Фильтр по поставщику карточки товара.
 * Комплект: если поставщик у шапки — весь комплект; иначе — шапка + совпавшие комплектующие.
 */
export function filterPurchaseRowsBySupplier(rows, supplierId) {
  if (supplierId == null || supplierId === '') return rows;
  const filterSid = Number(supplierId);
  if (!Number.isFinite(filterSid)) return rows;
  const out = [];
  for (const g of partitionPurchaseGroups(rows)) {
    if (g.header) {
      const headerMatches = rowSupplierId(g.header) === filterSid;
      if (headerMatches) {
        out.push(g.header, ...g.components);
        continue;
      }
      const comps = g.components.filter((c) => rowSupplierId(c) === filterSid);
      if (comps.length) out.push(g.header, ...comps);
      continue;
    }
    const row = g.components[0];
    if (row && rowSupplierId(row) === filterSid) out.push(row);
  }
  return out;
}

/** Строки, где после недозакупки ещё нужно поправить количество в поставках. Комплект остаётся целиком. */
export function filterPurchaseRowsNeedingSupplyFix(rows) {
  const out = [];
  for (const g of partitionPurchaseGroups(rows)) {
    if (!groupNeedsSupplyFix(g)) continue;
    if (g.header) out.push(g.header, ...g.components);
    else out.push(...g.components);
  }
  return out;
}

/** Поиск по названию, артикулу и штрихкоду; комплект показывается целиком, если совпала любая его строка. */
export function filterPurchaseRows(rows, search) {
  const needle = normalizeSearchText(search).trim();
  if (!needle) return rows;
  const out = [];
  for (const g of partitionPurchaseGroups(rows)) {
    const groupRows = g.header ? [g.header, ...g.components] : g.components;
    if (groupRows.some((r) => rowMatchesPurchaseSearch(r, needle))) out.push(...groupRows);
  }
  return out;
}

/** Количество комплектов в поставке по введённому количеству комплектующего. */
export function componentQtyToKitUnits(componentQty, perKit) {
  const per = Math.max(1, Number(perKit) || 1);
  const q = Math.max(0, Number(componentQty) || 0);
  if (q === 0) return 0;
  return Math.ceil(q / per);
}

export function kitUnitsToComponentQty(kitQty, perKit) {
  return Math.max(0, Number(kitQty) || 0) * Math.max(1, Number(perKit) || 1);
}

export async function copyTextToClipboard(text) {
  const value = String(text || '').trim();
  if (!value) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const el = document.createElement('textarea');
    el.value = value;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.left = '-9999px';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function getPurchaseRowDisplayName(row) {
  const raw = String(row?.productName ?? '').trim();
  if (!raw) return '—';
  const first = raw.split(/\r?\n/)[0].trim() || '—';
  if (row?.rowType === 'kit' || row?.isKitHeader) {
    return first;
  }
  if (row?.rowType === 'component') {
    return first;
  }
  return first;
}

/**
 * Схлопнуть строки предпросмотра закупки по productId (один товар из разных комплектов → одна строка).
 * @param {object[]} rows
 * @param {Record<string, { productId?: number, name?: string, sku?: string, cost?: number }>} [overrideByKey]
 */
export function collapsePurchaseRowsByProduct(rows, overrideByKey = {}) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const override = overrideByKey?.[row.key];
    const productId = Number(override?.productId ?? row.productId);
    if (!Number.isFinite(productId) || productId < 1) continue;
    const key = `p:${productId}`;
    const rem = Math.max(0, Number(row.remainingToPurchase ?? row.toPurchase) || 0);
    const need = Math.max(0, Number(row.supplyQtyTotal) || 0);
    const purchased = Math.max(0, Number(row.purchasedQty) || 0);
    const reserved = reservedForPurchaseSupplies(row);
    const part = { rowKey: row.key, remaining: rem };
    if (!map.has(key)) {
      map.set(key, {
        ...row,
        key,
        productId,
        productName: override?.name || row.productName,
        sku: override?.sku || row.sku,
        cost: override?.cost != null ? Number(override.cost) : row.cost,
        rowType: 'plain',
        isKitComponentRow: false,
        isKitHeader: false,
        kitSources: [],
        sourceKeys: [row.key],
        sourceParts: [part],
        remainingToPurchase: rem,
        toPurchase: rem,
        supplyQtyTotal: need,
        purchasedQty: purchased,
        reservedForSupplies: reserved,
        reserveIsRowTotal: true,
        supplyCells: undefined,
      });
    } else {
      const agg = map.get(key);
      agg.sourceKeys.push(row.key);
      agg.sourceParts.push(part);
      agg.remainingToPurchase += rem;
      agg.toPurchase += rem;
      agg.supplyQtyTotal += need;
      agg.purchasedQty += purchased;
      agg.reservedForSupplies += reserved;
      if (override?.name) agg.productName = override.name;
      if (override?.sku) agg.sku = override.sku;
      if (override?.cost != null) agg.cost = Number(override.cost);
    }
  }
  return [...map.values()];
}

/**
 * Распределить итоговое qty схлопнутой строки по исходным rowKey (FIFO по remaining).
 * @returns {{ rowKey: string, productId: number, quantity: number }[]}
 */
export function expandCollapsedPurchaseItems(collapsedRows, qtyByKey, overrideByKey = {}) {
  const items = [];
  for (const row of Array.isArray(collapsedRows) ? collapsedRows : []) {
    const raw = qtyByKey?.[row.key];
    let left =
      raw === '' || raw == null
        ? 0
        : Math.max(0, Math.min(99999, Math.floor(Number(raw)) || 0));
    if (left < 1) continue;
    const productId = Number(overrideByKey?.[row.key]?.productId ?? row.productId);
    if (!Number.isFinite(productId) || productId < 1) continue;
    const parts =
      Array.isArray(row.sourceParts) && row.sourceParts.length
        ? row.sourceParts
        : (row.sourceKeys || [row.key]).map((rowKey) => ({ rowKey, remaining: left }));
    for (let i = 0; i < parts.length; i += 1) {
      if (left < 1) break;
      const part = parts[i];
      const rowKey = String(part?.rowKey || '').trim();
      if (!rowKey) continue;
      const rem = Math.max(0, Number(part?.remaining) || 0);
      const isLast = i === parts.length - 1;
      const take = isLast ? left : Math.min(left, rem);
      if (take < 1) continue;
      items.push({ rowKey, productId, quantity: take });
      left -= take;
    }
    if (left > 0 && parts[0]?.rowKey) {
      const first = items.find((it) => it.rowKey === String(parts[0].rowKey));
      if (first) first.quantity += left;
      else items.push({ rowKey: String(parts[0].rowKey), productId, quantity: left });
    }
  }
  return items;
}

/**
 * Сколько исходных строк не закрыли закупкой в предпросмотре.
 * Сначала закрываем remaining по FIFO, остаток каждой части — недозакупка.
 * @returns {{ rowKey: string, productId: number, quantity: number }[]}
 */
export function shortfallCollapsedPurchaseItems(collapsedRows, qtyByKey, overrideByKey = {}) {
  const items = [];
  for (const row of Array.isArray(collapsedRows) ? collapsedRows : []) {
    const raw = qtyByKey?.[row.key];
    let left =
      raw === '' || raw == null
        ? 0
        : Math.max(0, Math.min(99999, Math.floor(Number(raw)) || 0));
    const productId = Number(overrideByKey?.[row.key]?.productId ?? row.productId);
    if (!Number.isFinite(productId) || productId < 1) continue;
    const parts =
      Array.isArray(row.sourceParts) && row.sourceParts.length
        ? row.sourceParts
        : (row.sourceKeys || [row.key]).map((rowKey) => ({
            rowKey,
            remaining: Math.max(0, Number(row.remainingToPurchase ?? row.toPurchase) || 0),
          }));
    for (const part of parts) {
      const rowKey = String(part?.rowKey || '').trim();
      if (!rowKey) continue;
      const rem = Math.max(0, Number(part?.remaining) || 0);
      const take = Math.min(left, rem);
      left -= take;
      const short = rem - take;
      if (short > 0) items.push({ rowKey, productId, quantity: short });
    }
  }
  return items;
}

export function sortPurchaseRows(rows) {
  return [...rows].sort((a, b) => {
    const aDone = a.toPurchase === 0;
    const bDone = b.toPurchase === 0;
    if (aDone !== bDone) return aDone ? 1 : -1;
    return comparePurchaseRowsBySku(a, b);
  });
}

/** Итоговый список к закупке: нулевые вниз, остальные по артикулу. */
export function sortCollapsedPurchasePreview(rows) {
  return [...(Array.isArray(rows) ? rows : [])].sort((a, b) => {
    const aNeed = (Number(a.remainingToPurchase) || 0) > 0 ? 0 : 1;
    const bNeed = (Number(b.remainingToPurchase) || 0) > 0 ? 0 : 1;
    if (aNeed !== bNeed) return aNeed - bNeed;
    return comparePurchaseRowsBySku(a, b);
  });
}

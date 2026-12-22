/**
 * Расчёт закупки по выбранным поставкам FBO.
 * Комплекты в поставке раскрываются в комплектующие (закупаем детали, не SKU комплекта).
 * Готовые комплекты на складе списания закрывают поставку: детали под них не закупаем.
 */

import { query } from '../config/database.js';
import fboSupplyReserveService, {
  batchGetSupplyItemOnHandReserve,
} from './fboSupplyReserve.service.js';

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isNaN(n) ? null : n;
}

function normalizeSupplyIds(ids) {
  const list = Array.isArray(ids) ? ids : [];
  const out = [];
  for (const raw of list) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

function trimText(value) {
  return value != null ? String(value).trim() : '';
}

export function marketplaceShortLabel(marketplace) {
  const key = trimText(marketplace).toLowerCase();
  if (key === 'ym' || key === 'yandex' || key === 'yandex_market') return 'ЯМ';
  if (key === 'wb' || key === 'wildberries') return 'WB';
  if (key === 'ozon') return 'Ozon';
  return key;
}

/** Кластер размещения: у Яндекса его часто нет, тогда берём склад назначения. */
export function resolvePurchaseCalcPlacementCluster(row) {
  const cluster = trimText(row?.placement_cluster ?? row?.placementCluster);
  if (cluster) return cluster;
  const mp = trimText(row?.marketplace).toLowerCase();
  const warehouse = trimText(row?.marketplace_warehouse_name ?? row?.marketplaceWarehouseName);
  if ((mp === 'ym' || mp === 'yandex' || mp === 'yandex_market') && warehouse) return warehouse;
  return '';
}

export function formatPurchaseCalcSupplyLabel({
  marketplace,
  placementCluster,
  externalShipmentNumber,
  name,
  id,
} = {}) {
  const parts = [
    marketplaceShortLabel(marketplace) || null,
    trimText(placementCluster) || null,
    trimText(externalShipmentNumber) || null,
  ].filter(Boolean);
  if (parts.length) return parts.join(' · ');
  return trimText(name) || (id != null ? `Поставка #${id}` : 'Поставка');
}

async function loadOurWarehouse(profileId, warehouseId) {
  const id = Number(warehouseId);
  const pid = normalizeProfileId(profileId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const r = await query(
    `SELECT id, COALESCE(NULLIF(TRIM(name), ''), NULLIF(TRIM(address), ''), 'Склад #' || id::text) AS label
     FROM warehouses
     WHERE id = $1 AND type = 'warehouse'
       AND ($2::bigint IS NULL OR profile_id = $2)`,
    [id, pid]
  );
  return r.rows?.[0] ? { id: Number(r.rows[0].id), label: r.rows[0].label } : null;
}

async function sharedSupplyWarehouse(profileId, supplyIds) {
  const ids = normalizeSupplyIds(supplyIds);
  const pid = normalizeProfileId(profileId);
  if (!ids.length) return null;
  const r = await query(
    `SELECT DISTINCT deduction_warehouse_id AS id
     FROM fbo_supplies
     WHERE id = ANY($1::bigint[])
       AND deduction_warehouse_id IS NOT NULL
       AND ($2::bigint IS NULL OR profile_id = $2)`,
    [ids, pid]
  );
  const warehouseIds = (r.rows || []).map((row) => Number(row.id)).filter((n) => n > 0);
  if (warehouseIds.length !== 1) return null;
  return loadOurWarehouse(pid, warehouseIds[0]);
}

async function loadKitComponentsByKitId(kitProductIds) {
  const map = new Map();
  if (!kitProductIds.length) return map;
  const r = await query(
    `SELECT kit_product_id, component_product_id, quantity
     FROM kit_components
     WHERE kit_product_id = ANY($1::bigint[])
     ORDER BY kit_product_id, id`,
    [kitProductIds]
  );
  for (const row of r.rows || []) {
    const kitId = Number(row.kit_product_id);
    if (!map.has(kitId)) map.set(kitId, []);
    map.get(kitId).push({
      component_product_id: Number(row.component_product_id),
      quantity: Math.max(1, parseInt(row.quantity, 10) || 1),
    });
  }
  return map;
}

async function loadProductInfoById(productIds) {
  const map = new Map();
  if (!productIds.length) return map;
  const r = await query(
    `SELECT id, name, sku, COALESCE(cost, 0)::numeric AS cost, supplier_id
     FROM products
     WHERE id = ANY($1::bigint[])`,
    [productIds]
  );
  for (const row of r.rows || []) {
    map.set(Number(row.id), {
      name: row.name,
      sku: row.sku,
      cost: Number(row.cost) || 0,
      supplierId: row.supplier_id != null ? Number(row.supplier_id) : null,
    });
  }
  return map;
}


function toSupplyCellPart(meta) {
  return {
    supplyItemId: meta.supplyItemId,
    quantity: meta.quantity,
    kitProductId: meta.kitProductId,
    perKit: meta.perKit,
  };
}

function mergeSupplyCell(existing, meta) {
  if (!existing) {
    return { ...meta, isKitComponent: true };
  }
  if (
    existing.isKitComponent &&
    !existing.parts &&
    existing.supplyItemId === meta.supplyItemId &&
    existing.kitProductId === meta.kitProductId
  ) {
    return { ...existing, quantity: meta.quantity, perKit: meta.perKit };
  }
  const parts = existing.parts || [toSupplyCellPart(existing)];
  const idx = parts.findIndex(
    (p) => p.supplyItemId === meta.supplyItemId && p.kitProductId === meta.kitProductId
  );
  if (idx >= 0) {
    parts[idx] = toSupplyCellPart(meta);
  } else {
    parts.push(toSupplyCellPart(meta));
  }
  return { isKitComponent: true, parts, multiSource: parts.length > 1 };
}

function computeSupplyComponentQtyTotal(row) {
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

function rowPerKitFromCells(row) {
  let max = 1;
  for (const cell of Object.values(row.supplyCells || {})) {
    if (cell?.isKitComponent && cell.perKit) {
      max = Math.max(max, Number(cell.perKit) || 1);
    }
  }
  return max;
}

/**
 * Сколько штук комплектующей закрывают готовые комплекты.
 * Комплект на складе списания уже можно отдать в поставку, детали под него не закупаем.
 */
export function coveredComponentQtyByWholeKits(row) {
  if (!row || (row.rowType !== 'component' && row.kitProductId == null)) return 0;
  const kitsAvailable = Math.max(0, Math.floor(Number(row.wholeKitAvailable) || 0));
  if (kitsAvailable <= 0) return 0;
  const perKit = Math.max(1, Number(row.perKit) || rowPerKitFromCells(row) || 1);
  const componentNeed = Math.max(0, computeSupplyComponentQtyTotal(row));
  const kitNeed = Math.floor(componentNeed / perKit);
  return Math.min(kitNeed, kitsAvailable) * perKit;
}

function ensureProductRow(rowMap, key, init) {
  if (!rowMap.has(key)) {
    const onHand = Math.max(0, Number(init.onHand) || 0);
    const stockForPurchase = Math.max(
      onHand,
      Number(init.stockForPurchase != null ? init.stockForPurchase : onHand) || 0
    );
    rowMap.set(key, {
      key,
      productId: init.productId,
      supplyItemIds: [],
      productName: init.productName,
      sku: init.sku,
      supplySku: init.supplySku || null,
      barcode: init.barcode,
      cost: init.cost,
      onHand,
      /** Свободные + резерв этих поставок — база для «к закупке». */
      stockForPurchase,
      /** Заполнится по строкам поставки: резерв именно этих грузовых строк, не весь товар. */
      reservedForSupplies: 0,
      incoming: init.incoming,
      incomingTotal: init.incomingTotal ?? init.incoming,
      supplyQty: {},
      supplyCells: {},
      supplyQtyTotal: 0,
      kitSources: [],
    });
  }
  return rowMap.get(key);
}

function addPlainSupplyLine(agg, supplyId, supplyItemId, qty) {
  const prevQty = agg.supplyQty[supplyId] || 0;
  agg.supplyQty[supplyId] = prevQty + qty;
  if (!agg.supplyCells[supplyId]) {
    agg.supplyCells[supplyId] = { supplyItemId, quantity: qty };
  } else {
    agg.supplyCells[supplyId].quantity += qty;
  }
  agg.supplyItemIds.push(supplyItemId);
}

function mergeKitHeaderCell(existing, meta) {
  if (!existing) {
    return { supplyItemId: meta.supplyItemId, quantity: meta.quantity, isKitLine: true };
  }
  if (
    !existing.parts &&
    existing.supplyItemId === meta.supplyItemId
  ) {
    return { ...existing, quantity: (Number(existing.quantity) || 0) + meta.quantity };
  }
  const parts = existing.parts || [
    { supplyItemId: existing.supplyItemId, quantity: existing.quantity },
  ];
  const idx = parts.findIndex((p) => p.supplyItemId === meta.supplyItemId);
  if (idx >= 0) {
    parts[idx] = {
      supplyItemId: meta.supplyItemId,
      quantity: (Number(parts[idx].quantity) || 0) + meta.quantity,
    };
  } else {
    parts.push({ supplyItemId: meta.supplyItemId, quantity: meta.quantity });
  }
  const totalQty = parts.reduce((s, p) => s + (Number(p.quantity) || 0), 0);
  return {
    isKitLine: true,
    parts,
    multiSource: parts.length > 1,
    supplyItemId: parts[0].supplyItemId,
    quantity: totalQty,
  };
}

function addKitLine(
  kitHeaderMap,
  productRowMap,
  {
    supplyId,
    supplyItemId,
    kitProductId,
    kitQty,
    kitLabel,
    kitSku,
    kitSupplySku,
    components,
    productInfoById,
    onHandByProduct,
    availableForPurchaseByProduct,
    incomingByProduct,
    incomingTotalByProduct,
    wholeKitAvailable = 0,
  }
) {
  if (!kitHeaderMap.has(kitProductId)) {
    kitHeaderMap.set(kitProductId, {
      key: `kit:p:${kitProductId}`,
      rowType: 'kit',
      kitProductId,
      productName: kitLabel,
      sku: kitSku || null,
      supplySku: kitSupplySku || null,
      supplyQty: {},
      supplyCells: {},
      supplyItemIds: [],
      wholeKitAvailable: Math.max(0, Math.floor(Number(wholeKitAvailable) || 0)),
    });
  }
  const header = kitHeaderMap.get(kitProductId);
  header.wholeKitAvailable = Math.max(
    Number(header.wholeKitAvailable) || 0,
    Math.max(0, Math.floor(Number(wholeKitAvailable) || 0))
  );
  if (!header.supplySku && kitSupplySku) header.supplySku = kitSupplySku;
  header.supplyQty[supplyId] = (Number(header.supplyQty[supplyId]) || 0) + kitQty;
  header.supplyCells[supplyId] = mergeKitHeaderCell(header.supplyCells[supplyId], {
    supplyItemId,
    quantity: kitQty,
  });
  if (!header.supplyItemIds.includes(supplyItemId)) {
    header.supplyItemIds.push(supplyItemId);
  }

  for (const comp of components) {
    const compId = comp.component_product_id;
    const perKit = comp.quantity;
    const componentQty = kitQty * perKit;
    const info = productInfoById.get(compId) || {};
    // Отдельная строка на пару «комплект + комплектующий» — одинаковый SKU в разных комплектах не сливается.
    const compKey = `kit:${kitProductId}:p:${compId}`;
    const agg = ensureProductRow(productRowMap, compKey, {
      productId: compId,
      productName: info.name || `Товар #${compId}`,
      sku: info.sku || null,
      barcode: null,
      cost: info.cost ?? 0,
      onHand: onHandByProduct.get(compId) ?? 0,
      stockForPurchase:
        availableForPurchaseByProduct?.get(compId) ?? onHandByProduct.get(compId) ?? 0,
      incoming: incomingByProduct.get(compId) ?? 0,
      incomingTotal:
        incomingTotalByProduct?.get(compId) ?? incomingByProduct.get(compId) ?? 0,
    });
    agg.rowType = 'component';
    agg.kitProductId = kitProductId;
    agg.parentKey = header.key;
    agg.kitSources = [{ kitProductId, label: kitLabel }];
    agg.wholeKitAvailable = Math.max(0, Math.floor(Number(wholeKitAvailable) || 0));
    agg.perKit = Math.max(1, Number(perKit) || 1);
    const prevQty = agg.supplyQty[supplyId] || 0;
    agg.supplyQty[supplyId] = prevQty + componentQty;
    agg.supplyCells[supplyId] = mergeSupplyCell(agg.supplyCells[supplyId], {
      supplyItemId,
      quantity: kitQty,
      kitProductId,
      perKit,
    });
    if (!agg.supplyItemIds.includes(supplyItemId)) {
      agg.supplyItemIds.push(supplyItemId);
    }
  }
}

function finalizeKitHeaderRow(header) {
  const supplyQtyTotal = Object.values(header.supplyQty || {}).reduce(
    (s, v) => s + (Number(v) || 0),
    0
  );
  return {
    ...header,
    rowType: 'kit',
    isKitHeader: true,
    supplyQtyTotal,
    onHand: Math.max(0, Math.floor(Number(header.wholeKitAvailable) || 0)),
    incoming: null,
    cost: null,
    toPurchase: 0,
    lineCostTotal: 0,
    perKit: null,
    isKitComponentRow: false,
    wholeKitAvailable: Math.max(0, Math.floor(Number(header.wholeKitAvailable) || 0)),
  };
}

function finalizePurchaseRow(r) {
  for (const [supplyId, cell] of Object.entries(r.supplyCells || {})) {
    if (!cell?.isKitComponent) continue;
    const perKit = Math.max(1, Number(cell.perKit) || 1);
    const kitUnits = Number(cell.quantity) || 0;
    const componentQty = kitUnits * perKit;
    const stored = Number(r.supplyQty[supplyId]) || 0;
    if (!stored || stored === kitUnits) {
      r.supplyQty[supplyId] = componentQty;
    }
  }
  const isKitComponentRow = r.rowType === 'component' || (r.kitSources?.length ?? 0) > 0;
  const perKit = isKitComponentRow ? rowPerKitFromCells(r) : 1;
  r.supplyQtyTotal = computeSupplyComponentQtyTotal(r);
  const stockForPurchase = Math.max(
    0,
    Number(r.stockForPurchase != null ? r.stockForPurchase : r.onHand) || 0
  );
  const coveredByWholeKits = coveredComponentQtyByWholeKits({ ...r, perKit });
  const available =
    r._availableForPurchase != null
      ? Math.max(0, Number(r._availableForPurchase) || 0)
      : stockForPurchase + (Number(r.incoming) || 0) + coveredByWholeKits;
  const toPurchase = Math.max(0, r.supplyQtyTotal - available);
  const lineCostTotal = Math.round(toPurchase * r.cost * 100) / 100;
  const incoming = Number(r.incoming) || 0;
  const incomingTotal = Math.max(incoming, Number(r.incomingTotal) || 0);
  const reservedForSupplies = 0;
  return {
    ...r,
    rowType: r.rowType || (isKitComponentRow ? 'component' : 'plain'),
    isKitComponentRow,
    perKit,
    incoming,
    incomingTotal,
    reservedForSupplies,
    coveredByWholeKits,
    toPurchase,
    lineCostTotal,
  };
}

/**
 * Один артикул в нескольких строках расчёта: комплекты и отдельная поставка
 * делят общее наличие и путь, а не получают их целиком.
 */
export function allocateSharedStockAcrossProductRows(rawRows) {
  const byPid = new Map();
  for (const r of rawRows) {
    if (r?.rowType === 'kit' || r?.isKitHeader || r?.productId == null) continue;
    const pid = Number(r.productId);
    if (!Number.isFinite(pid) || pid < 1) continue;
    if (!byPid.has(pid)) byPid.set(pid, []);
    byPid.get(pid).push(r);
  }
  for (const rows of byPid.values()) {
    if (rows.length <= 1) continue;
    const stock0 = Math.max(
      0,
      Number(
        rows[0].stockForPurchase != null ? rows[0].stockForPurchase : rows[0].onHand
      ) || 0
    );
    const pool = Math.max(0, stock0 + (Number(rows[0].incoming) || 0));
    rows.sort((a, b) => {
      const ka = Number(a.kitProductId) || 0;
      const kb = Number(b.kitProductId) || 0;
      if (ka !== kb) return ka - kb;
      return String(a.key || '').localeCompare(String(b.key || ''));
    });
    let remaining = pool;
    for (const r of rows) {
      // Готовые комплекты закрывают свою строку и не забирают общий остаток комплектующих.
      const covered = coveredComponentQtyByWholeKits(r);
      const need = Math.max(0, computeSupplyComponentQtyTotal(r) - covered);
      const take = Math.min(need, remaining);
      remaining -= take;
      r._availableForPurchase = covered + take;
    }
  }
}

function isRowFullyCleared(row) {
  if (!row) return true;
  return (Number(row.supplyQtyTotal) || 0) === 0;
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

/** Очищенные (все поставки = 0) вниз; внутри блоков — по имени. */
function sortPurchaseDisplayRows(rows) {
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

  groups.sort((a, b) => {
    const aDone = groupFullyCleared(a);
    const bDone = groupFullyCleared(b);
    if (aDone !== bDone) return aDone ? 1 : -1;
    const aName = a.header?.productName || a.components[0]?.productName || '';
    const bName = b.header?.productName || b.components[0]?.productName || '';
    return String(aName).localeCompare(String(bName), 'ru');
  });

  const out = [];
  for (const g of groups) {
    if (g.header) out.push(g.header);
    out.push(...g.components);
  }
  return out;
}

function componentBelongsToKit(row, kitProductId) {
  const kid = Number(kitProductId);
  if (!Number.isFinite(kid)) return false;
  return Number(row.kitProductId) === kid;
}

function supplyCellItemIds(cell) {
  if (!cell) return [];
  if (Array.isArray(cell.parts) && cell.parts.length) {
    return cell.parts.map((p) => p?.supplyItemId).filter((id) => id != null && id !== '');
  }
  return cell.supplyItemId != null && cell.supplyItemId !== '' ? [cell.supplyItemId] : [];
}

/**
 * Резерв строки — тот же, что на карточке поставки: с наличия и с открытой закупки.
 * Комплектующие комплекта остаются по журналу своего товара.
 */
async function attachSupplyLineReserve(rows, warehouseId, profileId) {
  const itemIds = [];
  for (const row of rows) {
    for (const cell of Object.values(row.supplyCells || {})) {
      itemIds.push(...supplyCellItemIds(cell));
    }
  }
  const productIds = [
    ...new Set(
      (rows || [])
        .map((row) => Number(row.productId))
        .filter((id) => Number.isFinite(id) && id > 0)
    ),
  ];
  const [byItemProduct, breakdown] = await Promise.all([
    batchGetSupplyItemOnHandReserve(itemIds, warehouseId),
    productIds.length
      ? fboSupplyReserveService._computeReserveBreakdownByItem(productIds, { profileId })
      : Promise.resolve(new Map()),
  ]);
  for (const row of rows) {
    if (row.rowType === 'kit' || row.isKitHeader || row.productId == null) {
      row.reservedForSupplies = 0;
      row.reservedFromIncoming = 0;
      continue;
    }
    const productId = Number(row.productId);
    let total = 0;
    let path = 0;
    for (const cell of Object.values(row.supplyCells || {})) {
      let reserved = 0;
      let incoming = 0;
      for (const itemId of supplyCellItemIds(cell)) {
        const shown = cell?.isKitComponent ? null : breakdown.get(String(itemId));
        if (shown) {
          reserved += Number(shown.reservedFromStock) || 0;
          incoming += Number(shown.reservedFromIncoming) || 0;
        } else {
          reserved += byItemProduct.get(`${itemId}:${productId}`) || 0;
        }
      }
      cell.reserved = reserved;
      cell.reservedIncoming = incoming;
      total += reserved;
      path += incoming;
    }
    row.reservedForSupplies = total;
    row.reservedFromIncoming = path;
  }
}

function buildPurchaseDisplayRows(kitHeaderMap, productRowMap) {
  const rawRows = [...productRowMap.values()].map((r) => {
    const hasKitSources = (r.kitSources?.length ?? 0) > 0;
    return {
      ...r,
      rowType: hasKitSources || r.rowType === 'component' ? 'component' : r.rowType || 'plain',
    };
  });
  allocateSharedStockAcrossProductRows(rawRows);

  const productRows = rawRows.map((r) => finalizePurchaseRow(r));

  const componentRows = productRows.filter((r) => r.rowType === 'component');
  const plainRows = productRows
    .filter((r) => r.rowType !== 'component')
    .sort((a, b) =>
      String(a.productName || a.sku || '').localeCompare(String(b.productName || b.sku || ''), 'ru')
    );

  const kitHeaders = [...kitHeaderMap.values()]
    .map(finalizeKitHeaderRow)
    .sort((a, b) =>
      String(a.productName || a.sku || '').localeCompare(String(b.productName || b.sku || ''), 'ru')
    );

  const emittedKeys = new Set();
  const rows = [];
  for (const header of kitHeaders) {
    const comps = componentRows
      .filter((r) => componentBelongsToKit(r, header.kitProductId) && !emittedKeys.has(r.key))
      .sort((a, b) =>
        String(a.productName || a.sku || '').localeCompare(String(b.productName || b.sku || ''), 'ru')
      );
    if (!comps.length) continue;
    rows.push(header);
    for (const c of comps) {
      emittedKeys.add(c.key);
      rows.push(c);
    }
  }
  for (const c of componentRows) {
    if (!emittedKeys.has(c.key)) rows.push(c);
  }
  rows.push(...plainRows);
  return sortPurchaseDisplayRows(rows);
}

function rowSupplierId(row) {
  if (row?.supplierId == null || row.supplierId === '') return null;
  const n = Number(row.supplierId);
  return Number.isFinite(n) ? n : null;
}

/**
 * Оставить строки выбранного поставщика.
 * Комплект попадает в выборку, если:
 * — у карточки комплекта (шапки) тот же поставщик → весь комплект с комплектующими;
 * — или у комплектующей тот же поставщик → шапка + совпавшие комплектующие.
 */
function filterRowsBySupplier(rows, filterSid) {
  if (filterSid == null) return rows;
  const out = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i];
    if (row.isKitHeader || row.rowType === 'kit') {
      const header = row;
      i += 1;
      const allComps = [];
      while (i < rows.length && rows[i].rowType === 'component' && !rows[i].isKitHeader) {
        allComps.push(rows[i]);
        i += 1;
      }
      const headerMatches = rowSupplierId(header) === filterSid;
      if (headerMatches) {
        out.push(header, ...allComps);
        continue;
      }
      const comps = allComps.filter((c) => rowSupplierId(c) === filterSid);
      if (comps.length) out.push(header, ...comps);
      continue;
    }
    if (rowSupplierId(row) === filterSid) out.push(row);
    i += 1;
  }
  return out;
}

class FboSuppliesPurchaseCalcService {
  async assertSuppliesAccessible(supplyIds, { profileId } = {}) {
    const pid = normalizeProfileId(profileId);
    const ids = normalizeSupplyIds(supplyIds);
    if (!ids.length) {
      const err = new Error('Выберите хотя бы одну поставку');
      err.statusCode = 400;
      throw err;
    }
    const r = await query(
      `SELECT id FROM fbo_supplies
       WHERE id = ANY($1::bigint[]) AND ($2::bigint IS NULL OR profile_id = $2)`,
      [ids, pid]
    );
    if ((r.rows?.length ?? 0) !== ids.length) {
      const err = new Error('Часть поставок не найдена или недоступна');
      err.statusCode = 404;
      throw err;
    }
  }

  async resolveStockWarehouse(profileId, { warehouseId = null, supplyIds = [] } = {}) {
    const requested = Number(warehouseId);
    if (Number.isFinite(requested) && requested > 0) {
      const row = await loadOurWarehouse(profileId, requested);
      if (!row) {
        const err = new Error('Склад не найден');
        err.statusCode = 400;
        throw err;
      }
      return row;
    }
    return sharedSupplyWarehouse(profileId, supplyIds);
  }

  async calculate(supplyIds, { profileId, supplierId = null, warehouseId = null } = {}) {
    const pid = normalizeProfileId(profileId);
    const ids = normalizeSupplyIds(supplyIds);
    if (!ids.length) {
      const err = new Error('Выберите хотя бы одну поставку');
      err.statusCode = 400;
      throw err;
    }

    const fboWh = await this.resolveStockWarehouse(pid, { warehouseId, supplyIds: ids });
    if (!fboWh) {
      const err = new Error('Выберите склад: остатки и закупки в пути считаются по нему.');
      err.statusCode = 400;
      err.code = 'WAREHOUSE_REQUIRED';
      throw err;
    }

    const suppliesR = await query(
      `SELECT s.id, s.marketplace, s.external_shipment_number, s.name, s.placement_cluster,
              s.marketplace_warehouse_name, s.organization_id, o.name AS organization_name
       FROM fbo_supplies s
       LEFT JOIN organizations o ON o.id = s.organization_id
       WHERE s.id = ANY($1::bigint[])
         AND ($2::bigint IS NULL OR s.profile_id = $2)
       ORDER BY s.id`,
      [ids, pid]
    );
    if ((suppliesR.rows?.length ?? 0) !== ids.length) {
      const err = new Error('Часть поставок не найдена или недоступна');
      err.statusCode = 404;
      throw err;
    }

    const supplies = (suppliesR.rows || []).map((row) => {
      const marketplace = trimText(row.marketplace).toLowerCase() || null;
      const placementCluster = resolvePurchaseCalcPlacementCluster(row);
      const shipment = trimText(row.external_shipment_number);
      const name = trimText(row.name);
      const marketplaceLabel = marketplaceShortLabel(marketplace);
      const label = formatPurchaseCalcSupplyLabel({
        marketplace,
        placementCluster,
        externalShipmentNumber: shipment,
        name,
        id: row.id,
      });
      const titleParts = [
        marketplaceLabel || null,
        placementCluster ? `Кластер: ${placementCluster}` : null,
        shipment ? `№ ${shipment}` : null,
        name || null,
        `ID ${row.id}`,
      ].filter(Boolean);
      return {
        id: row.id,
        label,
        marketplace,
        marketplaceLabel: marketplaceLabel || null,
        placementCluster: placementCluster || null,
        marketplaceWarehouseName: trimText(row.marketplace_warehouse_name) || null,
        externalShipmentNumber: row.external_shipment_number,
        name: row.name,
        organizationId: row.organization_id,
        organizationName: row.organization_name,
        columnTitle: titleParts.join(' · '),
      };
    });

    const itemsR = await query(
      `SELECT i.id AS supply_item_id, i.fbo_supply_id, i.product_id, i.quantity, i.sku, i.barcode,
              COALESCE(p.name, i.name) AS product_name,
              COALESCE(p.cost, 0)::numeric AS cost
       FROM fbo_supply_items i
       LEFT JOIN products p ON p.id = i.product_id
       WHERE i.fbo_supply_id = ANY($1::bigint[])
       ORDER BY i.fbo_supply_id, i.id`,
      [ids]
    );

    const kitProductIds = [
      ...new Set(
        (itemsR.rows || [])
          .map((r) => r.product_id)
          .filter((id) => id != null)
          .map((id) => Number(id))
      ),
    ];
    const kitComponentsByKitId = await loadKitComponentsByKitId(kitProductIds);

    const componentIds = new Set();
    for (const comps of kitComponentsByKitId.values()) {
      for (const c of comps) componentIds.add(c.component_product_id);
    }

    const plainProductIds = [
      ...new Set(
        (itemsR.rows || [])
          .map((r) => r.product_id)
          .filter((id) => id != null)
          .map((id) => Number(id))
          .filter((id) => !(kitComponentsByKitId.get(id)?.length > 0))
      ),
    ];

    const stockProductIds = [...new Set([...plainProductIds, ...componentIds])];
    const kitIdsWithComponents = [...kitComponentsByKitId.keys()];
    const productInfoById = await loadProductInfoById([
      ...componentIds,
      ...plainProductIds,
      ...kitIdsWithComponents,
    ]);

    // onHand — свободный остаток на FBO (как «Доступно» в остатках).
    // availableForPurchase — свободные + резерв этих поставок (для «к закупке», без двойной закупки).
    // incoming — свободное «в пути» без покрытия других активных поставок FBO.
    // incomingTotal — весь незакрытый остаток открытых закупок (подсказка).
    const onHandByProduct = new Map();
    const availableForPurchaseByProduct = new Map();
    const incomingByProduct = new Map();
    const incomingTotalByProduct = new Map();
    const wholeKitAvailableByKit = new Map();
    for (const stockPid of stockProductIds) {
      onHandByProduct.set(stockPid, 0);
      availableForPurchaseByProduct.set(stockPid, 0);
      incomingByProduct.set(stockPid, 0);
      incomingTotalByProduct.set(stockPid, 0);
    }
    for (const kitId of kitIdsWithComponents) {
      wholeKitAvailableByKit.set(kitId, 0);
    }
    if (stockProductIds.length) {
      const [available, totalIncR] = await Promise.all([
        fboSupplyReserveService.getAvailableStockAndIncomingForPurchaseCalc(stockProductIds, {
          profileId: pid,
          warehouseId: fboWh.id,
          excludeSupplyIds: ids,
        }),
        query(
          `SELECT pi.product_id,
                  COALESCE(SUM(
                    GREATEST(0, COALESCE(pi.expected_quantity, 0) - COALESCE(pi.received_quantity, 0))
                  ), 0)::int AS pending
           FROM purchase_items pi
           INNER JOIN purchases p ON p.id = pi.purchase_id
           WHERE pi.product_id = ANY($1::bigint[])
             AND p.status = 'open'
             AND p.warehouse_id = $2
           GROUP BY pi.product_id`,
          [stockProductIds, fboWh.id]
        ),
      ]);
      for (const row of totalIncR.rows || []) {
        incomingTotalByProduct.set(
          Number(row.product_id),
          Math.max(0, Number(row.pending) || 0)
        );
      }
      for (const stockPid of stockProductIds) {
        const cell = available.get(stockPid);
        const freeOnHand = Math.max(0, Number(cell?.onHand) || 0);
        const forPurchase = Math.max(
          freeOnHand,
          Number(cell?.availableForPurchase) || 0
        );
        onHandByProduct.set(stockPid, freeOnHand);
        availableForPurchaseByProduct.set(stockPid, forPurchase);
        incomingByProduct.set(stockPid, Math.max(0, Number(cell?.incoming) || 0));
      }
    }
    if (kitIdsWithComponents.length) {
      const kitAvailable = await fboSupplyReserveService.getAvailableStockAndIncomingForPurchaseCalc(
        kitIdsWithComponents,
        {
          profileId: pid,
          warehouseId: fboWh.id,
          excludeSupplyIds: ids,
        }
      );
      for (const kitId of kitIdsWithComponents) {
        const cell = kitAvailable.get(kitId);
        const kits =
          Math.max(0, Number(cell?.availableForPurchase) || 0) +
          Math.max(0, Number(cell?.incoming) || 0);
        wholeKitAvailableByKit.set(kitId, kits);
      }
    }

    const kitHeaderMap = new Map();
    const productRowMap = new Map();

    for (const row of itemsR.rows || []) {
      const supplyId = Number(row.fbo_supply_id);
      const qty = Number(row.quantity) || 0;
      const productId = row.product_id != null ? Number(row.product_id) : null;
      const components = productId != null ? kitComponentsByKitId.get(productId) : null;

      if (components?.length) {
        const kitInfo = productInfoById.get(productId) || {};
        addKitLine(kitHeaderMap, productRowMap, {
          supplyId,
          supplyItemId: row.supply_item_id,
          kitProductId: productId,
          kitQty: qty,
          kitLabel: row.product_name || kitInfo.name || row.sku || `Комплект #${productId}`,
          kitSku: kitInfo.sku || row.sku || null,
          kitSupplySku: row.sku || null,
          components,
          productInfoById,
          onHandByProduct,
          availableForPurchaseByProduct,
          incomingByProduct,
          incomingTotalByProduct,
          wholeKitAvailable: wholeKitAvailableByKit.get(productId) || 0,
        });
        continue;
      }

      const key = productId != null ? `p:${productId}` : `item:${row.supply_item_id}`;
      const info = productId != null ? productInfoById.get(productId) : null;
      const agg = ensureProductRow(productRowMap, key, {
        productId,
        productName: row.product_name || info?.name,
        sku: info?.sku || row.sku,
        supplySku: row.sku || null,
        barcode: row.barcode,
        cost:
          productId != null
            ? Number(info?.cost ?? row.cost) || 0
            : Number(row.cost) || 0,
        onHand: productId != null ? onHandByProduct.get(productId) ?? 0 : 0,
        stockForPurchase:
          productId != null
            ? availableForPurchaseByProduct.get(productId) ??
              onHandByProduct.get(productId) ??
              0
            : 0,
        incoming: productId != null ? incomingByProduct.get(productId) ?? 0 : 0,
        incomingTotal:
          productId != null ? incomingTotalByProduct.get(productId) ?? 0 : 0,
      });
      if (!agg.rowType) agg.rowType = 'plain';
      addPlainSupplyLine(agg, supplyId, row.supply_item_id, qty);
    }

    const rows = buildPurchaseDisplayRows(kitHeaderMap, productRowMap);
    await attachSupplyLineReserve(rows, fboWh.id, pid);

    const filterSid =
      supplierId != null && supplierId !== '' && !Number.isNaN(Number(supplierId))
        ? Number(supplierId)
        : null;
    const rowsWithSupplier = rows.map((row) => {
      // У шапки комплекта productId нет — поставщик берём с kitProductId.
      const productId =
        row.productId != null
          ? Number(row.productId)
          : row.kitProductId != null
            ? Number(row.kitProductId)
            : null;
      const info = productId != null ? productInfoById.get(productId) : null;
      return {
        ...row,
        productId: row.productId != null ? Number(row.productId) : row.productId,
        supplierId: info?.supplierId ?? null,
      };
    });
    const filteredRows = filterRowsBySupplier(rowsWithSupplier, filterSid);

    const purchasableRows = filteredRows.filter((r) => r.rowType !== 'kit' && !r.isKitHeader);
    const totals = purchasableRows.reduce(
      (acc, r) => {
        acc.toPurchaseQty += r.toPurchase;
        acc.costSum += r.lineCostTotal;
        return acc;
      },
      { toPurchaseQty: 0, costSum: 0 }
    );
    totals.costSum = Math.round(totals.costSum * 100) / 100;

    const defaultOrganizationId = supplies.find((s) => s.organizationId)?.organizationId ?? null;

    return {
      fboWarehouse: fboWh,
      supplies,
      rows: filteredRows,
      totals,
      defaultOrganizationId,
      defaultWarehouseId: fboWh.id,
      supplierFilterId: filterSid,
    };
  }
}

export default new FboSuppliesPurchaseCalcService();

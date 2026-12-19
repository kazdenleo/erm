/**
 * Позиции заказа для UI сборки: для комплектов — строки по комплектующим (рекурсивно).
 */

import { query } from '../config/database.js';
import {
  getKitComponents,
  isKitProductId,
  findKitProductIdForMarketplaceOrder,
  getNetReservedForOrderProduct,
  getReservedKitUnitsFromComponentsForOrder,
  readKitPhysicalOnHandFromDb,
  aggregateKitComponents,
  flattenKitBomToLeaves,
} from './kitStock.service.js';
import {
  loadPackingDisplayAttributeId,
  loadProductAttributeDisplayMap,
} from '../utils/productAttributeDisplay.js';

async function loadProductBriefMap(productIds, { displayAttributeId = null } = {}) {
  const ids = [...new Set(productIds.filter((n) => Number.isFinite(n) && n > 0))];
  const map = new Map();
  if (!ids.length) return map;
  const r = await query(
    `SELECT id, sku, name FROM products WHERE id = ANY($1::bigint[])`,
    [ids]
  );
  const attrMap = await loadProductAttributeDisplayMap(ids, displayAttributeId);
  for (const row of r.rows || []) {
    const id = Number(row.id);
    map.set(id, {
      ...row,
      displayAttributeValue: attrMap.get(id) || null,
    });
  }
  return map;
}

async function withDisplayAttributeOpts(opts = {}) {
  if (opts.displayAttributeId !== undefined) return opts;
  const profileId = opts.profileId ?? null;
  const displayAttributeId = await loadPackingDisplayAttributeId(profileId);
  return { ...opts, displayAttributeId };
}

function briefAttrExtra(brief) {
  const v = brief?.displayAttributeValue;
  return v ? { displayAttributeValue: v } : {};
}

function orderRowToAssemblyItem(order, productId, productName, quantity, extra = {}) {
  const oid = order.orderId ?? order.order_id;
  const { displayAttributeValue, ...rest } = extra || {};
  return {
    productId,
    productName: productName || order.productName || order.product_name || '—',
    quantity: Math.max(1, parseInt(quantity, 10) || 1),
    offerId: order.offerId ?? order.offer_id ?? rest.offerId ?? null,
    orderLineId: oid != null ? String(oid) : null,
    displayAttributeValue: displayAttributeValue ?? null,
    ...rest,
  };
}

/**
 * Можно ли собрать этот уровень комплекта одним сканом SKU (целый комплект на полке).
 *
 * Важно: при скане штрихкода комплектующей (scannedProductId ≠ kitId) всегда разворачиваем
 * состав на всех уровнях. Иначе скан A даёт листья [A,B], а скан B может свернуть соседний
 * подкомплект в «целый SKU» → другой shape orderItems → на клиенте сбрасывается прогресс
 * и сборка зацикливается («отсканируйте первую снова»).
 */
async function canUseWholeKitAssemblyLine(kitId, kitsNeeded, order, opts = {}) {
  const scannedId = opts.scannedProductId != null ? Number(opts.scannedProductId) : NaN;
  const kitNum = Number(kitId);
  // Физический скан штрихкода этого SKU — одна строка сборки, даже если резерв на комплектующих.
  if (Number.isFinite(scannedId) && scannedId > 0 && Number.isFinite(kitNum) && scannedId === kitNum) {
    return true;
  }
  // Любой другой штрихкод в сессии скана — только разворот (стабильный состав между сканами).
  if (Number.isFinite(scannedId) && scannedId > 0) {
    return false;
  }

  const oid = Number(order?.id ?? order?.db_id);
  const mpLabel = order?.orderId ?? order?.order_id;
  let onKit = 0;
  let fromComp = 0;
  if (Number.isFinite(oid) && oid > 0) {
    onKit = await getNetReservedForOrderProduct(oid, kitId, mpLabel);
    fromComp = await getReservedKitUnitsFromComponentsForOrder(kitId, oid);
  }
  // Резерв на комплектующих — собираем по составу, не целым SKU.
  if (fromComp > 0) return false;

  const physical = await readKitPhysicalOnHandFromDb(kitId, null, {});
  const need = Math.max(1, parseInt(kitsNeeded, 10) || 1);
  if (physical < need) return false;

  // Целые комплекты на полке: один скан SKU комплекта (в т.ч. «x2» с qty>1 в BOM).
  if (onKit >= need) return true;
  return fromComp <= 0;
}

/**
 * Строки для скан-сборки: рекурсия по вложенным комплектам.
 * На каждом уровне — либо целый SKU (если на складе), либо разворот в состав.
 */
async function resolveKitAssemblyScanLines(kitId, kitsNeeded, order, opts = {}, rootKitId = null) {
  const root = rootKitId ?? kitId;
  const qty = Math.max(1, parseInt(kitsNeeded, 10) || 1);

  if (await canUseWholeKitAssemblyLine(kitId, qty, order, opts)) {
    const brief = await loadProductBriefMap([kitId], {
      displayAttributeId: opts.displayAttributeId,
    });
    const b = brief.get(kitId);
    const isRoot = kitId === root;
    return [
      orderRowToAssemblyItem(order, kitId, b?.name ?? '—', qty, {
        offerId: b?.sku ?? null,
        kitProductId: root,
        isKitWhole: isRoot,
        isSubKitWhole: !isRoot,
        subKitProductId: isRoot ? null : kitId,
        ...briefAttrExtra(b),
      }),
    ];
  }

  const aggregated = aggregateKitComponents(await getKitComponents(kitId));
  if (!aggregated.length) return [];

  const nameMap = await loadProductBriefMap(
    aggregated.map((c) => c.component_product_id),
    { displayAttributeId: opts.displayAttributeId }
  );
  const lines = [];

  for (const { component_product_id, quantity: perKit } of aggregated) {
    const lineQty = qty * Math.max(1, parseInt(perKit, 10) || 1);
    const compPid = Number(component_product_id);
    if (!Number.isFinite(compPid) || compPid < 1) continue;

    if (await isKitProductId(compPid)) {
      const subWhole = await canUseWholeKitAssemblyLine(compPid, lineQty, order, opts);

      if (subWhole) {
        const brief =
          nameMap.get(compPid) ??
          (
            await loadProductBriefMap([compPid], {
              displayAttributeId: opts.displayAttributeId,
            })
          ).get(compPid);
        lines.push(
          orderRowToAssemblyItem(order, compPid, brief?.name ?? '—', lineQty, {
            offerId: brief?.sku ?? null,
            kitProductId: root,
            isSubKitWhole: true,
            subKitProductId: compPid,
            ...briefAttrExtra(brief),
          })
        );
      } else {
        const subLines = await resolveKitAssemblyScanLines(compPid, lineQty, order, opts, root);
        for (const sl of subLines) {
          lines.push({
            ...sl,
            subKitProductId: sl.subKitProductId ?? compPid,
          });
        }
      }
    } else {
      const brief = nameMap.get(compPid);
      lines.push(
        orderRowToAssemblyItem(order, compPid, brief?.name ?? '—', lineQty, {
          offerId: brief?.sku ?? null,
          kitProductId: root,
          isKitComponent: true,
          subKitProductId: null,
          ...briefAttrExtra(brief),
        })
      );
    }
  }

  return lines;
}

/**
 * Развернуть заказ на комплект в строки для сканирования (рекурсивно).
 */
export async function expandKitOrderToAssemblyItems(order, kitProductId, opts = {}) {
  const kitId = Number(kitProductId);
  if (!Number.isFinite(kitId) || kitId < 1) return [];
  const orderQty = Math.max(1, parseInt(order.quantity, 10) || 1);
  const resolvedOpts = await withDisplayAttributeOpts(opts);
  return resolveKitAssemblyScanLines(kitId, orderQty, order, resolvedOpts);
}

/**
 * Строки сборки для заказа на комплект: целый SKU или разворот в комплектующие (рекурсивно).
 */
async function resolveKitAssemblyItems(order, kitProductId, opts = {}) {
  const kitId = Number(kitProductId);
  if (!Number.isFinite(kitId) || kitId < 1) return [];

  const resolvedOpts = await withDisplayAttributeOpts(opts);
  const orderQty = Math.max(1, parseInt(order.quantity, 10) || 1);
  const lines = await resolveKitAssemblyScanLines(kitId, orderQty, order, resolvedOpts);
  if (lines.length) return lines;

  const brief = await loadProductBriefMap([kitId], {
    displayAttributeId: resolvedOpts.displayAttributeId,
  });
  const b = brief.get(kitId);
  return [
    orderRowToAssemblyItem(order, kitId, b?.name ?? order.productName ?? order.product_name, orderQty, {
      offerId: b?.sku ?? order.offerId ?? order.offer_id ?? null,
      kitProductId: kitId,
      isKitWhole: true,
      ...briefAttrExtra(b),
    }),
  ];
}

/** Найти product_id комплекта для строки заказа (каталог или сопоставление МП). */
export async function resolveKitProductIdForOrder(order, ordersService, opts = {}) {
  if (!order) return null;

  let linePid = order.productId ?? order.product_id;
  if (linePid == null && ordersService) {
    linePid = await ordersService.resolveProductIdForAssemblyLine(order);
  }

  let kitId = null;
  const lineNum = linePid != null ? Number(linePid) : NaN;
  if (Number.isFinite(lineNum) && lineNum > 0) {
    if (await isKitProductId(lineNum)) {
      kitId = lineNum;
    } else {
      kitId = await findKitProductIdForMarketplaceOrder(lineNum, order);
    }
  }
  if (kitId == null || !(await isKitProductId(kitId))) {
    const byOrderSku = await findKitProductIdForMarketplaceOrder(0, order);
    if (byOrderSku != null && (await isKitProductId(byOrderSku))) {
      kitId = byOrderSku;
    } else {
      kitId = null;
    }
  }
  const scannedId = opts.scannedProductId != null ? Number(opts.scannedProductId) : NaN;
  if (kitId == null && Number.isFinite(scannedId) && scannedId > 0) {
    const byScan = await findKitProductIdForMarketplaceOrder(scannedId, order);
    if (byScan != null && (await isKitProductId(byScan))) {
      kitId = byScan;
    }
  }
  return kitId;
}

function articleFromOrderOrProduct(order, productBrief) {
  const sku = String(productBrief?.sku ?? '').trim();
  if (sku) return sku;
  const offer = String(order?.offerId ?? order?.offer_id ?? '').trim();
  if (offer) return offer;
  const ps = String(order?.productSku ?? order?.product_sku ?? '').trim();
  if (ps) return ps;
  const name = String(productBrief?.name ?? order?.productName ?? order?.product_name ?? '').trim();
  return name || '—';
}

/**
 * Состав для колонки «Состав»: листовой BOM (вложенные комплекты разворачиваются).
 * Дополнительно: productId, name, displayAttributeValue (атрибут «как упаковывать»).
 */
export async function buildAssemblyCompositionLinesForOrder(order, ordersService) {
  if (!order) return [];

  const resolvedOpts = await withDisplayAttributeOpts({
    profileId: order.profileId ?? order.profile_id ?? null,
  });
  const displayAttributeId = resolvedOpts.displayAttributeId ?? null;

  const kitId = await resolveKitProductIdForOrder(order, ordersService);
  if (kitId != null) {
    const orderQty = Math.max(1, parseInt(order.quantity, 10) || 1);
    const leaves = await flattenKitBomToLeaves(kitId, orderQty);
    if (leaves.length) {
      const nameMap = await loadProductBriefMap(
        leaves.map((l) => l.component_product_id),
        { displayAttributeId }
      );
      const kitBriefMap = await loadProductBriefMap([kitId], { displayAttributeId });
      const kitBrief = kitBriefMap.get(Number(kitId));
      order.isKit = true;
      order.is_kit = true;
      order.packingDisplayValue = kitBrief?.displayAttributeValue || null;
      order.packing_display_value = order.packingDisplayValue;
      return leaves.map((item) => {
        const brief = nameMap.get(Number(item.component_product_id));
        const article = articleFromOrderOrProduct(
          { offerId: brief?.sku ?? null },
          { sku: brief?.sku, name: brief?.name }
        );
        return {
          article,
          sku: brief?.sku ?? null,
          productId: Number(item.component_product_id) || null,
          product_id: Number(item.component_product_id) || null,
          name: brief?.name ?? null,
          productName: brief?.name ?? null,
          quantity: Math.max(1, Number(item.quantity) || 1),
          displayAttributeValue: brief?.displayAttributeValue || null,
          display_attribute_value: brief?.displayAttributeValue || null,
        };
      });
    }
  }

  let linePid = order.productId ?? order.product_id;
  if (linePid == null && ordersService) {
    linePid = await ordersService.resolveProductIdForAssemblyLine(order);
  }
  const pid = linePid != null ? Number(linePid) : NaN;
  const briefMap =
    Number.isFinite(pid) && pid > 0
      ? await loadProductBriefMap([pid], { displayAttributeId })
      : new Map();
  const brief = Number.isFinite(pid) && pid > 0 ? briefMap.get(pid) : null;
  order.isKit = false;
  order.is_kit = false;
  order.packingDisplayValue = brief?.displayAttributeValue || null;
  order.packing_display_value = order.packingDisplayValue;
  return [
    {
      article: articleFromOrderOrProduct(order, brief),
      sku: brief?.sku ?? null,
      productId: Number.isFinite(pid) && pid > 0 ? pid : null,
      product_id: Number.isFinite(pid) && pid > 0 ? pid : null,
      name: brief?.name ?? order.productName ?? order.product_name ?? null,
      productName: brief?.name ?? order.productName ?? order.product_name ?? null,
      quantity: Math.max(1, parseInt(order.quantity, 10) || 1),
      displayAttributeValue: brief?.displayAttributeValue || null,
      display_attribute_value: brief?.displayAttributeValue || null,
    },
  ];
}

/**
 * Собрать orderItems для ответа /assembly/find-by-barcode.
 */
export async function buildAssemblyOrderItems(order, ordersService, opts = {}) {
  if (!order) return [];

  const resolvedOpts = await withDisplayAttributeOpts(opts);
  const kitId = await resolveKitProductIdForOrder(order, ordersService, resolvedOpts);

  if (kitId != null) {
    const kitItems = await resolveKitAssemblyItems(order, kitId, resolvedOpts);
    if (kitItems.length) return kitItems;
  }

  let linePid = order.productId ?? order.product_id;
  if (linePid == null && ordersService) {
    linePid = await ordersService.resolveProductIdForAssemblyLine(order);
  }
  const resolvedPid = linePid != null ? linePid : null;
  const n = resolvedPid != null ? Number(resolvedPid) : NaN;
  const briefMap =
    Number.isFinite(n) && n > 0
      ? await loadProductBriefMap([n], { displayAttributeId: resolvedOpts.displayAttributeId })
      : new Map();
  const brief = Number.isFinite(n) && n > 0 ? briefMap.get(n) : null;
  return [
    orderRowToAssemblyItem(
      order,
      Number.isNaN(n) ? resolvedPid : n,
      order.productName || order.product_name || brief?.name,
      order.quantity ?? 1,
      briefAttrExtra(brief)
    ),
  ];
}

/**
 * Если все строки группы — один комплект (несколько артикулов WB в одной поставке), развернуть в комплектующие.
 */
async function tryExpandGroupAsSingleKit(groupOrders, ordersService, opts = {}) {
  const rows = Array.isArray(groupOrders) ? groupOrders : [];
  if (rows.length < 2) return null;

  let sharedKitId = null;
  for (const o of rows) {
    let linePid = o.productId ?? o.product_id;
    if (linePid == null && ordersService) {
      linePid = await ordersService.resolveProductIdForAssemblyLine(o);
    }
    const lineNum = linePid != null ? Number(linePid) : NaN;
    if (!Number.isFinite(lineNum) || lineNum < 1) return null;

    let kitId = null;
    if (await isKitProductId(lineNum)) {
      kitId = lineNum;
    } else {
      kitId = await findKitProductIdForMarketplaceOrder(lineNum, o);
    }
    if (kitId == null) return null;
    if (sharedKitId == null) sharedKitId = kitId;
    else if (sharedKitId !== kitId) return null;
  }

  if (sharedKitId == null) return null;
  const primary = rows.reduce((best, o) => {
    const q = Math.max(1, parseInt(o.quantity, 10) || 1);
    const bq = Math.max(1, parseInt(best?.quantity, 10) || 1);
    return q >= bq ? o : best;
  }, rows[0]);
  const kitItems = await resolveKitAssemblyItems(primary, sharedKitId, opts);
  return kitItems.length ? kitItems : null;
}

export async function buildAssemblyOrderItemsFromGroup(groupOrders, ordersService, opts = {}) {
  const rows = Array.isArray(groupOrders) ? groupOrders : [];
  if (!rows.length) return [];

  const resolvedOpts = await withDisplayAttributeOpts(opts);
  const asKit = await tryExpandGroupAsSingleKit(rows, ordersService, resolvedOpts);
  if (asKit?.length) return asKit;

  const items = [];
  for (const o of rows) {
    const part = await buildAssemblyOrderItems(o, ordersService, resolvedOpts);
    items.push(...part);
  }
  return items;
}

/**
 * Колонка «Состав» в списке сборки (для light-обогащения без полного reserveLines).
 * statuses — для каких статусов строить состав (собранные — только по запросу страницы сборки).
 */
export async function enrichOrdersAssemblyCompositionLines(
  orders,
  ordersService,
  { statuses = ['in_assembly'] } = {}
) {
  if (!Array.isArray(orders) || !orders.length || !ordersService) return;
  const wanted = new Set(statuses.map((s) => String(s).trim().toLowerCase()));
  const targets = orders.filter((o) => wanted.has(String(o?.status || '').trim().toLowerCase()));
  if (!targets.length) return;
  await Promise.all(
    targets.map(async (o) => {
      try {
        o.assemblyCompositionLines = await buildAssemblyCompositionLinesForOrder(o, ordersService);
        o.assembly_composition_lines = o.assemblyCompositionLines;
      } catch {
        /* ignore */
      }
    })
  );
  await attachAssemblySearchBarcodes(targets);
}

/** Штрихкоды товара и комплектующих — для поиска в списке сборки. */
async function attachAssemblySearchBarcodes(orders) {
  const ids = new Set();
  const addId = (raw) => {
    const id = Number(raw);
    if (Number.isFinite(id) && id > 0) ids.add(id);
  };
  for (const o of orders || []) {
    addId(o?.productId ?? o?.product_id);
    const lines = o?.assemblyCompositionLines ?? o?.assembly_composition_lines;
    if (!Array.isArray(lines)) continue;
    for (const line of lines) addId(line?.productId ?? line?.product_id);
  }
  if (!ids.size) return;
  const r = await query(
    `SELECT product_id, barcode FROM barcodes WHERE product_id = ANY($1::bigint[])`,
    [[...ids]]
  );
  const byProduct = new Map();
  for (const row of r.rows || []) {
    const id = Number(row.product_id);
    const code = String(row.barcode ?? '').trim();
    if (!Number.isFinite(id) || id < 1 || !code) continue;
    if (!byProduct.has(id)) byProduct.set(id, []);
    const list = byProduct.get(id);
    if (!list.includes(code)) list.push(code);
  }
  for (const o of orders || []) {
    const pid = Number(o?.productId ?? o?.product_id);
    const own = Number.isFinite(pid) && pid > 0 ? byProduct.get(pid) || [] : [];
    o.searchBarcodes = own;
    o.search_barcodes = own;
    const lines = o?.assemblyCompositionLines ?? o?.assembly_composition_lines;
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      const lp = Number(line?.productId ?? line?.product_id);
      line.barcodes = Number.isFinite(lp) && lp > 0 ? byProduct.get(lp) || [] : [];
    }
  }
}

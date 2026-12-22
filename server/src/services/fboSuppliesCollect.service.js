/**
 * Сбор этикеток FBO: скан → прогресс; печать этикетки строки поставки
 * только для обычного товара или когда собраны все комплектующие.
 * Этикетка комплекта сборку не закрывает.
 */

import { query, getClient } from '../config/database.js';
import repositoryFactory from '../config/repository-factory.js';
import { looksLikeCis, productLookupCodesFromScan } from '../utils/chestnyZnak.js';
import {
  isKitProductId,
  getKitComponents,
  aggregateKitComponents,
} from './kitStock.service.js';
import fboSupplyReserveService from './fboSupplyReserve.service.js';
import {
  loadPackingDisplayAttributeId,
  loadProductAttributeDisplayMap,
} from '../utils/productAttributeDisplay.js';
import {
  ensureFboSupplyStatusAtLeast,
  touchFboSupplyCollectActivity,
} from '../utils/fboSupplyPackingCheck.js';

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isNaN(n) ? null : n;
}

function normalizeBarcode(v) {
  return String(v || '').trim();
}

function itemStillNeedsCollect(row) {
  if (!row) return false;
  const planned = Math.max(0, parseInt(row.quantity, 10) || 0);
  const collected = Math.max(0, parseInt(row.collected_quantity, 10) || 0);
  return collected < planned;
}

/** Сколько единиц строки уже лежит в грузоместах поставки. */
async function getSupplyItemPackedQty(supplyId, supplyItemId) {
  const sid = Number(supplyId);
  const itemId = Number(supplyItemId);
  if (!Number.isFinite(sid) || !Number.isFinite(itemId) || itemId < 1) return 0;
  const r = await query(
    `SELECT COALESCE(SUM(cc.quantity), 0)::int AS packed
     FROM fbo_supply_cargo_contents cc
     INNER JOIN fbo_supply_cargo_units cu ON cu.id = cc.cargo_unit_id
     WHERE cu.fbo_supply_id = $1 AND cc.fbo_supply_item_id = $2`,
    [sid, itemId]
  );
  return Math.max(0, Number(r.rows?.[0]?.packed) || 0);
}

/** Остатки поставки не меняются от скана сборки — не пересчитываем их на каждый пик. */
const COLLECT_STOCK_TTL_MS = 20000;
const collectStockCache = new Map();
const collectStockRefresh = new Set();

function collectStockCacheKey(supply) {
  return `${supply?.id}:${supply?.profile_id ?? ''}:${supply?.deduct_stock ? 1 : 0}`;
}

function rememberCollectStock(supply, items, kitMeta) {
  const stockByItemId = new Map();
  for (const it of items || []) {
    if (it?.id == null) continue;
    stockByItemId.set(String(it.id), {
      reservedQuantity: it.reservedQuantity ?? 0,
      reservedFromStock: it.reservedFromStock ?? 0,
      reservedFromIncoming: it.reservedFromIncoming ?? 0,
      reservedTotal: it.reservedTotal ?? 0,
      sourceOnHand: it.sourceOnHand ?? 0,
      sourceIncoming: it.sourceIncoming ?? 0,
    });
  }
  collectStockCache.set(collectStockCacheKey(supply), {
    at: Date.now(),
    stockByItemId,
    kitMeta: kitMeta || new Map(),
  });
}

function readCollectStockCache(supply) {
  return collectStockCache.get(collectStockCacheKey(supply)) || null;
}

function collectStockCacheFresh(hit) {
  return Boolean(hit) && Date.now() - hit.at <= COLLECT_STOCK_TTL_MS;
}

function scheduleCollectStockRefresh(supply, profileId, rows) {
  const key = collectStockCacheKey(supply);
  if (collectStockRefresh.has(key)) return;
  collectStockRefresh.add(key);
  void (async () => {
    try {
      const kitMeta = await loadKitMetaMap((rows || []).map((r) => r.product_id));
      const base = (rows || []).map((row) => {
        const pid = row.product_id != null ? Number(row.product_id) : null;
        return mapItemCollectRow(row, pid != null ? kitMeta.get(pid) : null);
      });
      const enriched = await fboSupplyReserveService.enrichItemsWithReserved(base, {
        profileId: normalizeProfileId(profileId) ?? supply.profile_id ?? null,
        reserveEnabled: supply.deduct_stock === true,
      });
      rememberCollectStock(supply, enriched || base, kitMeta);
    } catch (e) {
      console.warn('[FboCollect] stock refresh:', e?.message || e);
    } finally {
      collectStockRefresh.delete(key);
    }
  })();
}

/** Сколько единиц строки уже закреплено с наличия (не «в пути» и не чужой резерв). */
async function stockCoverForSupplyItem(supply, item) {
  const cached = readCollectStockCache(supply)?.stockByItemId?.get(String(item.id));
  if (cached) return Math.max(0, Number(cached.reservedFromStock) || 0);
  const enriched = await fboSupplyReserveService.enrichItemsWithReserved(
    [
      {
        id: item.id,
        productId: item.productId,
        quantity: item.quantity,
      },
    ],
    {
      profileId: supply.profile_id ?? null,
      reserveEnabled: true,
    }
  );
  return Math.max(0, Number(enriched?.[0]?.reservedFromStock) || 0);
}

/** Незавершённые строки поставки раньше завершённых. */
const COLLECT_ITEM_PRIORITY_ORDER = `
  CASE WHEN COALESCE(i.collected_quantity, 0) >= GREATEST(i.quantity, 0) THEN 1 ELSE 0 END ASC,
  i.id ASC
`;

function normalizeUserId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseProgress(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const id = Number(k);
    const n = Math.max(0, parseInt(v, 10) || 0);
    if (Number.isFinite(id) && id > 0 && n > 0) out[String(id)] = n;
  }
  return out;
}

function kitsCompletableFromProgress(progress, aggregatedComponents) {
  if (!aggregatedComponents?.length) return 0;
  let min = Infinity;
  for (const c of aggregatedComponents) {
    const need = Math.max(1, parseInt(c.quantity, 10) || 1);
    const got = Math.max(0, parseInt(progress[String(c.component_product_id)], 10) || 0);
    min = Math.min(min, Math.floor(got / need));
  }
  return Number.isFinite(min) && min > 0 ? min : 0;
}

function subtractKitsFromProgress(progress, aggregatedComponents, kits) {
  const next = { ...progress };
  const n = Math.max(0, Math.floor(Number(kits) || 0));
  if (n <= 0) return next;
  for (const c of aggregatedComponents || []) {
    const cid = String(c.component_product_id);
    const need = Math.max(1, parseInt(c.quantity, 10) || 1);
    const got = Math.max(0, parseInt(next[cid], 10) || 0);
    const left = Math.max(0, got - need * n);
    if (left > 0) next[cid] = left;
    else delete next[cid];
  }
  return next;
}

function kitProgressSummary(progress, aggregatedComponents) {
  if (!aggregatedComponents?.length) return null;
  let scannedPieces = 0;
  let needPieces = 0;
  const lines = [];
  for (const c of aggregatedComponents) {
    const need = Math.max(1, parseInt(c.quantity, 10) || 1);
    const got = Math.max(0, parseInt(progress[String(c.component_product_id)], 10) || 0);
    needPieces += need;
    scannedPieces += Math.min(got, need);
    lines.push({
      componentProductId: Number(c.component_product_id),
      sku: c.sku || null,
      name: c.name || null,
      need,
      got: Math.min(got, need),
    });
  }
  return {
    scannedPieces,
    needPieces,
    lines,
    completeUnitsReady: kitsCompletableFromProgress(progress, aggregatedComponents),
  };
}

/** Есть ли незакрытый набор комплектующих (нельзя начинать другой комплект). */
export function hasPartialKitComponentProgress(progress, aggregatedComponents) {
  const p = parseProgress(progress);
  if (!aggregatedComponents?.length) {
    // Без состава — любой ненулевой хвост считаем частичным (сбросится при обновлении страницы).
    return Object.values(p).some((n) => n > 0);
  }
  if (kitsCompletableFromProgress(p, aggregatedComponents) > 0) return true;
  // Только комплектующие текущего состава — чужие ключи в JSONB не держат sticky.
  for (const c of aggregatedComponents) {
    const got = Math.max(0, parseInt(p[String(c.component_product_id)], 10) || 0);
    if (got > 0) return true;
  }
  return false;
}

/** Нужна ли ещё эта комплектующая для текущего незакрытого набора. */
export function kitComponentStillNeeded(progress, aggregatedComponents, componentProductId) {
  const compId = Number(componentProductId);
  if (!Number.isFinite(compId) || compId <= 0 || !aggregatedComponents?.length) return false;
  const p = parseProgress(progress);
  const c = aggregatedComponents.find((x) => Number(x.component_product_id) === compId);
  if (!c) return false;
  const need = Math.max(1, parseInt(c.quantity, 10) || 1);
  const got = Math.max(0, parseInt(p[String(compId)], 10) || 0);
  return got < need;
}

/** Скан этикетки/SKU комплекта: на сборке такой код не закрывает позицию. */
export function isWholeKitLabelScan({ match, isKit, components, scannedProductId, kitProductId } = {}) {
  if (isKit !== true || !Array.isArray(components) || components.length === 0) return false;
  if (match === 'kit_component') return false;
  const kitId = Number(kitProductId);
  const scannedId = Number(scannedProductId);
  if (Number.isFinite(kitId) && kitId > 0 && Number.isFinite(scannedId) && scannedId > 0) {
    return scannedId === kitId;
  }
  return match === 'direct' || match === 'product';
}

/** Тестовые хелперы sticky / pending per-user (in-memory). */
export const collectStickyTestApi = {
  setUserSticky,
  getUserStickyItemId,
  clearUserSticky,
  clearStickiesForSupplyItem,
  setUserPendingComponent,
  getUserPendingComponent,
  clearUserPendingComponent,
  resetAll() {
    collectStickyByKey.clear();
    collectPendingByKey.clear();
  },
};

function mapItemCollectRow(row, kitMeta = null) {
  const planned = Math.max(0, parseInt(row.quantity, 10) || 0);
  const collected = Math.max(0, parseInt(row.collected_quantity, 10) || 0);
  const progress = parseProgress(row.collect_component_progress);
  const categoryId =
    row.product_category_id != null && row.product_category_id !== ''
      ? Number(row.product_category_id)
      : null;
  const base = {
    id: Number(row.id),
    fboSupplyId: Number(row.fbo_supply_id),
    productId: row.product_id != null ? Number(row.product_id) : null,
    sku: row.sku || row.product_sku || null,
    barcode: row.barcode || null,
    name: row.name || row.product_name || null,
    productName: row.product_name || null,
    productImage: row.product_image || null,
    productCategoryId: Number.isFinite(categoryId) && categoryId > 0 ? categoryId : null,
    productCategoryName:
      row.product_category_name != null && String(row.product_category_name).trim() !== ''
        ? String(row.product_category_name).trim()
        : null,
    planned,
    collected,
    remaining: Math.max(0, planned - collected),
    complete: planned > 0 && collected >= planned,
    over: collected > planned,
    isKit: kitMeta?.isKit === true,
    kitComponents: null,
    kitProgress: null,
    sourceOnHand: 0,
    sourceIncoming: 0,
    inStock: false,
  };
  if (kitMeta?.isKit && kitMeta.components?.length) {
    base.kitComponents = kitMeta.components.map((c) => ({
      productId: Number(c.component_product_id),
      sku: c.sku || null,
      name: c.name || null,
      need: Math.max(1, parseInt(c.quantity, 10) || 1),
      got: Math.min(
        Math.max(0, parseInt(progress[String(c.component_product_id)], 10) || 0),
        Math.max(1, parseInt(c.quantity, 10) || 1)
      ),
    }));
    base.kitProgress = kitProgressSummary(progress, kitMeta.components);
  }
  return base;
}

async function assertSupplyAccess(supplyId, profileId) {
  const pid = normalizeProfileId(profileId);
  const r = await query(
    `SELECT id, marketplace, profile_id, status, external_shipment_number, deduct_stock
     FROM fbo_supplies
     WHERE id = $1 AND ($2::bigint IS NULL OR profile_id = $2)
     LIMIT 1`,
    [supplyId, pid]
  );
  if (!r.rows?.length) {
    const err = new Error('Поставка FBO не найдена');
    err.statusCode = 404;
    throw err;
  }
  return r.rows[0];
}

const ITEM_SELECT = `
  i.id, i.fbo_supply_id, i.product_id, i.quantity, i.collected_quantity,
  i.collect_component_progress, i.sku, i.barcode, i.name,
  p.sku AS product_sku, p.name AS product_name,
  p.user_category_id AS product_category_id,
  (SELECT uc.name FROM user_categories uc WHERE uc.id = p.user_category_id) AS product_category_name,
  CASE
    WHEN jsonb_typeof(p.images) = 'array' THEN p.images->0->>'url'
    ELSE NULL
  END AS product_image
`;

/** Присутствие на вкладке «Сборка» (in-memory, TTL). */
const COLLECT_PRESENCE_TTL_MS = 90_000;
const collectPresenceByKey = new Map();

/** Sticky-комплект на пользователя (in-memory): чужой незакрытый набор не блокирует. */
const COLLECT_STICKY_TTL_MS = 8 * 60 * 60 * 1000;
const collectStickyByKey = new Map();

/**
 * Неоднозначная комплектующая (400мм есть и в 550+400, и в 650+400):
 * ждём вторую щётку, чтобы выбрать комплект. Per-user, in-memory.
 */
const collectPendingByKey = new Map();

function collectActorKey(supplyId, { userId, userName } = {}) {
  const sid = Number(supplyId);
  if (!Number.isFinite(sid) || sid <= 0) return null;
  const uid = normalizeUserId(userId);
  const uname =
    userName != null && String(userName).trim() !== ''
      ? String(userName).trim().slice(0, 200)
      : uid != null
        ? `Пользователь #${uid}`
        : null;
  if (uid == null && !uname) return null;
  return {
    key: `${sid}:${uid != null ? uid : uname}`,
    supplyId: sid,
    userId: uid,
    userName: uname || 'Сотрудник',
  };
}

function touchCollectPresence(supplyId, { userId, userName } = {}) {
  const actor = collectActorKey(supplyId, { userId, userName });
  if (!actor) return;
  collectPresenceByKey.set(actor.key, {
    supplyId: actor.supplyId,
    userId: actor.userId,
    userName: actor.userName,
    at: Date.now(),
  });
}

function listCollectPresence(supplyId) {
  const sid = Number(supplyId);
  const now = Date.now();
  const out = [];
  for (const [key, row] of collectPresenceByKey) {
    if (!row || Number(row.supplyId) !== sid) continue;
    if (now - Number(row.at || 0) > COLLECT_PRESENCE_TTL_MS) {
      collectPresenceByKey.delete(key);
      continue;
    }
    out.push({
      userId: row.userId,
      userName: row.userName,
      lastScanAt: new Date(row.at).toISOString(),
    });
  }
  return out;
}

function getUserStickyItemId(supplyId, { userId, userName } = {}) {
  const actor = collectActorKey(supplyId, { userId, userName });
  if (!actor) return null;
  const row = collectStickyByKey.get(actor.key);
  if (!row) return null;
  if (Date.now() - Number(row.at || 0) > COLLECT_STICKY_TTL_MS) {
    collectStickyByKey.delete(actor.key);
    return null;
  }
  const id = Number(row.supplyItemId);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function setUserSticky(supplyId, supplyItemId, { userId, userName } = {}) {
  const actor = collectActorKey(supplyId, { userId, userName });
  const itemId = Number(supplyItemId);
  if (!actor || !Number.isFinite(itemId) || itemId <= 0) return;
  collectStickyByKey.set(actor.key, {
    supplyId: actor.supplyId,
    supplyItemId: itemId,
    at: Date.now(),
  });
}

function clearUserSticky(supplyId, { userId, userName } = {}) {
  const actor = collectActorKey(supplyId, { userId, userName });
  if (!actor) return;
  collectStickyByKey.delete(actor.key);
}

function getUserPendingComponent(supplyId, { userId, userName } = {}) {
  const actor = collectActorKey(supplyId, { userId, userName });
  if (!actor) return null;
  const row = collectPendingByKey.get(actor.key);
  if (!row) return null;
  if (Date.now() - Number(row.at || 0) > COLLECT_STICKY_TTL_MS) {
    collectPendingByKey.delete(actor.key);
    return null;
  }
  if (Number(row.supplyId) !== actor.supplyId) {
    collectPendingByKey.delete(actor.key);
    return null;
  }
  const productId = Number(row.productId);
  if (!Number.isFinite(productId) || productId <= 0) {
    collectPendingByKey.delete(actor.key);
    return null;
  }
  return {
    productId,
    barcode: row.barcode != null ? String(row.barcode) : null,
    sku: row.sku != null ? String(row.sku) : null,
  };
}

function setUserPendingComponent(
  supplyId,
  { productId, barcode = null, sku = null } = {},
  { userId, userName } = {}
) {
  const actor = collectActorKey(supplyId, { userId, userName });
  const pid = Number(productId);
  if (!actor || !Number.isFinite(pid) || pid <= 0) return;
  collectPendingByKey.set(actor.key, {
    supplyId: actor.supplyId,
    productId: pid,
    barcode: barcode != null ? String(barcode).slice(0, 256) : null,
    sku: sku != null ? String(sku).slice(0, 200) : null,
    at: Date.now(),
  });
}

function clearUserPendingComponent(supplyId, { userId, userName } = {}) {
  const actor = collectActorKey(supplyId, { userId, userName });
  if (!actor) return;
  collectPendingByKey.delete(actor.key);
}

/** Снять sticky у всех, кто держал эту строку (комплект закрыт / прогресс сброшен). */
function clearStickiesForSupplyItem(supplyId, supplyItemId) {
  const sid = Number(supplyId);
  const itemId = Number(supplyItemId);
  if (!Number.isFinite(sid) || !Number.isFinite(itemId)) return;
  for (const [key, row] of collectStickyByKey) {
    if (!row || Number(row.supplyId) !== sid) continue;
    if (Number(row.supplyItemId) === itemId) collectStickyByKey.delete(key);
  }
}

/**
 * Sticky только при незакрытом прогрессе комплектующих (hard).
 * Выбор между 550+400 и 650+400 после общей щётки 400 — через pending (вторая щётка).
 */
async function loadUserStickyItem(supplyId, { userId, userName } = {}) {
  const stickyId = getUserStickyItemId(supplyId, { userId, userName });
  if (stickyId == null) return null;
  const r = await query(
    `SELECT ${ITEM_SELECT}
     FROM fbo_supply_items i
     LEFT JOIN products p ON p.id = i.product_id
     WHERE i.fbo_supply_id = $1 AND i.id = $2
     LIMIT 1`,
    [supplyId, stickyId]
  );
  const row = r.rows?.[0];
  if (!row) {
    clearUserSticky(supplyId, { userId, userName });
    return null;
  }
  if (!itemStillNeedsCollect(row)) {
    clearUserSticky(supplyId, { userId, userName });
    return null;
  }
  const planned = Math.max(0, parseInt(row.quantity, 10) || 0);
  // Комплект уже полностью в коробах — не держим sticky, иначе скан комплектующей
  // (той же, что и одиночная позиция) уходит в overage комплекта.
  if (planned > 0) {
    const packed = await getSupplyItemPackedQty(supplyId, stickyId);
    if (packed >= planned) {
      clearUserSticky(supplyId, { userId, userName });
      return null;
    }
  }
  const progress = parseProgress(row.collect_component_progress);
  if (!Object.keys(progress).length) {
    clearUserSticky(supplyId, { userId, userName });
    return null;
  }
  const pid = row.product_id != null ? Number(row.product_id) : null;
  const kitMeta = pid != null ? (await loadKitMetaMap([pid])).get(pid) : null;
  if (kitMeta?.isKit) {
    if (!hasPartialKitComponentProgress(progress, kitMeta.components)) {
      clearUserSticky(supplyId, { userId, userName });
      return null;
    }
  }
  return row;
}

async function findSupplyItemDirect(supplyId, barcode, profileId) {
  const code = normalizeBarcode(barcode);
  if (!code) return null;

  const directR = await query(
    `SELECT ${ITEM_SELECT}
     FROM fbo_supply_items i
     LEFT JOIN products p ON p.id = i.product_id
     WHERE i.fbo_supply_id = $1
       AND (
         TRIM(COALESCE(i.barcode, '')) = $2
         OR TRIM(COALESCE(i.sku, '')) = $2
       )
     ORDER BY ${COLLECT_ITEM_PRIORITY_ORDER}
     LIMIT 1`,
    [supplyId, code]
  );
  if (directR.rows?.[0]) {
    return { item: directR.rows[0], scannedProductId: directR.rows[0].product_id, match: 'direct' };
  }

  const exactIdsR = await query(
    `SELECT product_id FROM barcodes WHERE barcode = $1
     UNION
     SELECT id AS product_id FROM products WHERE sku = $1
     LIMIT 20`,
    [code]
  );
  const exactIds = (exactIdsR.rows || [])
    .map((row) => Number(row.product_id))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (exactIds.length) {
    const byIdR = await query(
      `SELECT ${ITEM_SELECT}
       FROM fbo_supply_items i
       JOIN products p ON p.id = i.product_id
       WHERE i.fbo_supply_id = $1
         AND i.product_id = ANY($2::bigint[])
       ORDER BY ${COLLECT_ITEM_PRIORITY_ORDER}
       LIMIT 1`,
      [supplyId, exactIds]
    );
    if (byIdR.rows?.[0]) {
      return {
        item: byIdR.rows[0],
        scannedProductId: byIdR.rows[0].product_id,
        match: 'product',
      };
    }
  }

  const pid = normalizeProfileId(profileId);
  const params = [supplyId, code];
  let profileFilter = '';
  if (pid != null) {
    params.push(pid);
    profileFilter = ` AND p.profile_id = $${params.length}`;
  }
  const byProductR = await query(
    `SELECT ${ITEM_SELECT}
     FROM fbo_supply_items i
     JOIN products p ON p.id = i.product_id
     WHERE i.fbo_supply_id = $1${profileFilter}
       AND (
         TRIM(COALESCE(p.sku, '')) = $2
         OR EXISTS (
           SELECT 1 FROM barcodes b
           WHERE b.product_id = p.id AND TRIM(b.barcode) = $2
         )
         OR EXISTS (
           SELECT 1 FROM product_skus ps
           WHERE ps.product_id = p.id AND TRIM(ps.sku) = $2
         )
       )
     ORDER BY ${COLLECT_ITEM_PRIORITY_ORDER}
     LIMIT 1`,
    params
  );
  if (byProductR.rows?.[0]) {
    return {
      item: byProductR.rows[0],
      scannedProductId: byProductR.rows[0].product_id,
      match: 'product',
    };
  }
  return null;
}

async function findSupplyItemsByKitComponent(supplyId, barcode, profileId) {
  const code = normalizeBarcode(barcode);
  if (!code) return [];

  const pid = normalizeProfileId(profileId);
  const params = [supplyId, code];
  let profileFilter = '';
  if (pid != null) {
    params.push(pid);
    profileFilter = ` AND (comp.profile_id = $${params.length} OR p.profile_id = $${params.length})`;
  }

  const exactIdsR = await query(
    `SELECT product_id FROM barcodes WHERE barcode = $1
     UNION
     SELECT id AS product_id FROM products WHERE sku = $1
     LIMIT 20`,
    [code]
  );
  const exactIds = (exactIdsR.rows || [])
    .map((row) => Number(row.product_id))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (exactIds.length) {
    const byComponentR = await query(
      `SELECT ${ITEM_SELECT},
              kc.component_product_id AS scanned_component_id,
              comp.sku AS scanned_component_sku
       FROM fbo_supply_items i
       JOIN products p ON p.id = i.product_id
       JOIN kit_components kc ON kc.kit_product_id = p.id
       JOIN products comp ON comp.id = kc.component_product_id
       WHERE i.fbo_supply_id = $1
         AND kc.component_product_id = ANY($2::bigint[])
       ORDER BY ${COLLECT_ITEM_PRIORITY_ORDER}`,
      [supplyId, exactIds]
    );
    if (byComponentR.rows?.length) {
      return byComponentR.rows.map((row) => ({
        item: row,
        scannedProductId: row.scanned_component_id,
        match: 'kit_component',
        scannedComponentSku: row.scanned_component_sku || null,
      }));
    }
  }

  const r = await query(
    `SELECT ${ITEM_SELECT},
            kc.component_product_id AS scanned_component_id,
            comp.sku AS scanned_component_sku
     FROM fbo_supply_items i
     JOIN products p ON p.id = i.product_id
     JOIN kit_components kc ON kc.kit_product_id = p.id
     JOIN products comp ON comp.id = kc.component_product_id
     WHERE i.fbo_supply_id = $1${profileFilter}
       AND (
         TRIM(COALESCE(comp.sku, '')) = $2
         OR EXISTS (
           SELECT 1 FROM barcodes b
           WHERE b.product_id = comp.id AND TRIM(b.barcode) = $2
         )
         OR EXISTS (
           SELECT 1 FROM product_skus ps
           WHERE ps.product_id = comp.id AND TRIM(ps.sku) = $2
         )
       )
     ORDER BY ${COLLECT_ITEM_PRIORITY_ORDER}`,
    params
  );
  return (r.rows || []).map((row) => ({
    item: row,
    scannedProductId: row.scanned_component_id,
    match: 'kit_component',
    scannedComponentSku: row.scanned_component_sku || null,
  }));
}

/** Кандидаты-комплекты, которым ещё нужна эта комплектующая. */
async function listOpenKitComponentCandidates(matches) {
  const candidates = [];
  for (const m of matches || []) {
    if (!itemStillNeedsCollect(m.item)) continue;
    const kitPid = m.item.product_id != null ? Number(m.item.product_id) : null;
    if (kitPid == null) continue;
    const isKit = await isKitProductId(kitPid);
    if (!isKit) continue;
    const components = aggregateKitComponents(await getKitComponents(kitPid));
    if (!kitComponentStillNeeded(m.item.collect_component_progress, components, m.scannedProductId)) {
      continue;
    }
    const collected = Math.max(0, parseInt(m.item.collected_quantity, 10) || 0);
    const hasPartial = hasPartialKitComponentProgress(
      m.item.collect_component_progress,
      components
    );
    candidates.push({ m, components, collected, hasPartial });
  }
  candidates.sort((a, b) => {
    if (a.hasPartial !== b.hasPartial) return a.hasPartial ? -1 : 1;
    if (a.collected > 0 !== b.collected > 0) return a.collected > 0 ? -1 : 1;
    return Number(a.m.item.id) - Number(b.m.item.id);
  });
  return candidates;
}

/**
 * Выбрать комплект, которому комплектующая ещё нужна.
 * Приоритет: частичный прогресс → уже начатая строка (collected>0) → остальные незакрытые.
 */
async function pickPreferredKitComponentMatch(matches) {
  if (!matches?.length) return null;
  const candidates = await listOpenKitComponentCandidates(matches);
  if (candidates.length) return candidates[0].m;
  const open = matches.find((m) => itemStillNeedsCollect(m.item));
  return open || matches[0];
}

/**
 * Комплект, которому нужны и pending-комплектующая, и только что отсканированная
 * (400 + 550 → 550+400; 400 + 650 → 650+400).
 */
async function pickKitMatchingPendingAndCurrent(kitMatchesForCurrent, pendingProductId) {
  const pendingId = Number(pendingProductId);
  if (!Number.isFinite(pendingId) || pendingId <= 0) return null;
  const candidates = [];
  for (const m of kitMatchesForCurrent || []) {
    if (!itemStillNeedsCollect(m.item)) continue;
    const kitPid = m.item.product_id != null ? Number(m.item.product_id) : null;
    if (kitPid == null) continue;
    const isKit = await isKitProductId(kitPid);
    if (!isKit) continue;
    const components = aggregateKitComponents(await getKitComponents(kitPid));
    const hasPending = components.some((c) => Number(c.component_product_id) === pendingId);
    if (!hasPending) continue;
    if (!kitComponentStillNeeded(m.item.collect_component_progress, components, pendingId)) {
      continue;
    }
    if (
      !kitComponentStillNeeded(m.item.collect_component_progress, components, m.scannedProductId)
    ) {
      continue;
    }
    const collected = Math.max(0, parseInt(m.item.collected_quantity, 10) || 0);
    const hasPartial = hasPartialKitComponentProgress(
      m.item.collect_component_progress,
      components
    );
    candidates.push({ m, collected, hasPartial });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (a.hasPartial !== b.hasPartial) return a.hasPartial ? -1 : 1;
    if (a.collected > 0 !== b.collected > 0) return a.collected > 0 ? -1 : 1;
    return Number(a.m.item.id) - Number(b.m.item.id);
  });
  return candidates[0].m;
}

/**
 * Один штрихкод может быть и отдельной строкой (K501-14), и комплектующей комплекта (WH550350 Getz).
 * Приоритет (в т.ч. при sticky):
 *   1) прямая позиция с недобором — не «перепрыгиваем» на комплект, пока одиночки не собраны;
 *   2) комплектующая hard-sticky комплекта;
 *   3) иначе незакрытый комплект (частичный → уже начатый → прочие);
 *   4) прямая позиция уже закрыта и открытых комплектов нет — overage на одиночку.
 * Неоднозначная комплектующая (несколько комплектов) обрабатывается в scan() через pending.
 */
/** Резолв скана → строка поставки (экспорт для экспресс-режима). */
export async function resolveScanToSupplyItem(supplyId, barcode, profileId, { userId, userName } = {}) {
  const sticky = await loadUserStickyItem(supplyId, { userId, userName });

  const codes = productLookupCodesFromScan(barcode);
  const toTry = codes.length ? codes : [normalizeBarcode(barcode)];
  for (const code of toTry) {
    const direct = await findSupplyItemDirect(supplyId, code, profileId);
    const kitMatches = await findSupplyItemsByKitComponent(supplyId, code, profileId);
    const directNeeds = direct && itemStillNeedsCollect(direct.item);

    // Dual-role: пока одиночка не набрана — она важнее комплекта / sticky.
    if (directNeeds) return direct;

    if (sticky) {
      const stickyId = Number(sticky.id);
      const kitOnSticky = kitMatches.find((m) => Number(m.item.id) === stickyId) || null;

      if (kitOnSticky) return kitOnSticky;

      // Незакрытый набор: нельзя перепрыгивать на другой товар/комплект.
      if (kitMatches.length === 0 && !direct) continue;
      if (kitMatches.length === 0 && direct) {
        return direct;
      }

      const err = new Error(
        'Сначала дособерите ваш текущий комплект (есть незакрытые комплектующие). Нельзя перепрыгивать на другой товар. Чтобы бросить набор — обновите страницу: ваш незакрытый прогресс сбросится, напечатанные стикеры останутся.'
      );
      err.statusCode = 409;
      err.code = 'COLLECT_KIT_STICKY';
      err.details = {
        stickySupplyItemId: stickyId,
        stickySku: sticky.sku || sticky.product_sku || null,
        stickyName: sticky.name || sticky.product_name || null,
      };
      throw err;
    }

    const viaKitResolved = await pickPreferredKitComponentMatch(kitMatches);
    if (viaKitResolved) {
      const kitOpen = itemStillNeedsCollect(viaKitResolved.item) ? viaKitResolved : null;
      if (kitOpen) return kitOpen;
      if (!direct) return viaKitResolved;
    }

    if (direct) return direct;
  }
  return null;
}

async function loadKitMetaMap(productIds) {
  const map = new Map();
  const ids = [...new Set((productIds || []).map((id) => Number(id)).filter((n) => n > 0))];
  const allCompIds = new Set();
  await Promise.all(
    ids.map(async (pid) => {
      const isKit = await isKitProductId(pid);
      if (!isKit) {
        map.set(pid, { isKit: false, components: [] });
        return;
      }
      const components = aggregateKitComponents(await getKitComponents(pid));
      for (const c of components) allCompIds.add(Number(c.component_product_id));
      map.set(pid, { isKit: true, components });
    })
  );
  const skuById = new Map();
  const compIds = [...allCompIds];
  if (compIds.length) {
    const r = await query(
      `SELECT id, sku, name FROM products WHERE id = ANY($1::bigint[])`,
      [compIds]
    );
    for (const row of r.rows || []) {
      skuById.set(Number(row.id), {
        sku: row.sku != null ? String(row.sku).trim() : null,
        name: row.name != null ? String(row.name).trim() : null,
      });
    }
  }
  for (const meta of map.values()) {
    if (!meta.isKit) continue;
    meta.components = (meta.components || []).map((c) => {
      const info = skuById.get(Number(c.component_product_id)) || {};
      return {
        ...c,
        sku: info.sku || null,
        name: info.name || null,
      };
    });
  }
  return map;
}

async function insertScanLog({
  supplyId,
  itemId,
  productId,
  scannedProductId,
  barcode,
  userId,
  userName,
  client = null,
}) {
  const run = client?.query ? client.query.bind(client) : query;
  const uid = normalizeUserId(userId);
  const uname =
    userName != null && String(userName).trim() !== ''
      ? String(userName).trim().slice(0, 200)
      : null;
  await run(
    `INSERT INTO fbo_supply_item_scans
       (fbo_supply_id, fbo_supply_item_id, product_id, scanned_product_id, barcode, user_id, user_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      supplyId,
      itemId,
      productId,
      scannedProductId != null ? Number(scannedProductId) : null,
      String(barcode || '').slice(0, 256),
      uid,
      uname,
    ]
  );
}

class FboSuppliesCollectService {
  /**
   * Сбросить незакрытый прогресс комплектующих текущего пользователя (F5 / повторный вход).
   * Чужие sticky не трогаем. Если тот же комплект держат другие — только снимаем ваш sticky,
   * общий прогресс строки оставляем.
   */
  async resetPartialKitProgress(supplyId, { profileId, userId, userName } = {}) {
    await assertSupplyAccess(supplyId, profileId);
    const sid = Number(supplyId);
    const stickyId = getUserStickyItemId(supplyId, { userId, userName });
    clearUserSticky(supplyId, { userId, userName });
    clearUserPendingComponent(supplyId, { userId, userName });
    if (stickyId == null) {
      return { cleared: 0, stickySupplyItemId: null };
    }
    let othersHold = false;
    for (const row of collectStickyByKey.values()) {
      if (!row || Number(row.supplyId) !== sid) continue;
      if (Number(row.supplyItemId) === stickyId) {
        othersHold = true;
        break;
      }
    }
    if (othersHold) {
      return { cleared: 0, stickySupplyItemId: stickyId, keptShared: true };
    }
    const r = await query(
      `UPDATE fbo_supply_items
       SET collect_component_progress = '{}'::jsonb,
           updated_at = CURRENT_TIMESTAMP
       WHERE fbo_supply_id = $1
         AND id = $2
         AND collect_component_progress IS NOT NULL
         AND collect_component_progress <> '{}'::jsonb
       RETURNING id`,
      [supplyId, stickyId]
    );
    return { cleared: (r.rows || []).length, stickySupplyItemId: stickyId };
  }

  async getCollectState(supplyId, { profileId, resetPartialProgress = false, userId, userName } = {}) {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      const err = new Error('Сбор этикеток доступен только с PostgreSQL');
      err.statusCode = 503;
      throw err;
    }
    const supply = await assertSupplyAccess(supplyId, profileId);

    if (resetPartialProgress) {
      await this.resetPartialKitProgress(supplyId, { profileId, userId, userName });
    }

    touchCollectPresence(supplyId, { userId, userName });

    const myStickySupplyItemId = getUserStickyItemId(supplyId, { userId, userName });
    const myPendingComponent = getUserPendingComponent(supplyId, { userId, userName });

    const itemsR = await query(
      `SELECT ${ITEM_SELECT}
       FROM fbo_supply_items i
       LEFT JOIN products p ON p.id = i.product_id
       WHERE i.fbo_supply_id = $1
       ORDER BY
         CASE
           WHEN COALESCE(i.collected_quantity, 0) >= i.quantity THEN 2
           WHEN COALESCE(i.collected_quantity, 0) > 0 THEN 0
           ELSE 1
         END,
         i.id ASC`,
      [supplyId]
    );
    const rows = itemsR.rows || [];
    const cachedStock = readCollectStockCache(supply);
    const productIds = rows.map((r) => r.product_id);
    const cacheCoversRows =
      cachedStock &&
      rows.every((row) => cachedStock.stockByItemId.has(String(row.id))) &&
      productIds.every((pid) => {
        const n = Number(pid);
        return !Number.isFinite(n) || n <= 0 || cachedStock.kitMeta.has(n);
      });
    const kitMeta = cacheCoversRows
      ? cachedStock.kitMeta
      : await loadKitMetaMap(productIds);
    let items = rows.map((row) => {
      const pid = row.product_id != null ? Number(row.product_id) : null;
      return mapItemCollectRow(row, pid != null ? kitMeta.get(pid) : null);
    });

    const applyStockFlags = (it, stock) => {
      const onHand = Number(stock?.sourceOnHand ?? it.sourceOnHand ?? it.source_on_hand) || 0;
      const incoming = Number(stock?.sourceIncoming ?? it.sourceIncoming ?? it.source_incoming) || 0;
      const stockCover = Math.max(0, Number(stock?.reservedFromStock ?? it.reservedFromStock) || 0);
      const collectedQty = Math.max(0, Number(it.collected) || 0);
      const inStock = supply.deduct_stock === true ? stockCover > collectedQty : onHand > 0;
      return {
        ...it,
        ...(stock || {}),
        sourceOnHand: onHand,
        sourceIncoming: incoming,
        inStock,
      };
    };

    if (cacheCoversRows) {
      items = items.map((it) => applyStockFlags(it, cachedStock.stockByItemId.get(String(it.id))));
      if (!collectStockCacheFresh(cachedStock)) {
        scheduleCollectStockRefresh(supply, profileId, rows);
      }
    } else {
      try {
        const enriched = await fboSupplyReserveService.enrichItemsWithReserved(items, {
          profileId: normalizeProfileId(profileId) ?? supply.profile_id ?? null,
          reserveEnabled: supply.deduct_stock === true,
        });
        items = (enriched || items).map((it) => applyStockFlags(it));
        rememberCollectStock(supply, items, kitMeta);
      } catch (e) {
        console.warn('[FboCollect] stock enrich:', e?.message || e);
      }
    }

    try {
      const displayAttrId = await loadPackingDisplayAttributeId(
        normalizeProfileId(profileId) ?? supply.profile_id ?? null
      );
      if (displayAttrId) {
        const pids = [];
        for (const it of items) {
          if (it.productId) pids.push(it.productId);
          for (const c of it.kitComponents || []) pids.push(c.productId);
        }
        const attrMap = await loadProductAttributeDisplayMap(pids, displayAttrId);
        items = items.map((it) => ({
          ...it,
          displayAttributeValue: attrMap.get(Number(it.productId)) || null,
          kitComponents: it.kitComponents
            ? it.kitComponents.map((c) => ({
                ...c,
                displayAttributeValue: attrMap.get(Number(c.productId)) || null,
              }))
            : it.kitComponents,
        }));
      }
    } catch (e) {
      console.warn('[FboCollect] display attribute enrich:', e?.message || e);
    }

    // Кто последний сканировал по каждой строке (для колонки «Собрал»).
    try {
      const collectorsR = await query(
        `SELECT DISTINCT ON (s.fbo_supply_item_id)
           s.fbo_supply_item_id,
           s.user_id,
           s.user_name,
           s.created_at
         FROM fbo_supply_item_scans s
         WHERE s.fbo_supply_id = $1
         ORDER BY s.fbo_supply_item_id, s.created_at DESC`,
        [supplyId]
      );
      const byItem = new Map();
      for (const row of collectorsR.rows || []) {
        const iid = Number(row.fbo_supply_item_id);
        if (!Number.isFinite(iid)) continue;
        byItem.set(iid, {
          lastCollectorUserId: row.user_id != null ? Number(row.user_id) : null,
          lastCollectorName:
            row.user_name && String(row.user_name).trim()
              ? String(row.user_name).trim()
              : row.user_id != null
                ? `Пользователь #${row.user_id}`
                : null,
          lastCollectedAt: row.created_at || null,
        });
      }
      items = items.map((it) => {
        const c = byItem.get(Number(it.id));
        return c
          ? {
              ...it,
              lastCollectorUserId: c.lastCollectorUserId,
              lastCollectorName: c.lastCollectorName,
              lastCollectedAt: c.lastCollectedAt,
            }
          : { ...it, lastCollectorUserId: null, lastCollectorName: null, lastCollectedAt: null };
      });
    } catch (e) {
      console.warn('[FboCollect] collectors enrich:', e?.message || e);
    }

    const recentR = await query(
      `SELECT s.id, s.fbo_supply_item_id, s.product_id, s.scanned_product_id, s.barcode,
              s.user_id, s.user_name, s.created_at,
              i.sku AS item_sku
       FROM fbo_supply_item_scans s
       LEFT JOIN fbo_supply_items i ON i.id = s.fbo_supply_item_id
       WHERE s.fbo_supply_id = $1
         AND s.created_at > NOW() - INTERVAL '30 minutes'
       ORDER BY s.created_at DESC
       LIMIT 40`,
      [supplyId]
    );

    const activeUsersMap = new Map();
    for (const row of listCollectPresence(supplyId)) {
      const uid = row.userId != null ? String(row.userId) : row.userName || 'anon';
      activeUsersMap.set(uid, {
        userId: row.userId,
        userName: row.userName,
        lastScanAt: row.lastScanAt,
      });
    }
    for (const row of recentR.rows || []) {
      const uid = row.user_id != null ? String(row.user_id) : row.user_name || 'anon';
      if (!activeUsersMap.has(uid)) {
        activeUsersMap.set(uid, {
          userId: row.user_id != null ? Number(row.user_id) : null,
          userName: row.user_name || (row.user_id != null ? `Пользователь #${row.user_id}` : 'Сотрудник'),
          lastScanAt: row.created_at,
        });
      }
    }

    const plannedTotal = items.reduce((s, it) => s + it.planned, 0);
    const collectedTotal = items.reduce((s, it) => s + it.collected, 0);

    return {
      items,
      plannedTotal,
      collectedTotal,
      completeCount: items.filter((it) => it.complete).length,
      itemCount: items.length,
      myStickySupplyItemId,
      myPendingComponent,
      activeUsers: [...activeUsersMap.values()],
      recentScans: (recentR.rows || []).map((row) => ({
        id: Number(row.id),
        supplyItemId: Number(row.fbo_supply_item_id),
        productId: row.product_id != null ? Number(row.product_id) : null,
        scannedProductId: row.scanned_product_id != null ? Number(row.scanned_product_id) : null,
        barcode: row.barcode || null,
        itemSku: row.item_sku || null,
        userId: row.user_id != null ? Number(row.user_id) : null,
        userName: row.user_name || null,
        createdAt: row.created_at,
      })),
    };
  }

  async scan(
    supplyId,
    { barcode, allowOverage = false, skipStockCover = false } = {},
    { profileId, userId, userName } = {}
  ) {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      const err = new Error('Сбор этикеток доступен только с PostgreSQL');
      err.statusCode = 503;
      throw err;
    }
    const supply = await assertSupplyAccess(supplyId, profileId);
    const code = normalizeBarcode(barcode);
    if (!code) {
      const err = new Error('Отсканируйте штрихкод или артикул');
      err.statusCode = 400;
      throw err;
    }
    if (looksLikeCis(code)) {
      const err = new Error('Это код «Честный знак». Отсканируйте штрихкод или артикул товара.');
      err.statusCode = 400;
      err.code = 'CIS_NOT_PRODUCT';
      throw err;
    }

    // Неоднозначная комплектующая: 400мм есть в 550+400 и 650+400 — ждём вторую щётку.
    let resolved = null;
    let applyProductIdsBefore = [];
    const stickyEarly = await loadUserStickyItem(supplyId, { userId, userName });
    const pendingEarly = getUserPendingComponent(supplyId, { userId, userName });

    if (!stickyEarly) {
      const codesTry = productLookupCodesFromScan(code);
      const toTry = codesTry.length ? codesTry : [code];
      for (const tryCode of toTry) {
        const directTry = await findSupplyItemDirect(supplyId, tryCode, profileId);
        if (directTry && itemStillNeedsCollect(directTry.item)) {
          clearUserPendingComponent(supplyId, { userId, userName });
          resolved = directTry;
          break;
        }
        const kitMatches = await findSupplyItemsByKitComponent(supplyId, tryCode, profileId);
        if (!kitMatches.length) continue;

        const candidates = await listOpenKitComponentCandidates(kitMatches);
        const scannedProductId =
          candidates[0]?.m?.scannedProductId != null
            ? Number(candidates[0].m.scannedProductId)
            : kitMatches[0]?.scannedProductId != null
              ? Number(kitMatches[0].scannedProductId)
              : null;
        const scannedSku =
          candidates[0]?.m?.scannedComponentSku || kitMatches[0]?.scannedComponentSku || null;

        if (pendingEarly && scannedProductId) {
          if (Number(pendingEarly.productId) === scannedProductId) {
            setUserPendingComponent(
              supplyId,
              { productId: scannedProductId, barcode: tryCode, sku: scannedSku },
              { userId, userName }
            );
            touchCollectPresence(supplyId, { userId, userName });
            const state = await this.getCollectState(supplyId, { profileId, userId, userName });
            return {
              action: 'kit_component_pending',
              match: 'kit_component',
              message: `Комплектующая ${scannedSku || tryCode} уже в ожидании. Отсканируйте вторую часть комплекта (другую щётку), чтобы выбрать 550+400 или 650+400.`,
              pendingComponent: state.myPendingComponent,
              candidateKits: candidates.slice(0, 8).map((c) => ({
                supplyItemId: Number(c.m.item.id),
                sku: c.m.item.sku || c.m.item.product_sku || null,
                name: c.m.item.name || c.m.item.product_name || null,
                collected: Math.max(0, parseInt(c.m.item.collected_quantity, 10) || 0),
                planned: Math.max(0, parseInt(c.m.item.quantity, 10) || 0),
              })),
              unitsCompleted: 0,
              print: null,
              item: null,
              state,
              supplyStatus: supply.status || 'new',
              lastCollectAt: null,
            };
          }
          const paired = await pickKitMatchingPendingAndCurrent(kitMatches, pendingEarly.productId);
          if (paired) {
            clearUserPendingComponent(supplyId, { userId, userName });
            resolved = paired;
            applyProductIdsBefore = [Number(pendingEarly.productId)];
            break;
          }
          // Пара не нашлась — начинаем ожидание заново с текущей комплектующей.
        }

        if (candidates.length > 1) {
          setUserPendingComponent(
            supplyId,
            { productId: scannedProductId, barcode: tryCode, sku: scannedSku },
            { userId, userName }
          );
          touchCollectPresence(supplyId, { userId, userName });
          const state = await this.getCollectState(supplyId, { profileId, userId, userName });
          const hintSkus = candidates
            .slice(0, 4)
            .map((c) => c.m.item.sku || c.m.item.product_sku || `#${c.m.item.id}`)
            .filter(Boolean);
          return {
            action: 'kit_component_pending',
            match: 'kit_component',
            message: `Комплектующая ${scannedSku || tryCode} подходит к нескольким комплектам (${hintSkus.join(', ')}). Отсканируйте вторую щётку — соберём нужный комплект.`,
            pendingComponent: state.myPendingComponent,
            candidateKits: candidates.slice(0, 8).map((c) => ({
              supplyItemId: Number(c.m.item.id),
              sku: c.m.item.sku || c.m.item.product_sku || null,
              name: c.m.item.name || c.m.item.product_name || null,
              collected: Math.max(0, parseInt(c.m.item.collected_quantity, 10) || 0),
              planned: Math.max(0, parseInt(c.m.item.quantity, 10) || 0),
            })),
            unitsCompleted: 0,
            print: null,
            item: null,
            state,
            supplyStatus: supply.status || 'new',
            lastCollectAt: null,
          };
        }

        if (candidates.length === 1) {
          clearUserPendingComponent(supplyId, { userId, userName });
          resolved = candidates[0].m;
          break;
        }
      }
    }

    if (!resolved) {
      resolved = await resolveScanToSupplyItem(supplyId, code, profileId, { userId, userName });
    }
    if (!resolved?.item) {
      const err = new Error('Товар не найден в этой поставке (ни как позиция, ни как комплектующая комплекта)');
      err.statusCode = 404;
      err.code = 'COLLECT_ITEM_NOT_FOUND';
      throw err;
    }

    // Одиночка / однозначный комплект — сбрасываем pending ожидания.
    if (resolved.match !== 'kit_component' || applyProductIdsBefore.length === 0) {
      if (resolved.match !== 'kit_component') {
        clearUserPendingComponent(supplyId, { userId, userName });
      } else if (!stickyEarly && applyProductIdsBefore.length === 0) {
        clearUserPendingComponent(supplyId, { userId, userName });
      }
    }

    const itemId = Number(resolved.item.id);
    const kitProductId = resolved.item.product_id != null ? Number(resolved.item.product_id) : null;
    const planned = Math.max(0, parseInt(resolved.item.quantity, 10) || 0);
    const collectedBefore = Math.max(0, parseInt(resolved.item.collected_quantity, 10) || 0);

    const isKit = kitProductId != null ? await isKitProductId(kitProductId) : false;
    const components = isKit
      ? aggregateKitComponents(await getKitComponents(kitProductId))
      : [];
    const isComponentScan = resolved.match === 'kit_component' && isKit && components.length > 0;
    const isWholeKitScan = isWholeKitLabelScan({
      match: resolved.match,
      isKit,
      components,
      scannedProductId: resolved.scannedProductId,
      kitProductId,
    });
    if (isWholeKitScan) {
      const kitSku = resolved.item.sku || resolved.item.product_sku || '';
      const err = new Error(
        kitSku
          ? `Это этикетка комплекта ${kitSku}. На сборке сканируйте комплектующие.`
          : 'Это этикетка комплекта. На сборке сканируйте комплектующие.'
      );
      err.statusCode = 409;
      err.code = 'COLLECT_KIT_LABEL';
      err.details = {
        supplyItemId: itemId,
        productId: kitProductId,
        sku: kitSku || null,
        name: resolved.item.name || resolved.item.product_name || null,
      };
      throw err;
    }

    if (!allowOverage && collectedBefore >= planned) {
      const err = new Error(
        `Позиция уже собрана полностью (${collectedBefore} из ${planned}). Больше не нужно добавлять этот товар в поставку.`
      );
      err.statusCode = 409;
      err.code = 'COLLECT_OVERAGE';
      err.details = {
        supplyItemId: itemId,
        productId: kitProductId,
        planned,
        collected: collectedBefore,
        sku: resolved.item.sku || resolved.item.product_sku || null,
        name: resolved.item.name || resolved.item.product_name || null,
      };
      throw err;
    }

    let unitsCompleted = 0;
    let updatedRow = null;
    let progressAfter = parseProgress(resolved.item.collect_component_progress);
    let action = 'collected';
    let message = null;

    const client = await getClient();
    try {
      await client.query('BEGIN');
      const locked = await client.query(
        `SELECT id, fbo_supply_id, product_id, quantity, collected_quantity,
                collect_component_progress, sku, barcode, name
         FROM fbo_supply_items
         WHERE id = $1 AND fbo_supply_id = $2
         FOR UPDATE`,
        [itemId, supplyId]
      );
      const lockedRow = locked.rows?.[0];
      if (!lockedRow) {
        const err = new Error('Строка поставки не найдена');
        err.statusCode = 404;
        throw err;
      }

      const plannedLocked = Math.max(0, parseInt(lockedRow.quantity, 10) || 0);
      let collectedLocked = Math.max(0, parseInt(lockedRow.collected_quantity, 10) || 0);
      let progress = parseProgress(lockedRow.collect_component_progress);

      if (!allowOverage && collectedLocked >= plannedLocked) {
        const err = new Error(
          `Позиция уже собрана полностью (${collectedLocked} из ${plannedLocked}). Больше не нужно добавлять этот товар в поставку.`
        );
        err.statusCode = 409;
        err.code = 'COLLECT_OVERAGE';
        err.details = {
          supplyItemId: itemId,
          productId: kitProductId,
          planned: plannedLocked,
          collected: collectedLocked,
          sku: lockedRow.sku || resolved.item.product_sku || null,
          name: lockedRow.name || resolved.item.product_name || null,
        };
        throw err;
      }

      const stockCover =
        supply.deduct_stock === true && skipStockCover !== true
          ? await stockCoverForSupplyItem(supply, {
              id: itemId,
              productId: kitProductId,
              quantity: plannedLocked,
            })
          : null;

      if (isComponentScan) {
        const idsToApply = [
          ...applyProductIdsBefore.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0),
          Number(resolved.scannedProductId),
        ].filter((id, idx, arr) => Number.isFinite(id) && id > 0 && arr.indexOf(id) === idx);

        unitsCompleted = 0;
        for (const compId of idsToApply) {
          const perKit =
            components.find((c) => Number(c.component_product_id) === compId)?.quantity || 1;
          const key = String(compId);
          if (!kitComponentStillNeeded(progress, components, compId)) {
            const err = new Error(
              `Эта комплектующая уже отсканирована для текущего комплекта. Отсканируйте оставшиеся комплектующие.`
            );
            err.statusCode = 409;
            err.code = 'COLLECT_COMPONENT_ALREADY';
            err.details = {
              supplyItemId: itemId,
              componentProductId: compId,
              need: Math.max(1, parseInt(perKit, 10) || 1),
              got: Math.max(0, parseInt(progress[key], 10) || 0),
            };
            throw err;
          }
          const beforeCompletable = kitsCompletableFromProgress(progress, components);
          progress[key] = (progress[key] || 0) + 1;
          const afterCompletable = kitsCompletableFromProgress(progress, components);
          let stepUnits = Math.max(0, afterCompletable - beforeCompletable);

          if (stepUnits > 0) {
            const room = allowOverage
              ? stepUnits
              : Math.min(stepUnits, Math.max(0, plannedLocked - collectedLocked));
            if (room <= 0 && !allowOverage) {
              progress[key] = Math.max(0, (progress[key] || 0) - 1);
              if (progress[key] === 0) delete progress[key];
              const err = new Error(
                `Позиция уже собрана полностью (${collectedLocked} из ${plannedLocked}). Больше не нужно добавлять этот товар в поставку.`
              );
              err.statusCode = 409;
              err.code = 'COLLECT_OVERAGE';
              throw err;
            }
            const applyUnits = allowOverage ? stepUnits : room;
            progress = subtractKitsFromProgress(progress, components, applyUnits);
            collectedLocked += applyUnits;
            unitsCompleted += applyUnits;
            action = 'collected';
            message =
              applyUnits === 1
                ? `Комплект собран — этикетка на печать (${collectedLocked} из ${plannedLocked})`
                : `Собрано комплектов: ${applyUnits} — этикетки на печать (${collectedLocked} из ${plannedLocked})`;
          } else {
            action = 'kit_progress';
            const summary = kitProgressSummary(progress, components);
            message = `Комплектующая принята${
              resolved.scannedComponentSku ? ` (${resolved.scannedComponentSku})` : ''
            }: ${summary.scannedPieces} из ${summary.needPieces} для следующего комплекта. Этикетка пока не печатается.`;
          }
        }
        if (unitsCompleted > 0) {
          action = 'collected';
          message =
            unitsCompleted === 1
              ? `Комплект собран — этикетка на печать (${collectedLocked} из ${plannedLocked})`
              : `Собрано комплектов: ${unitsCompleted} — этикетки на печать (${collectedLocked} из ${plannedLocked})`;
        }
      } else if (!isKit || components.length === 0) {
        // Обычный товар → сразу +1 и печать
        unitsCompleted = 1;
        collectedLocked += 1;
        action = 'collected';
        message = `Собрано ${collectedLocked} из ${plannedLocked}`;
      } else {
        // Комплект без состава в БД — как обычный товар
        unitsCompleted = 1;
        collectedLocked += 1;
        action = 'collected';
        message = `Собрано ${collectedLocked} из ${plannedLocked}`;
      }

      if (stockCover != null) {
        const projectedCollected = collectedLocked;
        const startsKitBeyondCover =
          unitsCompleted === 0 && isComponentScan && collectedLocked >= stockCover;
        if (projectedCollected > stockCover || startsKitBeyondCover) {
          const err = new Error(
            stockCover <= 0
              ? 'На складе нет свободного остатка для этой поставки: товар в пути или уже зарезервирован под другую поставку.'
              : `Для этой поставки с наличия можно собрать только ${stockCover} шт. Остальное в пути или зарезервировано под другие поставки.`
          );
          err.statusCode = 409;
          err.code = 'COLLECT_NO_STOCK';
          err.details = {
            supplyItemId: itemId,
            productId: kitProductId,
            stockCover,
            collected: collectedLocked - unitsCompleted,
          };
          throw err;
        }
      }

      const upd = await client.query(
        `UPDATE fbo_supply_items
         SET collected_quantity = $3,
             collect_component_progress = $4::jsonb,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND fbo_supply_id = $2
         RETURNING id, fbo_supply_id, product_id, quantity, collected_quantity,
                   collect_component_progress, sku, barcode, name`,
        [itemId, supplyId, collectedLocked, JSON.stringify(progress)]
      );
      updatedRow = upd.rows?.[0];
      progressAfter = progress;

      const loggedProductIds = isComponentScan
        ? [
            ...applyProductIdsBefore.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0),
            Number(resolved.scannedProductId),
          ].filter((id, idx, arr) => Number.isFinite(id) && id > 0 && arr.indexOf(id) === idx)
        : [resolved.scannedProductId];
      for (const scannedPid of loggedProductIds) {
        await insertScanLog({
          supplyId,
          itemId,
          productId: updatedRow.product_id,
          scannedProductId: scannedPid,
          barcode: code,
          userId,
          userName,
          client,
        });
      }

      await client.query('COMMIT');
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw e;
    } finally {
      client.release();
    }

    const progressKeys = Object.keys(progressAfter || {}).length;
    if (isComponentScan && progressKeys > 0) {
      setUserSticky(supplyId, itemId, { userId, userName });
    } else if (progressKeys === 0) {
      // Единица закрыта — sticky не держим: следующий 400мм + 650 соберёт другой комплект через pending.
      clearStickiesForSupplyItem(supplyId, itemId);
      clearUserSticky(supplyId, { userId, userName });
    } else if (action === 'collected') {
      setUserSticky(supplyId, itemId, { userId, userName });
    }
    clearUserPendingComponent(supplyId, { userId, userName });

    touchCollectPresence(supplyId, { userId, userName });

    // Первый успешный скан → этап «Сборка» + метка активности «Собирается» (5 мин).
    let supplyStatus = supply.status || 'new';
    let lastCollectAt = null;
    try {
      await touchFboSupplyCollectActivity(supplyId);
      lastCollectAt = new Date().toISOString();
      const promoted = await ensureFboSupplyStatusAtLeast(supplyId, 'collecting');
      if (promoted?.status) supplyStatus = promoted.status;
    } catch {
      /* ignore status promote errors */
    }

    const state = await this.getCollectState(supplyId, { profileId, userId, userName });
    const item =
      state.items.find((it) => it.id === itemId) ||
      mapItemCollectRow(
        {
          ...updatedRow,
          product_sku: resolved.item.product_sku,
          product_name: resolved.item.product_name,
          product_image: resolved.item.product_image,
        },
        { isKit, components }
      );

    const printProductId = updatedRow?.product_id != null ? Number(updatedRow.product_id) : null;
    const shouldPrint = action === 'collected' && unitsCompleted > 0 && printProductId;

    if (action === 'collected' && !printProductId) {
      const err = new Error('У позиции поставки нет привязанного товара — этикетку напечатать нельзя');
      err.statusCode = 400;
      err.code = 'NO_PRODUCT_FOR_LABEL';
      throw err;
    }

    return {
      action,
      match: resolved.match,
      scannedComponentSku: resolved.scannedComponentSku || null,
      unitsCompleted,
      kitProgress: isKit ? kitProgressSummary(progressAfter, components) : null,
      overage: item.collected > item.planned,
      warning:
        item.collected > item.planned
          ? `Собрано больше плана: ${item.collected} из ${item.planned}`
          : item.collected === item.planned && action === 'collected'
            ? `Позиция собрана полностью (${item.collected} из ${item.planned})`
            : message,
      message,
      supplyStatus,
      lastCollectAt,
      print: shouldPrint
        ? {
            productId: printProductId,
            copies: Math.max(1, unitsCompleted),
            marketplace: supply.marketplace || null,
            title: item.sku || item.name || `#${printProductId}`,
          }
        : null,
      item,
      state,
    };
  }
}

export default new FboSuppliesCollectService();

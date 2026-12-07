/**
 * Прогнозирование поставок FBO: остатки WB по складам (FBW).
 */

import { query, transaction } from '../config/database.js';
import integrationsService from './integrations.service.js';
import { findAll as findAllMarketplaceCabinets } from '../repositories/marketplace_cabinets.repository.pg.js';
import {
  fetchWbWarehousesInventory,
  fetchWbProductsOrdersCountMap,
  normalizeWbWarehouseInventoryItem,
} from './wbAnalytics.service.js';

/** Поставки WB в ERM, ещё не принятые на складе маркетплейса. */
export const FBO_FORECAST_PENDING_SUPPLY_STATUSES = [
  'new',
  'collecting',
  'packing',
  'ready_for_supply',
  'shipped',
];

const SYNC_COOLDOWN_MS = 20_000;
const INSERT_CHUNK = 400;
const ORDERS_COUNT_CACHE_MS = 10 * 60 * 1000;
const ordersCountCache = new Map();

function normalizeWbLinkKey(value) {
  return String(value ?? '')
    .trim()
    .replace(/;+$/g, '')
    .toLowerCase();
}

function trailingDigits(value) {
  const m = String(value ?? '').match(/([0-9]{5,})$/);
  return m ? m[1] : null;
}

/** Нормализация названия склада/кластера для сопоставления («Абакан-2» ≈ «Абакан 2»). */
export function normalizeClusterToken(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-_.,]+/g, '');
}

/** Артикул BS-1788 → vendor WB DTBS1788 (как в карточках без явного mp_wb_vendor_code). */
export function derivedWbVendorFromArticle(article) {
  const a = String(article ?? '').trim();
  if (!a || !a.includes('-')) return null;
  const derived = `DT${a.replace(/-/g, '').toUpperCase()}`;
  return derived.length > 3 ? derived : null;
}

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isNaN(n) ? null : n;
}

function normalizeOrgId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function resolveWbApiKey({ profileId, organizationId }) {
  const orgId = normalizeOrgId(organizationId);
  const pid = normalizeProfileId(profileId);
  if (orgId) {
    const cabinets = await findAllMarketplaceCabinets(orgId).catch(() => []);
    const wb = (cabinets || []).find(
      (c) => String(c?.marketplace_type).toLowerCase() === 'wildberries' && c?.is_active
    );
    const key = wb?.config?.api_key ?? wb?.config?.apiKey;
    if (key) return String(key).trim();
  }
  const cfg = await integrationsService.getMarketplaceConfig('wildberries', {
    profileId: pid,
    organizationId: orgId,
  });
  const key = cfg?.api_key ?? cfg?.apiKey;
  if (!key) {
    const err = new Error(
      'Не настроен API-ключ Wildberries. Укажите токен с доступом «Аналитика» в интеграции или кабинете организации.'
    );
    err.statusCode = 400;
    throw err;
  }
  return String(key).trim();
}

async function buildWbProductLookup(profileId, organizationId = null) {
  const pid = normalizeProfileId(profileId);
  const orgId = normalizeOrgId(organizationId);
  const r = await query(
    `
    SELECT DISTINCT ON (p.id)
      p.id AS product_id,
      COALESCE(ps.sku, '') AS sku,
      ps.mp_extra,
      ps.marketplace_product_id,
      p.name,
      p.sku AS article,
      p.mp_wb_vendor_code,
      TRIM(
        COALESCE(
          p.wb_draft::jsonb->>'nmId',
          p.wb_draft::jsonb->>'nmID',
          p.wb_draft::jsonb->>'nm_id',
          ''
        )
      ) AS wb_nm_id
    FROM products p
    LEFT JOIN product_skus ps ON ps.product_id = p.id AND ps.marketplace = 'wb'
    WHERE (
        ps.id IS NOT NULL
        OR NULLIF(TRIM(p.mp_wb_vendor_code), '') IS NOT NULL
        OR NULLIF(
          TRIM(
            COALESCE(
              p.wb_draft::jsonb->>'nmId',
              p.wb_draft::jsonb->>'nmID',
              p.wb_draft::jsonb->>'nm_id',
              ''
            )
          ),
          ''
        ) IS NOT NULL
      )
      AND (
        ($1::bigint IS NULL AND $2::bigint IS NULL)
        OR ($1::bigint IS NOT NULL AND p.profile_id = $1)
        OR ($2::bigint IS NOT NULL AND p.organization_id = $2)
      )
    ORDER BY p.id, ps.id NULLS LAST
    `,
    [pid, orgId]
  );

  const byNm = new Map();
  const byChrt = new Map();
  const byVendor = new Map();
  const byArticle = new Map();
  const byNmChrt = new Map();

  const put = (map, key, info) => {
    const k = key != null ? String(key).trim() : '';
    if (!k || map.has(k)) return;
    map.set(k, info);
  };

  const putVendor = (raw, info) => {
    const key = normalizeWbLinkKey(raw);
    if (key) put(byVendor, key, info);
  };

  for (const row of r.rows || []) {
    const extra = row.mp_extra && typeof row.mp_extra === 'object' ? row.mp_extra : {};
    const skuStr = String(row.sku || '').trim();
    const extraBarcode = extra.barcode ?? extra.wb_barcode;
    let wbBarcode = null;
    if (extraBarcode && String(extraBarcode).trim()) {
      wbBarcode = String(extraBarcode).trim();
    } else if (/^\d{5,}$/.test(skuStr)) {
      wbBarcode = skuStr;
    }
    const info = {
      productId: Number(row.product_id),
      name: row.name || null,
      article: row.article || null,
      sku: row.sku || null,
      wbBarcode,
    };
    const sku = String(row.sku || '')
      .trim()
      .replace(/;+$/g, '');
    const article = String(row.article || '')
      .trim()
      .replace(/;+$/g, '');
    const mpVendor = String(row.mp_wb_vendor_code || '')
      .trim()
      .replace(/;+$/g, '');
    const chrtExtra = extra.chrtId ?? extra.chrtID ?? extra.chrt_id;
    const wbNmId = String(row.wb_nm_id || '').trim();
    const mpProductId =
      row.marketplace_product_id != null ? String(row.marketplace_product_id).trim() : '';

    if (wbNmId && /^\d+$/.test(wbNmId)) {
      put(byNm, wbNmId, info);
    }

    if (mpProductId && /^\d+$/.test(mpProductId)) {
      put(byNm, mpProductId, info);
    }

    if (/^\d+$/.test(sku)) {
      put(byChrt, sku, info);
      if (wbNmId) {
        put(byNmChrt, `${wbNmId}:${sku}`, info);
      }
      if (mpProductId && mpProductId !== wbNmId) {
        put(byNmChrt, `${mpProductId}:${sku}`, info);
      }
    } else if (sku) {
      putVendor(sku, info);
      const tail = trailingDigits(sku);
      if (tail) put(byNm, tail, info);
      if (sku.includes(':')) {
        const composite = sku.replace(/;+$/g, '').trim();
        put(byNmChrt, composite, info);
        const [compositeNm, ...compositeChrtParts] = composite.split(':');
        const compositeChrt = compositeChrtParts.join(':').trim();
        if (/^\d+$/.test(compositeNm) && compositeChrt) {
          put(byNm, compositeNm, info);
          put(byChrt, compositeChrt, info);
        }
      }
    }

    if (mpVendor) {
      putVendor(mpVendor, info);
    }

    if (article) {
      put(byArticle, normalizeWbLinkKey(article), info);
      const tail = trailingDigits(article);
      if (tail) put(byNm, tail, info);
      const derivedVendor = derivedWbVendorFromArticle(article);
      if (derivedVendor) putVendor(derivedVendor, info);
    }

    if (chrtExtra != null && String(chrtExtra).trim() !== '') {
      const chrtKey = String(chrtExtra).trim();
      put(byChrt, chrtKey, info);
      const nmForComposite = wbNmId || (/^\d+$/.test(mpProductId) ? mpProductId : '');
      if (nmForComposite) {
        put(byNmChrt, `${nmForComposite}:${chrtKey}`, info);
      }
    }
  }

  return { byNm, byChrt, byVendor, byArticle, byNmChrt };
}

export function resolveProduct(lookup, { nmId, chrtId, vendorCode, externalSku }) {
  const nm = nmId != null ? String(nmId).trim() : '';
  const chrt = chrtId != null ? String(chrtId).trim() : '';
  const vc = normalizeWbLinkKey(vendorCode);
  const ext = externalSku != null ? String(externalSku).trim() : '';
  const extNm = ext.includes(':') ? ext.split(':')[0].trim() : ext;
  const extChrt = ext.includes(':') ? ext.split(':').slice(1).join(':').trim() : '';

  if (ext && ext.includes(':') && lookup.byNmChrt.has(ext)) {
    return lookup.byNmChrt.get(ext);
  }

  const nmKey = nm || (/^\d+$/.test(extNm) ? extNm : '');
  const chrtKey = chrt || (/^\d+$/.test(extChrt) ? extChrt : '');

  if (nmKey && chrtKey) {
    const composite = `${nmKey}:${chrtKey}`;
    if (lookup.byNmChrt.has(composite)) return lookup.byNmChrt.get(composite);
  }
  if (chrtKey && lookup.byChrt.has(chrtKey)) return lookup.byChrt.get(chrtKey);
  if (nmKey && lookup.byNm.has(nmKey)) return lookup.byNm.get(nmKey);
  if (vc && lookup.byVendor.has(vc)) return lookup.byVendor.get(vc);
  if (vc && lookup.byArticle.has(vc)) return lookup.byArticle.get(vc);
  return null;
}

async function resolveMissingWbVendorCodes(rows, { profileId, organizationId } = {}) {
  const missing = [
    ...new Set(
      rows
        .filter((row) => !row.productId && !row.wbVendorCode && row.nmId != null)
        .map((row) => String(row.nmId).trim())
        .filter((nm) => nm !== '' && /^\d+$/.test(nm))
    ),
  ];
  if (missing.length === 0) return new Map();
  try {
    return await integrationsService.getWildberriesVendorCodeMapByNmIds(missing, {
      profileId: normalizeProfileId(profileId),
      organizationId: normalizeOrgId(organizationId),
    });
  } catch {
    return new Map();
  }
}

export function resolveWbBarcode(row) {
  const chrt = row.chrtId != null ? String(row.chrtId).trim() : '';
  if (chrt && /^\d{5,}$/.test(chrt)) return chrt;
  const ext = String(row.externalSku || '');
  if (ext.includes(':')) {
    const part = ext.split(':').slice(1).join(':').trim();
    if (part && /^\d+$/.test(part)) return part;
  }
  const linked = row.wbBarcode != null ? String(row.wbBarcode).trim() : '';
  if (linked) return linked;
  return '';
}

function enrichForecastRow(row, lookup, vendorOverride = null) {
  const wbVendorCode =
    vendorOverride != null && String(vendorOverride).trim() !== ''
      ? String(vendorOverride).trim()
      : row.wb_vendor_code ?? row.wbVendorCode ?? null;
  const product = resolveProduct(lookup, {
    nmId: row.nm_id ?? row.nmId,
    chrtId: row.chrt_id ?? row.chrtId,
    vendorCode: wbVendorCode,
    externalSku: row.external_sku ?? row.externalSku,
  });
  const productId = product?.productId ?? (row.product_id != null ? Number(row.product_id) : null);
  const productName = product?.name ?? row.product_name ?? null;
  const productArticle = product?.article ?? row.product_article ?? null;
  const wbBarcode = resolveWbBarcode({
    chrtId: row.chrt_id ?? row.chrtId,
    externalSku: row.external_sku ?? row.externalSku,
    wbBarcode: product?.wbBarcode ?? null,
  });
  return {
    id: row.id,
    nmId: row.nm_id ?? row.nmId,
    chrtId: row.chrt_id ?? row.chrtId,
    wbBarcode,
    warehouseId: row.warehouse_id ?? row.warehouseId,
    warehouseName: row.warehouse_name ?? row.warehouseName,
    regionName: row.region_name ?? row.regionName,
    quantity: Number(row.quantity) || 0,
    inWayToClient: Number(row.in_way_to_client ?? row.inWayToClient) || 0,
    inWayFromClient: Number(row.in_way_from_client ?? row.inWayFromClient) || 0,
    externalSku: row.external_sku ?? row.externalSku,
    wbVendorCode,
    productId: Number.isFinite(productId) ? productId : null,
    productName,
    productArticle,
    available: Math.max(0, Number(row.quantity) || 0),
  };
}

const UNKNOWN_CLUSTER = '__unknown__';

function clusterKeyFromRegion(regionName) {
  const n = String(regionName || '').trim();
  return n || UNKNOWN_CLUSTER;
}

function clusterLabelFromKey(key) {
  return key === UNKNOWN_CLUSTER ? 'Без региона' : key;
}

export function normalizeForecastMarketplace(value) {
  const s = String(value || 'wb').trim().toLowerCase();
  if (s === 'ozon') return 'ozon';
  if (s === 'ym' || s === 'yandex' || s === 'yandexmarket') return 'ym';
  return 'wb';
}

/** Кластер из строки снимка остатков. Ozon хранит «склад · кластер», Яндекс — warehouseId. */
export function clusterFromInventoryWarehouse(marketplace, warehouseName) {
  const raw = String(warehouseName || '').trim();
  const mp = normalizeForecastMarketplace(marketplace);
  if (!raw) return { warehouse: '', cluster: 'Без кластера' };
  if (mp === 'ozon') {
    const parts = raw.split(' · ').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 2) {
      return { warehouse: parts[0], cluster: parts.slice(1).join(' · ') };
    }
    return { warehouse: raw, cluster: raw };
  }
  if (mp === 'ym') {
    const m = raw.match(/^warehouseId:(.+)$/i);
    if (m) return { warehouse: raw, cluster: `Склад ${m[1]}` };
    return { warehouse: raw, cluster: raw };
  }
  return { warehouse: raw, cluster: raw };
}

function productRowKey(row) {
  const nm = row.nmId != null ? String(row.nmId) : '';
  const chrt = row.chrtId != null ? String(row.chrtId) : '';
  if (nm && chrt) return `${nm}:${chrt}`;
  if (row.externalSku) return String(row.externalSku);
  return `id:${row.id}`;
}

export function normalizeZeroStockBoostPercent(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(200, Math.max(0, Math.round(n)));
}

export function normalizeOrdersDays(v) {
  const n = toInt(v);
  if (n >= 1 && n <= 366) return n;
  return 30;
}

export function resolveOrdersPeriod({ ordersDays = null, ordersStart = null, ordersEnd = null } = {}) {
  const startIso = String(ordersStart ?? '').trim().slice(0, 10);
  const endIso = String(ordersEnd ?? '').trim().slice(0, 10);
  const startDate = parseIsoDate(startIso);
  const endDate = parseIsoDate(endIso);

  if (startDate && endDate && startDate <= endDate) {
    const days = Math.min(366, countInclusiveDays(startIso, endIso));
    return { start: startIso, end: endIso, days };
  }

  const days = normalizeOrdersDays(ordersDays ?? 30);
  const end = new Date();
  const start = new Date(end);
  start.setDate(start.getDate() - (days - 1));
  return {
    start: formatIsoDate(start),
    end: formatIsoDate(end),
    days,
  };
}

function parseIsoDate(value) {
  const m = String(value ?? '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatIsoDate(d) {
  return d.toISOString().slice(0, 10);
}

function countInclusiveDays(startIso, endIso) {
  const start = parseIsoDate(startIso);
  const end = parseIsoDate(endIso);
  if (!start || !end || start > end) return 1;
  const ms = end.getTime() - start.getTime();
  return Math.max(1, Math.floor(ms / 86400000) + 1);
}

export function calcAvgOrdersPerDay(orders, ordersDays) {
  const d = Math.max(1, normalizeOrdersDays(ordersDays));
  const o = toInt(orders);
  if (o <= 0) return 0;
  return Math.round((o / d) * 100) / 100;
}

export function scaleOrdersForPlan(orders, planDays, ordersDays) {
  const o = toInt(orders);
  if (o <= 0) return 0;
  const plan = normalizePlanDays(planDays);
  const ord = normalizeOrdersDays(ordersDays);
  if (plan === ord) return o;
  return Math.max(0, Math.round((o * plan) / ord));
}

export function applyZeroStockBoost(toSupply, availability, boostPercent) {
  const boost = normalizeZeroStockBoostPercent(boostPercent);
  if (boost <= 0 || toInt(availability) !== 0) return toInt(toSupply);
  const base = toInt(toSupply);
  if (base <= 0) return 0;
  return Math.ceil(base * (1 + boost / 100));
}

export function calcClusterToSupply({
  availability,
  orders,
  planDays = 30,
  ordersDays = 30,
  zeroStockBoostPercent = 0,
  pendingSupply = 0,
  includePendingSupply = true,
}) {
  const avg = calcAvgOrdersPerDay(orders, ordersDays);
  const forecastQty = avg * normalizePlanDays(planDays);
  const pending = includePendingSupply ? toInt(pendingSupply) : 0;
  let toSupply = forecastQty - toInt(availability) - pending;
  if (toInt(availability) === 0) {
    toSupply = applyZeroStockBoost(Math.max(0, toSupply), 0, zeroStockBoostPercent);
  } else {
    toSupply = Math.max(0, Math.ceil(toSupply));
  }
  return toSupply;
}

export function resolvePlacementClusterKey(placementName, knownClusterKeys = null, warehouseToMacro = null) {
  const raw = clusterKeyFromRegion(placementName);
  const keysSet =
    knownClusterKeys instanceof Set ? knownClusterKeys : knownClusterKeys ? new Set(knownClusterKeys) : null;

  if (keysSet && keysSet.size > 0) {
    if (keysSet.has(raw)) return raw;
    const rawLower = raw.toLowerCase();
    for (const key of keysSet) {
      if (key.toLowerCase() === rawLower) return key;
      if (clusterLabelFromKey(key).toLowerCase() === rawLower) return key;
    }
  }

  const placementToken = normalizeClusterToken(placementName);
  if (placementToken && warehouseToMacro instanceof Map && warehouseToMacro.size > 0) {
    if (warehouseToMacro.has(placementToken)) {
      return warehouseToMacro.get(placementToken);
    }
    for (const [whToken, macroKey] of warehouseToMacro) {
      if (!whToken || whToken.length < 3) continue;
      if (placementToken.includes(whToken) || whToken.includes(placementToken)) {
        return macroKey;
      }
    }
  }

  return raw;
}

async function buildWbWarehouseToMacroMap(snapshotId) {
  const sid = Number(snapshotId);
  if (!Number.isFinite(sid) || sid < 1) return new Map();
  const r = await query(
    `
    SELECT DISTINCT warehouse_name, region_name
    FROM wb_fbo_forecast_rows
    WHERE snapshot_id = $1
      AND warehouse_name IS NOT NULL
      AND TRIM(warehouse_name) <> ''
    `,
    [sid]
  );
  const map = new Map();
  for (const row of r.rows || []) {
    const token = normalizeClusterToken(row.warehouse_name);
    const macroKey = clusterKeyFromRegion(row.region_name);
    if (token && macroKey !== UNKNOWN_CLUSTER) {
      map.set(token, macroKey);
    }
  }
  return map;
}

async function buildPendingFboSupplyByProductCluster(
  profileId,
  organizationId,
  knownClusterKeys = null,
  warehouseToMacro = null,
  marketplaceCodes = ['wb']
) {
  const pid = normalizeProfileId(profileId);
  const orgId = normalizeOrgId(organizationId);
  const keysSet =
    knownClusterKeys instanceof Set ? new Set(knownClusterKeys) : new Set(knownClusterKeys || []);

  const r = await query(
    `
    SELECT
      i.product_id,
      i.quantity,
      i.barcode,
      i.sku,
      i.mp_offer_id,
      i.mp_product_id,
      i.name AS item_name,
      s.placement_cluster,
      p.sku AS article,
      p.name AS product_name
    FROM fbo_supply_items i
    INNER JOIN fbo_supplies s ON s.id = i.fbo_supply_id
    LEFT JOIN products p ON p.id = i.product_id
    WHERE LOWER(TRIM(s.marketplace)) = ANY($4::text[])
      AND s.status = ANY($3::text[])
      AND (
        ($1::bigint IS NULL AND $2::bigint IS NULL)
        OR ($1::bigint IS NOT NULL AND s.profile_id = $1)
        OR ($2::bigint IS NOT NULL AND s.organization_id = $2)
      )
    `,
    [pid, orgId, FBO_FORECAST_PENDING_SUPPLY_STATUSES, marketplaceCodes]
  );

  /** @type {Map<string, Array<{productId:number|null, qty:number, label:string, nmId:string, chrtId:string, vendorCode:string}>>} */
  const pendingByCluster = new Map();

  for (const row of r.rows || []) {
    const qty = toInt(row.quantity);
    if (qty <= 0) continue;
    const ck = resolvePlacementClusterKey(row.placement_cluster, keysSet, warehouseToMacro);
    keysSet.add(ck);

    const productId =
      row.product_id != null && Number.isFinite(Number(row.product_id))
        ? Number(row.product_id)
        : null;
    const nmId = row.mp_product_id != null ? String(row.mp_product_id).trim() : '';
    const barcode = row.barcode != null ? String(row.barcode).trim() : '';
    const sku = row.sku != null ? String(row.sku).trim() : '';
    const vendorCode = normalizeWbLinkKey(row.mp_offer_id || sku);
    const chrtId = /^\d+$/.test(barcode) ? barcode : /^\d+$/.test(sku) ? sku : '';
    const label =
      row.article ||
      row.product_name ||
      row.item_name ||
      sku ||
      vendorCode ||
      (productId != null ? `Товар #${productId}` : nmId ? `nm ${nmId}` : 'Позиция');

    const list = pendingByCluster.get(ck) || [];
    list.push({ productId, qty, label, nmId, chrtId, vendorCode });
    pendingByCluster.set(ck, list);
  }

  return { pendingByCluster, clusterKeys: [...keysSet] };
}

function matchPendingSupplyToProduct(prod, clusterKey, pendingByCluster) {
  const entries = pendingByCluster?.get(clusterKey);
  if (!entries?.length) return { pendingSupply: 0, inTransitItems: [] };

  const pid = prod.productId != null ? Number(prod.productId) : null;
  const nm = prod.nmId != null ? String(prod.nmId).trim() : '';
  const chrt = prod.chrtId != null ? String(prod.chrtId).trim() : '';
  const fk = nm && chrt ? `${nm}:${chrt}` : '';
  const vc = normalizeWbLinkKey(prod.wbVendorCode);

  let pendingSupply = 0;
  const itemMap = new Map();

  for (const e of entries) {
    let match = false;
    if (pid != null && e.productId != null && pid === e.productId) match = true;
    else if (fk && e.nmId && e.chrtId && `${e.nmId}:${e.chrtId}` === fk) match = true;
    else if (vc && e.vendorCode && e.vendorCode === vc) match = true;
    else if (fk && e.nmId && !e.chrtId && e.nmId === nm) match = true;
    if (!match) continue;

    pendingSupply += e.qty;
    const key = e.label || String(e.productId ?? e.nmId ?? 'item');
    itemMap.set(key, (itemMap.get(key) || 0) + e.qty);
  }

  const inTransitItems = [...itemMap.entries()].map(([label, qty]) => ({ label, qty }));
  return { pendingSupply, inTransitItems };
}

function buildWarehouseClusterMap(flatRows) {
  const map = new Map();
  for (const row of flatRows) {
    const wh = row.warehouseId != null ? String(row.warehouseId) : '';
    if (!wh) continue;
    map.set(wh, clusterKeyFromRegion(row.regionName));
  }
  return map;
}

function resolveProductTotalOrders(row, { wbByNm, erm }) {
  const nm = row.nmId != null ? String(row.nmId).trim() : '';
  const vendor = normalizeWbLinkKey(row.wbVendorCode);
  const productId = row.productId != null ? Number(row.productId) : NaN;

  if (nm && wbByNm.has(nm)) return wbByNm.get(nm);
  if (nm && erm.byNm.has(nm)) return erm.byNm.get(nm);
  if (Number.isFinite(productId) && erm.byProduct.has(productId)) {
    return erm.byProduct.get(productId);
  }
  if (vendor && erm.byOffer.has(vendor)) return erm.byOffer.get(vendor);
  return 0;
}

function resolveClusterOrders(nm, clusterKey, clusterWeight, totalWeight, totalOrders, erm, whToCluster) {
  let ermSum = 0;
  if (nm) {
    for (const [key, qty] of erm.byNmWh) {
      const sep = key.indexOf(':');
      if (sep < 0) continue;
      const nmPart = key.slice(0, sep);
      const wh = key.slice(sep + 1);
      if (nmPart !== nm) continue;
      if (whToCluster.get(wh) === clusterKey) ermSum += qty;
    }
  }
  if (ermSum > 0) return ermSum;
  if (totalOrders <= 0) return 0;
  if (totalWeight > 0) return Math.round((totalOrders * clusterWeight) / totalWeight);
  return 0;
}

export function pivotForecastByCluster(
  flatRows,
  {
    wbByNm,
    erm,
    clusterFilter = null,
    planDays = 30,
    ordersDays = 30,
    zeroStockBoostPercent = 0,
    pendingByCluster = null,
    extraClusterKeys = null,
    includePendingSupply = true,
  } = {}
) {
  const whToCluster = buildWarehouseClusterMap(flatRows);
  const clusterKeysSet = new Set();
  for (const ck of extraClusterKeys || []) {
    if (!clusterFilter || ck === clusterFilter) clusterKeysSet.add(ck);
  }
  const products = new Map();

  for (const row of flatRows) {
    const ck = clusterKeyFromRegion(row.regionName);
    if (clusterFilter && ck !== clusterFilter) continue;
    clusterKeysSet.add(ck);

    const pk = productRowKey(row);
    let prod = products.get(pk);
    if (!prod) {
      prod = {
        id: pk,
        nmId: row.nmId,
        chrtId: row.chrtId,
        externalSku: row.externalSku,
        wbVendorCode: row.wbVendorCode,
        productId: row.productId,
        productName: row.productName,
        productArticle: row.productArticle,
        wbBarcode: row.wbBarcode,
        clusters: new Map(),
      };
      products.set(pk, prod);
    }
    if (!prod.wbBarcode && row.wbBarcode) {
      prod.wbBarcode = row.wbBarcode;
    }

    let cm = prod.clusters.get(ck);
    if (!cm) {
      cm = { availability: 0, reserve: 0, returnQty: 0, weight: 0 };
      prod.clusters.set(ck, cm);
    }
    cm.availability += row.quantity || 0;
    cm.reserve += row.inWayToClient || 0;
    cm.returnQty += row.inWayFromClient || 0;
    cm.weight += (row.quantity || 0) + (row.inWayToClient || 0) + (row.inWayFromClient || 0);
  }

  const clusterKeys = [...clusterKeysSet].sort((a, b) =>
    clusterLabelFromKey(a).localeCompare(clusterLabelFromKey(b), 'ru')
  );

  const pivotedRows = [];
  for (const prod of products.values()) {
    const nm = prod.nmId != null ? String(prod.nmId).trim() : '';
    const totalOrders = resolveProductTotalOrders(prod, { wbByNm, erm });
    let totalWeight = 0;
    for (const cm of prod.clusters.values()) totalWeight += cm.weight;

    const clusterMetrics = {};
    let rowOrdersTotal = 0;
    let rowQty = 0;
    let rowRes = 0;
    let rowRet = 0;
    let rowSupply = 0;

    for (const ck of clusterKeys) {
      const cm = prod.clusters.get(ck) || {
        availability: 0,
        reserve: 0,
        returnQty: 0,
        weight: 0,
      };
      const orders = resolveClusterOrders(
        nm,
        ck,
        cm.weight,
        totalWeight,
        totalOrders,
        erm,
        whToCluster
      );
      const pendingMatch = matchPendingSupplyToProduct(prod, ck, pendingByCluster);
      const pendingSupply = pendingMatch.pendingSupply;
      const inTransitItems = pendingMatch.inTransitItems;
      const toSupply = calcClusterToSupply({
        availability: cm.availability,
        orders,
        planDays,
        ordersDays,
        zeroStockBoostPercent,
        pendingSupply,
        includePendingSupply,
      });
      clusterMetrics[ck] = {
        availability: cm.availability,
        orders,
        avgOrdersPerDay: calcAvgOrdersPerDay(orders, ordersDays),
        reserve: cm.reserve,
        return: cm.returnQty,
        pendingSupply,
        inTransitItems,
        toSupply,
      };
      rowOrdersTotal += orders;
      rowQty += cm.availability;
      rowRes += cm.reserve;
      rowRet += cm.returnQty;
      rowSupply += toSupply;
    }

    pivotedRows.push({
      id: prod.id,
      nmId: prod.nmId,
      chrtId: prod.chrtId,
      externalSku: prod.externalSku,
      wbBarcode: resolveWbBarcode(prod),
      wbVendorCode: prod.wbVendorCode,
      productId: prod.productId,
      productName: prod.productName,
      productArticle: prod.productArticle,
      clusterMetrics,
      ordersCount: rowOrdersTotal,
      quantity: rowQty,
      inWayToClient: rowRes,
      inWayFromClient: rowRet,
      toSupply: rowSupply,
    });
  }

  pivotedRows.sort((a, b) => {
    const sa = a.wbVendorCode || a.externalSku || '';
    const sb = b.wbVendorCode || b.externalSku || '';
    return sa.localeCompare(sb, 'ru');
  });

  const clusters = clusterKeys.map((key) => ({
    key,
    name: clusterLabelFromKey(key),
  }));

  const totals = pivotedRows.reduce(
    (acc, row) => {
      acc.rowCount += 1;
      acc.quantity += row.quantity;
      acc.inWayToClient += row.inWayToClient;
      acc.inWayFromClient += row.inWayFromClient;
      acc.ordersCount += row.ordersCount;
      acc.toSupply += row.toSupply;
      return acc;
    },
    {
      quantity: 0,
      inWayToClient: 0,
      inWayFromClient: 0,
      ordersCount: 0,
      toSupply: 0,
      rowCount: 0,
    }
  );

  return { rows: pivotedRows, clusters, totals };
}

function rowMatchesSearch(row, q) {
  if (!q) return true;
  const hay = [
    row.wbVendorCode,
    row.externalSku,
    row.productName,
    row.productArticle,
    row.nmId,
  ]
    .map((v) => (v != null ? String(v).toLowerCase() : ''))
    .join(' ');
  return hay.includes(q);
}

function normalizePlanDays(v) {
  const n = toInt(v);
  if (n === 60 || n === 90) return n;
  return 30;
}

function toInt(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

async function buildErmWbOrderCounts(profileId, ordersPeriod) {
  const pid = normalizeProfileId(profileId);
  const period = resolveOrdersPeriod(ordersPeriod);
  const r = await query(
    `
    SELECT
      NULLIF(TRIM(CAST(o.marketplace_sku AS TEXT)), '') AS nm_id,
      o.product_id,
      LOWER(TRIM(COALESCE(o.offer_id, ''))) AS offer_id,
      CASE
        WHEN TRIM(COALESCE(o.delivery_address, '')) ~ '^[0-9]+'
          THEN (regexp_match(TRIM(o.delivery_address), '^([0-9]+)'))[1]
        ELSE NULL
      END AS warehouse_id,
      SUM(o.quantity)::int AS order_qty
    FROM orders o
    WHERE o.marketplace = 'wb'
      AND ($1::bigint IS NULL OR o.profile_id = $1)
      AND o.created_at >= $2::date
      AND o.created_at < ($3::date + interval '1 day')
      AND COALESCE(LOWER(TRIM(o.status)), '') NOT IN ('cancelled', 'canceled', 'cancel')
    GROUP BY 1, 2, 3, 4
    `,
    [pid, period.start, period.end]
  );

  const byNm = new Map();
  const byNmWh = new Map();
  const byProduct = new Map();
  const byOffer = new Map();

  for (const row of r.rows || []) {
    const qty = toInt(row.order_qty);
    if (qty <= 0) continue;
    const nm = row.nm_id != null ? String(row.nm_id).trim() : '';
    const wh = row.warehouse_id != null ? String(row.warehouse_id).trim() : '';
    const pidNum = row.product_id != null ? Number(row.product_id) : NaN;
    const offer = row.offer_id != null ? String(row.offer_id).trim() : '';

    if (nm) {
      byNm.set(nm, (byNm.get(nm) || 0) + qty);
      if (wh) {
        const k = `${nm}:${wh}`;
        byNmWh.set(k, (byNmWh.get(k) || 0) + qty);
      }
    }
    if (Number.isFinite(pidNum)) {
      byProduct.set(pidNum, (byProduct.get(pidNum) || 0) + qty);
    }
    if (offer) {
      byOffer.set(offer, (byOffer.get(offer) || 0) + qty);
    }
  }

  return { byNm, byNmWh, byProduct, byOffer };
}

async function getWbOrdersCountMap({ profileId, organizationId, ordersPeriod }) {
  const pid = normalizeProfileId(profileId);
  const orgId = normalizeOrgId(organizationId);
  const period = resolveOrdersPeriod(ordersPeriod);
  const cacheKey = `${pid ?? 'all'}:${orgId ?? ''}:${period.start}:${period.end}`;
  const cached = ordersCountCache.get(cacheKey);
  if (cached && Date.now() - cached.at < ORDERS_COUNT_CACHE_MS) {
    return cached.map;
  }

  let map = new Map();
  try {
    const apiKey = await resolveWbApiKey({ profileId: pid, organizationId: orgId });
    map = await fetchWbProductsOrdersCountMap(apiKey, period);
  } catch {
    map = new Map();
  }
  ordersCountCache.set(cacheKey, { at: Date.now(), map });
  return map;
}

function resolveRowOrdersCount(row, { wbByNm, erm }) {
  const nm = row.nmId != null ? String(row.nmId).trim() : '';
  const wh = row.warehouseId != null ? String(row.warehouseId).trim() : '';
  const vendor = normalizeWbLinkKey(row.wbVendorCode);
  const productId = row.productId != null ? Number(row.productId) : NaN;

  if (nm && wh && erm.byNmWh.has(`${nm}:${wh}`)) {
    return erm.byNmWh.get(`${nm}:${wh}`);
  }
  if (nm && wbByNm.has(nm)) return wbByNm.get(nm);
  if (nm && erm.byNm.has(nm)) return erm.byNm.get(nm);
  if (Number.isFinite(productId) && erm.byProduct.has(productId)) {
    return erm.byProduct.get(productId);
  }
  if (vendor && erm.byOffer.has(vendor)) return erm.byOffer.get(vendor);
  return 0;
}

async function getLatestSnapshot({ profileId, organizationId }) {
  const pid = normalizeProfileId(profileId);
  const orgId = normalizeOrgId(organizationId);
  const r = await query(
    `
    SELECT id, profile_id, organization_id, created_at, row_count, notes
    FROM wb_fbo_forecast_snapshots
    WHERE ($1::bigint IS NULL OR profile_id = $1)
      AND ($2::bigint IS NULL OR organization_id = $2)
    ORDER BY created_at DESC, id DESC
    LIMIT 1
    `,
    [pid, orgId]
  );
  return r.rows?.[0] || null;
}

async function insertForecastRows(snapshotId, rows, client = null) {
  const sid = Number(snapshotId);
  if (!Number.isFinite(sid) || sid < 1 || !rows.length) return 0;
  const run = client?.query ? client.query.bind(client) : query;

  let inserted = 0;
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const chunk = rows.slice(i, i + INSERT_CHUNK);
    const params = [];
    const placeholders = [];
    let p = 1;
    for (const row of chunk) {
      params.push(
        sid,
        row.nmId,
        row.chrtId,
        row.warehouseId,
        row.warehouseName,
        row.regionName,
        row.quantity,
        row.inWayToClient,
        row.inWayFromClient,
        row.externalSku,
        row.wbVendorCode,
        row.productId
      );
      placeholders.push(
        `($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++})`
      );
    }
    const res = await run(
      `INSERT INTO wb_fbo_forecast_rows (
        snapshot_id, nm_id, chrt_id, warehouse_id, warehouse_name, region_name,
        quantity, in_way_to_client, in_way_from_client, external_sku, wb_vendor_code, product_id
      ) VALUES ${placeholders.join(', ')}`,
      params
    );
    inserted += res.rowCount || 0;
  }
  return inserted;
}

class FboSupplyForecastService {
  async syncWb({ profileId, organizationId } = {}) {
    const pid = normalizeProfileId(profileId);
    const orgId = normalizeOrgId(organizationId);

    const latest = await getLatestSnapshot({ profileId: pid, organizationId: orgId });
    if (latest?.created_at) {
      const age = Date.now() - new Date(latest.created_at).getTime();
      if (age < SYNC_COOLDOWN_MS) {
        const waitSec = Math.ceil((SYNC_COOLDOWN_MS - age) / 1000);
        const err = new Error(`Подождите ${waitSec} с перед повторным обновлением (лимит API WB).`);
        err.statusCode = 429;
        err.retryAfterSec = waitSec;
        throw err;
      }
    }

    const apiKey = await resolveWbApiKey({ profileId: pid, organizationId: orgId });
    const rawItems = await fetchWbWarehousesInventory(apiKey);
    const list = Array.isArray(rawItems) ? rawItems : [];

    const nmIds = [
      ...new Set(
        list
          .map((row) => {
            const n = row?.nmId ?? row?.nmID;
            return n != null && String(n).trim() !== '' ? String(n).trim() : null;
          })
          .filter(Boolean)
      ),
    ];
    let vendorByNm = new Map();
    if (nmIds.length > 0) {
      try {
        vendorByNm = await integrationsService.getWildberriesVendorCodeMapByNmIds(nmIds, {
          profileId: pid,
          organizationId: orgId,
        });
      } catch {
        vendorByNm = new Map();
      }
    }

    const lookup = await buildWbProductLookup(pid, orgId);
    const rows = [];
    for (const it of list) {
      const norm = normalizeWbWarehouseInventoryItem(it);
      if (!norm.externalSku) continue;
      if (
        norm.quantity === 0 &&
        norm.inWayToClient === 0 &&
        norm.inWayFromClient === 0
      ) {
        continue;
      }
      const nmKey = norm.nmId != null ? String(norm.nmId) : '';
      const vendorRaw = nmKey ? vendorByNm.get(nmKey) : null;
      const wbVendorCode =
        vendorRaw != null && String(vendorRaw).trim() !== '' ? String(vendorRaw).trim() : null;
      const product = resolveProduct(lookup, {
        nmId: norm.nmId,
        chrtId: norm.chrtId,
        vendorCode: wbVendorCode,
        externalSku: norm.externalSku,
      });
      rows.push({
        ...norm,
        wbVendorCode,
        productId: product?.productId ?? null,
        productName: product?.name ?? null,
        productArticle: product?.article ?? null,
      });
    }

    const snapshotId = await transaction(async (client) => {
      const ins = await client.query(
        `INSERT INTO wb_fbo_forecast_snapshots (profile_id, organization_id, row_count, notes)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [pid, orgId, rows.length, 'wb stocks-report/wb-warehouses']
      );
      const sid = ins.rows[0].id;
      await insertForecastRows(sid, rows, client);
      return sid;
    });

    return {
      snapshotId,
      rowCount: rows.length,
      syncedAt: new Date().toISOString(),
      apiNote:
        'Данные WB обновляются примерно раз в 30 минут. «Резерв» = inWayToClient (в пути к клиенту).',
    };
  }

  async getWbForecast({
    profileId,
    organizationId,
    cluster = null,
    search = null,
    unlinkedOnly = false,
    planDays = 30,
    ordersDays = null,
    ordersStart = null,
    ordersEnd = null,
    zeroStockBoostPercent = 0,
  } = {}) {
    const pid = normalizeProfileId(profileId);
    const orgId = normalizeOrgId(organizationId);
    const planningDays = normalizePlanDays(planDays);
    const ordersPeriod = resolveOrdersPeriod({ ordersDays, ordersStart, ordersEnd });
    const stockBoost = normalizeZeroStockBoostPercent(zeroStockBoostPercent);
    const snap = await getLatestSnapshot({ profileId: pid, organizationId: orgId });
    if (!snap) {
      return {
        syncedAt: null,
        snapshotId: null,
        planDays: planningDays,
        ordersDays: ordersPeriod.days,
        ordersStart: ordersPeriod.start,
        ordersEnd: ordersPeriod.end,
        zeroStockBoostPercent: stockBoost,
        rows: [],
        clusters: [],
        totals: {
          quantity: 0,
          inWayToClient: 0,
          inWayFromClient: 0,
          ordersCount: 0,
          toSupply: 0,
          rowCount: 0,
        },
        apiNote:
          'Нажмите «Загрузить отчёт», чтобы обновить остатки с WB и выбрать период заказов. Нужен токен WB с категорией «Аналитика».',
      };
    }

    const clusterFilter =
      cluster != null && String(cluster).trim() !== '' ? String(cluster).trim() : null;
    const q = search != null ? String(search).trim().toLowerCase() : '';

    const r = await query(
      `
      SELECT
        r.id,
        r.nm_id,
        r.chrt_id,
        r.warehouse_id,
        r.warehouse_name,
        r.region_name,
        r.quantity,
        r.in_way_to_client,
        r.in_way_from_client,
        r.external_sku,
        r.wb_vendor_code,
        r.product_id,
        p.name AS product_name,
        p.sku AS product_article
      FROM wb_fbo_forecast_rows r
      LEFT JOIN products p ON p.id = r.product_id
      WHERE r.snapshot_id = $1
      ORDER BY
        COALESCE(r.wb_vendor_code, r.external_sku),
        r.region_name NULLS LAST,
        r.warehouse_name NULLS LAST,
        r.id
      `,
      [snap.id]
    );

    const lookup = await buildWbProductLookup(pid, orgId);
    let rows = (r.rows || []).map((row) => enrichForecastRow(row, lookup));
    const vendorByNm = await resolveMissingWbVendorCodes(rows, {
      profileId: pid,
      organizationId: orgId,
    });
    rows = rows.map((row) => {
      if (row.productId) return row;
      const vendorFromApi =
        row.nmId != null ? vendorByNm.get(String(row.nmId).trim()) : null;
      const vendor = vendorFromApi ?? row.wbVendorCode ?? null;
      if (!vendor && row.nmId == null) return row;
      return enrichForecastRow(
        {
          ...row,
          nm_id: row.nmId,
          chrt_id: row.chrtId,
          external_sku: row.externalSku,
          wb_vendor_code: vendor,
          product_id: null,
          product_name: null,
          product_article: null,
        },
        lookup,
        vendor
      );
    });
    if (q) {
      rows = rows.filter((row) => rowMatchesSearch(row, q));
    }
    if (unlinkedOnly) {
      rows = rows.filter((row) => !row.productId);
    }

    const [wbByNm, erm, clusterR] = await Promise.all([
      getWbOrdersCountMap({ profileId: pid, organizationId: orgId, ordersPeriod }),
      buildErmWbOrderCounts(pid, ordersPeriod),
      query(
        `
        SELECT DISTINCT region_name
        FROM wb_fbo_forecast_rows
        WHERE snapshot_id = $1
        ORDER BY region_name NULLS LAST
        `,
        [snap.id]
      ),
    ]);

    const allClusters = (clusterR.rows || []).map((row) => {
      const key = clusterKeyFromRegion(row.region_name);
      return { key, name: clusterLabelFromKey(key) };
    });
    const clusterDedup = [];
    const seenCluster = new Set();
    for (const c of allClusters) {
      if (seenCluster.has(c.key)) continue;
      seenCluster.add(c.key);
      clusterDedup.push(c);
    }

    const warehouseToMacro = await buildWbWarehouseToMacroMap(snap.id);

    const pending = await buildPendingFboSupplyByProductCluster(
      pid,
      orgId,
      new Set(clusterDedup.map((c) => c.key)),
      warehouseToMacro
    );
    for (const ck of pending.clusterKeys) {
      if (clusterFilter && ck !== clusterFilter) continue;
      if (seenCluster.has(ck)) continue;
      seenCluster.add(ck);
      clusterDedup.push({ key: ck, name: clusterLabelFromKey(ck) });
    }

    const pivoted = pivotForecastByCluster(rows, {
      wbByNm,
      erm,
      clusterFilter,
      planDays: planningDays,
      ordersDays: ordersPeriod.days,
      zeroStockBoostPercent: stockBoost,
      pendingByCluster: pending.pendingByCluster,
      extraClusterKeys: pending.clusterKeys,
      includePendingSupply: true,
    });

    const boostNote =
      stockBoost > 0 ? ` При нулевом наличии к поставке добавляется +${stockBoost}%.` : '';
    const pendingNote = ` Непринятые поставки WB в ERM («В пути») вычитаются из «К поставке».`;

    return {
      syncedAt: snap.created_at,
      snapshotId: snap.id,
      planDays: planningDays,
      ordersDays: ordersPeriod.days,
      ordersStart: ordersPeriod.start,
      ordersEnd: ordersPeriod.end,
      zeroStockBoostPercent: stockBoost,
      includePendingSupply: true,
      rows: pivoted.rows,
      clusters: clusterDedup,
      displayClusters: pivoted.clusters,
      totals: pivoted.totals,
      apiNote:
        `Остатки, резерв и возврат — на момент последней синхронизации с WB. Заказы — за период ${ordersPeriod.start} — ${ordersPeriod.end} (${ordersPeriod.days} дн.). «К поставке» = ср. заказов/день × ${planningDays} дн. планирования − наличие − непринятые поставки.${pendingNote}${boostNote}`,
    };
  }

  async getMarketplaceForecast({
    profileId = null,
    organizationId = null,
    marketplace = 'ozon',
    cluster = null,
    search = null,
    unlinkedOnly = false,
    planDays = 30,
    ordersDays = null,
    ordersStart = null,
    ordersEnd = null,
    zeroStockBoostPercent = 0,
  } = {}) {
    const mp = normalizeForecastMarketplace(marketplace);
    const pid = normalizeProfileId(profileId);
    const orgId = normalizeOrgId(organizationId);
    const planningDays = normalizePlanDays(planDays);
    const stockBoost = normalizeZeroStockBoostPercent(zeroStockBoostPercent);
    const ordersPeriod = resolveOrdersPeriod({ ordersDays, ordersStart, ordersEnd });
    const clusterFilter = cluster != null && String(cluster).trim() !== '' ? String(cluster).trim() : null;
    const q = search != null ? String(search).trim().toLowerCase() : '';
    const snapshotMarketplaces = mp === 'ym' ? ['yandex', 'ym'] : ['ozon'];
    const supplyMarketplaces = mp === 'ym' ? ['ym', 'yandex', 'yandexmarket'] : ['ozon'];
    const skuMarketplaces = mp === 'ym' ? ['ym', 'yandex', 'yandexmarket'] : ['ozon'];
    const mpTitle = mp === 'ym' ? 'Яндекс Маркета' : 'Ozon';

    const snapR = await query(
      `
      SELECT id, created_at
      FROM marketplace_inventory_snapshots
      WHERE LOWER(TRIM(marketplace)) = ANY($1::text[])
        AND ($2::bigint IS NULL OR profile_id = $2)
        AND (
          $3::bigint IS NULL
          OR organization_id IS NULL
          OR organization_id = $3
        )
      ORDER BY
        CASE WHEN $3::bigint IS NOT NULL AND organization_id = $3 THEN 0 ELSE 1 END,
        created_at DESC,
        id DESC
      LIMIT 1
      `,
      [snapshotMarketplaces, pid, orgId]
    );
    const snap = snapR.rows?.[0] || null;
    if (!snap) {
      return {
        marketplace: mp,
        syncedAt: null,
        snapshotId: null,
        planDays: planningDays,
        ordersDays: ordersPeriod.days,
        ordersStart: ordersPeriod.start,
        ordersEnd: ordersPeriod.end,
        zeroStockBoostPercent: stockBoost,
        includePendingSupply: true,
        rows: [],
        clusters: [],
        displayClusters: [],
        totals: {
          quantity: 0,
          inWayToClient: 0,
          inWayFromClient: 0,
          ordersCount: 0,
          toSupply: 0,
          rowCount: 0,
        },
        apiNote: `Нет снимка остатков ${mpTitle}. Нажмите «Загрузить отчёт», чтобы запросить склады и продажи.`,
      };
    }

    const linesR = await query(
      `
      SELECT
        NULLIF(TRIM(external_sku), '') AS external_sku,
        NULLIF(TRIM(warehouse_name), '') AS warehouse_name,
        state,
        SUM(quantity)::int AS quantity
      FROM marketplace_inventory_snapshot_lines
      WHERE snapshot_id = $1
        AND state = ANY($2::text[])
      GROUP BY 1, 2, 3
      `,
      [snap.id, ['mp_warehouse', 'inbound', 'returning']]
    );

    const skuR = await query(
      `
      SELECT
        p.id AS product_id,
        p.sku AS article,
        p.name AS product_name,
        LOWER(TRIM(ps.sku)) AS offer,
        NULLIF(TRIM(CAST(ps.marketplace_product_id AS TEXT)), '') AS mp_id
      FROM product_skus ps
      INNER JOIN products p ON p.id = ps.product_id
      WHERE LOWER(TRIM(ps.marketplace)) = ANY($2::text[])
        AND ($1::bigint IS NULL OR p.profile_id = $1)
      `,
      [pid, skuMarketplaces]
    );

    const byOffer = new Map();
    const byMpId = new Map();
    const productById = new Map();
    for (const row of skuR.rows || []) {
      const info = {
        productId: Number(row.product_id),
        article: row.article != null ? String(row.article) : null,
        name: row.product_name != null ? String(row.product_name) : null,
        offer: row.offer != null ? String(row.offer) : null,
      };
      if (!productById.has(info.productId)) productById.set(info.productId, info);
      if (info.offer && !byOffer.has(info.offer)) byOffer.set(info.offer, info);
      const mpId = row.mp_id != null ? String(row.mp_id).trim().toLowerCase() : '';
      if (mpId && !byMpId.has(mpId)) byMpId.set(mpId, info);
    }

    const buckets = new Map();
    for (const line of linesR.rows || []) {
      const sku = line.external_sku != null ? String(line.external_sku).trim() : '';
      if (!sku) continue;
      const warehouseRaw = line.warehouse_name != null ? String(line.warehouse_name).trim().toLowerCase() : '';
      if (warehouseRaw === 'fbs' || warehouseRaw === 'returns') continue;
      const parsed = clusterFromInventoryWarehouse(mp, line.warehouse_name);
      const key = `${sku.toLowerCase()}||${parsed.cluster}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          sku,
          cluster: parsed.cluster,
          warehouse: parsed.warehouse,
          quantity: 0,
          reserve: 0,
          returnQty: 0,
        };
        buckets.set(key, bucket);
      }
      const qty = toInt(line.quantity);
      if (line.state === 'returning') bucket.returnQty += qty;
      else bucket.quantity += qty;
    }

    const flatRows = [];
    const seenProductIds = new Set();
    for (const bucket of buckets.values()) {
      const info = byOffer.get(bucket.sku.toLowerCase()) || byMpId.get(bucket.sku.toLowerCase()) || null;
      if (info?.productId) seenProductIds.add(info.productId);
      flatRows.push({
        id: `${bucket.sku}:${bucket.cluster}`,
        nmId: null,
        chrtId: null,
        regionName: bucket.cluster,
        warehouseId: bucket.warehouse || bucket.cluster,
        warehouseName: bucket.warehouse || bucket.cluster,
        quantity: bucket.quantity,
        inWayToClient: bucket.reserve,
        inWayFromClient: bucket.returnQty,
        externalSku: bucket.sku,
        wbVendorCode: info?.offer || bucket.sku,
        productId: info?.productId ?? null,
        productName: info?.name ?? null,
        productArticle: info?.article ?? null,
      });
    }

    const erm = await buildFboReportOrderCounts({
      profileId: pid,
      ordersPeriod,
      marketplace: mp,
      byOffer,
      byMpId,
      productById,
    });

    for (const productId of erm.byProduct.keys()) {
      if (seenProductIds.has(productId)) continue;
      const info = productById.get(productId);
      flatRows.push({
        id: `ord:${productId}`,
        nmId: null,
        chrtId: null,
        regionName: 'Без кластера',
        warehouseId: '',
        warehouseName: '',
        quantity: 0,
        inWayToClient: 0,
        inWayFromClient: 0,
        externalSku: info?.offer || null,
        wbVendorCode: info?.offer || info?.article || null,
        productId,
        productName: info?.name || null,
        productArticle: info?.article || null,
      });
      seenProductIds.add(productId);
    }

    let rows = flatRows;
    if (q) rows = rows.filter((row) => rowMatchesSearch(row, q));
    if (unlinkedOnly) rows = rows.filter((row) => !row.productId);

    const clusterKeys = new Set(rows.map((row) => clusterKeyFromRegion(row.regionName)));
    const pending = await buildPendingFboSupplyByProductCluster(
      pid,
      orgId,
      clusterKeys,
      null,
      supplyMarketplaces
    );

    const pivoted = pivotForecastByCluster(rows, {
      wbByNm: new Map(),
      erm,
      clusterFilter,
      planDays: planningDays,
      ordersDays: ordersPeriod.days,
      zeroStockBoostPercent: stockBoost,
      pendingByCluster: pending.pendingByCluster,
      extraClusterKeys: pending.clusterKeys,
      includePendingSupply: true,
    });

    const clusterDedup = [];
    const seenCluster = new Set();
    for (const c of pivoted.clusters) {
      if (clusterFilter && c.key !== clusterFilter) continue;
      if (seenCluster.has(c.key)) continue;
      seenCluster.add(c.key);
      clusterDedup.push(c);
    }

    const clusterNote =
      mp === 'ozon'
        ? 'Кластер — из аналитики остатков Ozon.'
        : 'Яндекс отдаёт остаток по складам кампании, без названия региона.';
    const salesNote =
      'Продажи — из отчёта FBO за выбранный период; по кластерам они распределяются пропорционально остатку. Товар с продажами и без остатка попадает в «Без кластера».';

    return {
      marketplace: mp,
      syncedAt: snap.created_at,
      snapshotId: snap.id,
      planDays: planningDays,
      ordersDays: ordersPeriod.days,
      ordersStart: ordersPeriod.start,
      ordersEnd: ordersPeriod.end,
      zeroStockBoostPercent: stockBoost,
      includePendingSupply: true,
      rows: pivoted.rows,
      clusters: clusterDedup,
      displayClusters: pivoted.clusters,
      totals: pivoted.totals,
      apiNote: `Остатки ${mpTitle} на момент снимка. ${clusterNote} ${salesNote} «К поставке» = ср. продаж/день × ${planningDays} дн. − наличие − непринятые поставки.`,
    };
  }
}

const FBO_SALE_SQL = `(
  (LOWER(TRIM(l.marketplace)) = 'ozon' AND l.operation_type = 'OperationAgentDeliveredToCustomer')
  OR (LOWER(TRIM(l.marketplace)) IN ('ym', 'yandex', 'yandexmarket') AND (
    l.operation_type ILIKE '%Плат%покупателя%'
    OR l.operation_type ILIKE '%платеж покупателя%'
  ))
)`;

async function buildFboReportOrderCounts({
  profileId,
  ordersPeriod,
  marketplace,
  byOffer,
  byMpId,
  productById,
}) {
  const mpCodes = marketplace === 'ym' ? ['ym', 'yandex', 'yandexmarket'] : ['ozon'];
  const period = resolveOrdersPeriod(ordersPeriod);
  const r = await query(
    `
    SELECT
      l.product_id,
      LOWER(TRIM(COALESCE(l.sku, ''))) AS sku,
      SUM(GREATEST(COALESCE(l.quantity, 0), 0))::int AS qty
    FROM marketplace_fbo_report_lines l
    WHERE LOWER(TRIM(l.marketplace)) = ANY($1::text[])
      AND ($2::bigint IS NULL OR l.profile_id = $2)
      AND l.operation_date >= $3::date
      AND l.operation_date <= $4::date
      AND ${FBO_SALE_SQL}
    GROUP BY 1, 2
    `,
    [mpCodes, profileId, period.start, period.end]
  );

  const byProduct = new Map();
  const byOfferQty = new Map();
  for (const row of r.rows || []) {
    const qty = toInt(row.qty);
    if (qty <= 0) continue;
    const sku = row.sku != null ? String(row.sku).trim() : '';
    let productId = row.product_id != null ? Number(row.product_id) : NaN;
    if (!Number.isFinite(productId)) {
      const info = (sku && byOffer.get(sku)) || (sku && byMpId.get(sku)) || null;
      productId = info?.productId ?? NaN;
    }
    if (Number.isFinite(productId)) {
      byProduct.set(productId, (byProduct.get(productId) || 0) + qty);
      const info = productById.get(productId);
      const offer = normalizeWbLinkKey(info?.offer || info?.article);
      if (offer) byOfferQty.set(offer, (byOfferQty.get(offer) || 0) + qty);
    } else if (sku) {
      const offer = normalizeWbLinkKey(sku);
      if (offer) byOfferQty.set(offer, (byOfferQty.get(offer) || 0) + qty);
    }
  }

  return { byNm: new Map(), byNmWh: new Map(), byProduct, byOffer: byOfferQty };
}

export default new FboSupplyForecastService();

/**
 * Очередь «Работа с карточками»: товары, по которым нужна реакция
 * (низкая оборачиваемость, нет остатка, качество, размеры).
 * Одна строка = товар + маркетплейс (остатки не суммируем между МП).
 */

import marketplaceTurnoverAnalyticsService from './marketplaceTurnoverAnalytics.service.js';
import marketplaceCardQualityService from './marketplaceCardQuality.service.js';
import ozonPerformanceAdsService from './ozonPerformanceAds.service.js';
import adsService from './ads/ads.service.js';
import returnsAnalyticsService from './returnsAnalytics.service.js';
import { query } from '../config/database.js';
import { describeDimensionReview } from '../utils/packDimensionsDiff.js';
import { parsePricePushSettings } from '../utils/pricePushSettings.js';
import { isHighDrr } from '../utils/highDrrSettings.js';
import {
  CERT_EXPIRY_WARN_DAYS,
  certificateDateOnly,
  certificateExpiryPhaseLabel,
  daysUntilDate,
} from '../utils/certificateExpiryNotify.js';

const MP_LABEL = { ozon: 'Ozon', wb: 'Wildberries', ym: 'Яндекс' };

function toNum(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function mpLabel(marketplace) {
  return MP_LABEL[marketplace] || marketplace || 'МП';
}

function rowKey(productId, sku, erpSku, marketplace) {
  const pid = Number(productId) || 0;
  const base = pid > 0 ? `p:${pid}` : `s:${sku || erpSku || '—'}`;
  return `${base}|${marketplace || '—'}`;
}

async function categoryMapForProducts(productIds) {
  const ids = [...new Set((productIds || []).map((id) => Number(id)).filter((n) => n > 0))];
  const map = new Map();
  if (!ids.length) return map;
  const res = await query(
    `SELECT p.id, p.user_category_id, uc.name AS category_name
       FROM products p
       LEFT JOIN user_categories uc ON uc.id = p.user_category_id
      WHERE p.id = ANY($1::bigint[])`,
    [ids]
  );
  for (const r of res.rows || []) {
    const cid = r.user_category_id != null ? Number(r.user_category_id) : null;
    map.set(Number(r.id), {
      categoryId: Number.isFinite(cid) && cid > 0 ? cid : null,
      categoryName: r.category_name || '',
    });
  }
  return map;
}

function withCategory(item, map) {
  const cat = map.get(Number(item?.productId)) || { categoryId: null, categoryName: '' };
  return {
    ...item,
    categoryId: cat.categoryId,
    categoryName: cat.categoryName,
  };
}

async function attachProductCategories(items) {
  const list = Array.isArray(items) ? items : [];
  try {
    const map = await categoryMapForProducts(list.map((x) => x.productId));
    return list.map((item) => withCategory(item, map));
  } catch {
    return list.map((item) => ({
      ...item,
      categoryId: item?.categoryId ?? null,
      categoryName: item?.categoryName || '',
    }));
  }
}

function buildReasons(row, { slowDays }) {
  const reasons = [];
  const days = row.daysOfStock;
  const tooSlow =
    row.status === 'dead' ||
    row.status === 'slow' ||
    (days != null && Number.isFinite(days) && days > slowDays && row.stockQty > 0);

  if (tooSlow) {
    const isDead = row.status === 'dead';
    reasons.push({
      code: 'low_turnover',
      label: isDead ? 'Не продаётся при остатке' : 'Низкая оборачиваемость',
      hint: isDead
        ? `Остаток ${row.stockQty} шт., продаж за период нет. Улучшить карточку, цену или рекламу.`
        : `Запаса хватит на ${days != null ? days : '—'} дн. Карточка продаёт слишком медленно.`,
      severity: isDead ? 'high' : 'medium',
    });
  }

  if (row.status === 'stockout') {
    reasons.push({
      code: 'stockout',
      label: 'Продажи без остатка на МП',
      hint: `Продано ${row.soldQty} шт., остаток на складе МП 0. Пополнить FBO или проверить выгрузку остатков.`,
      severity: 'high',
    });
  }

  return reasons.map((r) => ({
    ...r,
    marketplace: row.marketplace,
    daysOfStock: row.daysOfStock,
    turnover: row.turnover,
    stockQty: row.stockQty,
    soldQty: row.soldQty,
  }));
}

function severityRank(s) {
  if (s === 'high') return 0;
  if (s === 'medium') return 1;
  return 2;
}

function qualityHintPart(r) {
  const mp = mpLabel(r.marketplace);
  const score = r.score != null && Number.isFinite(Number(r.score)) ? Math.round(Number(r.score)) : '—';
  const threshold = r.threshold != null ? r.threshold : '—';
  return `${mp}: ${score} из 100, порог ${threshold}`;
}

function mergeReasons(reasons) {
  const uniqueReasons = [];
  const seen = new Set();
  for (const r of reasons || []) {
    const collapseQuality = r.code === 'low_content_rating';
    const k = collapseQuality ? r.code : `${r.code}|${r.marketplace || ''}`;
    if (seen.has(k)) {
      if (!collapseQuality) continue;
      const prev = uniqueReasons.find((x) => x.code === 'low_content_rating');
      if (!prev) continue;
      const part = qualityHintPart(r);
      if (prev.hint && !String(prev.hint).includes(part)) {
        prev.hint = `${prev.hint}; ${part}`;
      }
      if (severityRank(r.severity) < severityRank(prev.severity)) prev.severity = r.severity;
      continue;
    }
    seen.add(k);
    uniqueReasons.push(
      collapseQuality
        ? { ...r, label: 'Качество', hint: qualityHintPart(r) }
        : r.code === 'dim_mismatch'
          ? { ...r, label: 'Размеры' }
          : r.code === 'high_drr'
            ? { ...r, label: 'Высокий ДРР' }
            : r
    );
  }
  for (const r of uniqueReasons) {
    if (r.code === 'low_content_rating') {
      r.hint = `${r.hint}. Дополните фото, описание и характеристики.`;
    }
  }
  uniqueReasons.sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  return uniqueReasons;
}

function finalizeItems(map, reasonFilter) {
  let items = [...map.values()].map((item) => {
    const uniqueReasons = mergeReasons(item.reasons);
    const severity = uniqueReasons.some((r) => r.severity === 'high') ? 'high' : 'medium';
    return {
      ...item,
      marketplaceLabel: mpLabel(item.marketplace),
      reasons: uniqueReasons,
      reasonCodes: [...new Set(uniqueReasons.map((r) => r.code))],
      primaryReason: uniqueReasons[0] || null,
      severity,
    };
  });

  if (reasonFilter && reasonFilter !== 'all') {
    items = items.filter((i) => i.reasonCodes.includes(reasonFilter));
  }

  items.sort((a, b) => {
    const sr = severityRank(a.severity) - severityRank(b.severity);
    if (sr !== 0) return sr;
    const mpCmp = String(a.marketplace || '').localeCompare(String(b.marketplace || ''), 'ru');
    if (mpCmp !== 0) return mpCmp;
    return (b.stockQty || 0) - (a.stockQty || 0);
  });

  return items;
}

const IDENT_KIND_LABEL = {
  sku: 'Артикул ERP',
  seller_sku: 'Артикул продавца',
  manufacturer_sku: 'Артикул производителя',
  barcode: 'Штрихкод',
};

function identRoleLabel(kind, marketplace) {
  if (kind === 'sku') return 'Артикул ERP';
  if (kind === 'barcode') return 'Штрихкод';
  if (kind === 'manufacturer_sku') {
    const mp = mpLabel(marketplace);
    return marketplace ? `Артикул производителя ${mp}` : 'Артикул производителя';
  }
  const mp = mpLabel(marketplace);
  return marketplace ? `Артикул продавца ${mp}` : 'Артикул продавца';
}

function identNorm(s) {
  return String(s || '').trim().toLowerCase();
}

function identDisplay(s) {
  const t = String(s || '').trim();
  return t || '';
}

function sharedScalar(products, getter) {
  if (!products.length) return null;
  const displays = products.map((p) => identDisplay(getter(p)));
  if (displays.some((v) => !v)) return null;
  const norms = displays.map(identNorm);
  if (new Set(norms).size !== 1) return null;
  return displays[0];
}

async function enrichDuplicateGroups(groups) {
  const ids = [...new Set(groups.flatMap((g) => (g.products || []).map((p) => Number(p.productId)).filter((n) => n > 0)))];
  if (!ids.length) return groups;

  let infoRows = [];
  let skuRows = [];
  let bcRows = [];
  try {
    const [infoRes, skuRes, bcRes] = await Promise.all([
      query(
        `SELECT p.id, p.sku, p.name, p.mp_wb_vendor_code, p.ozon_draft, p.ym_draft, b.name AS brand_name
           FROM products p
           LEFT JOIN brands b ON b.id = p.brand_id
          WHERE p.id = ANY($1::bigint[])`,
        [ids]
      ),
      query(
        `SELECT product_id, marketplace, sku
           FROM product_skus
          WHERE product_id = ANY($1::bigint[])`,
        [ids]
      ),
      query(
        `SELECT product_id, barcode
           FROM barcodes
          WHERE product_id = ANY($1::bigint[])
          ORDER BY id`,
        [ids]
      ),
    ]);
    infoRows = infoRes.rows || [];
    skuRows = skuRes.rows || [];
    bcRows = bcRes.rows || [];
  } catch {
    return groups;
  }

  const byId = new Map();
  for (const row of infoRows) {
    const ozonDraft = row.ozon_draft && typeof row.ozon_draft === 'object' ? row.ozon_draft : {};
    const ymDraft = row.ym_draft && typeof row.ym_draft === 'object' ? row.ym_draft : {};
    byId.set(Number(row.id), {
      sku: identDisplay(row.sku),
      productName: identDisplay(row.name),
      brand: identDisplay(row.brand_name),
      skuOzon: '',
      skuWb: identDisplay(row.mp_wb_vendor_code),
      skuYm: '',
      manufacturerOzon: identDisplay(ozonDraft.vendorCode),
      manufacturerYm: identDisplay(ymDraft.vendorCode),
      barcodes: [],
    });
  }
  for (const row of skuRows) {
    const rec = byId.get(Number(row.product_id));
    if (!rec) continue;
    const mp = String(row.marketplace || '').toLowerCase();
    const sku = identDisplay(row.sku);
    if (!sku) continue;
    if (mp === 'ozon') rec.skuOzon = sku;
    else if (mp === 'wb') rec.skuWb = sku;
    else if (mp === 'ym') rec.skuYm = sku;
  }
  for (const row of bcRows) {
    const rec = byId.get(Number(row.product_id));
    if (!rec) continue;
    const bc = identDisplay(row.barcode);
    if (bc && !rec.barcodes.includes(bc)) rec.barcodes.push(bc);
  }

  return groups.map((g) => {
    const products = (g.products || []).map((p) => {
      const extra = byId.get(Number(p.productId)) || {};
      return {
        ...p,
        sku: extra.sku || p.sku || '',
        productName: extra.productName || p.productName || '',
        brand: extra.brand || '',
        skuOzon: extra.skuOzon || '',
        skuWb: extra.skuWb || '',
        skuYm: extra.skuYm || '',
        manufacturerOzon: extra.manufacturerOzon || '',
        manufacturerYm: extra.manufacturerYm || '',
        barcodes: extra.barcodes || [],
      };
    });

    const same = [];
    const pushSame = (label, value) => {
      if (!value) return;
      if (same.some((s) => s.label === label && identNorm(s.value) === identNorm(value))) return;
      same.push({ label, value });
    };
    // Только идентификаторы; бренд и название не сверяем.
    pushSame('Артикул ERP', sharedScalar(products, (p) => p.sku));
    pushSame('Артикул продавца Ozon', sharedScalar(products, (p) => p.skuOzon));
    pushSame('Артикул продавца WB', sharedScalar(products, (p) => p.skuWb));
    pushSame('Артикул продавца Я.Маркет', sharedScalar(products, (p) => p.skuYm));
    pushSame('Артикул производителя Ozon', sharedScalar(products, (p) => p.manufacturerOzon));
    pushSame('Артикул производителя Я.Маркет', sharedScalar(products, (p) => p.manufacturerYm));

    const bcCount = new Map();
    for (const p of products) {
      const seen = new Set();
      for (const bc of p.barcodes || []) {
        const n = identNorm(bc);
        if (!n || seen.has(n)) continue;
        seen.add(n);
        const prev = bcCount.get(n) || { value: bc, count: 0 };
        prev.count += 1;
        bcCount.set(n, prev);
      }
    }
    for (const x of bcCount.values()) {
      if (x.count >= 2) pushSame('Штрихкод', x.value);
    }

    // Отдельно по каждому типу: что именно одинаково у карточек группы.
    const matchedFields = [...same];
    const trigger = identNorm(g.value);
    const kindLab = (g.kindLabels && g.kindLabels[0]) || '';
    const triggerCovered = matchedFields.some((f) => identNorm(f.value) === trigger);
    if (!triggerCovered && g.value) {
      matchedFields.unshift({ label: kindLab || 'Совпадение', value: g.value });
    }

    return { ...g, products, matchedFields };
  });
}

/**
 * Товары с совпадающими идентификаторами одного типа:
 * артикул ERP ↔ ERP, артикул продавца ↔ продавца, артикул производителя ↔ производителя, ШК ↔ ШК.
 * Разные типы между собой не склеиваем (ERP DTSM3001 ≠ артикул продавца DTSM3001).
 */
async function listIdentifierDuplicates({ profileId } = {}) {
  const pid = Number(profileId);
  if (!Number.isFinite(pid) || pid < 1) {
    return { groups: [], productCount: 0 };
  }
  let rows = [];
  try {
    const res = await query(
      `WITH active AS (
          SELECT p.id, p.sku, p.name, p.mp_wb_vendor_code, p.ozon_draft, p.ym_draft
            FROM products p
           WHERE p.profile_id = $1
             AND COALESCE(p.is_archived, false) = false
        ),
        idents AS (
          SELECT a.id AS product_id, a.sku AS erp_sku, a.name,
                 'sku'::text AS kind, NULL::text AS marketplace,
                 LOWER(TRIM(a.sku)) AS norm, TRIM(a.sku) AS display
            FROM active a
           WHERE TRIM(COALESCE(a.sku, '')) <> ''
          UNION ALL
          SELECT a.id, a.sku, a.name,
                 'seller_sku', ps.marketplace,
                 LOWER(TRIM(ps.sku::text)), TRIM(ps.sku::text)
            FROM active a
            JOIN product_skus ps ON ps.product_id = a.id
           WHERE TRIM(COALESCE(ps.sku::text, '')) <> ''
          UNION ALL
          SELECT a.id, a.sku, a.name,
                 'seller_sku', 'wb',
                 LOWER(TRIM(a.mp_wb_vendor_code)), TRIM(a.mp_wb_vendor_code)
            FROM active a
           WHERE TRIM(COALESCE(a.mp_wb_vendor_code, '')) <> ''
             AND NOT EXISTS (
               SELECT 1 FROM product_skus ps
                WHERE ps.product_id = a.id
                  AND ps.marketplace = 'wb'
                  AND LOWER(TRIM(ps.sku::text)) = LOWER(TRIM(a.mp_wb_vendor_code))
             )
          UNION ALL
          SELECT a.id, a.sku, a.name,
                 'manufacturer_sku', 'ozon',
                 LOWER(TRIM(a.ozon_draft->>'vendorCode')),
                 TRIM(a.ozon_draft->>'vendorCode')
            FROM active a
           WHERE TRIM(COALESCE(a.ozon_draft->>'vendorCode', '')) <> ''
          UNION ALL
          SELECT a.id, a.sku, a.name,
                 'manufacturer_sku', 'ym',
                 LOWER(TRIM(a.ym_draft->>'vendorCode')),
                 TRIM(a.ym_draft->>'vendorCode')
            FROM active a
           WHERE TRIM(COALESCE(a.ym_draft->>'vendorCode', '')) <> ''
          UNION ALL
          SELECT a.id, a.sku, a.name,
                 'barcode', NULL,
                 LOWER(TRIM(b.barcode)), TRIM(b.barcode)
            FROM active a
            JOIN barcodes b ON b.product_id = a.id
           WHERE TRIM(COALESCE(b.barcode, '')) <> ''
        ),
        collisions AS (
          SELECT kind, norm, COUNT(DISTINCT product_id) AS product_count, MIN(display) AS display
            FROM idents
           GROUP BY kind, norm
          HAVING COUNT(DISTINCT product_id) > 1
        )
        SELECT i.kind, i.marketplace, c.display, i.norm,
               i.product_id, i.erp_sku, i.name
          FROM idents i
          JOIN collisions c ON c.kind = i.kind AND c.norm = i.norm
         ORDER BY c.product_count DESC, i.kind, i.norm, i.erp_sku NULLS LAST, i.product_id`,
      [pid]
    );
    rows = res.rows || [];
  } catch (e) {
    return { groups: [], productCount: 0 };
  }

  const byKey = new Map();
  for (const row of rows) {
    const kind = String(row.kind || '');
    const norm = String(row.norm || '');
    if (!kind || !norm) continue;
    const key = `${kind}|${norm}`;
    let group = byKey.get(key);
    if (!group) {
      group = {
        key,
        kind,
        value: String(row.display || row.erp_sku || norm),
        products: new Map(),
      };
      byKey.set(key, group);
    }
    const productId = Number(row.product_id) || 0;
    if (productId < 1) continue;
    let prod = group.products.get(productId);
    if (!prod) {
      prod = {
        productId,
        sku: row.erp_sku || '',
        productName: row.name || '',
        roles: [],
      };
      group.products.set(productId, prod);
    }
    const role = identRoleLabel(row.kind, row.marketplace);
    if (!prod.roles.includes(role)) prod.roles.push(role);
  }

  const groups = [...byKey.values()]
    .map((g) => {
      const products = [...g.products.values()].sort((a, b) =>
        String(a.sku || '').localeCompare(String(b.sku || ''), 'ru')
      );
      return {
        value: g.value,
        kinds: [g.kind],
        kindLabels: [IDENT_KIND_LABEL[g.kind] || g.kind],
        products,
      };
    })
    .filter((g) => g.products.length > 1)
    .sort(
      (a, b) =>
        b.products.length - a.products.length ||
        String(a.kindLabels[0] || '').localeCompare(String(b.kindLabels[0] || ''), 'ru') ||
        String(a.value).localeCompare(String(b.value), 'ru')
    );

  const enriched = await enrichDuplicateGroups(groups);
  let withCats = enriched;
  try {
    const map = await categoryMapForProducts(
      enriched.flatMap((g) => (g.products || []).map((p) => p.productId))
    );
    withCats = enriched.map((g) => ({
      ...g,
      products: (g.products || []).map((p) => withCategory(p, map)),
    }));
  } catch {
    withCats = enriched;
  }
  const productIds = new Set();
  for (const g of withCats) {
    for (const p of g.products) productIds.add(p.productId);
  }
  return { groups: withCats, productCount: productIds.size };
}

const DIM_PRODUCT_SQL = `p.id, p.sku, p.name, p.length, p.width, p.height, p.weight,
              p.ozon_draft, p.wb_draft, p.ym_draft, p.wb_attributes`;

function isMissingRelation(e) {
  return e?.code === '42P01';
}

async function loadWbFactsByProduct(profileId) {
  try {
    const res = await query(
      `SELECT DISTINCT ON (product_id, source)
              product_id, source, length_mm, width_mm, height_mm, volume_l,
              seller_length_mm, seller_width_mm, seller_height_mm, seller_volume_l,
              prc_over, penalty_amount, photo_urls, measured_at
         FROM product_mp_dimension_facts
        WHERE profile_id = $1
          AND marketplace = 'wb'
          AND product_id IS NOT NULL
        ORDER BY product_id, source, measured_at DESC NULLS LAST, updated_at DESC`,
      [profileId]
    );
    const map = new Map();
    for (const row of res.rows || []) {
      const id = Number(row.product_id);
      const cur = map.get(id) || {};
      if (row.source === 'wb_penalty') cur.penalty = row;
      else if (row.source === 'wb_warehouse') cur.warehouse = row;
      map.set(id, cur);
    }
    return map;
  } catch (e) {
    if (isMissingRelation(e)) return new Map();
    throw e;
  }
}

async function loadDimensionDismissals(profileId) {
  try {
    const res = await query(
      `SELECT product_id, marketplace, fingerprint
         FROM product_dimension_dismissals
        WHERE profile_id = $1`,
      [profileId]
    );
    const map = new Map();
    for (const row of res.rows || []) {
      map.set(`${Number(row.product_id)}|${String(row.marketplace || '').toLowerCase()}`, row.fingerprint);
    }
    return map;
  } catch (e) {
    if (isMissingRelation(e)) return new Map();
    throw e;
  }
}

function mismatchFromReview(row, mp, review) {
  return {
    productId: Number(row.id) || null,
    sku: row.sku,
    erpSku: row.sku,
    productName: row.name,
    marketplace: mp,
    hint: review.hint,
    erpText: review.erpText,
    cardText: review.cardText,
    measurementText: review.measurementText,
    sellerText: review.sellerText,
    sentText: review.sentText,
    difference: review.difference,
    action: review.action,
    penaltyAmount: review.penaltyAmount,
    locked: review.locked,
    cardDiffers: review.cardDiffers,
    measurementDiffers: review.measurementDiffers,
  };
}

export async function listPackDimensionMismatches({ profileId, marketplace = 'all' } = {}) {
  const pid = Number(profileId);
  if (!Number.isFinite(pid) || pid < 1) return [];
  const mpFilter = String(marketplace || 'all').toLowerCase();
  const mps =
    mpFilter && mpFilter !== 'all' && ['ozon', 'wb', 'ym'].includes(mpFilter)
      ? [mpFilter]
      : ['ozon', 'wb', 'ym'];
  let rows = [];
  try {
    const res = await query(
      `SELECT DISTINCT ON (p.id, ps.marketplace)
              ${DIM_PRODUCT_SQL},
              ps.marketplace
         FROM products p
         JOIN product_skus ps ON ps.product_id = p.id
        WHERE p.profile_id = $1
          AND COALESCE(p.is_archived, false) = false
          AND ps.marketplace = ANY($2::text[])
        ORDER BY p.id, ps.marketplace`,
      [pid, mps]
    );
    rows = res.rows || [];
  } catch {
    return [];
  }
  const facts = mps.includes('wb') ? await loadWbFactsByProduct(pid) : new Map();
  const dismissed = await loadDimensionDismissals(pid);
  const out = [];
  const seenWb = new Set();
  for (const row of rows) {
    const mp = String(row.marketplace || '').toLowerCase();
    if (mp === 'wb') seenWb.add(Number(row.id));
    const review = describeDimensionReview(row, mp, mp === 'wb' ? facts.get(Number(row.id)) : null);
    if (!review.active) continue;
    if (dismissed.get(`${Number(row.id)}|${mp}`) === review.fingerprint) continue;
    out.push(mismatchFromReview(row, mp, review));
  }
  if (mps.includes('wb')) {
    const missing = [...facts.keys()].filter((id) => !seenWb.has(id));
    if (missing.length) {
      try {
        const extra = await query(
          `SELECT ${DIM_PRODUCT_SQL}, 'wb' AS marketplace
             FROM products p
            WHERE p.profile_id = $1
              AND COALESCE(p.is_archived, false) = false
              AND p.id = ANY($2::bigint[])`,
          [pid, missing]
        );
        for (const row of extra.rows || []) {
          const review = describeDimensionReview(row, 'wb', facts.get(Number(row.id)));
          if (!review.active) continue;
          if (dismissed.get(`${Number(row.id)}|wb`) === review.fingerprint) continue;
          out.push(mismatchFromReview(row, 'wb', review));
        }
      } catch {
        /* товар без связки sku всё равно может быть уже в основном списке */
      }
    }
  }
  return out;
}

async function loadDimensionProduct(profileId, productId) {
  const res = await query(
    `SELECT ${DIM_PRODUCT_SQL}
       FROM products p
      WHERE p.profile_id = $1
        AND p.id = $2
        AND COALESCE(p.is_archived, false) = false
      LIMIT 1`,
    [profileId, productId]
  );
  return res.rows?.[0] || null;
}

export async function getDimensionReview({ profileId, productId, marketplace } = {}) {
  const pid = Number(profileId);
  const id = Number(productId);
  const mp = String(marketplace || '').toLowerCase();
  if (!Number.isFinite(pid) || pid < 1 || !Number.isFinite(id) || id < 1) {
    const err = new Error('Не указан товар');
    err.statusCode = 400;
    throw err;
  }
  if (!['ozon', 'wb', 'ym'].includes(mp)) {
    const err = new Error('Неизвестный маркетплейс');
    err.statusCode = 400;
    throw err;
  }
  const row = await loadDimensionProduct(pid, id);
  if (!row) {
    const err = new Error('Карточка не найдена');
    err.statusCode = 404;
    throw err;
  }
  const facts = mp === 'wb' ? await loadWbFactsByProduct(pid) : new Map();
  const review = describeDimensionReview(row, mp, mp === 'wb' ? facts.get(id) : null);
  return {
    productId: id,
    sku: row.sku,
    name: row.name,
    ...review,
  };
}

export async function dismissDimensionMismatch({ profileId, productId, marketplace } = {}) {
  const review = await getDimensionReview({ profileId, productId, marketplace });
  if (!review.active) return { ok: true, skipped: true };
  await query(
    `INSERT INTO product_dimension_dismissals (profile_id, product_id, marketplace, fingerprint, dismissed_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (profile_id, product_id, marketplace)
     DO UPDATE SET fingerprint = EXCLUDED.fingerprint, dismissed_at = NOW()`,
    [Number(profileId), Number(productId), review.marketplace, review.fingerprint]
  );
  return { ok: true };
}

class MarketplaceCardWorkService {
  async getDimensionReview(opts) {
    return getDimensionReview(opts);
  }

  async dismissDimensionMismatch(opts) {
    return dismissDimensionMismatch(opts);
  }

  /** Дубли идентификаторов — без отчёта продаж и периода. */
  async getDuplicates({ profileId } = {}) {
    return listIdentifierDuplicates({ profileId });
  }

  /** Товары без себестоимости в карточке (products.cost). */
  async getMissingCost({ profileId } = {}) {
    const pid = Number(profileId);
    if (!Number.isFinite(pid) || pid < 1) {
      return { items: [], productCount: 0 };
    }
    let rows = [];
    try {
      const res = await query(
        `SELECT p.id, p.sku, p.name, p.cost, p.product_type
           FROM products p
          WHERE p.profile_id = $1
            AND COALESCE(p.is_archived, false) = false
            AND (p.cost IS NULL OR p.cost::numeric <= 0)
          ORDER BY p.sku NULLS LAST, p.id`,
        [pid]
      );
      rows = res.rows || [];
    } catch (e) {
      return { items: [], productCount: 0 };
    }

    const items = await attachProductCategories(
      rows
        .map((r) => ({
          productId: Number(r.id) || 0,
          sku: r.sku || '',
          productName: r.name || '',
          cost: r.cost != null && Number.isFinite(Number(r.cost)) ? Number(r.cost) : null,
          productType: r.product_type || null,
          isKit: String(r.product_type || '').toLowerCase() === 'kit',
        }))
        .filter((x) => x.productId > 0)
    );

    return { items, productCount: items.length };
  }

  /**
   * Товары без сертификата и с истекающим/истёкшим (окно 6 месяцев).
   * Не зависит от периода продаж.
   */
  async getCertificateIssues({ profileId } = {}) {
    const empty = {
      items: [],
      productCount: 0,
      missingCount: 0,
      expiringCount: 0,
      expiredCount: 0,
      warnDays: CERT_EXPIRY_WARN_DAYS,
    };
    const pid = Number(profileId);
    if (!Number.isFinite(pid) || pid < 1) return empty;

    let missingRows = [];
    let expiringRows = [];
    try {
      const missingRes = await query(
        `SELECT p.id, p.sku, p.name, p.brand_id, b.name AS brand_name
           FROM products p
           LEFT JOIN brands b ON b.id = p.brand_id
          WHERE p.profile_id = $1
            AND COALESCE(p.is_archived, false) = false
            AND NOT EXISTS (
              SELECT 1 FROM certificate_products cp WHERE cp.product_id = p.id
            )
          ORDER BY p.sku NULLS LAST, p.id`,
        [pid]
      );
      missingRows = missingRes.rows || [];

      // Самый поздний документ товара: продлённый сертификат перекрывает истекающий,
      // бессрочный (valid_to IS NULL) — тоже.
      const expiringRes = await query(
        `SELECT * FROM (
           SELECT DISTINCT ON (p.id)
              p.id,
              p.sku,
              p.name,
              p.brand_id,
              b.name AS brand_name,
              c.id AS certificate_id,
              c.certificate_number,
              c.valid_to,
              c.document_type
             FROM products p
             INNER JOIN certificate_products cp ON cp.product_id = p.id
             INNER JOIN certificates c ON c.id = cp.certificate_id
             LEFT JOIN brands b ON b.id = p.brand_id
            WHERE p.profile_id = $1
              AND COALESCE(p.is_archived, false) = false
              AND (c.profile_id IS NULL OR c.profile_id = $1)
            ORDER BY p.id, c.valid_to DESC NULLS FIRST, c.id DESC
         ) latest
         WHERE latest.valid_to IS NOT NULL
           AND latest.valid_to::date <= (CURRENT_DATE + ($2::int * INTERVAL '1 day'))`,
        [pid, CERT_EXPIRY_WARN_DAYS]
      );
      expiringRows = expiringRes.rows || [];
    } catch (e) {
      // certificate_products появляется миграцией 214
      if (/certificate_products/i.test(String(e?.message || ''))) return empty;
      throw e;
    }

    const items = [];
    for (const r of missingRows) {
      const productId = Number(r.id) || 0;
      if (productId <= 0) continue;
      items.push({
        productId,
        sku: r.sku || '',
        productName: r.name || '',
        brandName: r.brand_name || '',
        issue: 'missing',
        issueLabel: 'Нет сертификата',
        certificateId: null,
        certificateNumber: null,
        validTo: null,
        daysLeft: null,
        severity: 'high',
      });
    }

    let expiringCount = 0;
    let expiredCount = 0;
    for (const r of expiringRows) {
      const productId = Number(r.id) || 0;
      if (productId <= 0) continue;
      const validTo = certificateDateOnly(r.valid_to);
      const daysLeft = daysUntilDate(validTo);
      const expired = daysLeft != null && daysLeft < 0;
      if (expired) expiredCount += 1;
      else expiringCount += 1;
      items.push({
        productId,
        sku: r.sku || '',
        productName: r.name || '',
        brandName: r.brand_name || '',
        issue: expired ? 'expired' : 'expiring',
        issueLabel: expired ? 'Сертификат истёк' : 'Сертификат истекает',
        certificateId: r.certificate_id != null ? Number(r.certificate_id) : null,
        certificateNumber: r.certificate_number || null,
        documentType: r.document_type || null,
        validTo,
        daysLeft,
        phaseLabel: certificateExpiryPhaseLabel(daysLeft),
        severity: expired || (daysLeft != null && daysLeft <= 30) ? 'high' : 'medium',
      });
    }

    items.sort((a, b) => {
      const rank = (x) => (x.issue === 'expired' ? 0 : x.issue === 'expiring' ? 1 : 2);
      const sr = rank(a) - rank(b);
      if (sr !== 0) return sr;
      if (a.daysLeft != null && b.daysLeft != null && a.daysLeft !== b.daysLeft) {
        return a.daysLeft - b.daysLeft;
      }
      return String(a.sku || '').localeCompare(String(b.sku || ''), 'ru');
    });

    const categorized = await attachProductCategories(items);

    return {
      items: categorized,
      productCount: items.length,
      missingCount: missingRows.length,
      expiringCount,
      expiredCount,
      warnDays: CERT_EXPIRY_WARN_DAYS,
    };
  }

  async getQueue({
    profileId,
    dateFrom = null,
    dateTo = null,
    marketplace = 'all',
    scheme = 'all',
    reason = 'all',
    fastDays = 10,
    slowDays = 45,
    minTurnover = 1.5,
  } = {}) {
    const turnoverData = await marketplaceTurnoverAnalyticsService.getTurnover({
      profileId,
      dateFrom,
      dateTo,
      marketplace,
      scheme,
    });

    const thresholds = {
      fastDays: Math.max(1, toNum(fastDays, 10)),
      slowDays: Math.max(1, toNum(slowDays, 45)),
      minTurnover: Math.max(0.1, toNum(minTurnover, 1.5)),
    };

    const byKey = new Map();
    for (const row of turnoverData.items || []) {
      const reasons = buildReasons(row, thresholds);
      if (!reasons.length) continue;
      const pid = Number(row.productId) || 0;
      const mp = row.marketplace || '—';
      const key = rowKey(pid, row.sku, row.erpSku, mp);
      const prev = byKey.get(key) || {
        productId: pid || null,
        sku: row.sku,
        erpSku: row.erpSku,
        productName: row.productName,
        marketplace: mp,
        reasons: [],
        soldQty: 0,
        soldAmount: 0,
        stockQty: 0,
        daysOfStock: row.daysOfStock,
        turnover: row.turnover,
        status: row.status,
      };
      prev.soldQty = Number(row.soldQty) || 0;
      prev.soldAmount = Number(row.soldAmount) || 0;
      prev.stockQty = Number(row.stockQty) || 0;
      prev.daysOfStock = row.daysOfStock;
      prev.turnover = row.turnover;
      prev.status = row.status;
      if ((!prev.erpSku || prev.erpSku === '—') && row.erpSku) prev.erpSku = row.erpSku;
      if ((!prev.productName || prev.productName === '—') && row.productName) prev.productName = row.productName;
      prev.reasons.push(...reasons);
      byKey.set(key, prev);
    }

    const reasonFilterRaw = String(reason || 'all').trim();
    const reasonFilter =
      reasonFilterRaw === 'overstock' || reasonFilterRaw === 'high_turnover'
        ? 'low_turnover'
        : reasonFilterRaw;

    const qualitySettings = await marketplaceCardQualityService.getSettings(profileId);
    if (qualitySettings.showInCardWork) {
      const qualityRows = await marketplaceCardQualityService.listBelowThreshold({
        profileId,
        marketplace,
      });
      for (const q of qualityRows) {
        const pid = Number(q.productId) || 0;
        const mp = String(q.marketplace || '').toLowerCase();
        if (mp !== 'ozon' && mp !== 'ym') continue;
        const key = rowKey(pid, q.sku, q.erpSku, mp);
        const reasonItem = {
          code: 'low_content_rating',
          label: 'Качество',
          hint: qualityHintPart({ marketplace: mp, score: q.score, threshold: q.threshold }),
          severity: Number(q.score) < q.threshold * 0.6 ? 'high' : 'medium',
          marketplace: mp,
          score: q.score,
          threshold: q.threshold,
        };
        const prev = byKey.get(key);
        if (prev) {
          prev.reasons.push(reasonItem);
          continue;
        }
        byKey.set(key, {
          productId: pid || null,
          sku: q.sku,
          erpSku: q.erpSku,
          productName: q.productName,
          marketplace: mp,
          reasons: [reasonItem],
          soldQty: 0,
          soldAmount: 0,
          stockQty: 0,
        });
      }
    }

    const dimRows = await listPackDimensionMismatches({ profileId, marketplace });
    for (const d of dimRows) {
      const pid = Number(d.productId) || 0;
      const mp = String(d.marketplace || '').toLowerCase();
      const key = rowKey(pid, d.sku, d.erpSku, mp);
      const reasonItem = {
        code: 'dim_mismatch',
        label: 'Размеры',
        hint: d.hint,
        erpText: d.erpText,
        cardText: d.cardText,
        measurementText: d.measurementText,
        sellerText: d.sellerText,
        sentText: d.sentText,
        difference: d.difference,
        action: d.action,
        severity: Number(d.penaltyAmount) > 0 ? 'high' : 'medium',
        marketplace: mp,
      };
      const prev = byKey.get(key);
      if (prev) {
        if (!prev.reasons.some((r) => r.code === 'dim_mismatch')) prev.reasons.push(reasonItem);
        continue;
      }
      byKey.set(key, {
        productId: pid || null,
        sku: d.sku,
        erpSku: d.erpSku,
        productName: d.productName,
        marketplace: mp,
        reasons: [reasonItem],
        soldQty: 0,
        soldAmount: 0,
        stockQty: 0,
      });
    }

    let highReturnRows = [];
    try {
      highReturnRows = await returnsAnalyticsService.listHighReturns({ profileId, marketplace });
    } catch {
      highReturnRows = [];
    }
    for (const h of highReturnRows) {
      const pid = Number(h.productId) || 0;
      const mp = h.marketplace;
      const key = rowKey(pid, h.productSku, h.productSku, mp);
      const reasonItem = {
        code: 'high_returns',
        label: 'Много возвратов',
        hint: `Возвраты ${h.returnRate}% (${h.returnedQty} из ${h.soldQty} шт. за 90 дн.). ${h.flagHint}`,
        severity: h.returnRate >= 20 ? 'high' : 'medium',
        marketplace: mp,
        returnRate: h.returnRate,
      };
      const prev = byKey.get(key);
      if (prev) {
        if (!prev.reasons.some((r) => r.code === 'high_returns')) prev.reasons.push(reasonItem);
        continue;
      }
      byKey.set(key, {
        productId: pid || null,
        sku: h.productSku,
        erpSku: h.productSku,
        productName: h.productName,
        marketplace: mp,
        reasons: [reasonItem],
        soldQty: h.soldQty,
        soldAmount: h.soldAmount,
        stockQty: 0,
      });
    }

    let highDrrThreshold = null;
    const profileIdNum = Number(profileId);
    try {
      if (Number.isFinite(profileIdNum) && profileIdNum >= 1) {
        const pref = await query('SELECT price_push_settings FROM profiles WHERE id = $1 LIMIT 1', [
          profileIdNum,
        ]);
        highDrrThreshold = parsePricePushSettings(pref.rows?.[0]?.price_push_settings).highDrrPercent;
      }
    } catch {
      highDrrThreshold = null;
    }

    const mpFilter = String(marketplace || 'all').toLowerCase();
    if (highDrrThreshold != null && Number(highDrrThreshold) > 0) {
      const adsMp =
        mpFilter === 'ozon'
          ? 'ozon'
          : mpFilter === 'wb' || mpFilter === 'wildberries'
            ? 'wildberries'
            : mpFilter === 'ym' || mpFilter === 'yandex'
              ? 'yandex'
              : null;
      let highDrrRows = [];
      try {
        highDrrRows = await adsService.listHighDrrProducts({
          profileId,
          highDrrPercent: highDrrThreshold,
          marketplace: adsMp,
        });
      } catch {
        highDrrRows = [];
      }
      // Fallback на legacy Ozon-таблицу, если unified ещё пустая
      if (
        !highDrrRows.length &&
        (mpFilter === 'all' || mpFilter === 'ozon')
      ) {
        try {
          highDrrRows = await ozonPerformanceAdsService.listHighDrrProducts({
            profileId,
            highDrrPercent: highDrrThreshold,
          });
        } catch {
          highDrrRows = [];
        }
      }
      for (const h of highDrrRows) {
        if (!isHighDrr(h.drrPercent, highDrrThreshold)) continue;
        const pid = Number(h.productId) || 0;
        const rawMp = String(h.marketplace || 'ozon').toLowerCase();
        const mp =
          rawMp === 'wildberries' || rawMp === 'wb'
            ? 'wb'
            : rawMp === 'yandex' || rawMp === 'ym'
              ? 'ym'
              : 'ozon';
        if (mpFilter !== 'all' && mpFilter !== mp && mpFilter !== rawMp) continue;
        const key = rowKey(pid, h.sku, h.erpSku, mp);
        const drrLabel =
          h.drrPercent != null && Number.isFinite(Number(h.drrPercent))
            ? `${Number(h.drrPercent).toFixed(2)}%`
            : '—';
        const reasonItem = {
          code: 'high_drr',
          label: 'Высокий ДРР',
          hint: `ДРР ${drrLabel} при пороге ${Number(highDrrThreshold).toFixed(0)}%. Товар в активной рекламе ${mpLabel(mp)} — снизьте ставки или отключите кампанию.`,
          severity: Number(h.drrPercent) >= Number(highDrrThreshold) * 1.5 ? 'high' : 'medium',
          marketplace: mp,
          drrPercent: h.drrPercent,
          threshold: highDrrThreshold,
        };
        const prev = byKey.get(key);
        if (prev) {
          if (!prev.reasons.some((r) => r.code === 'high_drr')) prev.reasons.push(reasonItem);
          continue;
        }
        byKey.set(key, {
          productId: pid || null,
          sku: h.sku,
          erpSku: h.erpSku,
          productName: h.productName,
          marketplace: mp,
          reasons: [reasonItem],
          soldQty: 0,
          soldAmount: 0,
          stockQty: 0,
        });
      }
    }

    const items = await attachProductCategories(finalizeItems(byKey, reasonFilter));

    return {
      period: turnoverData.period,
      marketplace: turnoverData.marketplace,
      scheme: turnoverData.scheme,
      thresholds: {
        ...thresholds,
        highDrrPercent: highDrrThreshold,
      },
      cardQuality: qualitySettings,
      summary: {
        cardsCount: items.length,
        highCount: items.filter((i) => i.severity === 'high').length,
        highTurnoverCount: items.filter((i) => i.reasonCodes.includes('low_turnover')).length,
        overstockCount: items.filter((i) => i.reasonCodes.includes('low_turnover')).length,
        lowTurnoverCount: items.filter((i) => i.reasonCodes.includes('low_turnover')).length,
        stockoutCount: items.filter((i) => i.reasonCodes.includes('stockout')).length,
        lowContentRatingCount: items.filter((i) => i.reasonCodes.includes('low_content_rating')).length,
        dimMismatchCount: items.filter((i) => i.reasonCodes.includes('dim_mismatch')).length,
        highDrrCount: items.filter((i) => i.reasonCodes.includes('high_drr')).length,
        highReturnsCount: items.filter((i) => i.reasonCodes.includes('high_returns')).length,
      },
      items,
    };
  }
}

export default new MarketplaceCardWorkService();

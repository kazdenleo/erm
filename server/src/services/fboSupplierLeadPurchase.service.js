/**
 * Набор FBO-закупки у API-поставщика: любые склады, сначала самый ранний приезд,
 * только те, что укладываются в срок ожидания.
 */

import { query } from '../config/database.js';
import { allocateQtyByLeadDays } from '../utils/fboSupplierLeadAllocation.js';
import {
  computeProcurementDates,
  formatMoscowDate,
  warehouseNamesSameCity,
} from '../utils/supplierProcurementArrival.js';
import { loadWarehouseWeekendDays } from '../utils/warehouseProcurementCalendar.js';
import { supplierPreSubmitRequired } from './supplierOrderPlacement.service.js';
import { listMikadoWarehouseOffers } from './supplierOrderAdapters/mikado.adapter.js';
import { listMoskvorechieWarehouseOffers } from './supplierOrderAdapters/moskvorechie.adapter.js';

export function parseMaxWaitDays(raw) {
  if (raw == null || raw === '') return null;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0 || n > 60) {
    const err = new Error('Укажите срок ожидания от 0 до 60 дней');
    err.statusCode = 400;
    throw err;
  }
  return n;
}

function offerPlannedArrival(offer, { apiConfig, supplierCode, weekendDays, catalogDeliveryDays, now }) {
  const warehouseName = String(offer?.warehouseName || '').trim();
  const stock = Math.max(0, Math.floor(Number(offer?.stock) || 0));
  if (!warehouseName || stock < 1) return null;

  const dates = computeProcurementDates(
    apiConfig,
    now,
    catalogDeliveryDays,
    weekendDays,
    supplierCode,
    warehouseName
  );
  const resolved = dates?.supplierWarehouseName;
  const matched = Boolean(resolved && warehouseNamesSameCity(resolved, warehouseName));
  let planned = matched ? String(dates.plannedDeliveryDate || '').slice(0, 10) : '';
  let ship = matched ? dates.shipDate || null : null;

  const offerDays = Math.max(0, Math.floor(Number(offer?.deliveryDays) || 0));
  if (offerDays > 0) {
    const fromOffer = formatMoscowDate(now, offerDays);
    if (!planned || fromOffer > planned) {
      planned = fromOffer;
      if (!ship) ship = formatMoscowDate(now, 0);
    }
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(planned)) return null;
  return {
    warehouseName,
    stock,
    plannedDeliveryYmd: planned,
    shipDate: ship,
    deliveryDays: offer?.deliveryDays ?? null,
  };
}

async function listOffers(apiCode, { sku, brand, config, integrationConfig }) {
  if (apiCode === 'mikado') return listMikadoWarehouseOffers({ sku, brand, config });
  if (apiCode === 'moskvorechie') {
    return listMoskvorechieWarehouseOffers({ sku, brand, config, integrationConfig });
  }
  return { ok: false, message: 'У поставщика нет отправки заказа по API', offers: [] };
}

async function loadCatalogDeliveryDays(supplierId, productIds) {
  const map = new Map();
  if (!productIds.length) return map;
  const r = await query(
    `SELECT product_id, COALESCE(MAX(delivery_days), 0)::int AS delivery_days
     FROM supplier_stocks
     WHERE supplier_id = $1 AND product_id = ANY($2::bigint[])
     GROUP BY product_id`,
    [supplierId, productIds]
  );
  for (const row of r.rows || []) {
    map.set(Number(row.product_id), Math.max(0, Number(row.delivery_days) || 0));
  }
  return map;
}

/**
 * @param {Array<{ productId: number, quantity: number, sku?: string, brand?: string }>} needs
 * @returns {Promise<{ groups: object[], uncovered: object[], supplierName: string }>}
 */
export async function planFboLeadPurchaseGroups({
  supplierId,
  profileId,
  warehouseId,
  needs,
  maxWaitDays,
  now = new Date(),
} = {}) {
  const pre = await supplierPreSubmitRequired(supplierId, profileId);
  if (!pre.required) {
    const err = new Error(
      pre.supplierName
        ? `У «${pre.supplierName}» нет отправки заказа по API. Создайте закупку без срока ожидания.`
        : 'У выбранного поставщика нет отправки заказа по API'
    );
    err.statusCode = 400;
    throw err;
  }

  const weekendDays = await loadWarehouseWeekendDays(warehouseId, profileId);
  const productIds = [...new Set(needs.map((n) => Number(n.productId)).filter((id) => id > 0))];
  const catalogDays = await loadCatalogDeliveryDays(supplierId, productIds);
  const todayYmd = formatMoscowDate(now, 0);
  const groups = new Map();
  const uncovered = [];

  for (const need of needs) {
    const productId = Number(need.productId);
    const requested = Math.max(0, Math.floor(Number(need.quantity) || 0));
    const sku = String(need.sku || '').trim();
    if (!productId || requested < 1) continue;

    let lookup;
    try {
      lookup = await listOffers(pre.apiCode, {
        sku,
        brand: need.brand || '',
        config: pre.integrationConfig,
        integrationConfig: pre.integrationConfig,
      });
    } catch (e) {
      uncovered.push({
        productId,
        sku,
        requested,
        bought: 0,
        missing: requested,
        message: e?.message || 'Не удалось проверить остаток',
      });
      continue;
    }

    const priced = (lookup?.offers || [])
      .map((offer) =>
        offerPlannedArrival(offer, {
          apiConfig: pre.apiConfig,
          supplierCode: pre.apiCode,
          weekendDays,
          catalogDeliveryDays: catalogDays.get(productId) || 0,
          now,
        })
      )
      .filter(Boolean);

    const allocated = allocateQtyByLeadDays(requested, priced, {
      maxWaitDays,
      todayYmd,
    });

    if (allocated.missing > 0) {
      uncovered.push({
        productId,
        sku,
        requested,
        bought: allocated.bought,
        missing: allocated.missing,
        message: lookup?.ok ? null : lookup?.message || null,
      });
    }

    for (const slice of allocated.allocations) {
      let group = groups.get(slice.warehouseName);
      if (!group) {
        group = {
          warehouseName: slice.warehouseName,
          shipDate: slice.shipDate || null,
          plannedDeliveryDate: slice.plannedDeliveryYmd,
          items: [],
        };
        groups.set(slice.warehouseName, group);
      }
      if (slice.plannedDeliveryYmd > group.plannedDeliveryDate) {
        group.plannedDeliveryDate = slice.plannedDeliveryYmd;
        group.shipDate = slice.shipDate || group.shipDate;
      }
      const line = group.items.find((it) => it.productId === productId);
      if (line) line.quantity += slice.quantity;
      else group.items.push({ productId, quantity: slice.quantity });
    }
  }

  const ordered = [...groups.values()].sort((a, b) => {
    if (a.plannedDeliveryDate !== b.plannedDeliveryDate) {
      return a.plannedDeliveryDate < b.plannedDeliveryDate ? -1 : 1;
    }
    return String(a.warehouseName).localeCompare(String(b.warehouseName), 'ru');
  });

  return {
    groups: ordered,
    uncovered,
    supplierName: pre.supplier?.name || '',
  };
}

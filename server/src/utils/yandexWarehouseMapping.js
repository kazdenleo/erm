/**
 * Формат привязки Яндекс.Маркет в warehouse_mappings.marketplace_warehouse_id:
 * - legacy: "149210464" → campaignId (как в заказах)
 * - новый: "campaignId=149210464;warehouseId=2384892"
 */

export function parseYandexWarehouseMapping(raw) {
  const value = String(raw ?? '').trim();
  if (!value) {
    return { campaignId: '', warehouseId: '', raw: '' };
  }

  const campaignMatch = value.match(/(?:^|[;,\s])campaignId\s*=\s*([0-9]+)/i);
  const warehouseMatch = value.match(/(?:^|[;,\s])warehouseId\s*=\s*([0-9]+)/i);
  if (campaignMatch || warehouseMatch) {
    return {
      campaignId: campaignMatch?.[1] ? String(campaignMatch[1]).trim() : '',
      warehouseId: warehouseMatch?.[1] ? String(warehouseMatch[1]).trim() : '',
      raw: value,
    };
  }

  // Старый формат: одно число = campaignId (ключ заказов), не warehouseId из кабинета.
  if (/^\d+$/.test(value)) {
    return { campaignId: value, warehouseId: '', raw: value };
  }

  return { campaignId: '', warehouseId: '', raw: value };
}

export function buildYandexWarehouseMapping({ campaignId = '', warehouseId = '' } = {}) {
  const campaign = String(campaignId ?? '').trim();
  const warehouse = String(warehouseId ?? '').trim();
  if (!campaign && !warehouse) return '';
  if (campaign && warehouse) return `campaignId=${campaign};warehouseId=${warehouse}`;
  if (campaign) return `campaignId=${campaign}`;
  return `warehouseId=${warehouse}`;
}

/**
 * Элемент POST v4/businesses/{businessId}/offers/stocks/update.
 * Ровно одно из полей: partnerWarehouseId (свой склад) или campaignId (группа складов).
 */
export function buildYandexOfferStockItem({
  offerId,
  count,
  updatedAt,
  partnerWarehouseId = null,
  campaignId = null,
} = {}) {
  const item = {
    offerId: String(offerId ?? '').trim(),
    count: Math.max(0, Math.round(Number(count) || 0)),
  };
  if (updatedAt) item.updatedAt = updatedAt;
  const wid = Number(partnerWarehouseId);
  if (Number.isFinite(wid) && wid > 0) {
    item.partnerWarehouseId = wid;
    return item;
  }
  const cid = Number(campaignId);
  if (Number.isFinite(cid) && cid > 0) item.campaignId = cid;
  return item;
}

/** Тело запроса. Поле называется offers: offerItems Яндекс не читает и отвечает 400 «offers size 0». */
export function buildYandexOfferStocksBody(item) {
  return { offers: [item] };
}

export function yandexStockRejectionIsGroupedWarehouse(rejectedOffers) {
  return (Array.isArray(rejectedOffers) ? rejectedOffers : []).some((row) =>
    (Array.isArray(row?.errors) ? row.errors : []).some(
      (err) => String(err?.code || '').toUpperCase() === 'GROUPED_WAREHOUSE'
    )
  );
}

export function formatYandexWarehouseMappingLabel(raw) {
  const parsed = parseYandexWarehouseMapping(raw);
  const parts = [];
  if (parsed.campaignId) parts.push(`campaignId ${parsed.campaignId}`);
  if (parsed.warehouseId) parts.push(`склад ${parsed.warehouseId}`);
  return parts.length ? parts.join(' · ') : String(raw || '').trim();
}

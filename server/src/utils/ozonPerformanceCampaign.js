/** Единицы и статусы Ozon Performance: 1 ₽ = 1_000_000. */

export const OZON_MICRO = 1_000_000;

export function microToRub(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round((n / OZON_MICRO) * 100) / 100;
}

export function rubToMicro(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return String(Math.round(n * OZON_MICRO));
}

export function campaignExternalId(campaign) {
  const id = campaign?.id ?? campaign?.campaignId ?? campaign?.campaign_id;
  if (id == null || id === '') return null;
  return String(id);
}

export function isSearchPromoCampaign(campaign) {
  const type = String(
    campaign?.advObjectType ||
      campaign?.adv_object_type ||
      campaign?.campaignType ||
      campaign?.campaign_type ||
      ''
  ).toUpperCase();
  const pay = String(
    campaign?.paymentType || campaign?.PaymentType || campaign?.payment_type || ''
  ).toUpperCase();
  return type.includes('SEARCH_PROMO') || type.includes('ALL_SKU') || pay === 'CPO';
}

export function mapOzonCampaignState(raw) {
  const st = String(raw || '').toUpperCase();
  if (!st) return null;
  if (st.includes('RUNNING') || st === 'ACTIVE') return 'RUNNING';
  if (st.includes('INACTIVE') || st.includes('STOP') || st.includes('PAUSED')) return 'PAUSED';
  if (st.includes('ARCHIV')) return 'ARCHIVED';
  if (st.includes('FINISH') || st.includes('ENDED')) return 'FINISHED';
  if (st.includes('MODER')) return 'MODERATION';
  if (st.includes('PLAN') || st.includes('DRAFT')) return 'READY';
  return st;
}

/**
 * Ставка товара в человеческих единицах.
 * CPC — рубли. CPO — проценты (если API отдал сотые, scale = 100).
 */
export function parseOzonProductBid(rawBid, { searchPromo = false } = {}) {
  if (rawBid == null || rawBid === '') return null;
  const n = Number(String(rawBid).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return null;
  if (searchPromo) {
    if (n > 100) return { value: Math.round((n / 100) * 100) / 100, scale: 100 };
    return { value: n, scale: 1 };
  }
  if (n >= 10_000) return { value: Math.round((n / OZON_MICRO) * 100) / 100, scale: OZON_MICRO };
  return { value: n, scale: 1 };
}

export function formatOzonBidForApi(value, { searchPromo = false, scale = 1 } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  if (searchPromo) {
    const scaled = scale === 100 ? Math.round(n * 100) : n;
    return String(scaled);
  }
  if (scale === OZON_MICRO || scale === 1) return rubToMicro(n);
  return String(Math.round(n * scale));
}

export function ozonCampaignBudget(campaign) {
  const weekly = microToRub(campaign?.weeklyBudget ?? campaign?.weekly_budget);
  const daily = microToRub(campaign?.dailyBudget ?? campaign?.daily_budget);
  if (weekly != null && weekly > 0) return { amount: weekly, budgetKind: 'weekly' };
  return { amount: daily, budgetKind: 'daily' };
}

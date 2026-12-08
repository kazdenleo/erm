/**
 * Ozon Performance → unified ads_* + legacy ozon_ads_sku_stats.
 */

import integrationsService from '../integrations.service.js';
import ozonPerformanceAdsService from '../ozonPerformanceAds.service.js';
import logger from '../../utils/logger.js';
import { formatYmd, normalizeSkuKey } from '../../utils/adsDrr.js';
import {
  campaignExternalId,
  formatOzonBidForApi,
  isSearchPromoCampaign,
  mapOzonCampaignState,
  ozonCampaignBudget,
  parseOzonProductBid,
  rubToMicro,
} from '../../utils/ozonPerformanceCampaign.js';
import {
  finishSyncRun,
  markActiveMembership,
  resolveScope,
  startSyncRun,
  upsertCampaign,
  upsertCampaignProduct,
  upsertSkuStats,
  logAction,
} from './adsStore.js';
import { query } from '../../config/database.js';

const MARKETPLACE = 'ozon';
const PRODUCT_CAMPAIGN_CAP = 25;

function skuFromProduct(item) {
  if (!item || typeof item !== 'object') return null;
  return (
    normalizeSkuKey(item.sku) ||
    normalizeSkuKey(item.SKU) ||
    normalizeSkuKey(item.offer_id) ||
    normalizeSkuKey(item.offerId) ||
    normalizeSkuKey(item.sourceSku)
  );
}

function assertRealCampaign(campaignRow) {
  const externalId = String(campaignRow?.external_id || '');
  if (!externalId || externalId === 'active-delivery') {
    const err = new Error(
      'Это сводная строка. Синхронизируйте продвижение — в списке появятся кампании Ozon.'
    );
    err.statusCode = 400;
    throw err;
  }
}

async function syncCampaignCatalog(scope) {
  const campaigns = await ozonPerformanceAdsService.listCampaignRecords(scope);
  if (!campaigns.length) return { campaigns: 0, products: 0 };

  const manageable = campaigns
    .filter((c) => mapOzonCampaignState(c?.state ?? c?.status) !== 'ARCHIVED')
    .sort((a, b) => {
      const rank = (c) => {
        const state = mapOzonCampaignState(c?.state ?? c?.status);
        if (state === 'RUNNING') return 0;
        if (state === 'PAUSED') return 1;
        return 2;
      };
      return rank(a) - rank(b);
    });

  let searchPromoProducts = null;
  const hasSearchPromo = manageable.some((c) => isSearchPromoCampaign(c));
  if (hasSearchPromo) {
    try {
      searchPromoProducts = await ozonPerformanceAdsService.fetchSearchPromoProducts(scope);
    } catch (e) {
      logger.warn('[Ads Ozon] search promo products failed', { message: e?.message || String(e) });
      searchPromoProducts = [];
    }
  }

  let products = 0;
  let productFetches = 0;
  for (const campaign of manageable) {
    const externalId = campaignExternalId(campaign);
    if (!externalId) continue;
    const state = mapOzonCampaignState(campaign?.state ?? campaign?.status);
    const searchPromo = isSearchPromoCampaign(campaign);
    const budget = ozonCampaignBudget(campaign);
    const campId = await upsertCampaign(scope, MARKETPLACE, {
      externalId,
      name: campaign.title || campaign.name || `Кампания ${externalId}`,
      status: state,
      campaignType: campaign.advObjectType || campaign.paymentType || null,
      dailyBudget: budget.amount,
      raw: {
        bidUnit: searchPromo ? 'percent' : 'rub',
        budgetKind: budget.budgetKind,
        paymentType: campaign.paymentType || campaign.PaymentType || null,
        advObjectType: campaign.advObjectType || null,
        placement: campaign.placement || null,
        productAutopilotStrategy: campaign.productAutopilotStrategy || null,
        bidScale: searchPromo ? 1 : undefined,
        source: 'ozon_performance',
      },
    });
    if (!campId) continue;

    const shouldFetchProducts =
      (state === 'RUNNING' || state === 'PAUSED') && productFetches < PRODUCT_CAMPAIGN_CAP;
    if (!shouldFetchProducts) continue;
    productFetches += 1;

    let rows = [];
    try {
      rows = await ozonPerformanceAdsService.listCampaignProducts(scope, campaign, {
        searchPromoProducts,
      });
    } catch (e) {
      logger.warn('[Ads Ozon] campaign products failed', {
        externalId,
        message: e?.message || String(e),
      });
      continue;
    }

    let bidScale = searchPromo ? 1 : undefined;
    for (const item of rows) {
      const skuKey = skuFromProduct(item);
      if (!skuKey) continue;
      const parsed = parseOzonProductBid(item.bid, { searchPromo });
      if (searchPromo && parsed?.scale === 100) bidScale = 100;
      await upsertCampaignProduct(campId, {
        skuKey,
        bid: parsed?.value ?? null,
        inActive: searchPromo ? item.searchPromoStatus !== false : state === 'RUNNING',
        raw: {
          title: item.title || null,
          bidScale: parsed?.scale ?? null,
        },
      });
      products += 1;
    }
    if (searchPromo && bidScale === 100) {
      await upsertCampaign(scope, MARKETPLACE, {
        externalId,
        name: campaign.title || campaign.name || `Кампания ${externalId}`,
        status: state,
        campaignType: campaign.advObjectType || campaign.paymentType || null,
        dailyBudget: budget.amount,
        raw: {
          bidUnit: 'percent',
          budgetKind: budget.budgetKind,
          paymentType: campaign.paymentType || campaign.PaymentType || null,
          advObjectType: campaign.advObjectType || null,
          bidScale: 100,
          source: 'ozon_performance',
        },
      });
    }
  }

  const { scopeKey, profileId } = resolveScope(scope);
  await query(
    `DELETE FROM ads_campaigns
     WHERE marketplace = 'ozon'
       AND external_id = 'active-delivery'
       AND (scope_key = $1 OR ($2::int IS NOT NULL AND profile_id = $2))`,
    [scopeKey, profileId]
  );

  return { campaigns: manageable.length, products };
}

function readCreds(config) {
  if (!config || typeof config !== 'object') return null;
  const clientId = String(
    config.performance_client_id ??
      config.performanceClientId ??
      config.ads_client_id ??
      ''
  ).trim();
  const clientSecret = String(
    config.performance_client_secret ??
      config.performanceClientSecret ??
      config.ads_client_secret ??
      ''
  ).trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

async function mirrorFromLegacy(scope, days = 14) {
  const { scopeKey, profileId, organizationId } = resolveScope(scope);
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - Math.max(1, Number(days) || 14));
  const periodFrom = formatYmd(from);
  const periodTo = formatYmd(to);

  let rows = [];
  try {
    const r = await query(
      `SELECT offer_id, spend, revenue, drr_percent, in_active_campaign,
              period_from, period_to, campaign_synced_at
       FROM ozon_ads_sku_stats
       WHERE scope_key = $1
          OR ($2::int IS NOT NULL AND profile_id = $2)
       ORDER BY updated_at DESC
       LIMIT 20000`,
      [scopeKey, profileId]
    );
    rows = r.rows || [];
  } catch (e) {
    logger.warn('[Ads Ozon] mirror legacy failed', { message: e?.message || String(e) });
    return { mirrored: 0 };
  }

  let mirrored = 0;
  for (const row of rows) {
    const skuKey = normalizeSkuKey(row.offer_id);
    if (!skuKey) continue;
    await upsertSkuStats(scope, MARKETPLACE, {
      skuKey,
      spend: row.spend,
      revenue: row.revenue,
      drrPercent: row.drr_percent,
      inActiveCampaign: row.in_active_campaign,
      periodFrom: row.period_from || periodFrom,
      periodTo: row.period_to || periodTo,
      campaignSyncedAt: row.campaign_synced_at,
      source: 'ozon_performance',
    });
    mirrored += 1;
  }
  return { mirrored, profileId, organizationId };
}

export async function testConnection(scope = {}) {
  const cfg = await integrationsService.getMarketplaceConfig('ozon', scope);
  const creds = readCreds(cfg);
  if (!creds) {
    return { ok: false, message: 'Укажите Performance Client ID и Secret' };
  }
  try {
    const res = await ozonPerformanceAdsService.testConnection(scope);
    return {
      ok: true,
      message: `Ozon Performance: OK, кампаний: ${res?.campaigns ?? 0}`,
      ...res,
    };
  } catch (e) {
    return { ok: false, message: e?.message || 'Ошибка Performance API' };
  }
}

export async function syncStats(scope = {}, { days = 14 } = {}) {
  const runId = await startSyncRun({ scope, marketplace: MARKETPLACE, kind: 'stats', days });
  try {
    const legacy = await ozonPerformanceAdsService.syncAdsStats(scope, { days });
    const mirror = await mirrorFromLegacy(scope, days);

    let catalog = { campaigns: 0, products: 0 };
    try {
      const cfg = await integrationsService.getMarketplaceConfig('ozon', scope);
      if (readCreds(cfg)) {
        catalog = await syncCampaignCatalog(scope);
        const active = await query(
          `SELECT offer_id FROM ozon_ads_sku_stats
           WHERE in_active_campaign IS TRUE
             AND (scope_key = $1 OR profile_id = $2)
           LIMIT 5000`,
          [resolveScope(scope).scopeKey, resolveScope(scope).profileId]
        );
        await markActiveMembership(
          scope,
          MARKETPLACE,
          (active.rows || []).map((r) => r.offer_id)
        );
      }
    } catch (e) {
      logger.warn('[Ads Ozon] campaign mirror failed', { message: e?.message || String(e) });
    }

    const result = { ok: true, marketplace: MARKETPLACE, legacy, ...mirror, catalog };
    await finishSyncRun(runId, { status: 'ok', meta: result });
    return result;
  } catch (e) {
    await finishSyncRun(runId, { status: 'error', message: e?.message || String(e) });
    throw e;
  }
}

export async function syncMembership(scope = {}) {
  const runId = await startSyncRun({ scope, marketplace: MARKETPLACE, kind: 'membership' });
  try {
    // Полный syncAdsStats обновляет и membership; лёгкий путь — mirror после точечного sync
    const legacy = await ozonPerformanceAdsService.syncAdsStats(scope, { days: 1 });
    const mirror = await mirrorFromLegacy(scope, 14);
    const result = { ok: true, membership: legacy?.membership || null, ...mirror };
    await finishSyncRun(runId, { status: 'ok', meta: result });
    return result;
  } catch (e) {
    try {
      const mirror = await mirrorFromLegacy(scope, 14);
      await finishSyncRun(runId, { status: 'ok', meta: { fallback: true, ...mirror } });
      return { ok: true, fallback: true, ...mirror };
    } catch {
      await finishSyncRun(runId, { status: 'error', message: e?.message || String(e) });
      throw e;
    }
  }
}

export async function listCampaignsFromDb(scope = {}) {
  const { scopeKey, profileId } = resolveScope(scope);
  const r = await query(
    `SELECT * FROM ads_campaigns
     WHERE marketplace = $1
       AND (scope_key = $2 OR ($3::int IS NOT NULL AND profile_id = $3))
     ORDER BY updated_at DESC
     LIMIT 500`,
    [MARKETPLACE, scopeKey, profileId]
  );
  return r.rows || [];
}

export async function setCampaignStatus(scope, campaignRow, status, { userId = null } = {}) {
  assertRealCampaign(campaignRow);
  const externalId = campaignRow.external_id;
  const action = status === 'pause' ? 'pause' : 'resume';
  const nextStatus = action === 'pause' ? 'PAUSED' : 'RUNNING';
  try {
    if (action === 'pause') {
      await ozonPerformanceAdsService.deactivateCampaign(scope, externalId);
    } else {
      await ozonPerformanceAdsService.activateCampaign(scope, externalId);
    }
    await query(
      `UPDATE ads_campaigns SET status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [campaignRow.id, nextStatus]
    );
    await logAction({
      scope,
      marketplace: MARKETPLACE,
      campaignId: campaignRow.id,
      userId,
      action,
      payload: { externalId },
      result: { ok: true },
      ok: true,
    });
    return { ok: true, status: nextStatus };
  } catch (e) {
    await logAction({
      scope,
      marketplace: MARKETPLACE,
      campaignId: campaignRow?.id ?? null,
      userId,
      action,
      payload: { externalId },
      ok: false,
      errorMessage: e?.message || String(e),
    });
    throw e;
  }
}

export async function setBid(scope, campaignRow, { skuKey, bid }, { userId = null } = {}) {
  assertRealCampaign(campaignRow);
  const raw = campaignRow.raw && typeof campaignRow.raw === 'object' ? campaignRow.raw : {};
  const searchPromo = isSearchPromoCampaign({
    advObjectType: raw.advObjectType || campaignRow.campaign_type,
    paymentType: raw.paymentType,
  });
  const bidNum = Number(bid);
  if (!skuKey || !Number.isFinite(bidNum) || bidNum < 0) {
    const err = new Error(searchPromo ? 'Укажите SKU и ставку в процентах' : 'Укажите SKU и ставку в рублях');
    err.statusCode = 400;
    throw err;
  }
  const apiBid = formatOzonBidForApi(bidNum, {
    searchPromo,
    scale: Number(raw.bidScale) === 100 ? 100 : searchPromo ? 1 : undefined,
  });
  if (!apiBid) {
    const err = new Error('Некорректная ставка');
    err.statusCode = 400;
    throw err;
  }
  try {
    if (searchPromo) {
      await ozonPerformanceAdsService.setSearchPromoBids(scope, [{ sku: String(skuKey), bid: apiBid }]);
    } else {
      await ozonPerformanceAdsService.setCpcBids(scope, campaignRow.external_id, [
        { sku: String(skuKey), bid: apiBid },
      ]);
    }
    if (campaignRow.id) {
      await upsertCampaignProduct(campaignRow.id, { skuKey: String(skuKey), bid: bidNum });
    }
    await logAction({
      scope,
      marketplace: MARKETPLACE,
      campaignId: campaignRow.id,
      userId,
      action: 'set_bid',
      payload: { skuKey, bid: bidNum, apiBid, searchPromo },
      result: { ok: true },
      ok: true,
    });
    return { ok: true, bid: bidNum };
  } catch (e) {
    await logAction({
      scope,
      marketplace: MARKETPLACE,
      campaignId: campaignRow?.id ?? null,
      userId,
      action: 'set_bid',
      payload: { skuKey, bid: bidNum },
      ok: false,
      errorMessage: e?.message || String(e),
    });
    throw e;
  }
}

export async function setBudget(scope, campaignRow, dailyBudget, { userId = null } = {}) {
  assertRealCampaign(campaignRow);
  const amount = Number(dailyBudget);
  if (!Number.isFinite(amount) || amount < 0) {
    const err = new Error('Укажите бюджет в рублях');
    err.statusCode = 400;
    throw err;
  }
  const micro = rubToMicro(amount);
  const raw = campaignRow.raw && typeof campaignRow.raw === 'object' ? campaignRow.raw : {};
  const kind = raw.budgetKind === 'weekly' ? 'weekly' : 'daily';
  const fields = kind === 'weekly' ? { weeklyBudget: micro } : { dailyBudget: micro };
  try {
    try {
      await ozonPerformanceAdsService.patchCampaignFields(scope, campaignRow.external_id, fields);
    } catch (first) {
      const alt = kind === 'weekly' ? { dailyBudget: micro } : { weeklyBudget: micro };
      logger.warn('[Ads Ozon] budget patch retry', { message: first?.message || String(first) });
      await ozonPerformanceAdsService.patchCampaignFields(scope, campaignRow.external_id, alt);
    }
    await query(
      `UPDATE ads_campaigns SET daily_budget = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [campaignRow.id, amount]
    );
    await logAction({
      scope,
      marketplace: MARKETPLACE,
      campaignId: campaignRow.id,
      userId,
      action: 'set_budget',
      payload: { dailyBudget: amount, budgetKind: kind },
      result: { ok: true },
      ok: true,
    });
    return { ok: true, dailyBudget: amount, budgetKind: kind };
  } catch (e) {
    await logAction({
      scope,
      marketplace: MARKETPLACE,
      campaignId: campaignRow?.id ?? null,
      userId,
      action: 'set_budget',
      payload: { dailyBudget: amount },
      ok: false,
      errorMessage: e?.message || String(e),
    });
    throw e;
  }
}

export default {
  marketplace: MARKETPLACE,
  testConnection,
  syncStats,
  syncMembership,
  listCampaignsFromDb,
  setCampaignStatus,
  setBid,
  setBudget,
};

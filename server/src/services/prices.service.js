/**
 * Prices Service
 * Сервис для расчета цен на маркетплейсах
 * 
 * ВАЖНО: Этот сервис использует старую логику из server.js
 * В будущем нужно перенести всю логику сюда
 */

import integrationsService from './integrations.service.js';
import { isOzonBlockAutoPromotionsEnabled } from '../utils/ozonAutoPromotions.js';
import { ozonListTotal } from '../utils/ozonSellerApi.js';
import wbMarketplaceService from './wbMarketplace.service.js';
import { query } from '../config/database.js';
import { readData, writeData } from '../utils/storage.js';
import logger from '../utils/logger.js';
import config from '../config/index.js';
import fs from 'fs';
import path from 'path';
import repositoryFactory from '../config/repository-factory.js';
import { calculateMinPrice, resolveMinPriceTaxProfile } from './min-price-calculator.service.js';
import { applyOzonV5ItemToCalculator } from './ozon-v5-item-calculator.js';
import {
  listOzonCompetitorPrices,
  markOzonCompetitorPriceError,
  productHasOzonOffer,
  saveOzonCompetitorPricesForOffer,
} from './ozonCompetitorPrices.service.js';
import { resolveMarketplaceMinProfit } from '../utils/marketplaceMinProfit.js';
import { applyOzonBrandPromotionFallback } from '../utils/ozonBrandPromotion.js';
import { applyOzonAdsPromotion } from '../utils/ozonAdsPromotion.js';
import ozonPerformanceAdsService from './ozonPerformanceAds.service.js';
import adsService from './ads/ads.service.js';
import {
  extractWbWarehouseList,
  findWbTariffWarehouse,
  wbTariffWarehouseLabel,
  computeWbReturnAmount,
  computeWbLogisticsCost,
  pickWbDefaultBoxWarehouse,
  parseWbTariffAmount,
} from '../utils/wbTariffs.js';
import { normalizeMarketplaceSku } from '../utils/marketplaceSku.js';
import {
  resolveMarketplaceVolumeLiters,
  resolveMarketplaceDimensionsMm,
  resolveWbLogisticsDimensionsCm,
} from '../utils/marketplaceDimensions.js';

import { schedulePushForProduct } from './marketplaceMinPricePush.service.js';
import {
  hasUsableCommissionPercent,
  shouldSkipEmptyCalculatorOverwrite,
  notifyCommissionIssue,
  ymWeightGramsToKg,
} from '../utils/commissionGuards.js';
import {
  OZON_COMMISSION_TIER_300,
  applyOzonPercentAbove300FromOwnPrice,
  attachOzonTierRatesToCalculator,
  extractOzonCommissionTierContext,
  isOzonLowTierCommissionPercent,
  mergeOzonPercentAbove300,
  ozonCommissionPriceTier,
  resolveOzonSalesCommissionPercent,
} from '../utils/ozonCommissionTiers.js';
import {
  learnAndPersistOzonLowTierRatesFromCalculators,
  loadLearnedOzonLowTierRates,
} from '../utils/ozonCommissionTiersLearning.js';
import {
  enrichOzonCalculatorWithLearnedLogistics,
  loadOzonFbsLogisticsLearned,
} from '../utils/ozonLogisticsLearning.js';

// Временная функция для получения кэшированных данных WB
function getWBCachedData() {
  try {
    const dataDir = config.paths.dataDir;
    const categoriesFile = path.join(dataDir, 'wbCategoriesCache.json');
    const commissionsFile = path.join(dataDir, 'wbCommissionsCache.json');
    
    const categories = fs.existsSync(categoriesFile) 
      ? JSON.parse(fs.readFileSync(categoriesFile, 'utf8'))
      : [];
    
    const commissions = fs.existsSync(commissionsFile)
      ? JSON.parse(fs.readFileSync(commissionsFile, 'utf8'))
      : [];
    
    return { categories, commissions };
  } catch (error) {
    console.error('[Prices Service] Error loading WB cache:', error);
    return { categories: [], commissions: [] };
  }
}

/** Число из тарифа WB — см. parseWbTariffAmount из wbTariffs.js */

function parseWbDraftColumn(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null;
  }
}

/** vendorCode для API/поиска товара (не nmId). */
function resolveWbVendorOfferId(product) {
  if (!product) return null;
  const candidates = [
    product.mp_wb_vendor_code,
    product.marketplace_skus?.wb,
    product.product_skus?.wb
  ];
  for (const v of candidates) {
    const s = v != null ? String(v).trim() : '';
    if (s && !/^\d+$/.test(s)) return s;
  }
  const sku = product.sku_wb != null ? String(product.sku_wb).trim() : '';
  if (sku && !/^\d+$/.test(sku)) return sku;
  return null;
}

/** nmId WB из wb_draft или поля nmId на форме. */
function resolveWbNmId(product) {
  if (!product) return null;
  const draft = parseWbDraftColumn(product.wb_draft);
  const fromDraft = draft?.nmId ?? draft?.nmID ?? draft?.nm_id;
  if (fromDraft != null && String(fromDraft).trim() !== '') {
    return String(fromDraft).trim();
  }
  const sku = product.sku_wb != null ? String(product.sku_wb).trim() : '';
  return /^\d+$/.test(sku) ? sku : null;
}

// Временная функция для получения кэшированных складов WB
function getWBWarehousesCache() {
  try {
    const dataDir = config.paths.dataDir;
    const warehousesFile = path.join(dataDir, 'wbWarehousesCache.json');
    
    return fs.existsSync(warehousesFile)
      ? JSON.parse(fs.readFileSync(warehousesFile, 'utf8'))
      : [];
  } catch (error) {
    console.error('[Prices Service] Error loading WB warehouses cache:', error);
    return [];
  }
}

function ozonErrorNotFound(errorText) {
  const raw = String(errorText || '');
  if (/resource not found/i.test(raw)) return true;
  try {
    const parsed = JSON.parse(raw);
    return Number(parsed?.code) === 5;
  } catch {
    return false;
  }
}

function ozonCandidatesErrorMessage(errorText) {
  if (ozonErrorNotFound(errorText)) {
    return 'Ozon не отдаёт список доступных товаров для этой акции';
  }
  const raw = String(errorText || '').trim();
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.message) return `Ошибка API Ozon: ${parsed.message}`;
  } catch {
    /* текст как есть */
  }
  return `Ошибка API Ozon: ${raw.slice(0, 180)}`;
}

class PricesService {
  _integrationScopeFromOptions(options = {}) {
    const s = options.integrationScope || {};
    return {
      profileId: s.profileId != null && s.profileId !== '' ? s.profileId : null,
      organizationId:
        s.organizationId != null && s.organizationId !== '' ? s.organizationId : null,
    };
  }

  async _getOzonApiCredentials(options = {}) {
    const scope = this._integrationScopeFromOptions(options);
    const cfg = await integrationsService.getMarketplaceConfig('ozon', scope);
    return {
      scope,
      client_id: cfg?.client_id ?? cfg?.clientId ?? null,
      api_key: cfg?.api_key ?? cfg?.apiKey ?? null,
    };
  }

  async _getWbApiCredentials(options = {}) {
    const scope = this._integrationScopeFromOptions(options);
    const cfg = await integrationsService.getMarketplaceConfig('wildberries', scope);
    return {
      scope,
      api_key: cfg?.api_key ?? cfg?.apiKey ?? null,
    };
  }

  /** Ключ кэша акций: только текущий аккаунт (и орг., если выбрана). */
  _actionsScopeKey(scope = {}) {
    const p =
      scope.profileId != null && String(scope.profileId).trim() !== ''
        ? String(scope.profileId).trim()
        : 'none';
    const o =
      scope.organizationId != null && String(scope.organizationId).trim() !== ''
        ? String(scope.organizationId).trim()
        : 'all';
    return `p:${p}|o:${o}`;
  }

  async _readScopedActionsCache(cacheName, scope) {
    const key = this._actionsScopeKey(scope);
    const raw = await readData(cacheName);
    if (raw?.byScope && typeof raw.byScope === 'object' && raw.byScope[key]) {
      return raw.byScope[key];
    }
    // Старый глобальный кэш без byScope — не отдаём (иначе утечка между аккаунтами).
    return null;
  }

  async _writeScopedActionsCache(cacheName, scope, entry) {
    const key = this._actionsScopeKey(scope);
    let raw = null;
    try {
      raw = await readData(cacheName);
    } catch {
      raw = null;
    }
    const byScope =
      raw?.byScope && typeof raw.byScope === 'object' ? { ...raw.byScope } : {};
    byScope[key] = entry;
    await writeData(cacheName, { byScope, lastUpdate: new Date().toISOString() });
  }

  async forgetActionsListCache(cacheName, options = {}) {
    const scope = this._integrationScopeFromOptions(options);
    const key = this._actionsScopeKey(scope);
    let raw = null;
    try {
      raw = await readData(cacheName);
    } catch {
      raw = null;
    }
    const byScope = raw?.byScope && typeof raw.byScope === 'object' ? { ...raw.byScope } : {};
    delete byScope[key];
    await writeData(cacheName, { byScope, lastUpdate: new Date().toISOString() });
  }

  /** Сдвинуть «в акции» в кэше списка, пока Ozon не обновил сводку. */
  async adjustOzonActionParticipatingCount(actionId, delta, options = {}) {
    const shift = Number(delta);
    if (!Number.isFinite(shift) || shift === 0) return;
    const scope = this._integrationScopeFromOptions(options);
    const cached = await this._readScopedActionsCache('ozonActionsCache', scope);
    if (!cached || !Array.isArray(cached.result)) return;
    const result = cached.result.map((action) => {
      if (String(action?.id) !== String(actionId)) return action;
      const current = Number(action.participating_products_count);
      const base = Number.isFinite(current) && current >= 0 ? current : 0;
      return { ...action, participating_products_count: Math.max(0, base + shift) };
    });
    await this._writeScopedActionsCache('ozonActionsCache', scope, {
      ...cached,
      result,
      lastUpdate: new Date().toISOString(),
    });
  }

  async forgetOzonActionProductsCache(actionId, options = {}) {
    const scope = this._integrationScopeFromOptions(options);
    const entry = await this._readScopedActionsCache('ozonActionProductsCache', scope);
    if (!entry?.actions) return;
    const actions = { ...entry.actions };
    delete actions[String(actionId)];
    await this._writeScopedActionsCache('ozonActionProductsCache', scope, {
      ...entry,
      actions,
      lastUpdate: new Date().toISOString(),
    });
  }

  async _getYandexApiCredentials(options = {}) {
    const scope = this._integrationScopeFromOptions(options);
    const cfg = await integrationsService.getMarketplaceConfig('yandex', scope);
    const ptRaw = cfg?.payment_transfer_percent ?? cfg?.paymentTransferPercent;
    const pt = ptRaw != null && ptRaw !== '' ? Number(ptRaw) : null;
    const esRaw = cfg?.early_shipment_discount_pp ?? cfg?.earlyShipmentDiscountPp;
    const es = esRaw != null && esRaw !== '' ? Number(esRaw) : null;
    // 0 / пусто = без скидки (не храним 0 как «активную» настройку)
    return {
      scope,
      api_key: cfg?.api_key ?? cfg?.apiKey ?? null,
      campaign_id: cfg?.campaign_id ?? cfg?.campaignId ?? null,
      payment_transfer_percent: Number.isFinite(pt) && pt >= 0 ? pt : null,
      early_shipment_discount_pp: Number.isFinite(es) && es > 0 ? es : null,
    };
  }

  /**
   * Официальный FEE категории YM из marketplace_category_commission_cache
   * (tariffs/calculate по categoryId). Нужен, чтобы мин. цена не брала заниженный %
   * из товара-образца / FBY, попавшего в product_mp_calculator_cache.
   */
  async _resolveYmCategoryFeePercent(ymCategoryId, program = 'FBS') {
    const id = String(ymCategoryId || '').replace(/[^\d]/g, '').trim();
    if (!id) return null;
    const wantFby = String(program || 'FBS').toUpperCase() === 'FBY';
    try {
      const res = await query(
        `SELECT schemes FROM marketplace_category_commission_cache
         WHERE marketplace = 'ym' AND category_id = $1`,
        [id]
      );
      const schemes = Array.isArray(res.rows[0]?.schemes) ? res.rows[0].schemes : [];
      const hit = schemes.find((s) => {
        const k = String(s?.key || '').toUpperCase();
        if (wantFby) return k === 'FBY' || k === 'FBO';
        return k === 'FBS';
      });
      const n = hit?.percent != null ? Number(hit.percent) : NaN;
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch (e) {
      logger.warn('[Prices Service] YM category fee cache read failed:', e?.message || e);
      return null;
    }
  }

  /**
   * Подменяет FEE/% комиссии в калькуляторе на тариф категории (если есть в кэше).
   */
  _applyYmCategoryFeeOverride(calculator, categoryFeePercent, program = 'FBS') {
    if (!calculator || categoryFeePercent == null) return calculator;
    const feePercent = Number(categoryFeePercent);
    if (!Number.isFinite(feePercent) || feePercent <= 0) return calculator;
    const ymProgram = String(program || 'FBS').toUpperCase() === 'FBY' ? 'FBY' : 'FBS';
    const calcPrice = Number(calculator.price) || 0;
    const feeAmount =
      calcPrice > 0 ? Math.round(((calcPrice * feePercent) / 100) * 100) / 100 : Number(calculator.ymTariffs?.FEE?.amount) || 0;

    const patchCommission = (c) => {
      if (!c || typeof c !== 'object') return c;
      const { percent_before_early_shipment: _b, early_shipment_discount_pp: _d, ...rest } = c;
      return { ...rest, percent: feePercent, value: feeAmount };
    };

    const commissions = { ...(calculator.commissions || {}) };
    if (ymProgram === 'FBY') {
      // FBY → только FBO; FBS не трогаем (иначе чипы/кэш категории получают 37% как «FBS»).
      if (commissions.FBO) commissions.FBO = patchCommission(commissions.FBO);
      else commissions.FBO = { percent: feePercent, value: feeAmount };
    } else if (commissions.FBS) {
      commissions.FBS = patchCommission(commissions.FBS);
    } else {
      commissions.FBS = { percent: feePercent, value: feeAmount };
    }
    calculator.commissions = commissions;

    if (calculator.ymTariffs?.FEE) {
      const { percent_before_early_shipment: _b, early_shipment_discount_pp: _d, ...feeRest } =
        calculator.ymTariffs.FEE;
      calculator.ymTariffs = {
        ...calculator.ymTariffs,
        FEE: {
          ...feeRest,
          percent: feePercent,
          amount: feeAmount,
          fromCategoryTariff: true,
        },
      };
    }
    calculator.fee_source = 'ym_category_tariff';
    return calculator;
  }

  /**
   * Подставляет % перевода платежа из настроек интеграции в калькулятор YM
   * (и live API, и кэш — иначе mass-recalc оставляет 3.3% от DAILY).
   */
  _applyYmPaymentTransferOverride(calculator, paymentTransferPercent) {
    if (!calculator || paymentTransferPercent == null) return calculator;
    const pct = Number(paymentTransferPercent);
    if (!Number.isFinite(pct) || pct < 0) return calculator;
    const calcPrice = Number(calculator.price) || 0;
    const amount =
      calcPrice > 0 ? Math.round(((calcPrice * pct) / 100) * 100) / 100 : 0;
    const agencyAmount = Number(calculator.ymTariffs?.AGENCY_COMMISSION?.amount) || 0;
    const ymTariffs = {
      ...(calculator.ymTariffs || {}),
      PAYMENT_TRANSFER: {
        ...(calculator.ymTariffs?.PAYMENT_TRANSFER || {}),
        name: 'Перевод платежа покупателя',
        amount,
        valueType: 'relative',
        value: pct,
        fromSettings: true,
      },
    };
    const acquiringAmountRub = agencyAmount + amount;
    const acquiring = calcPrice > 0 ? Math.round((acquiringAmountRub / calcPrice) * 10000) / 100 : pct;
    calculator.ymTariffs = ymTariffs;
    calculator.acquiring = acquiring;
    calculator.acquiring_amount_rub = acquiringAmountRub;
    return calculator;
  }


  /**
   * Скидка за раннюю отгрузку FBS: −N процентных пунктов от ставки размещения (FEE).
   * Идемпотентно: база всегда percent_before_early_shipment (иначе текущий percent).
   * При pp<=0 / null — восстанавливает исходную ставку, если база была сохранена.
   */
  _applyYmEarlyShipmentDiscount(calculator, discountPp) {
    if (!calculator) return calculator;
    const ppRaw = discountPp == null || discountPp === '' ? 0 : Number(discountPp);
    const pp = Number.isFinite(ppRaw) && ppRaw > 0 ? ppRaw : 0;

    const applyCommission = (c) => {
      if (!c || typeof c !== 'object') return c;
      const baseRaw = c.percent_before_early_shipment ?? c.percent;
      const before = Number(baseRaw);
      if (!Number.isFinite(before)) return c;
      if (pp <= 0) {
        const { percent_before_early_shipment: _b, early_shipment_discount_pp: _d, ...rest } = c;
        return { ...rest, percent: before };
      }
      const next = Math.max(0, Math.round((before - pp) * 100) / 100);
      return {
        ...c,
        percent: next,
        percent_before_early_shipment: before,
        early_shipment_discount_pp: pp,
      };
    };

    const commissions = calculator.commissions || {};
    calculator.commissions = {
      ...commissions,
      ...(commissions.FBS ? { FBS: applyCommission(commissions.FBS) } : {}),
      ...(commissions.FBO ? { FBO: applyCommission(commissions.FBO) } : {}),
    };

    if (calculator.ymTariffs?.FEE) {
      const fee = calculator.ymTariffs.FEE;
      calculator.ymTariffs = {
        ...calculator.ymTariffs,
        FEE: {
          ...applyCommission(fee),
          ...(pp > 0 ? { fromSettings: true } : {}),
        },
      };
    }

    if (pp > 0) calculator.early_shipment_discount_pp = pp;
    else delete calculator.early_shipment_discount_pp;
    return calculator;
  }

  async _fetchOzonV5PriceItems(filter, client_id, api_key) {
    const response = await fetch('https://api-seller.ozon.ru/v5/product/info/prices', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Client-Id': String(client_id),
        'Api-Key': String(api_key),
      },
      body: JSON.stringify({
        cursor: '',
        filter: { visibility: 'ALL', ...filter },
        limit: 100,
      }),
    });
    if (!response.ok) {
      const errorText = await response.text();
      const err = new Error(`Ozon API ${response.status}: ${errorText.substring(0, 200)}`);
      err.statusCode = response.status;
      throw err;
    }
    const data = await response.json();
    return data.items || (data.result && data.result.items) || [];
  }

  async _fetchOzonV3ProductByOfferId(offer_id, client_id, api_key) {
    const response = await fetch('https://api-seller.ozon.ru/v3/product/info/list', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Client-Id': String(client_id),
        'Api-Key': String(api_key),
      },
      body: JSON.stringify({
        offer_id: [String(offer_id).trim()],
        product_id: [],
        sku: [],
      }),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data.result?.items?.[0] || null;
  }

  /** v5 по offer_id; при пустом ответе — product_id из v3 или синтетическая запись для applyOzonV5ItemToCalculator */
  async _resolveOzonV5PriceItem(offer_id, client_id, api_key) {
    const oid = normalizeMarketplaceSku(offer_id);
    if (!oid) return null;

    let items = await this._fetchOzonV5PriceItems({ offer_id: [oid] }, client_id, api_key);
    if (items.length) return items[0];

    const v3Item = await this._fetchOzonV3ProductByOfferId(oid, client_id, api_key);
    if (!v3Item?.id) return null;

    items = await this._fetchOzonV5PriceItems({ product_id: [v3Item.id] }, client_id, api_key);
    if (items.length) return items[0];

    return {
      offer_id: v3Item.offer_id || oid,
      product_id: v3Item.id,
      price: { price: parseFloat(v3Item.price || v3Item.marketing_price || 0) },
      commissions: {},
    };
  }

  /**
   * Загрузить акции Ozon из API и товары по каждой акции, сохранить в кэш (cron раз в сутки в 01:00).
   * Кэш пишется отдельно по каждому аккаунту (profile).
   */
  async updateAndCacheOzonActions() {
    try {
      let profileIds = [];
      try {
        if (repositoryFactory.isUsingPostgreSQL()) {
          const rows = await repositoryFactory.getProfilesRepository().findAll();
          profileIds = (rows || [])
            .map((r) => Number(r.id))
            .filter((id) => Number.isFinite(id) && id > 0);
        }
      } catch (e) {
        logger.warn('[Prices Service] updateAndCacheOzonActions: profiles load failed:', e?.message || e);
      }
      if (!profileIds.length) profileIds = [null];

      for (const profileId of profileIds) {
        const scope = { profileId, organizationId: null };
        try {
          await this.updateAndCacheOzonActionsForScope(scope);
        } catch (err) {
          logger.warn(
            `[Prices Service] Ozon actions update failed for profile=${profileId ?? 'none'}:`,
            err?.message || err
          );
        }
      }

      try {
        await this.enforceOzonAutoPromotionsForAllEnabledConfigs();
      } catch (enforceErr) {
        logger.warn('[Prices Service] enforceOzonAutoPromotions after actions cache failed:', enforceErr?.message || enforceErr);
      }
    } catch (error) {
      logger.error('[Prices Service] Error updating Ozon actions cache:', error);
    }
  }

  async updateAndCacheOzonActionsForScope(scope = {}) {
    const { client_id, api_key } = await this._getOzonApiCredentials({ integrationScope: scope });
    if (!client_id || !api_key) {
      logger.info(
        `[Prices Service] Ozon actions skip profile=${scope.profileId ?? 'none'}: no credentials`
      );
      return;
    }
    const apiResult = await this._fetchOzonActionsFromApiWithCreds(client_id, api_key);
    if (!apiResult.ok) {
      logger.warn(
        `[Prices Service] Ozon actions update failed profile=${scope.profileId ?? 'none'}:`,
        apiResult.error
      );
      return;
    }
    const actions = apiResult.result || [];
    await this._writeScopedActionsCache('ozonActionsCache', scope, {
      result: actions,
      lastUpdate: new Date().toISOString(),
    });
    logger.info(
      `[Prices Service] Ozon actions cached profile=${scope.profileId ?? 'none'}: ${actions.length} items`
    );

    const productsByAction = {};
    for (const action of actions) {
      const actionId = action.id;
      if (actionId == null) continue;
      try {
        const productsResult = await this._fetchAllOzonActionProductsWithCreds(
          actionId,
          client_id,
          api_key
        );
        if (productsResult.ok && Array.isArray(productsResult.products)) {
          productsByAction[String(actionId)] = {
            products: productsResult.products,
            total: productsResult.total ?? productsResult.products.length,
            lastUpdate: new Date().toISOString(),
          };
          logger.info(
            `[Prices Service] Ozon action ${actionId} products cached profile=${scope.profileId ?? 'none'}: ${productsResult.products.length}`
          );
        }
      } catch (err) {
        logger.warn(
          `[Prices Service] Failed to fetch products for action ${actionId} profile=${scope.profileId ?? 'none'}:`,
          err.message
        );
      }
    }
    await this._writeScopedActionsCache('ozonActionProductsCache', scope, {
      lastUpdate: new Date().toISOString(),
      actions: productsByAction,
    });
  }

  _ozonApiHeaders(client_id, api_key) {
    return {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Client-Id': String(client_id),
      'Api-Key': String(api_key),
    };
  }

  /** Money / number из ответов Ozon Actions v2 → число. */
  _ozonMoneyAmount(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'object') {
      const a = v.amount ?? v.value;
      if (a != null) {
        const n = Number(a);
        return Number.isFinite(n) ? n : null;
      }
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  _normalizeOzonActionProduct(p) {
    if (!p || typeof p !== 'object') return p;
    const price = this._ozonMoneyAmount(p.price);
    const actionPrice = this._ozonMoneyAmount(p.action_price);
    const maxActionPrice = this._ozonMoneyAmount(p.max_action_price);
    const alertMax = this._ozonMoneyAmount(p.alert_max_action_price);
    const priceMinElastic = this._ozonMoneyAmount(p.price_min_elastic);
    const priceMaxElastic = this._ozonMoneyAmount(p.price_max_elastic);
    // Ozon 2026-11: цена до автодобавления в акцию (Money | number).
    const actionPriceBeforeAutoAdd = this._ozonMoneyAmount(p.action_price_before_auto_add);
    return {
      ...p,
      id: p.id != null && p.id !== '' ? Number(p.id) : p.id,
      price: price != null ? price : p.price,
      action_price: actionPrice != null ? actionPrice : p.action_price,
      max_action_price: maxActionPrice != null ? maxActionPrice : p.max_action_price,
      alert_max_action_price: alertMax != null ? alertMax : p.alert_max_action_price,
      price_min_elastic: priceMinElastic != null ? priceMinElastic : p.price_min_elastic,
      price_max_elastic: priceMaxElastic != null ? priceMaxElastic : p.price_max_elastic,
      action_price_before_auto_add:
        actionPriceBeforeAutoAdd != null ? actionPriceBeforeAutoAdd : p.action_price_before_auto_add,
    };
  }

  /** Разбор ответа /v2/actions/products|candidates (с result или без). */
  _parseOzonActionsProductsResponse(data) {
    const result =
      data?.result && typeof data.result === 'object' && !Array.isArray(data.result)
        ? data.result
        : data || {};
    const raw = Array.isArray(result.products)
      ? result.products
      : Array.isArray(data?.products)
        ? data.products
        : [];
    const products = raw.map((p) => this._normalizeOzonActionProduct(p));
    return {
      products,
      // Seller API: total → total_items (см. ozonListTotal)
      total: ozonListTotal(data, products.length),
      last_id: result.last_id || data?.last_id || '',
    };
  }

  /**
   * Список акций: GET /v1/actions (актуален; не входил в отключение v1 products/candidates/activate|deactivate).
   * Товары/кандидаты/исключение — только /v2/actions/* (с ~19.10.2026 старые v1 этих операций отключены).
   */
  async _fetchOzonActionsFromApiWithCreds(client_id, api_key) {
    if (!client_id || !api_key) {
      return { ok: false, error: 'Необходимы Client ID и API Key для Ozon' };
    }
    const response = await fetch('https://api-seller.ozon.ru/v1/actions', {
      method: 'GET',
      headers: this._ozonApiHeaders(client_id, api_key),
    });
    if (!response.ok) {
      const errorText = await response.text();
      return { ok: false, error: `Ошибка API Ozon: ${errorText.substring(0, 150)}` };
    }
    const data = await response.json();
    const result = data.result || [];
    return { ok: true, result: Array.isArray(result) ? result : [] };
  }

  async _fetchOzonActionProductsFromApiWithCreds(actionId, client_id, api_key, limit = 100, lastId = '') {
    if (!client_id || !api_key) {
      return { ok: false, error: 'Необходимы Client ID и API Key для Ozon' };
    }
    const response = await fetch('https://api-seller.ozon.ru/v2/actions/products', {
      method: 'POST',
      headers: this._ozonApiHeaders(client_id, api_key),
      body: JSON.stringify({
        action_id: Number(actionId),
        limit: Math.min(Number(limit) || 100, 100),
        last_id: lastId || '',
      }),
    });
    if (!response.ok) {
      const errorText = await response.text();
      return { ok: false, error: `Ошибка API Ozon: ${errorText.substring(0, 150)}` };
    }
    const data = await response.json();
    const parsed = this._parseOzonActionsProductsResponse(data);
    return {
      ok: true,
      products: parsed.products,
      total: parsed.total,
      last_id: parsed.last_id,
    };
  }

  async _fetchAllOzonActionProductsWithCreds(actionId, client_id, api_key) {
    const all = [];
    let lastId = '';
    const limit = 100;
    for (;;) {
      const page = await this._fetchOzonActionProductsFromApiWithCreds(actionId, client_id, api_key, limit, lastId);
      if (!page.ok) return page;
      if (page.products?.length) all.push(...page.products);
      if (!page.last_id || !page.products?.length) {
        return { ok: true, products: all, total: page.total ?? all.length };
      }
      lastId = page.last_id;
    }
  }

  async _fetchAllOzonCatalogProductIds(client_id, api_key) {
    const ids = [];
    let cursor = '';
    for (;;) {
      const response = await fetch('https://api-seller.ozon.ru/v5/product/info/prices', {
        method: 'POST',
        headers: this._ozonApiHeaders(client_id, api_key),
        body: JSON.stringify({
          cursor,
          filter: { visibility: 'ALL' },
          limit: 100,
        }),
      });
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Ozon v5/product/info/prices ${response.status}: ${errorText.substring(0, 200)}`);
      }
      const data = await response.json();
      const items = data.items || (data.result && data.result.items) || [];
      for (const item of items) {
        const pid = Number(item?.product_id);
        if (Number.isFinite(pid) && pid > 0) ids.push(pid);
      }
      const nextCursor = data.cursor || data.result?.cursor || '';
      if (!nextCursor || !items.length) break;
      cursor = nextCursor;
    }
    return [...new Set(ids)];
  }

  /**
   * Исключение из акции «Промокоды»: POST /v2/actions/products/deactivate.
   * Эластичный бустинг этот метод блокирует — выход через /v1/actions/products/update.
   * Считает только реально снятые id; rejected / is_updated=false — в errors.
   */
  async _deactivateOzonActionProducts(client_id, api_key, actionId, productIds) {
    const unique = [...new Set(productIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0))];
    if (!unique.length) return { ok: true, deactivated: 0, rejected: [] };

    let deactivated = 0;
    const rejected = [];
    const batchSize = 100;
    for (let i = 0; i < unique.length; i += batchSize) {
      const chunk = unique.slice(i, i + batchSize);
      const response = await fetch('https://api-seller.ozon.ru/v2/actions/products/deactivate', {
        method: 'POST',
        headers: this._ozonApiHeaders(client_id, api_key),
        body: JSON.stringify({
          action_id: Number(actionId),
          // v2: product_ids — массив строк
          product_ids: chunk.map(String),
        }),
      });
      if (!response.ok) {
        const errorText = await response.text();
        return {
          ok: false,
          error: `deactivate ${response.status}: ${errorText.substring(0, 200)}`,
          deactivated,
          rejected,
        };
      }
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      const result = data?.result && typeof data.result === 'object' ? data.result : data || {};
      const okIds = Array.isArray(result.product_ids)
        ? result.product_ids.map(Number).filter((n) => Number.isFinite(n) && n > 0)
        : null;
      const resultRows = Array.isArray(result.results) ? result.results : [];
      const rejectedRows = Array.isArray(result.rejected) ? result.rejected : [];

      if (okIds) {
        deactivated += okIds.length;
      } else if (resultRows.length) {
        for (const row of resultRows) {
          const pid = Number(row?.product_id);
          if (row?.is_updated === false) {
            rejected.push({
              product_id: pid,
              reason: Array.isArray(row.errors) ? row.errors.join('; ') : row.reason || 'not updated',
            });
          } else if (Number.isFinite(pid) && pid > 0) {
            deactivated += 1;
          }
        }
      } else {
        // Пустой/неизвестный body при HTTP 200 — считаем batch принятым (как раньше).
        deactivated += chunk.length;
      }
      for (const row of rejectedRows) {
        rejected.push({
          product_id: Number(row?.product_id) || null,
          reason: row?.reason || 'rejected',
        });
      }
    }
    return { ok: true, deactivated, rejected };
  }

  async _disableOzonAutoPromotionFlags(client_id, api_key, productIds) {
    const unique = [...new Set(productIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0))];
    if (!unique.length) return { ok: true, updated: 0 };

    let updated = 0;
    const batchSize = 1000;
    for (let i = 0; i < unique.length; i += batchSize) {
      const chunk = unique.slice(i, i + batchSize);
      const prices = chunk.map((product_id) => ({
        product_id,
        // auto_action_enabled устарел в import/prices (11.09.2026)
        auto_add_to_ozon_actions_list_enabled: 'DISABLED',
      }));
      const response = await fetch('https://api-seller.ozon.ru/v1/product/import/prices', {
        method: 'POST',
        headers: this._ozonApiHeaders(client_id, api_key),
        body: JSON.stringify({ prices }),
      });
      if (!response.ok) {
        const errorText = await response.text();
        return { ok: false, error: `import/prices ${response.status}: ${errorText.substring(0, 200)}`, updated };
      }
      updated += chunk.length;
    }
    return { ok: true, updated };
  }

  /**
   * Запрет авто-добавления в акции для одного кабинета Ozon.
   */
  async enforceOzonAutoPromotionsBlock({ client_id, api_key } = {}) {
    if (!client_id || !api_key) {
      return { ok: false, error: 'Не настроены Client ID / API Key Ozon', deactivated: 0, flagsDisabled: 0, errors: [] };
    }

    const errors = [];
    let deactivated = 0;
    let flagsDisabled = 0;

    const actionsResult = await this._fetchOzonActionsFromApiWithCreds(client_id, api_key);
    if (!actionsResult.ok) {
      return { ok: false, error: actionsResult.error, deactivated, flagsDisabled, errors };
    }

    for (const action of actionsResult.result || []) {
      const actionId = action?.id;
      if (actionId == null) continue;
      try {
        const productsResult = await this._fetchAllOzonActionProductsWithCreds(actionId, client_id, api_key);
        if (!productsResult.ok) {
          errors.push({ actionId, step: 'fetch_products', error: productsResult.error });
          continue;
        }
        const autoIds = (productsResult.products || [])
          .filter((p) => String(p?.add_mode || '').toUpperCase() === 'AUTO')
          .map((p) => Number(p?.id))
          .filter((n) => Number.isFinite(n) && n > 0);
        if (!autoIds.length) continue;

        const deact = await this._deactivateOzonActionProducts(client_id, api_key, actionId, autoIds);
        if (!deact.ok) {
          errors.push({ actionId, step: 'deactivate', error: deact.error });
        } else {
          deactivated += deact.deactivated ?? 0;
          if (deact.rejected?.length) {
            errors.push({
              actionId,
              step: 'deactivate_rejected',
              error: deact.rejected
                .slice(0, 5)
                .map((r) => `${r.product_id}: ${r.reason}`)
                .join('; '),
              rejectedCount: deact.rejected.length,
            });
          }
        }
      } catch (e) {
        errors.push({ actionId, step: 'action_loop', error: e?.message || String(e) });
      }
    }

    try {
      const productIds = await this._fetchAllOzonCatalogProductIds(client_id, api_key);
      const disableResult = await this._disableOzonAutoPromotionFlags(client_id, api_key, productIds);
      if (!disableResult.ok) {
        errors.push({ step: 'disable_flags', error: disableResult.error });
      } else {
        flagsDisabled = disableResult.updated ?? 0;
      }
    } catch (e) {
      errors.push({ step: 'disable_flags', error: e?.message || String(e) });
    }

    logger.info('[Prices Service] enforceOzonAutoPromotionsBlock done', {
      deactivated,
      flagsDisabled,
      errors: errors.length,
    });

    return {
      ok: errors.length === 0,
      deactivated,
      flagsDisabled,
      errors,
    };
  }

  async enforceOzonAutoPromotionsForAllEnabledConfigs() {
    const scopes = await integrationsService.listOzonConfigsWithBlockAutoPromotions();
    if (!scopes.length) {
      return { ok: true, processed: 0, results: [] };
    }

    const results = [];
    for (const scope of scopes) {
      try {
        const result = await this.enforceOzonAutoPromotionsBlock(scope);
        results.push({ ...scope, ...result, client_id: undefined, api_key: undefined });
      } catch (e) {
        results.push({
          organizationId: scope.organizationId ?? null,
          ok: false,
          error: e?.message || String(e),
        });
      }
    }

    return { ok: results.every((r) => r.ok !== false), processed: results.length, results };
  }

  async enforceOzonAutoPromotionsForScope(options = {}) {
    const scope = this._integrationScopeFromOptions(options);
    const cfg = await integrationsService.getMarketplaceConfig('ozon', scope);
    if (!isOzonBlockAutoPromotionsEnabled(cfg)) {
      return { ok: false, error: 'Запрет авто-акций не включён в настройках Ozon' };
    }
    const { client_id, api_key } = await this._getOzonApiCredentials(options);
    if (!client_id || !api_key) {
      return { ok: false, error: 'Ozon не настроен для выбранной организации' };
    }
    return this.enforceOzonAutoPromotionsBlock({ client_id, api_key });
  }

  /**
   * Товары, доступные к добавлению в акцию (candidates) — запрос к API по требованию
   * @param {number|string} actionId
   * @param {{ integrationScope?: { profileId?: *, organizationId?: * } }} [options]
   */
  async getOzonActionCandidates(actionId, options = {}) {
    try {
      const scope = this._integrationScopeFromOptions(options);
      const { client_id, api_key } = await this._getOzonApiCredentials(options);
      if (!client_id || !api_key) {
        return { ok: true, products: [], total: 0, error: 'Настройте интеграцию Ozon для этого аккаунта' };
      }
      const all = [];
      let cursor = '';
      let mode = 'last_id';
      const limit = 100;
      for (let pageNo = 0; pageNo < 200; pageNo += 1) {
        let page = await this._fetchOzonActionCandidatesFromApi(actionId, limit, cursor, {
          client_id,
          api_key,
        }, mode);
        // Часть акций (складские распродажи) не принимает last_id и отвечает code 5.
        if (!page.ok && page.notFound && mode === 'last_id' && !cursor) {
          mode = 'offset';
          cursor = 0;
          page = await this._fetchOzonActionCandidatesFromApi(actionId, limit, 0, {
            client_id,
            api_key,
          }, 'offset');
        }
        if (!page.ok) {
          logger.warn('[Prices Service] getOzonActionCandidates API error:', page.error);
          return {
            ok: true,
            products: [],
            total: 0,
            error: page.error,
            notApplicable: page.notFound === true,
          };
        }
        if (page.products && page.products.length > 0) all.push(...page.products);
        if (mode === 'offset') {
          if (!page.products?.length || page.products.length < limit) break;
          cursor = Number(cursor) + page.products.length;
          continue;
        }
        if (!page.last_id || page.products.length === 0) break;
        cursor = page.last_id;
      }
      if (all.length === 0) {
        return { ok: true, products: [], total: 0 };
      }
      const ourOzonProductIds = await this._getOurOzonProductIdsFromDb(scope);
      const { set: ourOfferIdsSet, list: ourOfferList } = await this._getOurOzonOfferIds(scope);
      if (ourOzonProductIds.size === 0 && ourOfferIdsSet.size === 0) {
        return { ok: true, products: [], total: 0 };
      }
      const ozonIds = [...ourOzonProductIds];
      const ourByOzonId = ourOzonProductIds.size > 0 ? await this._getOurProductsByOzonProductIds(ozonIds, scope) : {};
      const productIds = all.map(p => p.id).filter(id => id != null);
      const idToOffer = await this._fetchOzonProductIdToOfferId(productIds, { client_id, api_key });
      const ourProductsByOffer = ourOfferIdsSet.size > 0 ? await this._getOurProductsByOzonOfferIds(ourOfferList, scope) : {};
      const filtered = [];
      for (const p of all) {
        const matchByProductId = ourOzonProductIds.has(Number(p.id));
        const offerFromApi = (p.offer_id != null && String(p.offer_id).trim() !== '') ? String(p.offer_id).trim() : null;
        const offerId = offerFromApi || idToOffer[String(p.id)];
        const offerIdNorm = offerId ? String(offerId).trim().toLowerCase() : '';
        const matchByOfferId = offerIdNorm && ourOfferIdsSet.has(offerIdNorm);
        if (!matchByProductId && !matchByOfferId) continue;
        const ourById = ourByOzonId[Number(p.id)];
        const ourByOffer = ourProductsByOffer[offerId] || (offerIdNorm ? ourProductsByOffer[offerIdNorm] : null) || {};
        const our = ourById || ourByOffer;
        filtered.push({
          ...p,
          offer_id: our?.offer_id ?? offerId ?? null,
          our_product_id: our?.id ?? null,
          our_product_name: our?.name ?? null,
          our_sku: our?.sku ?? null
        });
      }
      logger.info(`[Prices Service] getOzonActionCandidates profile=${scope.profileId ?? 'none'}: ourProductIds=${ourOzonProductIds.size}, ourOfferIds=${ourOfferList.length}, candidates=${all.length}, filtered(our)=${filtered.length}`);
      const enriched = await this._enrichActionProductsWithMinPrice(filtered, 'ozon');
      const { attachPromoEconomics } = await import('./marketplacePromotions.service.js');
      const withProfit = await attachPromoEconomics(enriched, 'ozon', options);
      const products = withProfit
        .map((row, index) => ({ row, index, blocked: row?.join_block_reason ? 1 : 0 }))
        .sort((a, b) => a.blocked - b.blocked || a.index - b.index)
        .map((item) => item.row);
      return { ok: true, products, total: products.length };
    } catch (error) {
      logger.warn('[Prices Service] getOzonActionCandidates error:', error.message);
      return { ok: true, products: [], total: 0, error: error.message };
    }
  }

  async _fetchOzonActionCandidatesFromApi(actionId, limit = 100, cursor = '', creds = {}, mode = 'last_id') {
    let client_id = creds.client_id;
    let api_key = creds.api_key;
    if (!client_id || !api_key) {
      const c = await this._getOzonApiCredentials({ integrationScope: creds.scope || {} });
      client_id = c.client_id;
      api_key = c.api_key;
    }
    if (!client_id || !api_key) {
      return { ok: false, error: 'Необходимы Client ID и API Key для Ozon' };
    }
    const lim = Math.min(Number(limit) || 100, 100);
    const body = mode === 'offset'
      ? { action_id: Number(actionId), limit: lim, offset: Number(cursor) || 0 }
      : { action_id: Number(actionId), limit: lim, last_id: cursor || '' };
    const response = await fetch('https://api-seller.ozon.ru/v2/actions/candidates', {
      method: 'POST',
      headers: this._ozonApiHeaders(client_id, api_key),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const errorText = await response.text();
      const notFound = ozonErrorNotFound(errorText);
      return {
        ok: false,
        notFound,
        error: ozonCandidatesErrorMessage(errorText),
      };
    }
    const data = await response.json();
    const parsed = this._parseOzonActionsProductsResponse(data);
    return {
      ok: true,
      products: parsed.products,
      total: parsed.total,
      last_id: parsed.last_id,
    };
  }

  /**
   * Получить множество offer_id (артикулов Ozon) текущего аккаунта.
   * @param {{ profileId?: *, organizationId?: * }} [scope]
   */
  async _getOurOzonOfferIds(scope = {}) {
    try {
      const params = [];
      let sql = `
        SELECT ps.sku
        FROM product_skus ps
        JOIN products p ON p.id = ps.product_id
        WHERE ps.marketplace = 'ozon' AND ps.sku IS NOT NULL AND TRIM(ps.sku) <> ''
      `;
      if (scope.profileId != null && String(scope.profileId).trim() !== '') {
        params.push(Number(scope.profileId));
        sql += ` AND p.profile_id = $${params.length}`;
      }
      if (scope.organizationId != null && String(scope.organizationId).trim() !== '') {
        params.push(Number(scope.organizationId));
        sql += ` AND p.organization_id = $${params.length}`;
      }
      const result = await query(sql, params);
      const list = [];
      const set = new Set();
      (result.rows || []).forEach(row => {
        const s = String(row.sku).trim();
        if (s) {
          list.push(s);
          set.add(s.toLowerCase());
        }
      });
      return { set, list };
    } catch (e) {
      logger.warn('[Prices Service] _getOurOzonOfferIds error:', e.message);
      return { set: new Set(), list: [] };
    }
  }

  /**
   * Получить маппинг Ozon product_id -> offer_id через API (батчами по 100)
   */
  async _fetchOzonProductIdToOfferId(productIds, creds = {}) {
    if (!productIds || productIds.length === 0) return {};
    let client_id = creds.client_id;
    let api_key = creds.api_key;
    if (!client_id || !api_key) {
      const c = await this._getOzonApiCredentials({ integrationScope: creds.scope || {} });
      client_id = c.client_id;
      api_key = c.api_key;
    }
    if (!client_id || !api_key) return {};
    const map = {};
    const batchSize = 100;
    for (let i = 0; i < productIds.length; i += batchSize) {
      const batch = productIds.slice(i, i + batchSize);
      try {
        const response = await fetch('https://api-seller.ozon.ru/v3/product/info/list', {
          method: 'POST',
          headers: {
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Client-Id': String(client_id),
            'Api-Key': String(api_key)
          },
          body: JSON.stringify({ product_id: batch })
        });
        if (!response.ok) continue;
        const data = await response.json();
        const items = data.result?.items || data.items || [];
        items.forEach(item => {
          if (item.id != null && item.offer_id != null) {
            const offerId = String(item.offer_id).trim();
            map[String(item.id)] = offerId;
          }
        });
      } catch (e) {
        logger.warn('[Prices Service] _fetchOzonProductIdToOfferId batch error:', e.message);
      }
    }
    return map;
  }

  /**
   * По артикулу продавца (offer_id) получить Ozon product_id через API (для сохранения при связке товара)
   * @param {string} offerId
   * @returns {Promise<number|null>}
   */
  async getOzonProductIdByOfferId(offerId) {
    if (!offerId || String(offerId).trim() === '') return null;
    const integrations = await integrationsService.getAll();
    const ozon = integrations.find(i => i.code === 'ozon');
    const client_id = ozon?.config?.client_id;
    const api_key = ozon?.config?.api_key;
    if (!client_id || !api_key) return null;
    try {
      const response = await fetch('https://api-seller.ozon.ru/v3/product/info/list', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Client-Id': String(client_id),
          'Api-Key': String(api_key)
        },
        body: JSON.stringify({ offer_id: [String(offerId).trim()] })
      });
      if (!response.ok) return null;
      const data = await response.json();
      const items = data.result?.items || data.items || [];
      const first = items[0];
      return first?.id != null ? Number(first.id) : null;
    } catch (e) {
      logger.warn('[Prices Service] getOzonProductIdByOfferId error:', e.message);
      return null;
    }
  }

  /**
   * Получить множество Ozon product_id текущего аккаунта (по полю marketplace_product_id)
   * @param {{ profileId?: *, organizationId?: * }} [scope]
   */
  async _getOurOzonProductIdsFromDb(scope = {}) {
    try {
      const params = [];
      let sql = `
        SELECT ps.marketplace_product_id
        FROM product_skus ps
        JOIN products p ON p.id = ps.product_id
        WHERE ps.marketplace = 'ozon' AND ps.marketplace_product_id IS NOT NULL
      `;
      if (scope.profileId != null && String(scope.profileId).trim() !== '') {
        params.push(Number(scope.profileId));
        sql += ` AND p.profile_id = $${params.length}`;
      }
      if (scope.organizationId != null && String(scope.organizationId).trim() !== '') {
        params.push(Number(scope.organizationId));
        sql += ` AND p.organization_id = $${params.length}`;
      }
      const result = await query(sql, params);
      const set = new Set();
      (result.rows || []).forEach(row => set.add(Number(row.marketplace_product_id)));
      return set;
    } catch (e) {
      logger.warn('[Prices Service] _getOurOzonProductIdsFromDb error:', e.message);
      return new Set();
    }
  }

  /**
   * @param {number[]} ozonProductIds
   * @param {{ profileId?: *, organizationId?: * }} [scope]
   */
  async _getOurProductsByOzonProductIds(ozonProductIds, scope = {}) {
    if (!ozonProductIds || ozonProductIds.length === 0) return {};
    try {
      const params = [ozonProductIds.map(Number).filter(n => !isNaN(n))];
      let sql = `
         SELECT p.id, p.name, p.sku, ps.marketplace_product_id AS ozon_product_id, ps.sku AS ozon_offer_id
         FROM products p
         JOIN product_skus ps ON ps.product_id = p.id AND ps.marketplace = 'ozon'
         WHERE ps.marketplace_product_id = ANY($1)
      `;
      if (scope.profileId != null && String(scope.profileId).trim() !== '') {
        params.push(Number(scope.profileId));
        sql += ` AND p.profile_id = $${params.length}`;
      }
      if (scope.organizationId != null && String(scope.organizationId).trim() !== '') {
        params.push(Number(scope.organizationId));
        sql += ` AND p.organization_id = $${params.length}`;
      }
      const result = await query(sql, params);
      const byOzonId = {};
      (result.rows || []).forEach(row => {
        byOzonId[Number(row.ozon_product_id)] = { id: row.id, name: row.name, sku: row.sku, offer_id: row.ozon_offer_id };
      });
      return byOzonId;
    } catch (e) {
      logger.warn('[Prices Service] _getOurProductsByOzonProductIds error:', e.message);
      return {};
    }
  }

  /**
   * Получить минимальные цены по маркетплейсу для списка product_id (наши id)
   * @param {number[]} productIds
   * @param {string} marketplace 'ozon' | 'wb' | 'ym'
   * @returns {Promise<Record<number, number>>} productId -> min_price
   */
  async _getMinPricesByMarketplace(productIds, marketplace) {
    if (!productIds || productIds.length === 0) return {};
    const ids = [...new Set(productIds.map(id => Number(id)).filter(n => !isNaN(n) && n > 0))];
    if (ids.length === 0) return {};
    try {
      const result = await query(
        'SELECT product_id, min_price FROM product_marketplace_prices WHERE product_id = ANY($1) AND marketplace = $2',
        [ids, String(marketplace)]
      );
      const map = {};
      (result.rows || []).forEach(row => {
        const idNum = Number(row.product_id);
        const idStr = String(row.product_id);
        const price = row.min_price != null ? parseFloat(row.min_price) : null;
        if (price != null && !isNaN(price)) {
          map[idNum] = price;
          map[idStr] = price;
        }
      });
      return map;
    } catch (e) {
      logger.warn('[Prices Service] _getMinPricesByMarketplace error:', e.message);
      return {};
    }
  }

  /**
   * Добавить к списку товаров акции поле min_price_ozon (наша сохранённая мин. цена для Ozon)
   */
  async _enrichActionProductsWithMinPrice(filtered, marketplace = 'ozon') {
    const ourIds = filtered.map(p => p.our_product_id).filter(id => id != null && id !== '');
    if (ourIds.length === 0) return filtered;
    const minPrices = await this._getMinPricesByMarketplace(ourIds, marketplace);
    const hasAnyPrice = ourIds.some(id => (minPrices[Number(id)] ?? minPrices[String(id)]) != null);
    if (!hasAnyPrice && ourIds.length > 0) {
      logger.info(`[Prices Service] _enrichActionProductsWithMinPrice: requested ${ourIds.length} product ids, no min prices in product_marketplace_prices for marketplace=${marketplace}`);
    }
    return filtered.map(p => {
      const pid = p.our_product_id;
      const price = pid != null ? (minPrices[Number(pid)] ?? minPrices[String(pid)] ?? null) : null;
      return { ...p, min_price_ozon: price };
    });
  }

  /**
   * Получить наши товары по offer_id (product_id, name, sku) для списка offer_ids
   * @param {string[]} offerIds
   * @param {{ profileId?: *, organizationId?: * }} [scope]
   */
  async _getOurProductsByOzonOfferIds(offerIds, scope = {}) {
    if (!offerIds || offerIds.length === 0) return {};
    try {
      const params = [offerIds];
      let sql = `
         SELECT p.id, p.name, p.sku, ps.sku AS ozon_offer_id
         FROM products p
         JOIN product_skus ps ON ps.product_id = p.id AND ps.marketplace = 'ozon'
         WHERE ps.sku = ANY($1)
      `;
      if (scope.profileId != null && String(scope.profileId).trim() !== '') {
        params.push(Number(scope.profileId));
        sql += ` AND p.profile_id = $${params.length}`;
      }
      if (scope.organizationId != null && String(scope.organizationId).trim() !== '') {
        params.push(Number(scope.organizationId));
        sql += ` AND p.organization_id = $${params.length}`;
      }
      const result = await query(sql, params);
      const byOffer = {};
      (result.rows || []).forEach(row => {
        const key = String(row.ozon_offer_id).trim();
        const val = { id: row.id, name: row.name, sku: row.sku };
        byOffer[key] = val;
        byOffer[key.toLowerCase()] = val;
      });
      return byOffer;
    } catch (e) {
      logger.warn('[Prices Service] _getOurProductsByOzonOfferIds error:', e.message);
      return {};
    }
  }

  /**
   * Получить товары акции Ozon из кэша — только товары текущего аккаунта
   * @param {number|string} actionId
   * @param {{ integrationScope?: { profileId?: *, organizationId?: * } }} [options]
   */
  async getOzonActionProducts(actionId, options = {}) {
    try {
      const scope = this._integrationScopeFromOptions(options);
      const { client_id, api_key } = await this._getOzonApiCredentials(options);
      const cacheEntry = await this._readScopedActionsCache('ozonActionProductsCache', scope);
      const actions = cacheEntry?.actions || {};
      const key = String(actionId);
      let rawProducts = (actions[key]?.products || []).map((p) => this._normalizeOzonActionProduct(p));
      // Если в кэше нет товаров по акции — подгружаем из API (кэш мог быть пуст или ещё не обновлён)
      if (rawProducts.length === 0) {
        if (!client_id || !api_key) {
          return { ok: true, products: [], total: 0 };
        }
        const fetched = await this._fetchAllOzonActionProductsWithCreds(actionId, client_id, api_key);
        if (fetched.ok && fetched.products && fetched.products.length > 0) {
          rawProducts = fetched.products;
          try {
            const updatedActions = { ...(actions || {}), [key]: { products: rawProducts, total: fetched.total ?? rawProducts.length, lastUpdate: new Date().toISOString() } };
            await this._writeScopedActionsCache('ozonActionProductsCache', scope, {
              lastUpdate: new Date().toISOString(),
              actions: updatedActions,
            });
          } catch (e) {
            logger.warn('[Prices Service] Could not update action products cache:', e.message);
          }
        } else {
          return { ok: true, products: [], total: 0 };
        }
      }
      const ourOzonProductIds = await this._getOurOzonProductIdsFromDb(scope);
      const { set: ourOfferIdsSet, list: ourOfferList } = await this._getOurOzonOfferIds(scope);
      if (ourOzonProductIds.size === 0 && ourOfferIdsSet.size === 0) {
        logger.info(`[Prices Service] getOzonActionProducts profile=${scope.profileId ?? 'none'}: no Ozon product_skus, returning empty`);
        return { ok: true, products: [], total: 0 };
      }
      const ozonIds = [...ourOzonProductIds];
      const ourByOzonId = ourOzonProductIds.size > 0 ? await this._getOurProductsByOzonProductIds(ozonIds, scope) : {};
      const productIds = rawProducts.map(p => p.id).filter(id => id != null);
      const idToOffer = await this._fetchOzonProductIdToOfferId(productIds, { client_id, api_key });
      const ourProductsByOffer = ourOfferIdsSet.size > 0 ? await this._getOurProductsByOzonOfferIds(ourOfferList, scope) : {};
      const filtered = [];
      for (const p of rawProducts) {
        const matchByProductId = ourOzonProductIds.has(Number(p.id));
        const offerFromApi = (p.offer_id != null && String(p.offer_id).trim() !== '') ? String(p.offer_id).trim() : null;
        const offerId = offerFromApi || idToOffer[String(p.id)];
        const offerIdNorm = offerId ? String(offerId).trim().toLowerCase() : '';
        const matchByOfferId = offerIdNorm && ourOfferIdsSet.has(offerIdNorm);
        if (!matchByProductId && !matchByOfferId) continue;
        const ourById = ourByOzonId[Number(p.id)];
        const ourByOffer = ourProductsByOffer[offerId] || (offerIdNorm ? ourProductsByOffer[offerIdNorm] : null) || {};
        const our = ourById || ourByOffer;
        filtered.push({
          ...p,
          offer_id: our?.offer_id ?? offerId ?? null,
          our_product_id: our?.id ?? null,
          our_product_name: our?.name ?? null,
          our_sku: our?.sku ?? null
        });
      }
      logger.info(`[Prices Service] getOzonActionProducts profile=${scope.profileId ?? 'none'}: ourProductIds=${ourOzonProductIds.size}, ourOfferIds=${ourOfferList.length}, raw=${rawProducts.length}, filtered=${filtered.length}`);
      const enriched = await this._enrichActionProductsWithMinPrice(filtered, 'ozon');
      const { attachPromoEconomics } = await import('./marketplacePromotions.service.js');
      const withProfit = await attachPromoEconomics(enriched, 'ozon', options);
      return { ok: true, products: withProfit, total: withProfit.length, ozonTotal: rawProducts.length };
    } catch (error) {
      logger.warn('[Prices Service] getOzonActionProducts error:', error.message);
      return { ok: true, products: [], total: 0 };
    }
  }

  /**
   * Получить список акций Ozon (из кэша аккаунта; при первом обращении — запрос к API)
   * @param {{ integrationScope?: { profileId?: *, organizationId?: * } }} [options]
   */
  /**
   * Сводка GET /v1/actions отстаёт от списка участников.
   * Если товары акции уже скачаны, «в акции» берём по фактическому списку.
   */
  async _withActualOzonParticipatingCounts(actions, scope) {
    const list = Array.isArray(actions) ? actions : [];
    if (!list.length) return list;
    const entry = await this._readScopedActionsCache('ozonActionProductsCache', scope);
    const byAction = entry?.actions && typeof entry.actions === 'object' ? entry.actions : null;
    if (!byAction) return list;
    return list.map((action) => {
      const cached = byAction[String(action?.id)];
      const products = Array.isArray(cached?.products) ? cached.products : null;
      if (!products) return action;
      return { ...action, participating_products_count: products.length };
    });
  }

  async getOzonActions(options = {}) {
    try {
      const scope = this._integrationScopeFromOptions(options);
      const cached = await this._readScopedActionsCache('ozonActionsCache', scope);
      if (cached && Array.isArray(cached.result)) {
        const result = await this._withActualOzonParticipatingCounts(cached.result, scope);
        return { ok: true, result };
      }
      const { client_id, api_key } = await this._getOzonApiCredentials(options);
      if (!client_id || !api_key) {
        return {
          ok: false,
          error: 'Настройте интеграцию Ozon: укажите Client ID и API Key в разделе «Интеграции»'
        };
      }
      const apiResult = await this._fetchOzonActionsFromApiWithCreds(client_id, api_key);
      if (apiResult.ok && Array.isArray(apiResult.result)) {
        await this._writeScopedActionsCache('ozonActionsCache', scope, {
          result: apiResult.result,
          lastUpdate: new Date().toISOString(),
        }).catch(() => {});
        apiResult.result = await this._withActualOzonParticipatingCounts(apiResult.result, scope);
      }
      return apiResult;
    } catch (error) {
      console.error('[Prices Service] Error getting Ozon actions:', error);
      return { ok: false, error: error.message || 'Ошибка при получении акций Ozon' };
    }
  }

  /**
   * Список акций Wildberries (календарь акций) + детали по каждой
   * @param {{ integrationScope?: { profileId?: *, organizationId?: * } }} [options]
   */
  async getWBActions(options = {}) {
    try {
      const scope = this._integrationScopeFromOptions(options);
      const cached = await this._readScopedActionsCache('wbPromotionsCache', scope);
      if (cached && Array.isArray(cached.promotions) && cached.promotions.length > 0) {
        return { ok: true, data: cached.promotions, lastUpdate: cached.lastUpdate };
      }
      const { api_key } = await this._getWbApiCredentials(options);
      if (!api_key) {
        return { ok: false, error: 'Настройте интеграцию Wildberries: укажите API Key в разделе «Интеграции»' };
      }
      const listResult = await this._fetchWBPromotionsFromApi(api_key);
      if (!listResult.ok || !Array.isArray(listResult.promotions)) {
        return { ok: false, error: listResult.error || 'Не удалось загрузить список акций WB' };
      }
      const promotions = listResult.promotions;
      if (promotions.length === 0) {
        await this._writeScopedActionsCache('wbPromotionsCache', scope, {
          promotions: [],
          lastUpdate: new Date().toISOString(),
        }).catch(() => {});
        return { ok: true, data: [], lastUpdate: new Date().toISOString() };
      }
      const detailsResult = await this._fetchWBPromotionsDetailsFromApi(api_key, promotions.map(p => p.id));
      const detailsById = {};
      if (detailsResult.ok && Array.isArray(detailsResult.promotions)) {
        detailsResult.promotions.forEach(p => { detailsById[p.id] = p; });
      }
      const merged = promotions.map(p => ({ ...p, ...(detailsById[p.id] || {}) }));
      const cacheData = { promotions: merged, lastUpdate: new Date().toISOString() };
      await this._writeScopedActionsCache('wbPromotionsCache', scope, cacheData).catch(() => {});
      return { ok: true, data: merged, lastUpdate: cacheData.lastUpdate };
    } catch (error) {
      logger.warn('[Prices Service] getWBActions error:', error.message);
      return { ok: false, error: error.message || 'Ошибка при получении акций Wildberries' };
    }
  }

  async _fetchWBPromotionsFromApi(apiKey) {
    try {
      // WB API требует обязательные параметры: startDateTime, endDateTime (YYYY-MM-DDTHH:MM:SSZ), allPromo (boolean)
      const now = new Date();
      const start = new Date(now.getFullYear(), 0, 1);
      const end = new Date(now.getFullYear() + 1, 11, 31, 23, 59, 59);
      const startDateTime = start.toISOString().replace(/\.\d{3}Z$/, 'Z');
      const endDateTime = end.toISOString().replace(/\.\d{3}Z$/, 'Z');
      const params = new URLSearchParams({
        startDateTime,
        endDateTime,
        allPromo: 'true',
        limit: '1000',
        offset: '0'
      });
      const url = `https://dp-calendar-api.wildberries.ru/api/v1/calendar/promotions?${params.toString()}`;
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'Authorization': String(apiKey)
        }
      });
      if (!response.ok) {
        const text = await response.text();
        return { ok: false, error: `WB API: ${response.status} ${text.substring(0, 200)}` };
      }
      const data = await response.json();
      const promotions = data?.data?.promotions ?? [];
      return { ok: true, promotions: Array.isArray(promotions) ? promotions : [] };
    } catch (e) {
      logger.warn('[Prices Service] _fetchWBPromotionsFromApi error:', e.message);
      return { ok: false, error: e.message };
    }
  }

  async _fetchWBPromotionsDetailsFromApi(apiKey, promotionIds) {
    if (!promotionIds || promotionIds.length === 0) return { ok: true, promotions: [] };
    const ids = [...new Set(promotionIds.map(Number).filter(n => !isNaN(n)))];
    const all = [];
    const batchSize = 100;
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);
      const query = batch.map(id => `promotionIDs=${encodeURIComponent(id)}`).join('&');
      try {
        const response = await fetch(`https://dp-calendar-api.wildberries.ru/api/v1/calendar/promotions/details?${query}`, {
          method: 'GET',
          headers: {
            'Accept': 'application/json',
            'Authorization': String(apiKey)
          }
        });
        if (!response.ok) {
          logger.warn('[Prices Service] WB promotions details batch error:', response.status);
          continue;
        }
        const data = await response.json();
        const list = data?.data?.promotions ?? [];
        if (Array.isArray(list)) all.push(...list);
      } catch (e) {
        logger.warn('[Prices Service] _fetchWBPromotionsDetailsFromApi batch error:', e.message);
      }
    }
    return { ok: true, promotions: all };
  }

  /**
   * Детальная информация по одной акции WB
   * @param {number|string} promotionId
   * @param {{ integrationScope?: { profileId?: *, organizationId?: * } }} [options]
   */
  async getWBPromotionDetails(promotionId, options = {}) {
    try {
      const { api_key } = await this._getWbApiCredentials(options);
      if (!api_key) {
        return { ok: false, error: 'Настройте интеграцию Wildberries: укажите API Key' };
      }
      const id = Number(promotionId);
      if (isNaN(id) || id < 1) {
        return { ok: false, error: 'Некорректный ID акции' };
      }
      const result = await this._fetchWBPromotionsDetailsFromApi(api_key, [id]);
      if (!result.ok) {
        return { ok: false, error: result.error || 'Ошибка запроса к API WB' };
      }
      const promotion = Array.isArray(result.promotions) && result.promotions.length > 0 ? result.promotions[0] : null;
      return { ok: true, promotion: promotion || null };
    } catch (e) {
      logger.warn('[Prices Service] getWBPromotionDetails error:', e.message);
      return { ok: false, error: e.message };
    }
  }

  /**
   * Список товаров по акции WB: участвующие (inAction=true) или доступные (inAction=false)
   * @param {number|string} promotionId
   * @param {boolean} inAction
   * @param {number} limit
   * @param {number} offset
   * @param {{ integrationScope?: { profileId?: *, organizationId?: * } }} [options]
   */
  async getWBPromotionNomenclatures(promotionId, inAction = false, limit = 1000, offset = 0, options = {}) {
    try {
      const { api_key } = await this._getWbApiCredentials(options);
      if (!api_key) {
        return { ok: false, error: 'Настройте интеграцию Wildberries: укажите API Key' };
      }
      const id = Number(promotionId);
      if (isNaN(id) || id < 1) {
        return { ok: false, error: 'Некорректный ID акции' };
      }
      const result = await this._fetchWBPromotionNomenclaturesFromApi(api_key, id, Boolean(inAction), Math.min(1000, Math.max(1, Number(limit) || 1000)), Math.max(0, Number(offset) || 0));
      if (result?.ok && Array.isArray(result.nomenclatures) && result.nomenclatures.length) {
        const { attachWbNomenclatures } = await import('./marketplacePromotions.service.js');
        result.nomenclatures = await attachWbNomenclatures(result.nomenclatures, options);
      }
      return result;
    } catch (e) {
      logger.warn('[Prices Service] getWBPromotionNomenclatures error:', e.message);
      return { ok: false, error: e.message, nomenclatures: [] };
    }
  }

  async _fetchWBPromotionNomenclaturesFromApi(apiKey, promotionID, inAction, limit = 1000, offset = 0) {
    try {
      // WB ждёт promotionID (integer), inAction (boolean). 422 = "Not applicable for auto promotions" или неверные параметры.
      const params = new URLSearchParams();
      params.set('promotionID', String(Number(promotionID)));
      params.set('inAction', inAction ? 'true' : 'false');
      if (limit != null && limit > 0) params.set('limit', String(Math.min(1000, Math.max(1, Number(limit)))));
      if (offset != null && offset >= 0) params.set('offset', String(Math.max(0, Number(offset))));
      const url = `https://dp-calendar-api.wildberries.ru/api/v1/calendar/promotions/nomenclatures?${params.toString()}`;
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'Authorization': String(apiKey)
        }
      });
      if (response.status === 422) {
        // 422 = "Error processing request parameters" — для авто-акций метод номенклатур недоступен (Not applicable for auto promotions)
        logger.info('[Prices Service] WB nomenclatures 422 — возможно авто-акция или неверные параметры');
        return { ok: true, nomenclatures: [], total: 0, notApplicable: true };
      }
      if (!response.ok) {
        const text = await response.text();
        return { ok: false, error: `WB API: ${response.status} ${text.substring(0, 200)}`, nomenclatures: [] };
      }
      const data = await response.json();
      const list = data?.data?.nomenclatures ?? [];
      return { ok: true, nomenclatures: Array.isArray(list) ? list : [], total: (Array.isArray(list) ? list.length : 0) };
    } catch (e) {
      logger.warn('[Prices Service] _fetchWBPromotionNomenclaturesFromApi error:', e.message);
      return { ok: false, error: e.message, nomenclatures: [] };
    }
  }

  async _fetchOzonActionsFromApi(options = {}) {
    const { client_id, api_key } = await this._getOzonApiCredentials(options);
    return this._fetchOzonActionsFromApiWithCreds(client_id, api_key);
  }

  /**
   * Один запрос товаров акции: POST /v2/actions/products
   */
  async _fetchOzonActionProductsFromApi(actionId, limit = 100, lastId = '', options = {}) {
    const { client_id, api_key } = await this._getOzonApiCredentials(options);
    return this._fetchOzonActionProductsFromApiWithCreds(actionId, client_id, api_key, limit, lastId);
  }

  /**
   * Загрузить все страницы товаров по акции (по last_id)
   */
  async _fetchAllOzonActionProducts(actionId, options = {}) {
    const { client_id, api_key } = await this._getOzonApiCredentials(options);
    if (!client_id || !api_key) {
      return { ok: false, error: 'Необходимы Client ID и API Key для Ozon' };
    }
    return this._fetchAllOzonActionProductsWithCreds(actionId, client_id, api_key);
  }

  _mpDbMarketplace(code) {
    if (code === 'wildberries') return 'wb';
    return code;
  }

  async _getProductIdByMarketplaceSku(marketplace, sku) {
    const normalized = normalizeMarketplaceSku(sku);
    if (!normalized) return null;
    const mp = this._mpDbMarketplace(marketplace);
    const r = await query(
      `SELECT product_id FROM product_skus
       WHERE marketplace = $1
         AND TRIM(TRAILING ';' FROM TRIM(sku)) = $2
       LIMIT 1`,
      [mp, normalized]
    );
    return r.rows[0]?.product_id ?? null;
  }

  async _getMpCalculatorCacheRow(productId, marketplace) {
    try {
      const r = await query(
        `SELECT calculator, updated_at, source FROM product_mp_calculator_cache WHERE product_id = $1 AND marketplace = $2`,
        [productId, marketplace]
      );
      return r.rows[0] || null;
    } catch (e) {
      if (String(e.message || '').includes('does not exist')) return null;
      throw e;
    }
  }

  async _getBrandOzonPromotionPercent(brandId) {
    if (brandId == null || brandId === '') return null;
    try {
      const r = await query(
        `SELECT ozon_brand_promotion_percent, ozon_brand_promotion_enabled
         FROM brands WHERE id = $1`,
        [brandId]
      );
      const row = r.rows[0];
      if (!row || row.ozon_brand_promotion_enabled !== true) return null;
      return row.ozon_brand_promotion_percent ?? null;
    } catch (e) {
      if (
        String(e.message || '').includes('ozon_brand_promotion_percent') ||
        String(e.message || '').includes('ozon_brand_promotion_enabled')
      ) {
        return null;
      }
      throw e;
    }
  }

  async _resolveBrandIdForProduct(productId, brandId = null) {
    if (brandId != null && brandId !== '') return brandId;
    if (productId == null) return null;
    const r = await query(
      `SELECT p.brand_id,
              (SELECT b2.id FROM brands b2
               WHERE LOWER(TRIM(b2.name)) = LOWER(TRIM(COALESCE(p.mp_ozon_brand, '')))
               ORDER BY b2.id DESC
               LIMIT 1) AS brand_id_from_mp_name
       FROM products p
       WHERE p.id = $1`,
      [productId]
    );
    const row = r.rows[0];
    return row?.brand_id ?? row?.brand_id_from_mp_name ?? null;
  }

  async _enrichOzonCalculatorBrandPromotion(calculator, { productId = null, brandId = null } = {}) {
    if (!calculator || typeof calculator !== 'object') return calculator;

    const bid = await this._resolveBrandIdForProduct(productId, brandId);
    if (bid == null) return calculator;

    const brandPercent = await this._getBrandOzonPromotionPercent(bid);
    return applyOzonBrandPromotionFallback(calculator, brandPercent);
  }

  /**
   * Ключи для поиска ДРР: Performance API отдаёт finance/ads sku (часто mp_extra.ozon_sku),
   * не всегда совпадает с marketplace_product_id / артикулом продавца.
   */
  async _getOzonAdsLookupKeys(productId) {
    if (productId == null || productId === '') return [];
    try {
      const r = await query(
        `SELECT marketplace_product_id, mp_extra
         FROM product_skus
         WHERE product_id = $1
           AND marketplace = 'ozon'
         LIMIT 1`,
        [productId]
      );
      const row = r.rows?.[0];
      if (!row) return [];
      const keys = [];
      const push = (v) => {
        const s = v != null ? String(v).trim() : '';
        if (s && !keys.includes(s)) keys.push(s);
      };
      push(row.marketplace_product_id);
      const extra =
        row.mp_extra && typeof row.mp_extra === 'object'
          ? row.mp_extra
          : typeof row.mp_extra === 'string'
            ? (() => {
                try {
                  return JSON.parse(row.mp_extra);
                } catch {
                  return null;
                }
              })()
            : null;
      if (extra) {
        push(extra.ozon_sku);
        push(extra.ozonSku);
        push(extra.sku);
        push(extra.finance_sku);
        push(extra.financeSku);
      }
      return keys;
    } catch {
      return [];
    }
  }

  async _enrichOzonCalculatorAdsPromotion(
    calculator,
    { offerId = null, productId = null, integrationScope = null } = {}
  ) {
    if (!calculator || typeof calculator !== 'object') return calculator;
    const candidates = [];
    const push = (v) => {
      const s = v != null ? String(v).trim() : '';
      if (s && !candidates.includes(s)) candidates.push(s);
    };
    push(offerId);
    push(calculator.offer_id);
    push(calculator.sku);
    push(calculator.ozon_sku);
    push(calculator.marketplace_product_id);
    // Числовой product_id в калькуляторе Ozon часто = SKU маркетплейса
    if (calculator.product_id != null && /^\d{5,}$/.test(String(calculator.product_id).trim())) {
      push(calculator.product_id);
    }
    if (productId != null) {
      for (const k of await this._getOzonAdsLookupKeys(productId)) push(k);
    }
    if (!candidates.length) return calculator;

    let drr = null;
    let source = 'ads';
    let foundStats = false;
    try {
      for (const key of candidates) {
        const stats = await ozonPerformanceAdsService.getAdsStatsForOffer(key, integrationScope || {});
        if (!stats) continue;
        foundStats = true;
        // Товар не в активной кампании — рекламу в мин. цене не учитываем
        if (stats.inActiveCampaign === false) {
          drr = 0;
          source = 'not_in_campaign';
          break;
        }
        if (stats.inActiveCampaign === true && stats.drrPercent != null) {
          drr = stats.drrPercent;
          source = 'ads';
          break;
        }
        // Членство неизвестно (null) — используем исторический ДРР
        if (stats.drrPercent != null) {
          drr = stats.drrPercent;
          source = 'ads';
          break;
        }
      }
    } catch (e) {
      logger.warn('[Prices Service] Ozon ads DRR lookup failed:', e?.message || e);
    }

    if (drr == null && !foundStats) {
      try {
        const cfg = await integrationsService.getMarketplaceConfig('ozon', integrationScope || {});
        const fallback =
          cfg?.ozon_ads_percent ??
          cfg?.ozonAdsPercent ??
          cfg?.ads_promotion_percent ??
          cfg?.adsPromotionPercent ??
          null;
        if (fallback != null && fallback !== '' && !Number.isNaN(Number(fallback))) {
          drr = Number(fallback);
          source = 'config';
        }
      } catch {
        /* ignore */
      }
    }

    // Нашли, что товар вне кампаний — явно 0%, без fallback из настроек
    if (source === 'not_in_campaign') {
      return applyOzonAdsPromotion(calculator, 0, 'not_in_campaign');
    }

    if (drr == null || Number.isNaN(Number(drr))) return calculator;
    return applyOzonAdsPromotion(calculator, drr, source);
  }

  /**
   * ДРР из единого ads_sku_stats для WB / YM (и доп. lookup для любого МП).
   */
  async _enrichMarketplaceCalculatorAdsPromotion(
    marketplace,
    calculator,
    { skuKey = null, productId = null, integrationScope = null, configFallbackKeys = [] } = {}
  ) {
    if (!calculator || typeof calculator !== 'object') return calculator;
    const mp =
      marketplace === 'wb' || marketplace === 'wildberries'
        ? 'wildberries'
        : marketplace === 'ym' || marketplace === 'yandex'
          ? 'yandex'
          : marketplace === 'ozon'
            ? 'ozon'
            : null;
    if (!mp) return calculator;

    const candidates = [];
    const push = (v) => {
      const s = v != null ? String(v).trim() : '';
      if (s && !candidates.includes(s)) candidates.push(s);
    };
    push(skuKey);
    push(calculator.offer_id);
    push(calculator.sku);
    push(calculator.nm_id);
    push(calculator.nmId);
    push(calculator.marketplace_product_id);
    if (productId != null && mp === 'wildberries') {
      try {
        const r = await query(
          `SELECT marketplace_product_id, mp_extra
           FROM product_skus
           WHERE product_id = $1 AND marketplace IN ('wb','wildberries')
           LIMIT 5`,
          [productId]
        );
        for (const row of r.rows || []) {
          push(row.marketplace_product_id);
          push(row.mp_extra?.nm_id);
          push(row.mp_extra?.nmId);
        }
      } catch {
        /* ignore */
      }
    }
    if (productId != null && mp === 'yandex') {
      try {
        const r = await query(
          `SELECT marketplace_product_id, mp_extra
           FROM product_skus
           WHERE product_id = $1 AND marketplace IN ('ym','yandex')
           LIMIT 5`,
          [productId]
        );
        for (const row of r.rows || []) {
          push(row.marketplace_product_id);
          push(row.mp_extra?.offer_id);
          push(row.mp_extra?.shop_sku);
        }
      } catch {
        /* ignore */
      }
    }
    if (!candidates.length) return calculator;

    let drr = null;
    let source = 'ads';
    let foundStats = false;
    try {
      for (const key of candidates) {
        const stats = await adsService.getStatsForSku(mp, key, integrationScope || {});
        if (!stats) continue;
        foundStats = true;
        if (stats.inActiveCampaign === false) {
          drr = 0;
          source = 'not_in_campaign';
          break;
        }
        if (stats.drrPercent != null) {
          drr = stats.drrPercent;
          source = 'ads';
          break;
        }
      }
    } catch (e) {
      logger.warn('[Prices Service] ads DRR lookup failed:', e?.message || e);
    }

    if (drr == null && !foundStats && configFallbackKeys.length) {
      try {
        const cfgType = mp === 'wildberries' ? 'wildberries' : mp === 'yandex' ? 'yandex' : 'ozon';
        const cfg = await integrationsService.getMarketplaceConfig(cfgType, integrationScope || {});
        for (const k of configFallbackKeys) {
          const fallback = cfg?.[k];
          if (fallback != null && fallback !== '' && !Number.isNaN(Number(fallback))) {
            drr = Number(fallback);
            source = 'config';
            break;
          }
        }
      } catch {
        /* ignore */
      }
    }

    if (source === 'not_in_campaign') {
      return applyOzonAdsPromotion(calculator, 0, 'not_in_campaign');
    }
    if (drr == null || Number.isNaN(Number(drr))) return calculator;
    return applyOzonAdsPromotion(calculator, drr, source);
  }

  async _resolveWbBoxTariffRow(integrationScope = {}, calculator = null) {
    try {
      const boxData = await integrationsService.ensureWildberriesTariffs(integrationScope || {});
      const list = extractWbWarehouseList(boxData);
      if (!list.length) return calculator?.boxTariffs || null;

      let mappedId = null;
      const scopeProfileId = integrationScope?.profileId ?? integrationScope?.profile_id ?? null;
      if (scopeProfileId) {
        const mainWh = await query(
          `SELECT w.id, w.wb_warehouse_name, wm.marketplace_warehouse_id
           FROM warehouses w
           INNER JOIN warehouse_mappings wm
             ON wm.warehouse_id = w.id AND LOWER(TRIM(wm.marketplace)) = 'wb'
           WHERE w.main_warehouse_id IS NULL AND w.type = 'warehouse' AND w.profile_id = $1
           ORDER BY w.id ASC LIMIT 1`,
          [scopeProfileId]
        );
        mappedId =
          mainWh.rows[0]?.marketplace_warehouse_id ||
          mainWh.rows[0]?.wb_warehouse_name ||
          null;
      }

      if (mappedId) {
        const found = findWbTariffWarehouse(list, mappedId);
        if (found) return found;
      }

      return (
        pickWbDefaultBoxWarehouse(list) ||
        list[0] ||
        calculator?.boxTariffs ||
        null
      );
    } catch (e) {
      logger.warn('[Prices Service] WB box tariff row resolve failed:', e?.message || e);
      return calculator?.boxTariffs || null;
    }
  }

  async _enrichWbCalculatorReturnAmount(calculator, volumeLiters = 0, integrationScope = null) {
    if (!calculator || typeof calculator !== 'object') return calculator;

    const boxRow = await this._resolveWbBoxTariffRow(integrationScope, calculator);

    // С 16.11.2026 индекс локализации WB = 1 для всех поставок FBW.
    const localizationIndex = 1;

    const vol = Number(volumeLiters) || Number(calculator.volume_weight) || 0;
    const fboLog = computeWbLogisticsCost(boxRow, vol, 'fbo', localizationIndex);
    const fbsLog = computeWbLogisticsCost(boxRow, vol, 'fbs', localizationIndex);

    // Fallback для return_amount — сырые тарифы без коэф. склада
    const fallbackBase =
      fbsLog.rawBase > 0
        ? { rawBase: fbsLog.rawBase, rawLiter: fbsLog.rawLiter }
        : fboLog.rawBase > 0
          ? { rawBase: fboLog.rawBase, rawLiter: fboLog.rawLiter }
          : Number(calculator.logistics_raw_base_fbs) > 0
            ? {
                rawBase: Number(calculator.logistics_raw_base_fbs),
                rawLiter: Number(calculator.logistics_raw_liter_fbs) || 0,
              }
            : Number(calculator.logistics_raw_base_fbo) > 0
              ? {
                  rawBase: Number(calculator.logistics_raw_base_fbo),
                  rawLiter: Number(calculator.logistics_raw_liter_fbo) || 0,
                }
              : Number(calculator.logistics_raw_base) > 0
                ? {
                    rawBase: Number(calculator.logistics_raw_base),
                    rawLiter: Number(calculator.logistics_raw_liter) || 0,
                  }
                : null;

    let returnRow = calculator.returnTariffs || null;
    try {
      const returnData = await integrationsService.ensureWildberriesReturnTariffs(integrationScope || {});
      const returnList = extractWbWarehouseList(returnData);
      const label = wbTariffWarehouseLabel(boxRow);
      const matched = label ? findWbTariffWarehouse(returnList, label) : null;
      returnRow = matched || returnList[0] || returnRow;
    } catch {
      /* оставляем box-тариф как запасной вариант */
    }
    const returnSource = returnRow || boxRow;
    const returnFbo = computeWbReturnAmount(returnSource, vol, fallbackBase, 'fbo');
    const returnFbs = computeWbReturnAmount(returnSource, vol, fallbackBase, 'fbs');
    const returnAmount = returnFbo > 0 ? returnFbo : returnFbs;

    const next = {
      ...calculator,
      boxTariffs: boxRow || calculator.boxTariffs,
      returnTariffs: returnRow || calculator.returnTariffs,
      logistics_localization_index: localizationIndex,
      logistics_cost: fboLog.cost,
      logistics_base: fboLog.base,
      logistics_liter: fboLog.liter,
      logistics_coef: fboLog.coef,
      logistics_raw_base: fboLog.rawBase,
      logistics_raw_liter: fboLog.rawLiter,
      logistics_cost_fbo: fboLog.cost,
      logistics_base_fbo: fboLog.base,
      logistics_liter_fbo: fboLog.liter,
      logistics_coef_fbo: fboLog.coef,
      logistics_raw_base_fbo: fboLog.rawBase,
      logistics_raw_liter_fbo: fboLog.rawLiter,
      logistics_cost_fbs: fbsLog.cost,
      logistics_base_fbs: fbsLog.base,
      logistics_liter_fbs: fbsLog.liter,
      logistics_coef_fbs: fbsLog.coef,
      logistics_raw_base_fbs: fbsLog.rawBase,
      logistics_raw_liter_fbs: fbsLog.rawLiter,
      commissions: { ...(calculator.commissions || {}) },
    };

    if (returnAmount > 0) {
      if (next.commissions.FBO) {
        next.commissions.FBO = { ...next.commissions.FBO, return_amount: returnFbo > 0 ? returnFbo : returnAmount };
      }
      if (next.commissions.FBS) {
        next.commissions.FBS = { ...next.commissions.FBS, return_amount: returnFbs > 0 ? returnFbs : returnAmount };
      }
    }

    return next;
  }

  /**
   * Ставка комиссии Ozon «свыше 300 ₽» из соседнего SKU той же ERP-категории
   * или из marketplace_category_commission_cache (если образец был с ценой >300).
   * @returns {{ FBS?: number, FBO?: number }|null}
   */
  async _lookupOzonPercentAbove300ByProductId(productId) {
    if (productId == null) return null;
    try {
      const prodRes = await query(
        `SELECT user_category_id FROM products WHERE id = $1`,
        [productId]
      );
      const userCategoryId = prodRes.rows[0]?.user_category_id;

      if (userCategoryId != null) {
        const siblingRes = await query(
          `
          SELECT c.calculator
          FROM products p
          JOIN product_mp_calculator_cache c
            ON c.product_id = p.id AND c.marketplace = 'ozon' AND c.calculator IS NOT NULL
          WHERE p.user_category_id = $1
            AND p.id <> $2
            AND COALESCE(
              NULLIF(c.calculator->>'commission_price_basis', '')::double precision,
              NULLIF(c.calculator->>'price', '')::double precision
            ) > $3
            AND (
              (c.calculator->'commissions'->'FBS'->>'percent') IS NOT NULL
              OR (c.calculator->'commissions'->'FBO'->>'percent') IS NOT NULL
              OR (c.calculator->'commissions'->'FBS'->>'percent_above_300') IS NOT NULL
              OR (c.calculator->'commissions'->'FBO'->>'percent_above_300') IS NOT NULL
            )
          ORDER BY c.updated_at DESC NULLS LAST, p.id DESC
          LIMIT 1
          `,
          [userCategoryId, productId, OZON_COMMISSION_TIER_300]
        );
        const calc = siblingRes.rows[0]?.calculator;
        const fromSibling = this._extractOzonAbove300FromCalculator(calc);
        if (fromSibling) return fromSibling;
      }

      return await this._lookupOzonPercentAbove300FromCategoryCache(productId, userCategoryId);
    } catch (e) {
      logger.warn('[Prices Service] lookup Ozon percent_above_300 failed', {
        productId,
        error: e?.message || e,
      });
      return null;
    }
  }

  _extractOzonAbove300FromCalculator(calc) {
    if (!calc || typeof calc !== 'object') return null;
    const tierRates =
      calc.tier_rates && typeof calc.tier_rates === 'object' ? calc.tier_rates : null;
    const pick = (pack) => {
      if (!pack || typeof pack !== 'object') return null;
      const above = Number(pack.percent_above_300);
      if (Number.isFinite(above) && above > 0) return above;
      const pct = Number(pack.percent);
      if (!Number.isFinite(pct) || pct <= 0) return null;
      const basis = Number(calc.commission_price_basis ?? calc.price);
      if (Number.isFinite(basis) && ozonCommissionPriceTier(basis) === 'gt300') {
        return pct;
      }
      // Старый кэш без price basis: высокий % (не 17/23) — почти наверняка категория.
      if (!isOzonLowTierCommissionPercent(pct, tierRates)) return pct;
      return null;
    };
    const FBS = pick(calc.commissions?.FBS);
    const FBO = pick(calc.commissions?.FBO);
    if (FBS == null && FBO == null) return null;
    return { ...(FBS != null ? { FBS } : {}), ...(FBO != null ? { FBO } : {}) };
  }

  /**
   * Fallback: schemes из marketplace_category_commission_cache с percent_above_300
   * (проставляется при refresh, если образец имел цену >300).
   */
  async _lookupOzonPercentAbove300FromCategoryCache(productId, userCategoryId = null) {
    try {
      let ozonCatId = null;
      if (userCategoryId != null) {
        const uc = await query(
          `SELECT marketplace_mappings->>'ozon' AS ozon_id FROM user_categories WHERE id = $1`,
          [userCategoryId]
        );
        ozonCatId = uc.rows[0]?.ozon_id ? String(uc.rows[0].ozon_id).trim() : null;
      }
      if (!ozonCatId && productId != null) {
        const cm = await query(
          `
          SELECT c.marketplace_category_id
          FROM category_mappings cm
          JOIN categories c ON c.id = cm.category_id AND c.marketplace = 'ozon'
          WHERE cm.product_id = $1 AND cm.marketplace = 'ozon'
          LIMIT 1
          `,
          [productId]
        );
        ozonCatId = cm.rows[0]?.marketplace_category_id
          ? String(cm.rows[0].marketplace_category_id).trim()
          : null;
      }
      if (!ozonCatId) return null;

      const variants = [
        ozonCatId,
        ozonCatId.replace(/^ozon_/, ''),
        ozonCatId.startsWith('ozon_') ? ozonCatId : `ozon_${ozonCatId}`,
      ];
      const cacheRes = await query(
        `
        SELECT schemes FROM marketplace_category_commission_cache
        WHERE marketplace = 'ozon' AND category_id = ANY($1::text[])
        ORDER BY updated_at DESC NULLS LAST
        LIMIT 1
        `,
        [variants]
      );
      const schemes = cacheRes.rows[0]?.schemes;
      if (!Array.isArray(schemes) || !schemes.length) return null;

      const out = {};
      for (const s of schemes) {
        const key = String(s?.key || '').toUpperCase();
        if (key !== 'FBS' && key !== 'FBO') continue;
        const above = Number(s.percent_above_300 ?? s.percentAbove300);
        if (Number.isFinite(above) && above > 0) {
          out[key] = above;
          continue;
        }
        const basis = Number(s.price_basis ?? s.priceBasis);
        const pct = Number(s.percent);
        if (
          Number.isFinite(basis) &&
          ozonCommissionPriceTier(basis) === 'gt300' &&
          Number.isFinite(pct) &&
          pct > 0
        ) {
          out[key] = pct;
        }
      }
      return out.FBS != null || out.FBO != null ? out : null;
    } catch (e) {
      logger.warn('[Prices Service] category-cache above300 lookup failed', {
        productId,
        error: e?.message || e,
      });
      return null;
    }
  }

  /**
   * Проставить percent_above_300 дешёвым SKU из соседей категории с price>300.
   * Вызывается после batch-синка калькуляторов Ozon.
   */
  async _propagateOzonPercentAbove300InCache() {
    let updated = 0;
    try {
      const res = await query(
        `
        SELECT p.id AS product_id, p.user_category_id, c.calculator
        FROM product_mp_calculator_cache c
        JOIN products p ON p.id = c.product_id
        WHERE c.marketplace = 'ozon'
          AND c.calculator IS NOT NULL
          AND p.user_category_id IS NOT NULL
        `
      );
      /** @type {Map<any, { FBS?: number, FBO?: number }>} */
      const byCategory = new Map();
      for (const row of res.rows) {
        const extracted = this._extractOzonAbove300FromCalculator(row.calculator);
        if (!extracted) continue;
        const cur = byCategory.get(row.user_category_id) || {};
        for (const key of ['FBS', 'FBO']) {
          if (extracted[key] != null && cur[key] == null) cur[key] = extracted[key];
        }
        if (cur.FBS != null || cur.FBO != null) byCategory.set(row.user_category_id, cur);
      }

      let learnedRates = null;
      try {
        learnedRates = await loadLearnedOzonLowTierRates();
      } catch {
        learnedRates = null;
      }

      for (const row of res.rows) {
        const rates = byCategory.get(row.user_category_id);
        if (!rates && !learnedRates) continue;
        let calc = row.calculator;
        if (!calc || typeof calc !== 'object') continue;
        const beforeFbs = calc.commissions?.FBS?.percent_above_300;
        const beforeFbo = calc.commissions?.FBO?.percent_above_300;
        calc = applyOzonPercentAbove300FromOwnPrice({ ...calc });
        if (rates) calc = mergeOzonPercentAbove300(calc, rates);
        if (learnedRates) {
          calc = attachOzonTierRatesToCalculator(calc, {
            le100: learnedRates.le100,
            le300: learnedRates.le300,
            source: 'learned_api',
          });
        }
        const afterFbs = calc.commissions?.FBS?.percent_above_300;
        const afterFbo = calc.commissions?.FBO?.percent_above_300;
        const tierBefore = JSON.stringify(row.calculator?.tier_rates || null);
        const tierAfter = JSON.stringify(calc.tier_rates || null);
        if (beforeFbs === afterFbs && beforeFbo === afterFbo && tierBefore === tierAfter) continue;
        await this._upsertMpCalculatorCache(row.product_id, 'ozon', calc, 'tier_propagate');
        updated++;
      }
    } catch (e) {
      logger.warn('[Prices Service] propagate Ozon percent_above_300 failed', {
        error: e?.message || e,
      });
    }
    return { updated };
  }

  async _enrichOzonCalculatorForMinPrice(
    calculator,
    { productId = null, brandId = null, offerId = null, integrationScope = null } = {}
  ) {
    let calc = calculator;
    if (calc && typeof calc === 'object') {
      calc = applyOzonPercentAbove300FromOwnPrice({ ...calc });
      const above = await this._lookupOzonPercentAbove300ByProductId(productId);
      if (above) calc = mergeOzonPercentAbove300(calc, above);
      try {
        const learned = await loadLearnedOzonLowTierRates();
        calc = attachOzonTierRatesToCalculator(calc, {
          le100: learned.le100,
          le300: learned.le300,
          source: 'learned_api',
        });
      } catch (e) {
        logger.warn('[Prices Service] attach learned Ozon tier rates failed', {
          error: e?.message || e,
        });
      }
      try {
        const learnedLog = await loadOzonFbsLogisticsLearned();
        calc = enrichOzonCalculatorWithLearnedLogistics(calc, learnedLog, { productId });
      } catch (e) {
        logger.warn('[Prices Service] attach learned Ozon FBS logistics failed', {
          error: e?.message || e,
        });
      }
    }
    calc = await this._enrichOzonCalculatorBrandPromotion(calc, { productId, brandId });
    calc = await this._enrichOzonCalculatorAdsPromotion(calc, {
      offerId,
      productId,
      integrationScope,
    });
    return calc;
  }

  /** Переобучить ставки ≤300 из всего product_mp_calculator_cache (Ozon). */
  async _learnOzonLowTierRatesFromCache() {
    try {
      const res = await query(
        `
        SELECT calculator
        FROM product_mp_calculator_cache
        WHERE marketplace = 'ozon' AND calculator IS NOT NULL
        `
      );
      return await learnAndPersistOzonLowTierRatesFromCalculators(
        res.rows.map((r) => r.calculator).filter(Boolean)
      );
    } catch (e) {
      logger.warn('[Prices Service] learn Ozon low-tier rates failed', {
        error: e?.message || e,
      });
      return { updated: false, error: e?.message || String(e) };
    }
  }

  async _upsertMpCalculatorCache(productId, marketplace, calculator, source = 'api') {
    const sanitized = this._sanitizeCalculatorForStorage(calculator, marketplace) || calculator;
    if (!hasUsableCommissionPercent(sanitized, marketplace)) {
      try {
        const existing = await this._getMpCalculatorCacheRow(productId, marketplace);
        if (shouldSkipEmptyCalculatorOverwrite(existing?.calculator, sanitized, marketplace)) {
          logger.warn('[Prices Service] skip empty calculator overwrite', {
            productId,
            marketplace,
            source,
          });
          await notifyCommissionIssue({
            type: 'commission_empty_overwrite_blocked',
            severity: 'warn',
            marketplace,
            source: 'product_mp_calculator_cache',
            dedupeKey: `${marketplace}:${productId}`,
            title: 'Пустой калькулятор не записан',
            message: `Товар ${productId} (${marketplace}): API/sync вернул калькулятор без комиссии — прежний кэш с комиссией сохранён. Источник: ${source}.`,
            meta: { productId, marketplace, source },
          });
          return { skipped: true, reason: 'empty_overwrite_blocked' };
        }
      } catch (e) {
        logger.warn('[Prices Service] empty-overwrite check failed', { error: e?.message });
      }
      // Нет существующего хорошего кэша — не пишем заведомо бесполезный 0%/пустой калькулятор
      logger.warn('[Prices Service] refuse to cache calculator without usable commission', {
        productId,
        marketplace,
        source,
      });
      await notifyCommissionIssue({
        type: 'commission_cache_missing',
        severity: 'error',
        marketplace,
        source: 'product_mp_calculator_cache',
        dedupeKey: `missing:${marketplace}`,
        title: 'Нет комиссии в калькуляторе МП',
        message: `Товар ${productId} (${marketplace}): калькулятор без usable комиссии не сохранён (источник ${source}). Мин. цена не будет занижена нулевым %.`,
        meta: { productId, marketplace, source },
      });
      return { skipped: true, reason: 'no_usable_commission' };
    }
    try {
      await query(
        `INSERT INTO product_mp_calculator_cache (product_id, marketplace, calculator, source, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, CURRENT_TIMESTAMP)
         ON CONFLICT (product_id, marketplace) DO UPDATE SET calculator = EXCLUDED.calculator, source = EXCLUDED.source, updated_at = CURRENT_TIMESTAMP`,
        [productId, marketplace, JSON.stringify(sanitized), source]
      );
      return { skipped: false };
    } catch (e) {
      // В некоторых инсталляциях таблица кэша может отсутствовать (миграции не применены).
      // Live-расчёты должны работать и без кэша — просто пропускаем запись.
      if (String(e.message || '').includes('product_mp_calculator_cache') && String(e.message || '').includes('does not exist')) {
        return { skipped: true, reason: 'table_missing' };
      }
      throw e;
    }
  }

  async _tryUpsertMpCalculatorCacheFromOffer(marketplace, offer_id, calculator, source) {
    if (!calculator) return;
    const pid = await this._getProductIdByMarketplaceSku(marketplace, offer_id);
    if (pid) await this._upsertMpCalculatorCache(pid, marketplace, calculator, source);
  }

  /**
   * Синхронизация кэша калькулятора с API (батчи Ozon до 100 offer_id на запрос; WB/YM — по товарам).
   * @param {{ marketplaces?: string[], limit?: number, delayMs?: number }} [opts]
   */
  async syncCalculatorCacheFromApi(opts = {}) {
    const marketplaces = Array.isArray(opts.marketplaces) && opts.marketplaces.length
      ? opts.marketplaces
      : ['ozon', 'wb', 'ym'];
    const delayMs = opts.delayMs != null ? Number(opts.delayMs) : 150;
    const limit = opts.limit != null ? Number(opts.limit) : null;
    const out = {};

    if (marketplaces.includes('ozon')) {
      out.ozon = await this._syncOzonCalculatorCacheBatch({ limit, delayMs });
    }
    if (marketplaces.includes('wb')) {
      out.wb = await this._syncWBCalculatorCacheSequential({ limit, delayMs });
    }
    if (marketplaces.includes('ym')) {
      out.ym = await this._syncYMCalculatorCacheSequential({ limit, delayMs });
    }
    return out;
  }

  /**
   * Все пары Client-Id / Api-Key Ozon по профилям (уникальные по client_id).
   * Иначе sync обновляет только один кабинет (~часть каталога), остальные залипают со старыми %.
   */
  async _listOzonApiCredentialScopes() {
    /** @type {Array<{ profileId: number|null, client_id: string, api_key: string }>} */
    const out = [];
    const seen = new Set();

    const pushCreds = (profileId, cfg) => {
      const client_id = cfg?.client_id ?? cfg?.clientId ?? null;
      const api_key = cfg?.api_key ?? cfg?.apiKey ?? null;
      if (!client_id || !api_key) return;
      const key = String(client_id).trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push({ profileId: profileId ?? null, client_id: key, api_key: String(api_key) });
    };

    let profileIds = [];
    try {
      if (repositoryFactory.isUsingPostgreSQL()) {
        const rows = await repositoryFactory.getProfilesRepository().findAll();
        profileIds = (rows || [])
          .map((r) => Number(r.id))
          .filter((id) => Number.isFinite(id) && id > 0);
      }
    } catch (e) {
      logger.warn('[Prices Service] list Ozon profiles failed:', e?.message || e);
    }
    if (!profileIds.length) profileIds = [null];

    for (const profileId of profileIds) {
      try {
        const cfg = await integrationsService.getMarketplaceConfig('ozon', { profileId });
        pushCreds(profileId, cfg);
      } catch (e) {
        logger.warn('[Prices Service] Ozon config load failed', {
          profileId,
          message: e?.message || String(e),
        });
      }
    }

    if (!out.length) {
      try {
        const integrations = await integrationsService.getAll();
        const ozonIntegration = integrations.find((i) => i.code === 'ozon');
        pushCreds(null, ozonIntegration?.config);
      } catch {
        /* ignore */
      }
    }
    return out;
  }

  async _syncOzonCalculatorCacheBatch({ limit, delayMs }) {
    const errors = [];
    let updated = 0;
    let requests = 0;
    const credsList = await this._listOzonApiCredentialScopes();
    if (!credsList.length) {
      return { ok: false, updated: 0, requests: 0, errors: ['Не настроены Client ID / API Key Ozon'] };
    }

    const chunk = 100;
    for (const creds of credsList) {
      const { client_id, api_key, profileId } = creds;
      let offset = 0;
      for (;;) {
        if (limit != null && updated >= limit) break;
        const need = limit != null ? Math.min(chunk, limit - updated) : chunk;
        if (need <= 0) break;

        const rowsRes = await query(
          `SELECT TRIM(ps.sku) AS offer_id
           FROM product_skus ps
           WHERE ps.marketplace = 'ozon' AND ps.sku IS NOT NULL AND TRIM(ps.sku) <> ''
           GROUP BY TRIM(ps.sku)
           ORDER BY MIN(ps.product_id)
           LIMIT $1 OFFSET $2`,
          [need, offset]
        );
        const offerIds = rowsRes.rows.map((r) => r.offer_id).filter(Boolean);
        if (!offerIds.length) break;
        offset += offerIds.length;

        try {
          const response = await fetch('https://api-seller.ozon.ru/v5/product/info/prices', {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'Client-Id': String(client_id),
              'Api-Key': String(api_key),
            },
            body: JSON.stringify({
              cursor: '',
              filter: { offer_id: offerIds, visibility: 'ALL' },
              limit: 100,
            }),
            timeout: 60000,
          });
          requests++;
          if (!response.ok) {
            const errText = await response.text();
            errors.push({
              profileId,
              batch: offerIds.slice(0, 3),
              error: errText.substring(0, 200),
            });
          } else {
            const data = await response.json();
            const items = data.items || (data.result && data.result.items) || [];
            for (const item of items) {
              const oid = item.offer_id != null ? String(item.offer_id).trim() : null;
              if (!oid) continue;
              await saveOzonCompetitorPricesForOffer(oid, item);
              const built = await applyOzonV5ItemToCalculator(item, oid, client_id, api_key);
              if (built.found && built.calculator) {
                const pidsRes = await query(
                  `SELECT product_id FROM product_skus WHERE marketplace = 'ozon' AND TRIM(sku) = $1`,
                  [oid]
                );
                for (const pr of pidsRes.rows) {
                  const calculator = await this._enrichOzonCalculatorForMinPrice(built.calculator, {
                    productId: pr.product_id,
                    offerId: oid,
                    integrationScope: { profileId },
                  });
                  await this._upsertMpCalculatorCache(pr.product_id, 'ozon', calculator, 'batch_v5');
                  updated++;
                  if (limit != null && updated >= limit) break;
                }
              }
            }
          }
        } catch (e) {
          errors.push({
            profileId,
            batch: offerIds.slice(0, 3),
            error: e.message || String(e),
          });
        }

        if (limit != null && updated >= limit) break;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      }
      if (limit != null && updated >= limit) break;
    }

    let propagated = 0;
    let learnedTiers = null;
    try {
      learnedTiers = await this._learnOzonLowTierRatesFromCache();
    } catch (e) {
      errors.push({ batch: 'tier_learn', error: e?.message || String(e) });
    }
    try {
      const prop = await this._propagateOzonPercentAbove300InCache();
      propagated = Number(prop?.updated) || 0;
    } catch (e) {
      errors.push({ batch: 'tier_propagate', error: e?.message || String(e) });
    }

    return {
      ok: errors.length === 0 || updated > 0,
      updated,
      requests,
      cabinets: credsList.length,
      errors,
      percentAbove300Propagated: propagated,
      learnedLowTier: learnedTiers?.rates
        ? {
            le100: learnedTiers.rates.le100,
            le300: learnedTiers.rates.le300,
            updated: Boolean(learnedTiers.updated),
          }
        : null,
    };
  }

  async _syncWBCalculatorCacheSequential({ limit, delayMs }) {
    const productsRepo = repositoryFactory.getProductsRepository();
    const categoryMappingsRepo = repositoryFactory.getCategoryMappingsRepository();
    let updated = 0;
    const errors = [];
    let offset = 0;
    const batchSize = 100;

    let wbWarehouseName = null;
    try {
      const warehouses = await readData('warehouses') || [];
      const main = Array.isArray(warehouses) ? warehouses.find(w => w.type === 'warehouse' && w.wbWarehouseName) : null;
      wbWarehouseName = main?.wbWarehouseName || null;
      if (!wbWarehouseName) {
        const whRow = await query(
          `SELECT wb_warehouse_name FROM warehouses WHERE main_warehouse_id IS NULL AND type = 'warehouse' LIMIT 1`
        );
        const fromDb = whRow.rows[0]?.wb_warehouse_name;
        if (fromDb && String(fromDb).trim()) wbWarehouseName = String(fromDb).trim();
      }
    } catch (e) {}

    while (limit == null || updated < limit) {
      const rowsRes = await query(
        `SELECT DISTINCT ps.product_id
         FROM product_skus ps
         WHERE ps.marketplace = 'wb' AND ps.sku IS NOT NULL AND TRIM(ps.sku) <> ''
         ORDER BY ps.product_id
         LIMIT $1 OFFSET $2`,
        [batchSize, offset]
      );
      if (!rowsRes.rows.length) break;
      offset += rowsRes.rows.length;

      for (const row of rowsRes.rows) {
        if (limit != null && updated >= limit) break;
        const productId = row.product_id;
        const product = await productsRepo.findById(productId);
        if (!product) continue;
        const skuRow = await query(
          `SELECT TRIM(sku) AS sku FROM product_skus WHERE product_id = $1 AND marketplace = 'wb' LIMIT 1`,
          [productId]
        );
        const skuWb =
          skuRow.rows[0]?.sku || resolveWbVendorOfferId(product) || resolveWbNmId(product) || product.sku;
        if (!skuWb) continue;
        const mappings = await categoryMappingsRepo.findAll({ productId });
        const wbMapping = mappings.find(m => m.marketplace === 'wb' || m.marketplace === 'wildberries');
        const wbCategoryId = wbMapping?.category_id ?? null;
        if (!wbCategoryId && !product.user_category_id) {
          errors.push({ productId, error: 'Нет категории WB' });
          continue;
        }
        try {
          const res = await this.getWBPrices(skuWb, wbCategoryId, wbWarehouseName, product.user_category_id || null, {
            source: 'live'
          });
          if (res.found) updated++;
          else errors.push({ productId, error: res.error || res.message || 'WB' });
        } catch (e) {
          errors.push({ productId, error: e.message || String(e) });
        }
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
      }
      if (limit != null && updated >= limit) break;
    }

    return { ok: errors.length === 0 || updated > 0, updated, errors: errors.slice(0, 500) };
  }

  async _syncYMCalculatorCacheSequential({ limit, delayMs }) {
    const productsRepo = repositoryFactory.getProductsRepository();
    const categoryMappingsRepo = repositoryFactory.getCategoryMappingsRepository();
    let updated = 0;
    const errors = [];
    let offset = 0;
    const batchSize = 100;

    while (limit == null || updated < limit) {
      const rowsRes = await query(
        `SELECT DISTINCT ps.product_id
         FROM product_skus ps
         WHERE ps.marketplace = 'ym' AND ps.sku IS NOT NULL AND TRIM(ps.sku) <> ''
         ORDER BY ps.product_id
         LIMIT $1 OFFSET $2`,
        [batchSize, offset]
      );
      if (!rowsRes.rows.length) break;
      offset += rowsRes.rows.length;

      for (const row of rowsRes.rows) {
        if (limit != null && updated >= limit) break;
        const productId = row.product_id;
        const product = await productsRepo.findById(productId);
        if (!product) continue;
        const skuRow = await query(
          `SELECT TRIM(sku) AS sku FROM product_skus WHERE product_id = $1 AND marketplace = 'ym' LIMIT 1`,
          [productId]
        );
        const skuYm = skuRow.rows[0]?.sku || product.sku_ym || product.sku;
        if (!skuYm) continue;
        const mappings = await categoryMappingsRepo.findAll({ productId });
        const ymMapping = mappings.find(m => m.marketplace === 'ym' || m.marketplace === 'yandex');
        const ymCategoryId = ymMapping?.category_id ?? null;
        const ymUserCategoryId = !ymCategoryId && product.user_category_id ? product.user_category_id : null;
        if (!ymCategoryId && !ymUserCategoryId) {
          errors.push({ productId, error: 'Нет категории YM' });
          continue;
        }
        try {
          const res = await this.getYMPrices(skuYm, ymCategoryId, ymUserCategoryId, { source: 'live' });
          if (res.found) updated++;
          else errors.push({ productId, error: res.error || res.message || 'YM' });
        } catch (e) {
          errors.push({ productId, error: e.message || String(e) });
        }
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
      }
      if (limit != null && updated >= limit) break;
    }

    return { ok: errors.length === 0 || updated > 0, updated, errors: errors.slice(0, 500) };
  }

  /**
   * @param {string} offer_id
   * @param {{ source?: 'live'|'cache'|'auto' }} [options] — source=cache: только БД; auto|live: API Ozon (по умолчанию live)
   */
  async getOzonPrices(offer_id, options = {}) {
    try {
      const source = options.source || 'live';
      const normalizedOfferId = normalizeMarketplaceSku(offer_id);
      if (!normalizedOfferId) {
        return { found: false, error: 'Не указан артикул Ozon (offer_id)' };
      }

      if (source === 'cache') {
        const pid = await this._getProductIdByMarketplaceSku('ozon', normalizedOfferId);
        if (!pid) {
          return { found: false, error: 'Товар с таким Ozon offer_id не найден в каталоге' };
        }
        const cached = await this._getMpCalculatorCacheRow(pid, 'ozon');
        if (cached?.calculator) {
          const calculator = await this._enrichOzonCalculatorForMinPrice(cached.calculator, {
            productId: pid,
            offerId: normalizedOfferId,
            integrationScope: options.integrationScope || null,
          });
          return { found: true, calculator, fromCache: true };
        }
        return {
          found: false,
          error: 'Нет сохранённого калькулятора Ozon для товара. Запустите POST /api/product/prices/sync-calculator-cache (marketplaces: ["ozon"]).'
        };
      }

      const { client_id, api_key } = await this._getOzonApiCredentials(options);

      if (!client_id || !api_key) {
        return {
          found: false,
          error: 'Необходимы Client ID и API Key для подключения к Ozon (настройки интеграции)',
        };
      }

      console.log(`[Prices Service] Getting Ozon prices for offer_id: ${normalizedOfferId}`);

      let item;
      try {
        item = await this._resolveOzonV5PriceItem(normalizedOfferId, client_id, api_key);
      } catch (apiErr) {
        console.error('[Prices Service] Ozon API error:', apiErr.message);
        return {
          found: false,
          error: apiErr.message || 'Ошибка API Ozon',
        };
      }

      if (!item) {
        return {
          found: false,
          error: `Товар «${normalizedOfferId}» не найден в кабинете Ozon. Проверьте артикул Ozon в карточке и что товар есть в этом кабинете.`,
        };
      }
      await saveOzonCompetitorPricesForOffer(normalizedOfferId, item);
      const built = await applyOzonV5ItemToCalculator(item, normalizedOfferId, client_id, api_key);
      if (built.found && built.calculator) {
        const pid = await this._getProductIdByMarketplaceSku('ozon', normalizedOfferId);
        built.calculator = await this._enrichOzonCalculatorForMinPrice(built.calculator, {
          productId: pid,
          offerId: normalizedOfferId,
          integrationScope: options.integrationScope || null,
        });
        if (pid) {
          await this._upsertMpCalculatorCache(pid, 'ozon', built.calculator, 'live_v5');
        }
      }
      return built;
    } catch (error) {
      console.error('[Prices Service] Error getting Ozon prices:', error);
      return {
        found: false,
        error: error.message
      };
    }
  }

  /**
   * Забрать из кабинета Ozon минимальную цену конкурентов по артикулам товара.
   */
  async refreshOzonCompetitorPricesForProduct(productId) {
    const pid = Number(productId);
    const prod = await query(`SELECT id, profile_id FROM products WHERE id = $1`, [pid]);
    if (!prod.rows?.length) {
      const err = new Error('Товар не найден');
      err.statusCode = 404;
      throw err;
    }
    const hasOffer = await productHasOzonOffer(pid);
    if (!hasOffer) {
      return { ok: true, has_ozon_sku: false, items: [] };
    }
    const skus = await query(
      `SELECT DISTINCT TRIM(sku) AS offer_id
       FROM product_skus
       WHERE product_id = $1 AND marketplace = 'ozon'
         AND sku IS NOT NULL AND TRIM(sku) <> ''
       ORDER BY 1`,
      [pid]
    );
    const { client_id, api_key } = await this._getOzonApiCredentials({
      integrationScope: { profileId: prod.rows[0].profile_id },
    });
    if (!client_id || !api_key) {
      const err = new Error('Не настроены Client ID и API Key Ozon для этого профиля');
      err.statusCode = 400;
      throw err;
    }
    for (const row of skus.rows || []) {
      const offerId = row.offer_id;
      try {
        const item = await this._resolveOzonV5PriceItem(offerId, client_id, api_key);
        if (!item) {
          await markOzonCompetitorPriceError(pid, offerId, 'Товар не найден в кабинете Ozon');
          continue;
        }
        await saveOzonCompetitorPricesForOffer(offerId, item);
      } catch (e) {
        await markOzonCompetitorPriceError(pid, offerId, e?.message || String(e));
      }
    }
    const items = await listOzonCompetitorPrices(pid);
    return { ok: true, has_ozon_sku: true, items };
  }

  async getWBPrices(offer_id, category_id, wbWarehouseName = null, userCategoryId = null, options = {}) {
    try {
      const source = options.source || 'live';
      if (source === 'cache') {
        const pid = await this._getProductIdByMarketplaceSku('wb', offer_id);
        if (!pid) {
          return { found: false, error: 'Товар с таким артикулом WB не найден в каталоге' };
        }
        const cached = await this._getMpCalculatorCacheRow(pid, 'wb');
        if (cached?.calculator) {
          return { found: true, calculator: cached.calculator, fromCache: true };
        }
        return {
          found: false,
          error: 'Нет сохранённого калькулятора WB. Запустите POST /api/product/prices/sync-calculator-cache (marketplaces: ["wb"]).'
        };
      }

      const integrationScope = options.integrationScope || {};
      const wbConfig = await integrationsService.getMarketplaceConfig('wildberries', integrationScope);
      const api_key = wbConfig?.api_key ?? wbConfig?.apiKey;

      if (!api_key) {
        return {
          found: false,
          error: 'Необходим API Key для подключения к Wildberries (настройки интеграции)'
        };
      }
      
      // Для WB используем category_id напрямую как subjectID из комиссий
      // category_id в category_mappings для WB хранит subjectID из wb_commissions
      let wbCategoryId = category_id;
      
      // Fallback: если category_id не передан, берём WB-категорию из user_category.marketplace_mappings
      let fallbackCategoryId = userCategoryId;
      if ((!wbCategoryId || wbCategoryId === 'undefined' || wbCategoryId === 'null') && !fallbackCategoryId) {
        try {
          const productResult = await query(
            `SELECT p.user_category_id
             FROM products p
             LEFT JOIN product_skus ps_wb ON ps_wb.product_id = p.id AND ps_wb.marketplace = 'wb'
             WHERE (ps_wb.sku = $1 OR p.sku = $1)
             LIMIT 1`,
            [offer_id]
          );
          fallbackCategoryId = productResult.rows?.[0]?.user_category_id;
        } catch (err) {
          logger.warn('[Prices Service] Error finding product by offer_id:', err.message);
        }
      }
      if ((!wbCategoryId || wbCategoryId === 'undefined' || wbCategoryId === 'null') && fallbackCategoryId) {
        try {
          const catResult = await query(
              `SELECT marketplace_mappings FROM user_categories WHERE id = $1`,
              [fallbackCategoryId]
            );
            const mm = catResult.rows?.[0]?.marketplace_mappings;
          if (mm && typeof mm === 'object' && (mm.wb || mm.wildberries)) {
            wbCategoryId = String(mm.wb || mm.wildberries || '');
            if (wbCategoryId) {
              logger.info(`[Prices Service] Using WB category from user_category.marketplace_mappings: ${wbCategoryId} for ${offer_id}`);
            }
          }
        } catch (err) {
          logger.warn('[Prices Service] Error getting WB category from user_category:', err.message);
        }
      }
      
      if (!wbCategoryId || wbCategoryId === 'undefined' || wbCategoryId === 'null') {
        console.warn(`[Prices Service] ⚠ WARNING: category_id is not provided for product ${offer_id}!`);
        console.warn(`[Prices Service] Please ensure category mapping is set up for this product in Categories section.`);
      }
      
      // Получаем комиссию из БД по subjectID (category_id для WB = subjectID из комиссий)
      let categoryCommission = null;
      
      console.log(`[Prices Service] Getting WB commission for category_id: ${category_id}, using as subjectID: ${wbCategoryId}`);
      
      if (wbCategoryId) {
        try {
          // Пытаемся получить комиссию по subjectID (category_id) из БД
          categoryCommission = await wbMarketplaceService.getCommissionByCategoryId(parseInt(wbCategoryId));
          
          if (categoryCommission) {
            console.log(`[Prices Service] Found commission in DB for category ${wbCategoryId}:`, {
              commission_percent: categoryCommission.commission_percent,
              has_raw_data: !!categoryCommission.raw_data
            });
          } else {
            console.log(`[Prices Service] Commission not found in DB for category ${wbCategoryId}, trying parent category...`);
          }
          
          // Если не найдена, пробуем найти комиссию для родительской категории из wb_commissions
          if (!categoryCommission && category_id) {
            try {
              // Получаем parentID из wb_commissions по subjectID (category_id)
              const commissionResult = await query(
                `SELECT raw_data FROM wb_commissions WHERE category_id = $1`,
                [parseInt(category_id)]
              );
              
              if (commissionResult.rows.length > 0 && commissionResult.rows[0].raw_data) {
                let rawData = {};
                try {
                  rawData = typeof commissionResult.rows[0].raw_data === 'string' 
                    ? JSON.parse(commissionResult.rows[0].raw_data) 
                    : commissionResult.rows[0].raw_data;
                } catch (e) {
                  console.warn('[Prices Service] Failed to parse raw_data for parent lookup');
                }
                
                if (rawData.parentID) {
                  console.log(`[Prices Service] Trying parent category commission for parentID: ${rawData.parentID}`);
                  categoryCommission = await wbMarketplaceService.getCommissionByCategoryId(parseInt(rawData.parentID));
                  
                  if (categoryCommission) {
                    console.log(`[Prices Service] Found commission in DB for parent category ${rawData.parentID}`);
                  }
                }
              }
            } catch (err) {
              console.warn('[Prices Service] Error getting parent category commission:', err);
            }
          }
        } catch (err) {
          console.warn('[Prices Service] Error getting commission from DB:', err);
        }
      }
      
      // Если комиссия не найдена в БД, используем fallback на кэш (для обратной совместимости)
      // ВАЖНО: Кэш используется только если category_id не передан или комиссия не найдена в БД
      if (!categoryCommission) {
        if (wbCategoryId) {
          console.warn(`[Prices Service] Commission not found in DB for category ${wbCategoryId}, trying cache fallback...`);
        } else {
          console.warn(`[Prices Service] category_id not provided, trying to find commission from cache (may be incorrect)...`);
        }
        
        const { commissions: cachedCommissions } = getWBCachedData();
        
        if (wbCategoryId && cachedCommissions.length > 0) {
          categoryCommission = cachedCommissions.find(cat => 
            cat.subjectID == wbCategoryId || cat.parentID == wbCategoryId
          );
          if (categoryCommission) {
            console.warn(`[Prices Service] ⚠ Using cached commission for category ${wbCategoryId} - this may be incorrect!`);
          }
        }
        
        // НЕ используем первую комиссию из кэша как fallback - это будет неправильно!
        // Лучше вернуть ошибку, чем использовать неправильную комиссию
        if (!categoryCommission) {
          if (wbCategoryId) {
            return {
              found: false,
              error: `Комиссия не найдена для категории ${wbCategoryId}. Пожалуйста, обновите категории и комиссии WB в настройках интеграции.`
            };
          } else {
            return {
              found: false,
              error: `Категория не указана для товара ${offer_id}. Пожалуйста, настройте маппинг категории для этого товара в разделе "Категории".`
            };
          }
        }
      }
      
      // Используем кэшированные данные складов (пока не перенесены в БД)
      const wbWarehouses = getWBWarehousesCache();
      
      let boxTariffsData = null;
      let returnTariffsData = null;
      try {
        boxTariffsData = await integrationsService.ensureWildberriesTariffs(integrationScope);
      } catch (error) {
        console.error('[Prices Service] Error getting WB tariffs:', error);
        return {
          found: false,
          error:
            error?.message ||
            'Не удалось загрузить тарифы Wildberries. Обновите тарифы в настройках интеграции WB.',
        };
      }
      try {
        returnTariffsData = await integrationsService.ensureWildberriesReturnTariffs(integrationScope);
      } catch (error) {
        console.warn('[Prices Service] WB return tariffs unavailable:', error?.message || error);
      }
      
      // Ищем склад для расчета логистики через маппинг основного склада
      let finalWbWarehouseName = null;
      let mainWarehouseWbName = null;

      console.log(`[Prices Service] ========== WB WAREHOUSE MAPPING SEARCH ==========`);
      console.log(`[Prices Service] Provided wbWarehouseName: "${wbWarehouseName || 'none'}"`);

      try {
        const integrationScope = options.integrationScope || {};
        const scopeProfileId =
          integrationScope.profileId != null && integrationScope.profileId !== ''
            ? integrationScope.profileId
            : integrationScope.profile_id ?? null;

        const mainWarehouseResult = scopeProfileId
          ? await query(
              `SELECT id FROM warehouses
               WHERE main_warehouse_id IS NULL AND type = 'warehouse' AND profile_id = $1
               ORDER BY id ASC LIMIT 1`,
              [scopeProfileId]
            )
          : await query(
              `SELECT id FROM warehouses WHERE main_warehouse_id IS NULL AND type = 'warehouse' LIMIT 1`
            );

        console.log(`[Prices Service] Main warehouse query result: ${mainWarehouseResult.rows.length} rows`);

        const warehouseMappingsRepo = repositoryFactory.getRepository('warehouse_mappings');
        if (mainWarehouseResult.rows.length > 0) {
          const mainWarehouseId = mainWarehouseResult.rows[0].id;
          console.log(`[Prices Service] ✓ Found main warehouse ID: ${mainWarehouseId}`);

          const whRow = await query('SELECT wb_warehouse_name FROM warehouses WHERE id = $1', [mainWarehouseId]);
          mainWarehouseWbName =
            whRow.rows[0]?.wb_warehouse_name != null && String(whRow.rows[0].wb_warehouse_name).trim() !== ''
              ? String(whRow.rows[0].wb_warehouse_name).trim()
              : null;

          console.log(`[Prices Service] Searching for warehouse mapping: warehouse_id=${mainWarehouseId}, marketplace='wb'`);

          const mapping = await warehouseMappingsRepo.findByWarehouseAndMarketplace(mainWarehouseId, 'wb');

          if (mapping && mapping.marketplace_warehouse_id) {
            finalWbWarehouseName = mapping.marketplace_warehouse_id;
            console.log(`[Prices Service] ✓✓✓ Found warehouse mapping for main warehouse: "${finalWbWarehouseName}"`);
            console.log(`[Prices Service] Using mapped WB warehouse for FBS logistics calculation (overriding provided: "${wbWarehouseName || 'none'}")`);
          } else {
            console.log(`[Prices Service] ✗ No warehouse mapping found for main warehouse ID ${mainWarehouseId}`);
            console.log(`[Prices Service] Mapping result:`, mapping);
            if (mainWarehouseWbName) {
              finalWbWarehouseName = mainWarehouseWbName;
              console.log(`[Prices Service] ✓ Using wb_warehouse_name from main warehouse: "${finalWbWarehouseName}"`);
            }
            // Если привязка есть у другого склада — берём любой маппинг WB
            if (!finalWbWarehouseName) {
              const allWb = await warehouseMappingsRepo.findByMarketplace('wb', scopeProfileId);
              const first = allWb && allWb[0];
              if (first && first.marketplace_warehouse_id) {
                finalWbWarehouseName = String(first.marketplace_warehouse_id).trim();
                console.log(`[Prices Service] ✓ Using WB mapping from warehouse_id=${first.warehouse_id}: "${finalWbWarehouseName}"`);
              }
            }
          }
        } else {
          console.log('[Prices Service] ✗ No main warehouse found (main_warehouse_id IS NULL AND type = warehouse)');
        }
        // Если всё ещё нет — ищем любой маппинг WB (привязка может быть у любого склада)
        if (!finalWbWarehouseName) {
          const allWb = await warehouseMappingsRepo.findByMarketplace('wb', scopeProfileId);
          const first = allWb && allWb[0];
          if (first && first.marketplace_warehouse_id) {
            finalWbWarehouseName = String(first.marketplace_warehouse_id).trim();
            console.log(`[Prices Service] ✓ Using first available WB mapping (warehouse_id=${first.warehouse_id}): "${finalWbWarehouseName}"`);
          }
        }
      } catch (error) {
        console.error('[Prices Service] ✗✗✗ Error finding warehouse mapping:', error);
        console.error('[Prices Service] Error stack:', error.stack);
      }
      
      console.log(`[Prices Service] Final wbWarehouseName after mapping search: "${finalWbWarehouseName || 'null'}"`);
      console.log(`[Prices Service] =================================================`);
      
      // Если не нашли через маппинг и не из warehouses, используем переданный wbWarehouseName (для обратной совместимости)
      if (!finalWbWarehouseName) {
        finalWbWarehouseName = wbWarehouseName;
        if (finalWbWarehouseName) {
          console.log(`[Prices Service] Using provided wbWarehouseName: "${finalWbWarehouseName}"`);
        }
      }
      
      const warehouseList = extractWbWarehouseList(boxTariffsData);

      if (!warehouseList.length) {
        logger.warn('[Prices Service] WB tariffs check failed', {
          topLevelKeys: boxTariffsData ? Object.keys(boxTariffsData) : [],
        });
        return {
          found: false,
          error:
            'Тарифы Wildberries не загружены. В интеграции WB нажмите «Обновить тарифы» (нужен токен с доступом к тарифам).',
        };
      }

      // Если склад все еще не найден, возвращаем ошибку с инструкцией по настройке маппинга
      if (!finalWbWarehouseName) {
        return {
          found: false,
          error: 'Для расчета логистики Wildberries необходимо настроить сопоставление склада WB с основным складом. Пожалуйста, настройте маппинг склада WB для основного склада в разделе "Склады" → выберите основной склад → настройте сопоставление с маркетплейсом Wildberries.'
        };
      }

      // Находим тарифы для конкретного склада (id из маппинга или имя)
      let selectedBoxTariffs = findWbTariffWarehouse(warehouseList, finalWbWarehouseName);

      const fallbackNames = [mainWarehouseWbName, wbWarehouseName].filter(
        (n) => n && String(n).trim() !== '' && String(n).trim() !== String(finalWbWarehouseName).trim()
      );
      for (const fb of fallbackNames) {
        if (selectedBoxTariffs) break;
        selectedBoxTariffs = findWbTariffWarehouse(warehouseList, fb);
        if (selectedBoxTariffs) {
          logger.warn(
            `[Prices Service] WB warehouse "${finalWbWarehouseName}" not in tariffs; using fallback "${fb}" → "${wbTariffWarehouseLabel(selectedBoxTariffs) || fb}"`
          );
          finalWbWarehouseName = wbTariffWarehouseLabel(selectedBoxTariffs) || fb;
        }
      }

      if (!selectedBoxTariffs) {
        // Маппинг часто хранит warehouseId, которого нет в /tariffs/box.
        // Нельзя брать первую строку с базой: это «Свой склад СГТ» (46 ₽), а не «Свой склад РФ» (78,2 ₽).
        selectedBoxTariffs = pickWbDefaultBoxWarehouse(warehouseList) || warehouseList[0] || null;
        if (selectedBoxTariffs) {
          logger.warn(
            `[Prices Service] WB warehouse "${finalWbWarehouseName}" not in box tariffs; fallback → "${wbTariffWarehouseLabel(selectedBoxTariffs)}"`
          );
          finalWbWarehouseName = wbTariffWarehouseLabel(selectedBoxTariffs) || finalWbWarehouseName;
        }
      }

      if (!selectedBoxTariffs) {
        const availableWarehouses = warehouseList.map(w => w.warehouseName ?? w.geoName).filter(Boolean).join(', ');
        return {
          found: false,
          error: `Склад "${finalWbWarehouseName}" не найден в тарифах Wildberries. Доступные склады: ${availableWarehouses}`
        };
      }
      
      console.log(`[Prices Service] Found tariffs for warehouse: "${selectedBoxTariffs.warehouseName}" (requested: "${finalWbWarehouseName}", original: "${wbWarehouseName || 'not provided'}")`);
      
      // Тарифы возвратов — из /api/v1/tariffs/return (не из box)
      const returnWarehouseList = extractWbWarehouseList(returnTariffsData);
      const selectedReturnTariffs =
        findWbTariffWarehouse(returnWarehouseList, finalWbWarehouseName) ||
        returnWarehouseList[0] ||
        null;
      
      const fbsLogisticsFirstLiter = selectedBoxTariffs?.boxDeliveryBase || 0;
      const fboLogisticsFirstLiter = selectedBoxTariffs?.boxDeliveryMarketplaceBase || 0;
      
      // Получаем объем и себестоимость товара из базы данных
      let productVolume = null;
      let wbLogisticsCm = null;
      let productCost = null;
      try {
        const productIdOpt = options.productId ?? options.product_id ?? null;
        console.log(
          `[Prices Service] Looking for product offer_id="${offer_id}" productId=${productIdOpt ?? 'none'}`
        );
        let productResult;
        if (productIdOpt != null && String(productIdOpt).trim() !== '') {
          productResult = await query(
            `SELECT p.id, p.sku, p.volume, p.length, p.width, p.height, p.cost, p.price,
                    p.ozon_attributes, p.wb_attributes, p.wb_draft, p.ym_attributes, p.ym_draft,
                    p.mp_field_links,
                    ps_wb.sku as sku_wb
             FROM products p
             LEFT JOIN product_skus ps_wb ON ps_wb.product_id = p.id AND ps_wb.marketplace = 'wb'
             WHERE p.id = $1
             LIMIT 1`,
            [Number(productIdOpt)]
          );
        } else {
          const offerTrim = offer_id != null ? String(offer_id).trim() : '';
          const isNmId = /^\d+$/.test(offerTrim);
          productResult = await query(
            isNmId
              ? `SELECT p.id, p.sku, p.volume, p.length, p.width, p.height, p.cost, p.price,
                        p.ozon_attributes, p.wb_attributes, p.wb_draft, p.ym_attributes, p.ym_draft,
                        p.mp_field_links,
                        ps_wb.sku as sku_wb
                 FROM products p
                 LEFT JOIN product_skus ps_wb ON ps_wb.product_id = p.id AND ps_wb.marketplace = 'wb'
                 WHERE ps_wb.sku = $1 OR p.sku = $1
                    OR TRIM(COALESCE(p.wb_draft::jsonb->>'nmId', p.wb_draft::jsonb->>'nmID', '')) = $1
                 LIMIT 1`
              : `SELECT p.id, p.sku, p.volume, p.length, p.width, p.height, p.cost, p.price,
                        p.ozon_attributes, p.wb_attributes, p.wb_draft, p.ym_attributes, p.ym_draft,
                        p.mp_field_links,
                        ps_wb.sku as sku_wb
                 FROM products p
                 LEFT JOIN product_skus ps_wb ON ps_wb.product_id = p.id AND ps_wb.marketplace = 'wb'
                 WHERE ps_wb.sku = $1 OR p.sku = $1
                 LIMIT 1`,
            [offerTrim]
          );
        }
        
        if (productResult.rows && productResult.rows.length > 0) {
          const row = productResult.rows[0];
          console.log(`[Prices Service] Found product: id=${row.id}, sku="${row.sku}", sku_wb="${row.sku_wb || 'N/A'}", cost=${row.cost}, price=${row.price}`);
          
          const wbCm = resolveWbLogisticsDimensionsCm(row);
          wbLogisticsCm = wbCm;
          productVolume = wbCm?.liters ?? resolveMarketplaceVolumeLiters(row, 'wb');
          if (productVolume != null && productVolume > 0) {
            console.log(
              `[Prices Service] Got product volume: ${productVolume} liters for ${offer_id}` +
                (wbCm ? ` (WB см: ${wbCm.length}×${wbCm.width}×${wbCm.height})` : '')
            );
          } else {
            console.warn(`[Prices Service] getWBPrices: missing WB packaging dimensions`, { offer_id });
            return {
              found: false,
              error: `У товара ${offer_id} не указаны габариты упаковки Wildberries (вкладка WB → длина/ширина/высота упаковки)`
            };
          }
          
          // Получаем себестоимость (cost) - может быть число или null
          if (row.cost != null && row.cost !== '' && !isNaN(Number(row.cost)) && Number(row.cost) > 0) {
            productCost = Number(row.cost);
            console.log(`[Prices Service] ✓ Got product cost from database: ${productCost}₽ for ${offer_id}`);
          } else {
            // Если cost не указан или равен 0, пробуем использовать price как fallback
            if (row.price != null && row.price !== '' && !isNaN(Number(row.price)) && Number(row.price) > 0) {
              productCost = Number(row.price);
              console.log(`[Prices Service] ⚠ Product cost not set, using price as fallback: ${productCost}₽ for ${offer_id}`);
            } else {
              console.log(`[Prices Service] ⚠ Product cost not found or invalid for ${offer_id} (cost=${row.cost}, price=${row.price}), will use 0`);
            }
          }
        } else {
          console.warn(`[Prices Service] ⚠ Product not found in database for offer_id: "${offer_id}"`);
        }
      } catch (dbError) {
        console.error(`[Prices Service] ✗ Failed to get product data from database:`, dbError.message);
        console.error(`[Prices Service] Error stack:`, dbError.stack);
      }
      
      // FBO/FBS: база + литр × доп. Коэффициент склада уже в суммах API.
      // Индекс локализации с 16.11.2026 = 1, настройка localization_index больше не умножается.
      const localizationIndex = 1;
      const box = selectedBoxTariffs || {};
      const fboLog = computeWbLogisticsCost(box, productVolume, 'fbo', localizationIndex);
      const fbsLog = computeWbLogisticsCost(box, productVolume, 'fbs', localizationIndex);
      const logisticsCostFbo = fboLog.cost;
      const logisticsCostFbs = fbsLog.cost;
      const fboBase = fboLog.base;
      const fboLiter = fboLog.liter;
      const fbsBase = fbsLog.base;
      const fbsLiter = fbsLog.liter;
      const extraLiters = productVolume > 1 ? Math.ceil(productVolume - 1) : 0;

      // Рассчитываем логистику по схемам. Дефолт калькулятора — FBO (основная мин. цена WB).
      let logisticsCost = logisticsCostFbo;
      let logisticsBase = fboBase;
      let logisticsLiter = fboLiter;

      if (selectedBoxTariffs && productVolume && productVolume > 0) {
        console.log(
          `[Prices Service] Calculated WB logistics: FBO=${logisticsCostFbo}₽ FBS=${logisticsCostFbs}₽ IL=${localizationIndex} (volume: ${productVolume}L, extraLiters: ${extraLiters})`
        );
      } else {
        console.warn(`[Prices Service] Cannot calculate logistics from volume, using FBO base: ${logisticsCost}₽`);
      }
      
      // Определяем проценты комиссии в зависимости от источника данных
      let fboPercent = 0;
      let fbsPercent = 0;
      let dbsPercent = 0;
      let edbsPercent = 0;
      let cncPercent = 0;
      let bookingPercent = 0;
      
      // Сначала проверяем raw_data (самый полный источник)
      if (categoryCommission.raw_data) {
        try {
          const rawData = typeof categoryCommission.raw_data === 'string' 
            ? JSON.parse(categoryCommission.raw_data) 
            : categoryCommission.raw_data;
          
          // Логируем полную структуру raw_data для отладки
          console.log(`[Prices Service] Raw data structure for category ${wbCategoryId}:`, {
            allKeys: Object.keys(rawData),
            kgvpMarketplace: rawData.kgvpMarketplace,
            kgvpSupplier: rawData.kgvpSupplier,
            commission: rawData.commission,
            commissionPercent: rawData.commissionPercent,
            subjectID: rawData.subjectID,
            name: rawData.name,
            fullRawData: JSON.stringify(rawData, null, 2)
          });
          
          // Правильное назначение полей из API WB:
          // kgvpMarketplace - Маркетплейс (FBS) - когда продавец сам отправляет
          // paidStorageKgvp - Склад WB (FBW/FBO) - когда товар на складе WB
          // kgvpSupplier - Витрина (DBS)/Курьер WB (DBW) - другие схемы
          
          // ВАЖНО: Для FBS используем ТОЛЬКО kgvpMarketplace из raw_data
          // НЕ используем commission_percent или другие поля!
          if (rawData.kgvpMarketplace !== undefined && rawData.kgvpMarketplace !== null) {
            fbsPercent = parseFloat(rawData.kgvpMarketplace || 0);
            if (fbsPercent > 0) {
              console.log(`[Prices Service] ✓ Found kgvpMarketplace (FBS) in raw_data: ${fbsPercent}%`);
            } else {
              console.warn(`[Prices Service] ⚠ kgvpMarketplace found but is 0 or invalid: ${rawData.kgvpMarketplace}`);
            }
          } else {
            console.warn(`[Prices Service] ⚠ kgvpMarketplace NOT FOUND in raw_data for category ${wbCategoryId}`);
            console.warn(`[Prices Service] Available fields in raw_data:`, Object.keys(rawData));
            // НЕ используем commission_percent или другие поля как fallback!
          }
          if (rawData.paidStorageKgvp !== undefined && rawData.paidStorageKgvp !== null) {
            fboPercent = parseFloat(rawData.paidStorageKgvp || 0);
            console.log(`[Prices Service] Found paidStorageKgvp (FBO/FBW) in raw_data: ${fboPercent}%`);
          }

          if (rawData.kgvpSupplier != null) dbsPercent = parseFloat(rawData.kgvpSupplier || 0) || 0;
          if (rawData.kgvpSupplierExpress != null) {
            edbsPercent = parseFloat(rawData.kgvpSupplierExpress || 0) || 0;
          }
          if (rawData.kgvpPickup != null) cncPercent = parseFloat(rawData.kgvpPickup || 0) || 0;
          if (rawData.kgvpBooking != null) bookingPercent = parseFloat(rawData.kgvpBooking || 0) || 0;
          
          // Fallback: если не нашли paidStorageKgvp для FBO — НЕ берём kgvpSupplier (это DBS).
          
          if (fboPercent === 0) {
            console.warn(`[Prices Service] ⚠ WARNING: FBO commission (paidStorageKgvp) not found in raw_data for category ${wbCategoryId}`);
            console.warn(`[Prices Service] Available fields:`, Object.keys(rawData));
          }
          if (fbsPercent === 0) {
            console.warn(`[Prices Service] ⚠ WARNING: FBS commission (kgvpMarketplace) not found (reference only) for category ${wbCategoryId}`);
          }
          
          // Крайний fallback: если FBO нет, копируем FBS (лучше, чем 0)
          if (fboPercent === 0 && fbsPercent > 0) {
            fboPercent = fbsPercent;
            console.log(`[Prices Service] Using FBS commission for FBO as fallback (${fboPercent}%)`);
          }
          
          // Альтернативные поля из API (если не нашли основные поля)
          // Проверяем различные варианты названий полей
          if (fboPercent === 0 && fbsPercent === 0) {
            // Проверяем возможные варианты названий для FBO/FBW (Склад WB)
            const fboFields = ['paidStorageKgvp', 'paid_storage_kgvp', 'storageCommission', 
                              'fboCommission', 'fbo_commission', 'fbwCommission', 'fbw_commission'];
            for (const field of fboFields) {
              if (rawData[field] !== undefined && rawData[field] !== null) {
                fboPercent = parseFloat(rawData[field] || 0);
                console.log(`[Prices Service] Found FBO/FBW commission in field ${field}: ${fboPercent}%`);
                break;
              }
            }
            
            // Проверяем возможные варианты названий для FBS (Маркетплейс)
            const fbsFields = ['kgvpMarketplace', 'kgvp_marketplace', 'marketplaceCommission', 
                              'fbsCommission', 'fbs_commission', 'marketplace_percent'];
            for (const field of fbsFields) {
              if (rawData[field] !== undefined && rawData[field] !== null) {
                fbsPercent = parseFloat(rawData[field] || 0);
                console.log(`[Prices Service] Found FBS commission in field ${field}: ${fbsPercent}%`);
                break;
              }
            }
            
            // Если все еще не нашли, пробуем общие поля
            if (fboPercent === 0 && fbsPercent === 0) {
              if (rawData.commission !== undefined && rawData.commission !== null) {
                const commission = parseFloat(rawData.commission || 0);
                fboPercent = commission;
                fbsPercent = commission;
                console.log(`[Prices Service] Using commission from raw_data: ${commission}%`);
              } else if (rawData.commissionPercent !== undefined && rawData.commissionPercent !== null) {
                const commission = parseFloat(rawData.commissionPercent || 0);
                fboPercent = commission;
                fbsPercent = commission;
                console.log(`[Prices Service] Using commissionPercent from raw_data: ${commission}%`);
              }
            }
          }
        } catch (err) {
          console.warn('[Prices Service] Error parsing raw_data:', err);
        }
      }
      
      // НЕ используем commission_percent как fallback — только поля из raw_data / кэша API.
      if (fbsPercent === 0 && categoryCommission?.kgvpMarketplace != null) {
        fbsPercent = parseFloat(categoryCommission.kgvpMarketplace || 0);
        console.log(`[Prices Service] Using cached kgvpMarketplace (FBS) value: ${fbsPercent}%`);
      }
      if (fboPercent === 0 && categoryCommission?.paidStorageKgvp != null) {
        fboPercent = parseFloat(categoryCommission.paidStorageKgvp || 0);
        console.log(`[Prices Service] Using cached paidStorageKgvp (FBO) value: ${fboPercent}%`);
      }
      if (!dbsPercent && categoryCommission?.kgvpSupplier != null) {
        dbsPercent = parseFloat(categoryCommission.kgvpSupplier || 0) || 0;
      }
      if (!edbsPercent && categoryCommission?.kgvpSupplierExpress != null) {
        edbsPercent = parseFloat(categoryCommission.kgvpSupplierExpress || 0) || 0;
      }
      if (!cncPercent && categoryCommission?.kgvpPickup != null) {
        cncPercent = parseFloat(categoryCommission.kgvpPickup || 0) || 0;
      }
      if (!bookingPercent && categoryCommission?.kgvpBooking != null) {
        bookingPercent = parseFloat(categoryCommission.kgvpBooking || 0) || 0;
      }

      // Мин. цена WB считается по FBO/FBW (paidStorageKgvp)
      if (fboPercent === 0) {
        console.error(`[Prices Service] ✗ ERROR: FBO commission (paidStorageKgvp) not found for category ${wbCategoryId}`);
        return {
          found: false,
          error: `Комиссия FBO/FBW (Склад WB) не найдена для категории ${wbCategoryId}. Обновите комиссии WB в настройках интеграции.`
        };
      }
      
      console.log(`[Prices Service] ✓ Final commission percentages for category ${wbCategoryId}:`);
      console.log(`[Prices Service]   FBO/FBW (Склад WB, paidStorageKgvp) ← used in min-price: ${fboPercent}%`);
      console.log(`[Prices Service]   FBS (Маркетплейс, kgvpMarketplace) reference: ${fbsPercent}%`);
      
      // Обратная доставка (отказ/невыкуп) — /tariffs/return, доставка на ПВЗ.
      // Если тарифа возврата нет, считаем по прямому box-тарифу того же объёма.
      const returnSource = selectedReturnTariffs || selectedBoxTariffs;
      const wbReturnAmountFbo = computeWbReturnAmount(returnSource, productVolume, null, 'fbo');
      const wbReturnAmountFbs = computeWbReturnAmount(returnSource, productVolume, null, 'fbs');
      const wbReturnAmount = wbReturnAmountFbo > 0 ? wbReturnAmountFbo : wbReturnAmountFbs;

      const calculatorData = {
        offer_id: offer_id,
        product_id: offer_id,
        price: productCost != null && productCost > 0 ? productCost : 0,
        currency_code: 'RUB',
        commissions: {
          FBO: {
            percent: fboPercent, // используется в расчёте мин. цены WB
            value: 0,
            delivery_amount: parseWbTariffAmount(fboLogisticsFirstLiter),
            return_amount: wbReturnAmountFbo > 0 ? wbReturnAmountFbo : wbReturnAmount,
          },
          FBS: {
            percent: fbsPercent, // справочно
            value: 0,
            delivery_amount: parseWbTariffAmount(fbsLogisticsFirstLiter),
            return_amount: wbReturnAmountFbs > 0 ? wbReturnAmountFbs : wbReturnAmount,
          },
          ...(dbsPercent > 0
            ? {
                DBS: {
                  percent: dbsPercent,
                  value: 0,
                  delivery_amount: 0,
                  return_amount: wbReturnAmountFbs > 0 ? wbReturnAmountFbs : wbReturnAmount,
                },
              }
            : {}),
          ...(edbsPercent > 0
            ? {
                EDBS: {
                  percent: edbsPercent,
                  value: 0,
                  delivery_amount: 0,
                  return_amount: wbReturnAmountFbs > 0 ? wbReturnAmountFbs : wbReturnAmount,
                },
              }
            : {}),
          ...(cncPercent > 0
            ? {
                CNC: {
                  percent: cncPercent,
                  value: 0,
                  delivery_amount: 0,
                  return_amount: wbReturnAmountFbs > 0 ? wbReturnAmountFbs : wbReturnAmount,
                },
              }
            : {}),
          ...(bookingPercent > 0
            ? {
                BOOKING: {
                  percent: bookingPercent,
                  value: 0,
                  delivery_amount: 0,
                  return_amount: wbReturnAmountFbs > 0 ? wbReturnAmountFbs : wbReturnAmount,
                },
              }
            : {}),
        },
        fullCommissions: {},
        rawCommissions: {},
        boxTariffs: selectedBoxTariffs,
        returnTariffs: selectedReturnTariffs,
        categoryCommission: categoryCommission,
        logistics_localization_index: localizationIndex,
        logistics_cost: logisticsCost,
        logistics_base: logisticsBase,
        logistics_liter: logisticsLiter,
        logistics_coef: fboLog.coef,
        logistics_raw_base: fboLog.rawBase,
        logistics_raw_liter: fboLog.rawLiter,
        logistics_cost_fbo: logisticsCostFbo,
        logistics_base_fbo: fboBase,
        logistics_liter_fbo: fboLiter,
        logistics_coef_fbo: fboLog.coef,
        logistics_raw_base_fbo: fboLog.rawBase,
        logistics_raw_liter_fbo: fboLog.rawLiter,
        logistics_cost_fbs: logisticsCostFbs,
        logistics_base_fbs: fbsBase,
        logistics_liter_fbs: fbsLiter,
        logistics_coef_fbs: fbsLog.coef,
        logistics_raw_base_fbs: fbsLog.rawBase,
        logistics_raw_liter_fbs: fbsLog.rawLiter,
        volume_weight: productVolume,
        wb_logistics_cm: wbLogisticsCm
          ? { length: wbLogisticsCm.length, width: wbLogisticsCm.width, height: wbLogisticsCm.height }
          : null,
        marketplace: 'wb',
        wb_price_scheme: 'FBO'
      };
      
      calculatorData.fullCommissions = { ...calculatorData.commissions };
      calculatorData.rawCommissions = { ...calculatorData.commissions };
      
      console.log(`[Prices Service] ✓ Final calculatorData for ${offer_id}:`, {
        offer_id: calculatorData.offer_id,
        price: calculatorData.price,
        productCost: productCost,
        volume: calculatorData.volume_weight,
        logistics_cost: calculatorData.logistics_cost,
        fbs_commission: calculatorData.commissions.FBS?.percent,
        fbo_commission: calculatorData.commissions.FBO?.percent,
        note: 'For WB min-price uses FBO (paidStorageKgvp)'
      });
      console.log(`[Prices Service] =================================================`);
      
      await this._tryUpsertMpCalculatorCacheFromOffer('wb', offer_id, calculatorData, 'live');

      return {
        found: true,
        calculator: calculatorData,
        fullCommissions: calculatorData.fullCommissions,
        rawCommissions: calculatorData.rawCommissions,
        boxTariffs: calculatorData.boxTariffs,
        returnTariffs: calculatorData.returnTariffs,
        categoryCommission: calculatorData.categoryCommission
      };
    } catch (error) {
      console.error('[Prices Service] Error getting WB prices:', error);
      return {
        found: false,
        error: error.message
      };
    }
  }

  /**
   * Получить расчёт цен для Yandex.Market через POST /tariffs/calculate (Калькулятор)
   * @param {string} offer_id — артикул/SKU товара
   * @param {string} [categoryId] — ID категории YM (из category_mappings или marketplace_mappings.ym)
   * @param {string} [userCategoryId] — ID user_category для fallback из marketplace_mappings
   */
  async getYMPrices(offer_id, categoryId = null, userCategoryId = null, options = {}) {
    logger.info(`[Prices Service] getYMPrices called\n  offer_id: ${offer_id}\n  categoryId: ${categoryId}\n  userCategoryId: ${userCategoryId}`);
    try {
      const source = options.source || 'live';
      if (source === 'cache') {
        const pid = await this._getProductIdByMarketplaceSku('ym', offer_id);
        if (!pid) {
          return { found: false, error: 'Товар с таким артикулом Yandex.Market не найден в каталоге' };
        }
        const cached = await this._getMpCalculatorCacheRow(pid, 'ym');
        if (cached?.calculator) {
          const calculator = JSON.parse(JSON.stringify(cached.calculator));
          const {
            payment_transfer_percent,
            early_shipment_discount_pp,
          } = await this._getYandexApiCredentials(options);
          const ymProgram =
            String(options.sellingProgram || calculator.sellingProgram || 'FBS').toUpperCase() === 'FBY'
              ? 'FBY'
              : 'FBS';
          let ymCategoryIdForFee = categoryId ? String(categoryId).replace(/[^\d]/g, '') || null : null;
          if ((!ymCategoryIdForFee || ymCategoryIdForFee === '0') && userCategoryId) {
            try {
              const catResult = await query(
                `SELECT marketplace_mappings FROM user_categories WHERE id = $1`,
                [userCategoryId]
              );
              const mm = catResult.rows?.[0]?.marketplace_mappings;
              if (mm && typeof mm === 'object' && (mm.ym || mm.yandex)) {
                ymCategoryIdForFee = String(mm.ym || mm.yandex || '').replace(/[^\d]/g, '') || null;
              }
            } catch (_) {
              /* ignore */
            }
          }
          const catFee = await this._resolveYmCategoryFeePercent(ymCategoryIdForFee, ymProgram);
          if (catFee != null) {
            this._applyYmCategoryFeeOverride(calculator, catFee, ymProgram);
          }
          this._applyYmPaymentTransferOverride(calculator, payment_transfer_percent);
          this._applyYmEarlyShipmentDiscount(calculator, early_shipment_discount_pp);
          return { found: true, calculator, fromCache: true };
        }
        return {
          found: false,
          error: 'Нет сохранённого калькулятора Yandex.Market. Запустите POST /api/product/prices/sync-calculator-cache (marketplaces: ["ym"]).'
        };
      }

      const {
        api_key,
        campaign_id,
        payment_transfer_percent: paymentTransferPercentOverride,
        early_shipment_discount_pp: earlyShipmentDiscountPpOverride,
      } = await this._getYandexApiCredentials(options);

      if (!api_key) {
        logger.warn('[Prices Service] getYMPrices: no API key for Yandex');
        return {
          found: false,
          error: 'Необходим API Key для подключения к Yandex.Market (настройки интеграции)',
        };
      }

      // Разрешаем categoryId: из параметра, или из user_category.marketplace_mappings.ym
      let ymCategoryId = categoryId ? String(categoryId).replace(/[^\d]/g, '') || null : null;
      if ((!ymCategoryId || ymCategoryId === '0') && userCategoryId) {
        try {
          const catResult = await query(
            `SELECT marketplace_mappings FROM user_categories WHERE id = $1`,
            [userCategoryId]
          );
          const mm = catResult.rows?.[0]?.marketplace_mappings;
          if (mm && typeof mm === 'object' && (mm.ym || mm.yandex)) {
            ymCategoryId = String(mm.ym || mm.yandex || '').replace(/[^\d]/g, '') || null;
          }
        } catch (err) {
          logger.warn('[Prices Service] Error getting YM category from user_category:', err.message);
        }
      }
      if ((!ymCategoryId || ymCategoryId === '0') && !userCategoryId) {
        try {
          const productResult = await query(
            `SELECT p.user_category_id FROM products p
             LEFT JOIN product_skus ps_ym ON ps_ym.product_id = p.id AND ps_ym.marketplace = 'ym'
             WHERE (ps_ym.sku = $1 OR p.sku = $1) LIMIT 1`,
            [offer_id]
          );
          const uid = productResult.rows?.[0]?.user_category_id;
          if (uid) {
            const catResult = await query(`SELECT marketplace_mappings FROM user_categories WHERE id = $1`, [uid]);
            const mm = catResult.rows?.[0]?.marketplace_mappings;
            if (mm && typeof mm === 'object' && (mm.ym || mm.yandex)) {
              ymCategoryId = String(mm.ym || mm.yandex || '').replace(/[^\d]/g, '') || null;
            }
          }
        } catch (err) {
          logger.warn('[Prices Service] Error resolving YM category from product:', err.message);
        }
      }

      if (!ymCategoryId || ymCategoryId === '0') {
        logger.warn('[Prices Service] getYMPrices: no YM category', { offer_id });
        return {
          found: false,
          error: `Категория Yandex.Market не указана для товара ${offer_id}. Настройте сопоставление в разделе "Категории".`
        };
      }

      // Получаем товар: только значения из карточки, без дефолтов
      let productRow = null;
      try {
        const productResult = await query(
          `SELECT p.id, p.sku, p.cost, p.price, p.additional_expenses, p.volume, p.weight,
                  p.length, p.width, p.height,
                  p.ym_draft, p.ym_attributes, p.mp_field_links
           FROM products p
           LEFT JOIN product_skus ps_ym ON ps_ym.product_id = p.id AND ps_ym.marketplace = 'ym'
           WHERE (ps_ym.sku = $1 OR p.sku = $1) LIMIT 1`,
          [offer_id]
        );
        productRow = productResult.rows?.[0] || null;
      } catch (err) {
        logger.warn('[Prices Service] Error getting product for YM:', err.message);
      }

      if (!productRow) {
        logger.warn('[Prices Service] getYMPrices: product not found', { offer_id });
        return {
          found: false,
          error: `Товар ${offer_id} не найден в базе`
        };
      }

      // Seed-цена для tariffs/calculate: как в recalculateAndSaveForProduct
      // (cost/price + доп. расходы). Иначе YM падает при cost=null/price=0,
      // хотя Ozon/WB уже считаются с additional_expenses.
      const optBase = options.basePrice != null ? Number(options.basePrice) : NaN;
      const costPart = Number(productRow.cost ?? productRow.price ?? 0) || 0;
      const addExp = Number(productRow.additional_expenses ?? 0) || 0;
      const basePrice =
        Number.isFinite(optBase) && optBase > 0
          ? optBase
          : costPart + addExp > 0
            ? costPart + addExp
            : null;
      if (basePrice == null) {
        logger.warn('[Prices Service] getYMPrices: no cost/price', { offer_id });
        return {
          found: false,
          error: `У товара ${offer_id} не указана себестоимость или цена в карточке`
        };
      }

      const ymDims = resolveMarketplaceDimensionsMm(productRow, 'ym');
      const length = ymDims?.length ?? null;
      const width = ymDims?.width ?? null;
      const height = ymDims?.height ?? null;
      const weightRaw = productRow.weight != null && Number(productRow.weight) > 0 ? Number(productRow.weight) : null;

      if (length == null || width == null || height == null) {
        logger.warn('[Prices Service] getYMPrices: missing YM packaging dimensions', { offer_id });
        return {
          found: false,
          error: `У товара ${offer_id} не указаны габариты упаковки Яндекс.Маркет (вкладка YM → длина/ширина/высота)`
        };
      }
      if (weightRaw == null) {
        logger.warn('[Prices Service] getYMPrices: missing weight', { offer_id });
        return {
          found: false,
          error: `У товара ${offer_id} не указан вес (г) в карточке`
        };
      }

      // YM API ожидает размеры в см (у нас в мм) и вес в кг (в карточке — граммы)
      const lengthCm = length / 10;
      const widthCm = width / 10;
      const heightCm = height / 10;
      const weightKg = ymWeightGramsToKg(weightRaw);
      if (weightKg == null) {
        return {
          found: false,
          error: `У товара ${offer_id} некорректный вес (г) в карточке`
        };
      }

      const body = {
        offers: [{
          categoryId: parseInt(ymCategoryId, 10),
          price: Math.round(basePrice * 1.3),
          length: Math.round(lengthCm * 100) / 100,
          width: Math.round(widthCm * 100) / 100,
          height: Math.round(heightCm * 100) / 100,
          weight: weightKg,
          quantity: 1
        }],
        parameters: {
          sellingProgram: String(options.sellingProgram || 'FBS').toUpperCase() === 'FBY' ? 'FBY' : 'FBS',
          currency: 'RUR',
          frequency: 'DAILY'
        }
      };

      logger.info(`[Prices Service] YM tariffs/calculate REQUEST\n${JSON.stringify({ url: 'https://api.partner.market.yandex.ru/v2/tariffs/calculate', body }, null, 2)}`);
      const response = await fetch('https://api.partner.market.yandex.ru/v2/tariffs/calculate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Api-Key': api_key
        },
        body: JSON.stringify(body)
      });

      const responseText = await response.text();
      let responseParsed;
      try { responseParsed = JSON.parse(responseText); } catch { responseParsed = responseText; }
      logger.info(`[Prices Service] YM tariffs/calculate RESPONSE status=${response.status}\n${JSON.stringify(responseParsed, null, 2)}`);
      if (!response.ok) {
        let errBody = responseText;
        try { if (responseText?.startsWith('{')) errBody = JSON.stringify(JSON.parse(responseText), null, 2); } catch (_) {}
        logger.error(`[Prices Service] YM tariffs/calculate error ${response.status}\n${errBody}`);
        return {
          found: false,
          error: `Ошибка API Yandex.Market: ${responseText.substring(0, 150)}`
        };
      }

      const data = JSON.parse(responseText);

      if (data.status === 'ERROR' && data.errors?.length) {
        return {
          found: false,
          error: (data.errors[0]?.message || data.errors[0]?.code || JSON.stringify(data.errors)).substring(0, 200)
        };
      }

      const offers = data.result?.offers || [];
      if (!offers.length || !offers[0].tariffs?.length) {
        return {
          found: false,
          error: 'Yandex.Market не вернул тарифы для товара'
        };
      }

      const tariffs = offers[0].tariffs.filter(Boolean);
      const byType = (type) => tariffs.find(t => String(t?.type || '').trim().toUpperCase() === String(type).toUpperCase());
      // Тарифы YM: AGENCY_COMMISSION (приём платежа = эквайринг) + PAYMENT_TRANSFER (перевод платежа) = эквайринг в расчёте
      // FEE — комиссия Маркета, остальные — доставка/логистика/обработка
      const feeTariff = byType('FEE');
      const agencyTariff = byType('AGENCY_COMMISSION');
      const paymentTransferTariff = byType('PAYMENT_TRANSFER');
      const deliveryTariff = byType('DELIVERY_TO_CUSTOMER');
      const crossRegionalTariff = byType('CROSSREGIONAL_DELIVERY');
      const expressDeliveryTariff = byType('EXPRESS_DELIVERY');
      const sortingTariff = byType('SORTING');
      const middleMileTariff = byType('MIDDLE_MILE');

      const calcPrice = body.offers[0].price;
      const getParam = (t, name) => t?.parameters?.find(p => String(p?.name || '').toLowerCase() === String(name).toLowerCase())?.value;
      const getValueType = (t) => (getParam(t, 'valueType') || 'absolute').toLowerCase();
      const getValueNum = (t) => {
        const v = getParam(t, 'value');
        return v != null && v !== '' ? parseFloat(String(v).replace(',', '.')) : (Number(t?.amount) || 0);
      };

      let feePercent = 0;
      if (feeTariff) {
        const valueParam = feeTariff.parameters?.find(p => p.name === 'valueType');
        if (valueParam?.value === 'relative') {
          const v = feeTariff.parameters?.find(p => p.name === 'value');
          feePercent = v?.value ? parseFloat(String(v.value).replace(',', '.')) : (feeTariff.amount / calcPrice * 100);
        } else {
          feePercent = feeTariff.amount && calcPrice > 0 ? (feeTariff.amount / calcPrice * 100) : 0;
        }
      }

      const ymProgram = String(options.sellingProgram || 'FBS').toUpperCase() === 'FBY' ? 'FBY' : 'FBS';
      // Предпочитаем официальный FEE категории (как в калькуляторе Яндекса / чипах),
      // а не относительный % с конкретного товара (часто совпадает с FBY / ниже).
      const volumeLiters = resolveMarketplaceVolumeLiters(productRow, 'ym');
      const apiFeePercent = feePercent;
      // Спецтариф до конца 2026: цена ≤300 ₽ и объём ≤5 л — пакет ~42% уже включает
      // размещение, доставку покупателю и среднюю милю. Категорийный FEE его не заменяет.
      const specialPackage =
        calcPrice > 0 &&
        calcPrice <= 300 &&
        volumeLiters != null &&
        volumeLiters > 0 &&
        volumeLiters <= 5 &&
        apiFeePercent >= 40 &&
        apiFeePercent <= 44;
      const categoryFeePercent = specialPackage
        ? null
        : await this._resolveYmCategoryFeePercent(ymCategoryId, ymProgram);
      if (specialPackage) {
        logger.info(
          `[Prices Service] YM special package ≤300₽/≤5л: FEE ${apiFeePercent}% includes delivery and middle mile`
        );
      } else if (categoryFeePercent != null) {
        if (Math.abs(categoryFeePercent - feePercent) > 0.05) {
          logger.info(
            `[Prices Service] YM FEE override: product=${feePercent}% → category ${ymProgram}=${categoryFeePercent}% (cat ${ymCategoryId})`
          );
        }
        feePercent = categoryFeePercent;
      }
      // Эквайринг YM = приём платежа (AGENCY_COMMISSION) + перевод платежа (PAYMENT_TRANSFER)
      // % перевода: из настроек интеграции (если задан), иначе из ответа tariffs/calculate
      let paymentTransferValueType = getValueType(paymentTransferTariff);
      let paymentTransferValueNum = getValueNum(paymentTransferTariff);
      let paymentTransferAmount = Number(paymentTransferTariff?.amount) || 0;
      if (paymentTransferPercentOverride != null) {
        paymentTransferValueType = 'relative';
        paymentTransferValueNum = paymentTransferPercentOverride;
        paymentTransferAmount =
          calcPrice > 0 ? Math.round(((calcPrice * paymentTransferPercentOverride) / 100) * 100) / 100 : 0;
        logger.info(
          `[Prices Service] YM PAYMENT_TRANSFER override from settings: ${paymentTransferPercentOverride}% (API was ${paymentTransferTariff?.amount ?? 0} ₽)`
        );
      }
      const agencyAmount = (Number(agencyTariff?.amount) || 0) + paymentTransferAmount;
      const acquiringPercent = calcPrice > 0 ? (agencyAmount / calcPrice * 100) : 0;
      logger.info(`[Prices Service] YM acquiring: AGENCY_COMMISSION=${agencyTariff?.amount ?? 0} + PAYMENT_TRANSFER=${paymentTransferAmount} = ${agencyAmount} ₽ => ${acquiringPercent.toFixed(2)}%`);

      const agencyValueType = getValueType(agencyTariff);
      const agencyValueNum = getValueNum(agencyTariff);
      const bookingTariff = byType('ITEM_BOOKING');
      const bookingAmount = Number(bookingTariff?.amount) || 0;
      const deliveryAmount = specialPackage
        ? 0
        : (deliveryTariff?.amount ?? 0) + (crossRegionalTariff?.amount ?? 0) + (expressDeliveryTariff?.amount ?? 0);
      const processingCost = (sortingTariff?.amount ?? 0) + bookingAmount;
      const logisticsCost = specialPackage ? 0 : (middleMileTariff?.amount ?? 0);

      const deliveryValueType = specialPackage ? 'absolute' : getValueType(deliveryTariff);
      const deliveryValueNum = specialPackage ? 0 : getValueNum(deliveryTariff);
      const crossRegionalValueType = specialPackage ? 'absolute' : getValueType(crossRegionalTariff);
      const crossRegionalValueNum = specialPackage ? 0 : getValueNum(crossRegionalTariff);
      const expressValueType = specialPackage ? 'absolute' : getValueType(expressDeliveryTariff);
      const expressValueNum = specialPackage ? 0 : getValueNum(expressDeliveryTariff);

      const feeAmountFromPercent =
        categoryFeePercent != null && calcPrice > 0
          ? Math.round(((calcPrice * feePercent) / 100) * 100) / 100
          : feeTariff?.amount ?? 0;
      const feeCommission = {
        percent: feePercent,
        value: feeAmountFromPercent,
        delivery_amount: deliveryAmount,
        return_amount: 0,
        return_processing_amount: 0
      };
      const calculator = {
        offer_id,
        product_id: productRow?.id ?? offer_id,
        price: calcPrice,
        currency_code: 'RUB',
        sellingProgram: ymProgram,
        // FBY не дублируем в FBS — иначе refresh чипов/образец пишет 37% как FBS.
        commissions: ymProgram === 'FBY'
          ? { FBO: feeCommission }
          : { FBS: feeCommission },
        acquiring: Math.round(acquiringPercent * 100) / 100,
        acquiring_amount_rub: agencyAmount,
        processing_cost: processingCost,
        logistics_cost: logisticsCost,
        volume_weight: volumeLiters,
        marketplace: 'ym',
        ...(categoryFeePercent != null ? { fee_source: 'ym_category_tariff' } : {}),
        ymTariffs: {
          FEE: {
            name: 'Размещение товара на Маркете (комиссия)',
            percent: feePercent,
            amount: feeAmountFromPercent,
            ...(categoryFeePercent != null ? { fromCategoryTariff: true } : {}),
          },
          AGENCY_COMMISSION: { name: 'Приём платежа покупателя (эквайринг)', amount: Number(agencyTariff?.amount) || 0, valueType: agencyValueType, value: agencyValueNum },
          PAYMENT_TRANSFER: {
            name: 'Перевод платежа покупателя',
            amount: paymentTransferAmount,
            valueType: paymentTransferValueType,
            value: paymentTransferValueNum,
            ...(paymentTransferPercentOverride != null ? { fromSettings: true } : {}),
          },
          DELIVERY_TO_CUSTOMER: { name: 'Доставка покупателю', amount: specialPackage ? 0 : Number(deliveryTariff?.amount) || 0, valueType: deliveryValueType, value: deliveryValueNum },
          CROSSREGIONAL_DELIVERY: { name: 'Доставка в регион/город/населённый пункт', amount: specialPackage ? 0 : Number(crossRegionalTariff?.amount) || 0, valueType: crossRegionalValueType, value: crossRegionalValueNum },
          EXPRESS_DELIVERY: { name: 'Экспресс-доставка покупателю', amount: specialPackage ? 0 : Number(expressDeliveryTariff?.amount) || 0, valueType: expressValueType, value: expressValueNum },
          SORTING: { name: 'Обработка заказа', amount: sortingTariff?.amount ?? 0 },
          MIDDLE_MILE: { name: 'Средняя миля', amount: specialPackage ? 0 : (middleMileTariff?.amount ?? 0) },
          ...(bookingAmount > 0
            ? { ITEM_BOOKING: { name: 'Бронирование товара', amount: bookingAmount } }
            : {}),
        },
        rawTariffs: tariffs.map(t => ({ type: t.type, amount: t.amount, currency: t.currency, parameters: t.parameters }))
      };

      logger.info(`[Prices Service] YM tariffs/calculate OK for ${offer_id}: program=${ymProgram} fee=${feePercent}%, acquiring=${acquiringPercent}%`);

      // Кэш — сырые тарифы API (без оверлеев из настроек интеграции).
      // Перевод платежа и скидка за раннюю отгрузку накладываются при чтении/расчёте,
      // иначе после очистки настройки в UI остаётся «запечённая» скидка в кэше.
      // FBY не пишем в общий ym-кэш: иначе mass-recalc FBS берёт 37% вместо 44%.
      if (ymProgram !== 'FBY') {
        await this._tryUpsertMpCalculatorCacheFromOffer('ym', offer_id, calculator, 'live');
      }
      this._applyYmPaymentTransferOverride(calculator, paymentTransferPercentOverride);
      this._applyYmEarlyShipmentDiscount(calculator, earlyShipmentDiscountPpOverride);

      return {
        found: true,
        calculator
      };
    } catch (error) {
      logger.error('[Prices Service] Error getting YM prices:', error);
      return {
        found: false,
        error: error.message || 'Ошибка при расчёте цен Yandex.Market'
      };
    }
  }

  /**
   * Убрать из product_mp_calculator_cache YM «запечённую» скидку за раннюю отгрузку
   * (восстановить percent из percent_before_early_shipment). Оверлеи из настроек
   * снова накладываются при getYMPrices(source=cache) / пересчёте мин. цен.
   * @returns {Promise<{ updated: number }>}
   */
  async stripYmEarlyShipmentFromCalculatorCache() {
    let updated = 0;
    let offset = 0;
    const batchSize = 200;
    for (;;) {
      let rows;
      try {
        const res = await query(
          `SELECT product_id, calculator FROM product_mp_calculator_cache
           WHERE marketplace = 'ym' AND calculator IS NOT NULL
           ORDER BY product_id
           LIMIT $1 OFFSET $2`,
          [batchSize, offset]
        );
        rows = res.rows || [];
      } catch (e) {
        if (String(e.message || '').includes('product_mp_calculator_cache') && String(e.message || '').includes('does not exist')) {
          return { updated: 0 };
        }
        throw e;
      }
      if (!rows.length) break;
      offset += rows.length;
      for (const row of rows) {
        const raw = row.calculator;
        const calculator = typeof raw === 'string' ? JSON.parse(raw) : JSON.parse(JSON.stringify(raw));
        const hadDiscount =
          calculator.early_shipment_discount_pp != null ||
          calculator.commissions?.FBS?.percent_before_early_shipment != null ||
          calculator.commissions?.FBO?.percent_before_early_shipment != null ||
          calculator.ymTariffs?.FEE?.percent_before_early_shipment != null;
        if (!hadDiscount) continue;
        this._applyYmEarlyShipmentDiscount(calculator, 0);
        await this._upsertMpCalculatorCache(row.product_id, 'ym', calculator, 'strip_early_shipment');
        updated += 1;
      }
    }
    logger.info('[Prices Service] Stripped YM early-shipment overlay from calculator cache', { updated });
    return { updated };
  }

  /**
   * Оставить только поля калькулятора, нужные для отображения в модалке (избегаем тяжёлых/циклических ссылок).
   * Для WB особенно важно: commissions, logistics_base, logistics_liter, volume_weight, logistics_cost.
   */
  _sanitizeCalculatorForStorage(calc, marketplace) {
    if (!calc || typeof calc !== 'object') return null;
    // Deep clone nested objects so later overlays (early-ship / payment transfer)
    // cannot mutate a calculator already queued for product_mp_calculator_cache.
    const cloneObj = (v) => {
      if (v == null || typeof v !== 'object') return v;
      try {
        return JSON.parse(JSON.stringify(v));
      } catch {
        return { ...v };
      }
    };
    const out = {
      commissions: cloneObj(calc.commissions) || null,
      processing_cost: calc.processing_cost,
      logistics_cost: calc.logistics_cost,
      logistics_base: calc.logistics_base,
      logistics_liter: calc.logistics_liter,
      volume_weight: calc.volume_weight,
      acquiring: calc.acquiring
    };
    if (marketplace === 'ozon') {
      if (calc.price != null && Number.isFinite(Number(calc.price))) {
        out.price = Number(calc.price);
      }
      if (calc.commission_price_basis != null && Number.isFinite(Number(calc.commission_price_basis))) {
        out.commission_price_basis = Number(calc.commission_price_basis);
      } else if (out.price != null) {
        out.commission_price_basis = out.price;
      }
      if (calc.tier_rates && typeof calc.tier_rates === 'object') {
        const le100 = Number(calc.tier_rates.le100);
        const le300 = Number(calc.tier_rates.le300);
        out.tier_rates = {
          ...(Number.isFinite(le100) && le100 > 0 ? { le100 } : {}),
          ...(Number.isFinite(le300) && le300 > 0 ? { le300 } : {}),
          ...(calc.tier_rates.source ? { source: String(calc.tier_rates.source) } : {}),
        };
      }
    }
    if (calc.processing_cost_max != null && Number.isFinite(Number(calc.processing_cost_max))) {
      out.processing_cost_max = Number(calc.processing_cost_max);
    }
    if (calc.logistics_cost_max != null && Number.isFinite(Number(calc.logistics_cost_max))) {
      out.logistics_cost_max = Number(calc.logistics_cost_max);
    }
    if (calc.logistics_cost_fbs != null && Number.isFinite(Number(calc.logistics_cost_fbs))) {
      out.logistics_cost_fbs = Number(calc.logistics_cost_fbs);
    }
    if (calc.logistics_cost_fbo != null && Number.isFinite(Number(calc.logistics_cost_fbo))) {
      out.logistics_cost_fbo = Number(calc.logistics_cost_fbo);
    }
    if (calc.logistics_base_fbo != null && Number.isFinite(Number(calc.logistics_base_fbo))) {
      out.logistics_base_fbo = Number(calc.logistics_base_fbo);
    }
    if (calc.logistics_liter_fbo != null && Number.isFinite(Number(calc.logistics_liter_fbo))) {
      out.logistics_liter_fbo = Number(calc.logistics_liter_fbo);
    }
    if (calc.logistics_base_fbs != null && Number.isFinite(Number(calc.logistics_base_fbs))) {
      out.logistics_base_fbs = Number(calc.logistics_base_fbs);
    }
    if (calc.logistics_liter_fbs != null && Number.isFinite(Number(calc.logistics_liter_fbs))) {
      out.logistics_liter_fbs = Number(calc.logistics_liter_fbs);
    }
    for (const key of [
      'logistics_coef',
      'logistics_coef_fbo',
      'logistics_coef_fbs',
      'logistics_raw_base',
      'logistics_raw_liter',
      'logistics_raw_base_fbo',
      'logistics_raw_liter_fbo',
      'logistics_raw_base_fbs',
      'logistics_raw_liter_fbs',
      'logistics_localization_index',
    ]) {
      if (calc[key] != null && Number.isFinite(Number(calc[key]))) {
        out[key] = Number(calc[key]);
      }
    }
    if (calc.logistics_cost_fbo_max != null && Number.isFinite(Number(calc.logistics_cost_fbo_max))) {
      out.logistics_cost_fbo_max = Number(calc.logistics_cost_fbo_max);
    }
    if (calc.logistics_cost_api != null && Number.isFinite(Number(calc.logistics_cost_api))) {
      out.logistics_cost_api = Number(calc.logistics_cost_api);
    }
    if (calc.logistics_learned && typeof calc.logistics_learned === 'object') {
      out.logistics_learned = cloneObj(calc.logistics_learned);
    }
    if (calc.brand_promotion_percent != null && !isNaN(Number(calc.brand_promotion_percent))) {
      out.brand_promotion_percent = Number(calc.brand_promotion_percent);
    }
    if (calc.brand_promotion_source) {
      out.brand_promotion_source = String(calc.brand_promotion_source);
    }
    if (calc.ads_promotion_percent != null && !isNaN(Number(calc.ads_promotion_percent))) {
      out.ads_promotion_percent = Number(calc.ads_promotion_percent);
    }
    if (calc.ads_promotion_source) {
      out.ads_promotion_source = String(calc.ads_promotion_source);
    }
    if (marketplace === 'ym' && calc.ymTariffs) out.ymTariffs = cloneObj(calc.ymTariffs);
    if (marketplace === 'ym' && calc.sellingProgram) {
      out.sellingProgram = String(calc.sellingProgram).toUpperCase();
    }
    if (marketplace === 'ym' && calc.early_shipment_discount_pp != null && !isNaN(Number(calc.early_shipment_discount_pp))) {
      const pp = Number(calc.early_shipment_discount_pp);
      if (pp > 0) out.early_shipment_discount_pp = pp;
    }
    if (!out.commissions || typeof out.commissions !== 'object') return null;
    return out;
  }

  /**
   * Сохранить пачку рассчитанных минимальных цен в БД (массив { productId, ozon?, wb?, ym? })
   */
  async saveBulkPrices(pricesList) {
    if (!Array.isArray(pricesList) || pricesList.length === 0) return;
    const saveIf = async (productId, marketplace, price, details, scheme) => {
      if (price == null || isNaN(Number(price)) || Number(price) < 0) return;
      const sanitized = this._sanitizeCalculatorForStorage(details, marketplace) || details;
      await this.saveProductMarketplacePrice(
        productId,
        marketplace,
        Number(price),
        sanitized,
        scheme ? { scheme } : {}
      );
    };
    for (const item of pricesList) {
      const productId = item.productId ?? item.product_id;
      if (productId == null) continue;

      const ozonHasScheme = item.ozonFbs != null || item.ozonFbo != null;
      await saveIf(productId, 'ozon', item.ozonFbs, item.ozonDetailsFbs ?? item.ozonDetails ?? item.ozon_details, 'FBS');
      await saveIf(productId, 'ozon', item.ozonFbo, item.ozonDetailsFbo ?? item.ozonDetails ?? item.ozon_details, 'FBO');
      if (!ozonHasScheme) {
        await saveIf(productId, 'ozon', item.ozon, item.ozonDetails ?? item.ozon_details, null);
      }

      const wbHasScheme = item.wbFbs != null || item.wbFbo != null;
      await saveIf(productId, 'wb', item.wbFbs, item.wbDetailsFbs ?? item.wbDetails ?? item.wb_details, 'FBS');
      await saveIf(productId, 'wb', item.wbFbo, item.wbDetailsFbo ?? item.wbDetails ?? item.wb_details, 'FBO');
      if (!wbHasScheme) {
        await saveIf(productId, 'wb', item.wb, item.wbDetails ?? item.wb_details, null);
      }

      const ymHasScheme = item.ymFbs != null || item.ymFbo != null;
      await saveIf(productId, 'ym', item.ymFbs, item.ymDetailsFbs ?? item.ymDetails ?? item.ym_details, 'FBS');
      await saveIf(productId, 'ym', item.ymFbo, item.ymDetailsFbo ?? item.ymDetails ?? item.ym_details, 'FBO');
      if (!ymHasScheme) {
        await saveIf(productId, 'ym', item.ym, item.ymDetails ?? item.ym_details, null);
      }
    }
    logger.info(`[Prices Service] Saved bulk prices for ${pricesList.length} products`);
  }

  /**
   * Сохранить фактическую цену / цену до скидки / % скидки / макс. цену по МП.
   * @param {Array<{ productId, marketplace, sellingPrice?, priceBeforeDiscount?, discountPercent?, maxPrice? }>} items
   */
  async saveCommercialPrices(items) {
    if (!Array.isArray(items) || items.length === 0) return { saved: 0 };
    let saved = 0;
    for (const item of items) {
      const productId = Number(item.productId ?? item.product_id);
      const marketplace = String(item.marketplace || '').trim().toLowerCase();
      if (!Number.isFinite(productId) || productId < 1) continue;
      if (!['ozon', 'wb', 'ym'].includes(marketplace)) continue;

      const hasSelling = item.sellingPrice !== undefined || item.selling_price !== undefined;
      const hasBefore =
        item.priceBeforeDiscount !== undefined || item.price_before_discount !== undefined;
      const hasDiscount =
        item.discountPercent !== undefined || item.discount_percent !== undefined;
      const hasMax = item.maxPrice !== undefined || item.max_price !== undefined;
      const hasActiveScheme =
        item.activePriceScheme !== undefined || item.active_price_scheme !== undefined;
      if (!hasSelling && !hasBefore && !hasDiscount && !hasMax && !hasActiveScheme) continue;

      const parseOpt = (v) => {
        if (v === null || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      };

      const sellingRaw = parseOpt(item.sellingPrice ?? item.selling_price);
      const beforeRaw = parseOpt(item.priceBeforeDiscount ?? item.price_before_discount);
      const discountRaw = parseOpt(item.discountPercent ?? item.discount_percent);
      const maxRaw = parseOpt(item.maxPrice ?? item.max_price);

      // Убедимся, что строка МП существует (min_price NOT NULL — ставим 0, если ещё не считали).
      await query(
        `INSERT INTO product_marketplace_prices (product_id, marketplace, min_price, updated_at)
         VALUES ($1, $2, 0, CURRENT_TIMESTAMP)
         ON CONFLICT (product_id, marketplace) DO NOTHING`,
        [productId, marketplace]
      );

      let prevSelling = null;
      let prevMin = null;
      let profileId = null;
      if (hasSelling && sellingRaw !== undefined) {
        try {
          const prev = await query(
            `SELECT pmp.selling_price, pmp.min_price, p.profile_id
             FROM product_marketplace_prices pmp
             JOIN products p ON p.id = pmp.product_id
             WHERE pmp.product_id = $1 AND pmp.marketplace = $2`,
            [productId, marketplace]
          );
          prevSelling =
            prev.rows?.[0]?.selling_price != null ? Number(prev.rows[0].selling_price) : null;
          prevMin = prev.rows?.[0]?.min_price != null ? Number(prev.rows[0].min_price) : null;
          profileId = prev.rows?.[0]?.profile_id ?? null;
        } catch {
          /* ignore */
        }
      }

      const sets = [];
      const params = [];
      let i = 1;

      const clearProductStrategy =
        item.clearProductStrategy === true ||
        item.clear_product_strategy === true ||
        item.disableStrategy === true;
      if (clearProductStrategy || (hasSelling && sellingRaw != null)) {
        try {
          const { clearProductPricingStrategy } = await import('./pricingStrategy.service.js');
          // Снимаем правило на этот МП; общую привязку товара не трогаем — остальные МП остаются.
          await clearProductPricingStrategy(productId, { marketplace });
          if (clearProductStrategy) {
            await clearProductPricingStrategy(productId);
          }
        } catch (e) {
          logger.warn('[Prices Service] clear product strategy on manual save failed', {
            productId,
            marketplace,
            error: e?.message || e,
          });
        }
      }

      if (hasSelling && sellingRaw !== undefined) {
        sets.push(`selling_price = $${i++}`);
        params.push(sellingRaw == null ? null : Number(sellingRaw).toFixed(2));
        sets.push(`selling_price_manual = $${i++}`);
        params.push(sellingRaw != null);
        if (sellingRaw != null) {
          sets.push(`pricing_strategy_id = NULL`);
          sets.push(`strategy_details = $${i++}::jsonb`);
          params.push(
            JSON.stringify({
              mode: 'manual',
              reason: 'manual_selling_price',
              sellingPrice: sellingRaw,
            })
          );
        }
      }
      if (hasBefore && beforeRaw !== undefined) {
        sets.push(`price_before_discount = $${i++}`);
        params.push(beforeRaw == null ? null : Number(beforeRaw).toFixed(2));
      }
      if (hasDiscount && discountRaw !== undefined) {
        let d = discountRaw;
        if (d != null) {
          d = Math.max(0, Math.min(99.99, d));
        }
        sets.push(`discount_percent = $${i++}`);
        params.push(d == null ? null : Number(d).toFixed(2));
      }
      if (hasMax && maxRaw !== undefined) {
        sets.push(`max_price = $${i++}`);
        params.push(maxRaw == null ? null : Number(maxRaw).toFixed(2));
      }
      if (hasActiveScheme) {
        const raw = item.activePriceScheme ?? item.active_price_scheme;
        const scheme =
          raw == null || raw === ''
            ? null
            : String(raw).trim().toLowerCase() === 'fbs'
              ? 'fbs'
              : String(raw).trim().toLowerCase() === 'fbo'
                ? 'fbo'
                : undefined;
        if (scheme !== undefined) {
          sets.push(`active_price_scheme = $${i++}`);
          params.push(scheme);
          try {
            const floors = await query(
              `SELECT min_price, min_price_fbs, min_price_fbo
               FROM product_marketplace_prices
               WHERE product_id = $1 AND marketplace = $2`,
              [productId, marketplace]
            );
            const row = floors.rows?.[0];
            if (row) {
              const { primaryMinForActiveScheme } = await import('../utils/pricePushSettings.js');
              const nextMin = primaryMinForActiveScheme({
                marketplace,
                activePriceScheme: scheme,
                minPrice: row.min_price,
                minPriceFbs: row.min_price_fbs,
                minPriceFbo: row.min_price_fbo,
              });
              if (nextMin != null) {
                sets.push(`min_price = $${i++}`);
                params.push(Number(nextMin).toFixed(2));
              }
            }
          } catch (floorErr) {
            if (!String(floorErr?.message || '').includes('min_price_f')) throw floorErr;
          }
        }
      }
      if (!sets.length) continue;
      sets.push('updated_at = CURRENT_TIMESTAMP');
      params.push(productId, marketplace);
      await query(
        `UPDATE product_marketplace_prices
         SET ${sets.join(', ')}
         WHERE product_id = $${i++} AND marketplace = $${i}`,
        params
      );
      if (hasSelling && sellingRaw !== undefined) {
        try {
          const { logMarketplacePriceChange } = await import(
            './marketplacePriceChanges.service.js'
          );
          await logMarketplacePriceChange({
            productId,
            marketplace,
            source: 'manual',
            reason: 'Ручное изменение фактической цены',
            minPriceBefore: prevMin,
            minPriceAfter: prevMin,
            sellingPriceBefore: prevSelling,
            sellingPriceAfter: sellingRaw,
            profileId,
            meta: { mode: 'manual', reason: 'manual_selling_price' },
          });
        } catch {
          /* ignore history errors */
        }
      }
      saved += 1;
    }
    logger.info(`[Prices Service] Saved commercial prices: ${saved} rows`);
    return { saved };
  }

  /**
   * Сохранить рассчитанную минимальную цену и детали расчёта по маркетплейсу в БД.
   * @param {object|null} [calculationDetails]
   * @param {{ scheme?: string, alsoPrimary?: boolean }} [opts]
   *   scheme — FBS/FBO → колонки; DBS/EDBS/CNC/RFBS/BOOKING → scheme_min_prices JSONB;
   *   alsoPrimary (default true) — синхронизировать legacy min_price (Ozon/YM←FBS, WB←FBO).
   */
  async saveProductMarketplacePrice(productId, marketplace, minPrice, calculationDetails = null, opts = {}) {
    if (minPrice == null || isNaN(Number(minPrice)) || Number(minPrice) < 0) return;
    const num = Number(minPrice).toFixed(2);
    const toStore = calculationDetails != null && typeof calculationDetails === 'object'
      ? (this._sanitizeCalculatorForStorage(calculationDetails, marketplace) || calculationDetails)
      : null;
    const scheme = String(opts.scheme || '').toUpperCase();
    const alsoPrimary = opts.alsoPrimary !== false;
    const mp = String(marketplace || '').toLowerCase();
    const isPrimaryScheme =
      (mp === 'wb' && (scheme === 'FBO' || !scheme)) ||
      (mp !== 'wb' && (scheme === 'FBS' || !scheme));
    const logPrimaryMin = !scheme || (alsoPrimary && isPrimaryScheme);

    let prevMin = null;
    let prevSelling = null;
    let profileId = null;
    let prevDetails = null;
    let productInputs = null;
    if (logPrimaryMin) {
      try {
        const prev = await query(
          `SELECT pmp.min_price, pmp.selling_price,
                  pmp.min_price_fbs, pmp.min_price_fbo,
                  pmp.calculation_details,
                  pmp.calculation_details_fbs, pmp.calculation_details_fbo,
                  p.profile_id, p.cost, p.additional_expenses, p.min_price AS markup,
                  p.min_profit_ozon, p.min_profit_wb, p.min_profit_ym,
                  p.user_category_id,
                  p.buyout_rate, p.buyout_rate_ozon, p.buyout_rate_wb, p.buyout_rate_ym
           FROM product_marketplace_prices pmp
           JOIN products p ON p.id = pmp.product_id
           WHERE pmp.product_id = $1 AND pmp.marketplace = $2`,
          [productId, marketplace]
        );
        const row = prev.rows?.[0];
        if (row) {
          if (scheme === 'FBS') {
            prevMin = row.min_price_fbs != null ? Number(row.min_price_fbs) : (row.min_price != null ? Number(row.min_price) : null);
            prevDetails = row.calculation_details_fbs || row.calculation_details || null;
          } else if (scheme === 'FBO') {
            prevMin = row.min_price_fbo != null ? Number(row.min_price_fbo) : (row.min_price != null ? Number(row.min_price) : null);
            prevDetails = row.calculation_details_fbo || row.calculation_details || null;
          } else {
            prevMin = row.min_price != null ? Number(row.min_price) : null;
            prevDetails = row.calculation_details || null;
          }
          prevSelling = row.selling_price != null ? Number(row.selling_price) : null;
          profileId = row.profile_id ?? null;
          const mpKey = String(marketplace || '').toLowerCase();
          const markupMp =
            mpKey === 'ozon'
              ? row.min_profit_ozon
              : mpKey === 'wb'
                ? row.min_profit_wb
                : mpKey === 'ym'
                  ? row.min_profit_ym
                  : null;
          productInputs = {
            cost: row.cost,
            additionalExpenses: row.additional_expenses,
            minMarkup: markupMp != null && markupMp !== '' ? markupMp : row.markup,
            buyout:
              mpKey === 'ozon'
                ? row.buyout_rate_ozon
                : mpKey === 'wb'
                  ? row.buyout_rate_wb
                  : mpKey === 'ym'
                    ? row.buyout_rate_ym
                    : row.buyout_rate,
            userCategoryId: row.user_category_id,
            min_price: row.markup,
            min_profit_ozon: row.min_profit_ozon,
            min_profit_wb: row.min_profit_wb,
            min_profit_ym: row.min_profit_ym,
          };
        } else {
          const p = await query(
            `SELECT profile_id, cost, additional_expenses, min_price AS markup,
                    min_profit_ozon, min_profit_wb, min_profit_ym, user_category_id,
                    buyout_rate, buyout_rate_ozon, buyout_rate_wb, buyout_rate_ym
             FROM products WHERE id = $1`,
            [productId]
          );
          const prow = p.rows?.[0];
          profileId = prow?.profile_id ?? null;
          if (prow) {
            const mpKey = String(marketplace || '').toLowerCase();
            const markupMp =
              mpKey === 'ozon'
                ? prow.min_profit_ozon
                : mpKey === 'wb'
                  ? prow.min_profit_wb
                  : mpKey === 'ym'
                    ? prow.min_profit_ym
                    : null;
            productInputs = {
              cost: prow.cost,
              additionalExpenses: prow.additional_expenses,
              minMarkup: markupMp != null && markupMp !== '' ? markupMp : prow.markup,
              buyout:
                mpKey === 'ozon'
                  ? prow.buyout_rate_ozon
                  : mpKey === 'wb'
                    ? prow.buyout_rate_wb
                    : mpKey === 'ym'
                      ? prow.buyout_rate_ym
                      : prow.buyout_rate,
              userCategoryId: prow.user_category_id,
              min_price: prow.markup,
              min_profit_ozon: prow.min_profit_ozon,
              min_profit_wb: prow.min_profit_wb,
              min_profit_ym: prow.min_profit_ym,
            };
          }
        }
      } catch {
        /* журнал не должен ломать сохранение */
      }
    }

    if (productInputs && profileId) {
      try {
        const { parsePricePushSettings } = await import('../utils/pricePushSettings.js');
        const { resolveMarketplaceMinProfit } = await import('../utils/marketplaceMinProfit.js');
        const pref = await query('SELECT price_push_settings FROM profiles WHERE id = $1 LIMIT 1', [profileId]);
        const rules = parsePricePushSettings(pref.rows?.[0]?.price_push_settings).minMarkupRules;
        if (rules?.length) {
          productInputs.minMarkup = resolveMarketplaceMinProfit(
            {
              id: productId,
              cost: productInputs.cost,
              user_category_id: productInputs.userCategoryId,
              min_price: productInputs.min_price,
              min_profit_ozon: productInputs.min_profit_ozon,
              min_profit_wb: productInputs.min_profit_wb,
              min_profit_ym: productInputs.min_profit_ym,
              profileMinMarkupRules: rules,
            },
            marketplace,
            productInputs.minMarkup
          );
        }
      } catch {
        /* оставляем наценку с карточки */
      }
    }

    if (toStore != null && productInputs) {
      toStore._inputs = {
        ...(toStore._inputs && typeof toStore._inputs === 'object' ? toStore._inputs : {}),
        cost: productInputs.cost,
        additionalExpenses: productInputs.additionalExpenses,
        minMarkup: productInputs.minMarkup,
        buyout: productInputs.buyout,
        scheme: scheme || null,
      };
    }
    const detailsJson = toStore != null ? JSON.stringify(toStore) : null;

    const extraSchemeKey = ['DBS', 'EDBS', 'CNC', 'RFBS', 'BOOKING'].includes(scheme)
      ? scheme.toLowerCase()
      : null;

    let activePriceScheme = null;
    if (scheme === 'FBS' || scheme === 'FBO') {
      try {
        const schemeRow = await query(
          `SELECT active_price_scheme
           FROM product_marketplace_prices
           WHERE product_id = $1 AND marketplace = $2`,
          [productId, marketplace]
        );
        activePriceScheme = schemeRow.rows?.[0]?.active_price_scheme ?? null;
      } catch (schemeErr) {
        if (!String(schemeErr?.message || '').includes('active_price_scheme')) throw schemeErr;
      }
    }
    const { schemeWritesPrimaryMin } = await import('../utils/pricePushSettings.js');
    const writePrimary =
      alsoPrimary &&
      (scheme === 'FBS' || scheme === 'FBO'
        ? schemeWritesPrimaryMin(marketplace, scheme, activePriceScheme)
        : isPrimaryScheme);

    try {
      if (scheme === 'FBS' || scheme === 'FBO') {
        const priceCol = scheme === 'FBS' ? 'min_price_fbs' : 'min_price_fbo';
        const detailsCol = scheme === 'FBS' ? 'calculation_details_fbs' : 'calculation_details_fbo';
        if (writePrimary) {
          await query(
            `INSERT INTO product_marketplace_prices
               (product_id, marketplace, min_price, calculation_details, ${priceCol}, ${detailsCol}, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, $3, $4::jsonb, CURRENT_TIMESTAMP)
             ON CONFLICT (product_id, marketplace) DO UPDATE SET
               min_price = $3,
               calculation_details = $4::jsonb,
               ${priceCol} = $3,
               ${detailsCol} = $4::jsonb,
               updated_at = CURRENT_TIMESTAMP`,
            [productId, marketplace, num, detailsJson]
          );
        } else {
          // PG проверяет NOT NULL на INSERT до ON CONFLICT — min_price обязателен в VALUES.
          // На конфликте legacy min_price не трогаем (это «вторая» схема).
          await query(
            `INSERT INTO product_marketplace_prices
               (product_id, marketplace, min_price, ${priceCol}, ${detailsCol}, updated_at)
             VALUES ($1, $2, $3, $3, $4::jsonb, CURRENT_TIMESTAMP)
             ON CONFLICT (product_id, marketplace) DO UPDATE SET
               ${priceCol} = $3,
               ${detailsCol} = $4::jsonb,
               updated_at = CURRENT_TIMESTAMP`,
            [productId, marketplace, num, detailsJson]
          );
        }
      } else if (extraSchemeKey) {
        const entry = JSON.stringify({
          min: Number(num),
          details: toStore,
          updatedAt: new Date().toISOString(),
        });
        await query(
          `INSERT INTO product_marketplace_prices
             (product_id, marketplace, min_price, scheme_min_prices, updated_at)
           VALUES ($1, $2, $3, jsonb_build_object($4::text, $5::jsonb), CURRENT_TIMESTAMP)
           ON CONFLICT (product_id, marketplace) DO UPDATE SET
             scheme_min_prices = COALESCE(product_marketplace_prices.scheme_min_prices, '{}'::jsonb)
               || jsonb_build_object($4::text, $5::jsonb),
             updated_at = CURRENT_TIMESTAMP`,
          [productId, marketplace, num, extraSchemeKey, entry]
        );
      } else {
        await query(
          `INSERT INTO product_marketplace_prices (product_id, marketplace, min_price, calculation_details, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, CURRENT_TIMESTAMP)
           ON CONFLICT (product_id, marketplace) DO UPDATE SET min_price = $3, calculation_details = $4::jsonb, updated_at = CURRENT_TIMESTAMP`,
          [productId, marketplace, num, detailsJson]
        );
      }
    } catch (err) {
      if (
        err.message &&
        (err.message.includes('calculation_details') ||
          err.message.includes('min_price_fbs') ||
          err.message.includes('min_price_fbo') ||
          err.message.includes('scheme_min_prices'))
      ) {
        await query(
          `INSERT INTO product_marketplace_prices (product_id, marketplace, min_price, updated_at)
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
           ON CONFLICT (product_id, marketplace) DO UPDATE SET min_price = $3, updated_at = CURRENT_TIMESTAMP`,
          [productId, marketplace, num]
        );
        logger.warn('[Prices Service] Scheme/details columns missing — run migration 156/270. Saved min_price only.');
      } else {
        throw err;
      }
    }

    if (logPrimaryMin) {
      try {
        const {
          logMarketplacePriceChange,
          extractMinPriceDrivers,
          diffMinPriceDrivers,
          formatMinRecalcReason,
        } = await import('./marketplacePriceChanges.service.js');
        const driverChanges = diffMinPriceDrivers(
          extractMinPriceDrivers(prevDetails, { marketplace, scheme }),
          extractMinPriceDrivers(toStore, {
            marketplace,
            scheme,
            ...(productInputs || {}),
          })
        );
        await logMarketplacePriceChange({
          productId,
          marketplace,
          source: 'min_recalc',
          reason: formatMinRecalcReason(driverChanges),
          minPriceBefore: prevMin,
          minPriceAfter: Number(num),
          sellingPriceBefore: prevSelling,
          sellingPriceAfter: prevSelling,
          profileId,
          meta: {
            source: 'min_recalc',
            scheme: scheme || null,
            driverChanges,
            minPriceBefore: prevMin,
            minPriceAfter: Number(num),
          },
        });
      } catch {
        /* журнал не должен ломать сохранение */
      }
    }
  }

  /**
   * Получить сохранённые минимальные цены по списку product_id
   * @returns {Promise<Record<string, { ozon?: number, wb?: number, ym?: number }>>}
   */
  async getStoredPricesByProductIds(productIds) {
    if (!productIds?.length) return {};
    const ids = productIds.map(id => Number(id)).filter(n => !isNaN(n) && n > 0);
    if (!ids.length) return {};
    try {
      const result = await query(
        'SELECT product_id, marketplace, min_price FROM product_marketplace_prices WHERE product_id = ANY($1)',
        [ids]
      );
      const byProduct = {};
      result.rows.forEach(row => {
        const key = String(row.product_id);
        if (!byProduct[key]) byProduct[key] = {};
        const price = row.min_price != null ? parseFloat(row.min_price) : null;
        if (row.marketplace === 'ozon') byProduct[key].ozon = price;
        else if (row.marketplace === 'wb') byProduct[key].wb = price;
        else if (row.marketplace === 'ym') byProduct[key].ym = price;
      });
      return byProduct;
    } catch (err) {
      logger.warn('[Prices Service] getStoredPricesByProductIds failed (table may not exist):', err.message);
      return {};
    }
  }

  /**
   * Мин. цены доп. схем (DBS/EDBS/C&C/…), если включены в профиле.
   * Не затрагивает FBS/FBO.
   */
  async _saveEnabledExtraSchemeMinPrices({
    productId,
    marketplace,
    basePrice,
    calculator,
    product,
    profit,
    taxProfile,
    wbAcquiringPercent = null,
    wbGemServicesPercent = null,
    sppPercent = null,
    profileId = null,
  }) {
    const pid = profileId != null ? Number(profileId) : null;
    if (!Number.isFinite(pid) || pid <= 0 || !calculator) return;
    let flags = {};
    try {
      const r = await query(
        `SELECT dbs_enabled, edbs_enabled, cnc_enabled, rfbs_enabled, booking_enabled
         FROM profiles WHERE id = $1 LIMIT 1`,
        [pid]
      );
      flags = r.rows?.[0] || {};
    } catch {
      return;
    }
    const schemes = [];
    if (flags.dbs_enabled === true) schemes.push('DBS');
    if (flags.edbs_enabled === true) schemes.push('EDBS');
    if (flags.cnc_enabled === true) schemes.push('CNC');
    if (flags.rfbs_enabled === true) schemes.push('RFBS');
    if (flags.booking_enabled === true) schemes.push('BOOKING');
    if (!schemes.length) return;

    for (const scheme of schemes) {
      try {
        const price = calculateMinPrice(
          basePrice,
          calculator,
          marketplace,
          profit,
          product,
          wbAcquiringPercent,
          wbGemServicesPercent,
          taxProfile,
          scheme,
          sppPercent
        );
        if (price == null) continue;
        await this.saveProductMarketplacePrice(
          productId,
          marketplace,
          price,
          { ...calculator, price_scheme: scheme },
          { scheme, alsoPrimary: false }
        );
      } catch (e) {
        logger.warn('[Prices Service] extra scheme min price failed', {
          productId,
          marketplace,
          scheme,
          error: e?.message,
        });
      }
    }
  }

  /**
   * Пересчитать и сохранить минимальные цены для одного товара.
   * Использовать в течение дня при изменении карточки (себестоимость, габариты, категория и т.д.):
   * по умолчанию запрашиваются актуальные данные MP (live); ночной массовый прогон строится на кэше после обновления комиссий.
   * @param {{ useCalculatorCache?: boolean, skipBuyoutSync?: boolean }} [options]
   *   useCalculatorCache — только product_mp_calculator_cache (без HTTP к MP на этот вызов)
   *   skipBuyoutSync — не обновлять % выкупа из API МП перед расчётом
   */
  async recalculateAndSaveForProduct(productId, options = {}) {
    const errors = {};
    const updatedMarketplaces = [];
    const markPriced = (mp) => {
      if (mp && !updatedMarketplaces.includes(mp)) updatedMarketplaces.push(mp);
    };
    const productsRepo = repositoryFactory.getProductsRepository();
    const categoryMappingsRepo = repositoryFactory.getCategoryMappingsRepository();
    const product = await productsRepo.findById(productId);
    if (!product) return { errors: {}, updatedMarketplaces: [] };

    // Налог/НДС: организация товара → scope (X-Organization-Id) → единственная org профиля
    const scopeOrgId = options.integrationScope?.organizationId;
    let taxOrgId =
      product.organization_id ??
      product.organizationId ??
      (scopeOrgId != null && String(scopeOrgId).trim() !== '' ? scopeOrgId : null);
    try {
      const orgsRepo = repositoryFactory.getOrganizationsRepository();
      let org = null;
      if (taxOrgId) {
        org = await orgsRepo.findById(taxOrgId);
      }
      if (!org) {
        const profileId = product.profile_id ?? product.profileId ?? options.integrationScope?.profileId ?? null;
        const list = await orgsRepo.findAll(profileId != null && profileId !== '' ? { profileId } : {});
        if (Array.isArray(list) && list.length === 1) {
          org = list[0];
          taxOrgId = org.id;
        }
      }
      if (org) {
        product.organization_tax_system = org.tax_system ?? product.organization_tax_system ?? null;
        product.organization_vat = org.vat ?? product.organization_vat ?? null;
        if (!product.organization_id && !product.organizationId && taxOrgId) {
          product.organization_id = taxOrgId;
          product.organizationId = taxOrgId;
        }
        logger.info(
          `[Prices Service] tax profile for product ${productId}: org=${taxOrgId}, tax_system=${product.organization_tax_system || 'null'}, vat=${product.organization_vat || 'null'}`
        );
      } else {
        logger.warn(
          `[Prices Service] no org tax profile for product ${productId} (organization_id=${product.organization_id ?? 'null'}, scopeOrg=${scopeOrgId ?? 'null'})`
        );
      }
    } catch (e) {
      logger.warn('[Prices Service] org tax profile for recalc:', e.message);
    }

    let costPart = Number(product.cost ?? product.price ?? product.base_price ?? 0) || 0;
    // Dropship: мин. цена от фактического поставщика со свободным остатком.
    try {
      const { isProfileSupplierSyncEnabled } = await import('../utils/profileSupplierSync.js');
      const profId = Number(
        options.integrationScope?.profileId ?? product.profile_id ?? product.profileId
      );
      let allowSupplier = true;
      if (Number.isFinite(profId) && profId > 0) {
        const pref = await query(
          'SELECT supplier_sync_enabled FROM profiles WHERE id = $1 LIMIT 1',
          [profId]
        );
        allowSupplier = isProfileSupplierSyncEnabled(pref.rows?.[0] || {});
      }
      if (allowSupplier && product.product_type !== 'kit') {
        const { getEffectiveSupplierCost } = await import('./effectiveSupplierCost.service.js');
        const effective = await getEffectiveSupplierCost(productId);
        if (effective != null && Number.isFinite(effective) && effective > 0) {
          const cardCost = Number(product.cost);
          if (!Number.isFinite(cardCost) || cardCost <= 0) {
            costPart = effective;
          } else {
            const mirror = await query(
              `SELECT 1 FROM supplier_stocks
                WHERE product_id = $1 AND price IS NOT NULL
                  AND ABS(CAST(price AS NUMERIC) - $2::numeric) < 0.02
                LIMIT 1`,
              [productId, cardCost]
            );
            // Карточка совпадает с прайсом поставщика — ведём от фактического свободного.
            // Уникальная ручная себестоимость не трогаем.
            if (mirror.rows?.length) costPart = effective;
          }
        }
      }
    } catch (e) {
      logger.warn('[Prices Service] effective supplier cost:', e?.message || e);
    }
    const addExp = Number(product.additional_expenses ?? product.additionalExpenses ?? 0) || 0;
    const basePrice = costPart + addExp;
    const integrationScope = {
      profileId:
        options.integrationScope?.profileId ?? product.profile_id ?? product.profileId ?? null,
      organizationId:
        options.integrationScope?.organizationId ??
        product.organization_id ??
        product.organizationId ??
        null,
    };
    const mpOpts = {
      ...(options.useCalculatorCache ? { source: 'cache' } : {}),
      integrationScope,
    };

    let productForProfit = product;
    try {
      const pid = Number(integrationScope.profileId);
      if (Number.isFinite(pid) && pid > 0) {
        const { parsePricePushSettings } = await import('../utils/pricePushSettings.js');
        const pref = await query('SELECT price_push_settings FROM profiles WHERE id = $1 LIMIT 1', [pid]);
        const rules = parsePricePushSettings(pref.rows?.[0]?.price_push_settings).minMarkupRules;
        if (rules?.length) {
          productForProfit = { ...product, profileMinMarkupRules: rules };
        }
      }
    } catch (e) {
      logger.warn('[Prices Service] load min markup rules failed', e?.message || e);
    }

    const minProfitDefault = resolveMarketplaceMinProfit(productForProfit, null, 50);
    if (basePrice <= 0) {
      errors.wb = 'Нет себестоимости для расчёта минимальной цены WB.';
      return { errors, updatedMarketplaces: [] };
    }

    let wbAcquiringPercent = null;
    let wbGemServicesPercent = null;
    let wbSppPercent = null;
    let ozonSppPercent = null;
    let ymSppPercent = null;
    try {
      const wb = await integrationsService.getMarketplaceConfig('wildberries', integrationScope);
      wbAcquiringPercent = wb?.acquiring_percent != null ? Number(wb.acquiring_percent) : null;
      wbGemServicesPercent = wb?.gem_services_percent != null ? Number(wb.gem_services_percent) : null;
      if (wb?.spp_percent != null && wb.spp_percent !== '') {
        const n = Number(wb.spp_percent);
        wbSppPercent = Number.isFinite(n) && n >= 0 ? n : null;
      }
    } catch (e) {
      logger.warn('[Prices Service] WB settings for recalc:', e.message);
    }

    let ozonAcquiringPercent = null;
    try {
      const ozonCfg = await integrationsService.getMarketplaceConfig('ozon', integrationScope);
      if (ozonCfg?.acquiring_percent != null && ozonCfg.acquiring_percent !== '') {
        const n = Number(ozonCfg.acquiring_percent);
        if (Number.isFinite(n) && n >= 0) ozonAcquiringPercent = n;
      }
      if (ozonCfg?.spp_percent != null && ozonCfg.spp_percent !== '') {
        const n = Number(ozonCfg.spp_percent);
        ozonSppPercent = Number.isFinite(n) && n >= 0 ? n : null;
      }
    } catch (e) {
      logger.warn('[Prices Service] Ozon settings for recalc:', e.message);
    }

    try {
      const ymCfg = await integrationsService.getMarketplaceConfig('yandex', integrationScope);
      if (ymCfg?.spp_percent != null && ymCfg.spp_percent !== '') {
        const n = Number(ymCfg.spp_percent);
        ymSppPercent = Number.isFinite(n) && n >= 0 ? n : null;
      }
    } catch (e) {
      logger.warn('[Prices Service] YM settings for recalc:', e.message);
    }

    const mappings = await categoryMappingsRepo.findAll({ productId });
    const skuOzon = normalizeMarketplaceSku(product.sku_ozon) || normalizeMarketplaceSku(product.sku);
    const skuWb =
      resolveWbVendorOfferId(product) || resolveWbNmId(product) || normalizeMarketplaceSku(product.sku_wb) || normalizeMarketplaceSku(product.sku);
    const skuYm = normalizeMarketplaceSku(product.sku_ym) || normalizeMarketplaceSku(product.sku);
    const wbMapping = mappings.find(m => m.marketplace === 'wb' || m.marketplace === 'wildberries');
    const ymMapping = mappings.find(m => m.marketplace === 'ym' || m.marketplace === 'yandex');
    const wbCategoryId = wbMapping?.category_id ?? null;
    const ymCategoryId = ymMapping?.category_id ?? null;
    const ymUserCategoryId = !ymCategoryId && product.user_category_id ? product.user_category_id : null;

    let wbWarehouseName = null;
    try {
      const warehouses = await readData('warehouses') || [];
      const main = Array.isArray(warehouses) ? warehouses.find(w => w.type === 'warehouse' && w.wbWarehouseName) : null;
      wbWarehouseName = main?.wbWarehouseName || null;
      if (!wbWarehouseName) {
        const whRow = await query(
          `SELECT wb_warehouse_name FROM warehouses WHERE main_warehouse_id IS NULL AND type = 'warehouse' LIMIT 1`
        );
        const fromDb = whRow.rows[0]?.wb_warehouse_name;
        if (fromDb && String(fromDb).trim()) wbWarehouseName = String(fromDb).trim();
      }
    } catch (e) {}

    if (skuOzon) {
      try {
        const ozonResult = await this.getOzonPrices(skuOzon, mpOpts);
        const data = ozonResult?.data ?? ozonResult;
        if (data?.found && data?.calculator) {
          const calculator = await this._enrichOzonCalculatorForMinPrice(data.calculator, {
            productId,
            brandId: product.brand_id ?? product.brandId,
            offerId: skuOzon,
            integrationScope,
          });
          if (!hasUsableCommissionPercent(calculator, 'ozon')) {
            errors.ozon = 'Нет комиссии Ozon в калькуляторе — прежняя мин. цена сохранена';
            logger.error(`[Prices Service] commission_cache_missing ozon product ${productId}`);
            await notifyCommissionIssue({
              type: 'commission_cache_missing',
              severity: 'error',
              marketplace: 'ozon',
              source: 'min_price_recalc',
              dedupeKey: 'ozon',
              message: `Товар ${productId} (${skuOzon}): нет usable комиссии Ozon. Мин. цена не пересчитана (прежняя сохранена), push не занижает цену.`,
              meta: { productId, offerId: skuOzon },
            });
          } else {
            if (ozonAcquiringPercent != null) {
              logger.info(
                `[Prices Service] Ozon acquiring override from settings: ${ozonAcquiringPercent}% (API was ${calculator.acquiring ?? 'n/a'}%)`
              );
              calculator.acquiring = ozonAcquiringPercent;
            }
            const profit = resolveMarketplaceMinProfit(productForProfit, 'ozon', minProfitDefault);
            const taxProfile = resolveMinPriceTaxProfile(product);
            const priceFbs = calculateMinPrice(basePrice, calculator, 'ozon', profit, product, null, null, taxProfile, 'FBS', ozonSppPercent);
            const priceFbo = calculateMinPrice(basePrice, calculator, 'ozon', profit, product, null, null, taxProfile, 'FBO', ozonSppPercent);
            if (priceFbs != null) {
              await this.saveProductMarketplacePrice(productId, 'ozon', priceFbs, calculator, { scheme: 'FBS' });
              markPriced('ozon');
            }
            if (priceFbo != null) {
              await this.saveProductMarketplacePrice(productId, 'ozon', priceFbo, { ...calculator, price_scheme: 'FBO' }, { scheme: 'FBO' });
              markPriced('ozon');
            }
            if (priceFbs == null && priceFbo == null) {
              const fbsCtx = extractOzonCommissionTierContext(calculator, 'FBS');
              const missingAbove300 =
                resolveOzonSalesCommissionPercent(OZON_COMMISSION_TIER_300 + 1, fbsCtx) == null &&
                (fbsCtx.apiPrice == null || ozonCommissionPriceTier(fbsCtx.apiPrice) !== 'gt300');
              errors.ozon = missingAbove300
                ? `Нет ставки Ozon свыше ${OZON_COMMISSION_TIER_300} ₽ в категории (нужен товар с ценой >${OZON_COMMISSION_TIER_300} ₽) — прежняя мин. цена сохранена`
                : 'Не удалось рассчитать минимальную цену Ozon';
              if (missingAbove300) {
                await notifyCommissionIssue({
                  type: 'commission_cache_missing',
                  severity: 'warn',
                  marketplace: 'ozon',
                  source: 'min_price_recalc',
                  dedupeKey: `ozon-tier300:${product.user_category_id || productId}`,
                  title: `Нет комиссии Ozon свыше ${OZON_COMMISSION_TIER_300} ₽`,
                  message: `Товар ${productId} (${skuOzon}): цена в кабинете ≤${OZON_COMMISSION_TIER_300} ₽ (ставка 17%/23%), а мин. цена должна быть выше. Нужен сосед в категории с ценой >${OZON_COMMISSION_TIER_300} ₽ из API Ozon. Прежняя мин. цена не затёрта.`,
                  meta: { productId, offerId: skuOzon, userCategoryId: product.user_category_id },
                });
              }
            } else if (priceFbs == null) errors.ozon_fbs = 'Нет комиссии FBS Ozon';
            else if (priceFbo == null) errors.ozon_fbo = 'Нет комиссии FBO Ozon';
          }
        } else if (data?.error) {
          errors.ozon = data.error;
          logger.warn(`[Prices Service] recalc Ozon for product ${productId}:`, data.error);
        }
      } catch (err) {
        errors.ozon = err.message || String(err);
        logger.warn(`[Prices Service] recalc Ozon for product ${productId}:`, err.message);
      }
    } else if (product.sku && !skuOzon) {
      errors.ozon = 'Нет артикула Ozon. Укажите артикул Ozon в карточке товара.';
    }

    // Логируем всегда (console.log), чтобы в консоли было видно путь для WB
    console.log(`[Prices Service] WB check product ${productId}: skuWb=${skuWb || 'null'}, wbCategoryId=${wbCategoryId ?? 'null'}, user_category_id=${product.user_category_id ?? 'null'}, willRunWB=${!!(skuWb && (wbCategoryId || product.user_category_id))}`);
    if (skuWb && (wbCategoryId || product.user_category_id)) {
      try {
        console.log(`[Prices Service] Calling getWBPrices for product ${productId} (${skuWb})...`);
        const wbResult = await this.getWBPrices(skuWb, wbCategoryId, wbWarehouseName, product.user_category_id || null, {
          ...mpOpts,
          productId: product.id
        });
        const data = wbResult?.data ?? wbResult;
        console.log(`[Prices Service] getWBPrices result product ${productId}: found=${!!data?.found}, hasCalculator=${!!data?.calculator}, error=${data?.error ? String(data.error).slice(0, 80) : 'none'}`);
        if (data?.found && data?.calculator) {
          if (!hasUsableCommissionPercent(data.calculator, 'wb')) {
            errors.wb = 'Нет комиссии WB в калькуляторе — прежняя мин. цена сохранена';
            logger.error(`[Prices Service] commission_cache_missing wb product ${productId}`);
            await notifyCommissionIssue({
              type: 'commission_cache_missing',
              severity: 'error',
              marketplace: 'wb',
              source: 'min_price_recalc',
              dedupeKey: 'wb',
              message: `Товар ${productId} (${skuWb}): нет usable комиссии WB (FBO). Мин. цена не пересчитана.`,
              meta: { productId, offerId: skuWb },
            });
          } else {
            const volume =
              Number(data.calculator.volume_weight) ||
              Number(product.volume) ||
              0;
            let wbCalc = await this._enrichWbCalculatorReturnAmount(
              data.calculator,
              volume,
              integrationScope
            );
            wbCalc = await this._enrichMarketplaceCalculatorAdsPromotion('wb', wbCalc, {
              skuKey: skuWb,
              productId,
              integrationScope,
              configFallbackKeys: ['wb_ads_percent', 'wbAdsPercent', 'ads_promotion_percent'],
            });
            const profit = resolveMarketplaceMinProfit(productForProfit, 'wb', minProfitDefault);
            const taxProfile = resolveMinPriceTaxProfile(product);
            const priceFbo = calculateMinPrice(
              basePrice, wbCalc, 'wb', profit, product, wbAcquiringPercent, wbGemServicesPercent, taxProfile, 'FBO', wbSppPercent
            );
            const priceFbs = calculateMinPrice(
              basePrice, wbCalc, 'wb', profit, product, wbAcquiringPercent, wbGemServicesPercent, taxProfile, 'FBS', wbSppPercent
            );
            console.log(`[Prices Service] calculateMinPrice(WB) product ${productId}: FBO=${priceFbo} FBS=${priceFbs} return=${wbCalc?.commissions?.FBO?.return_amount}`);
            if (priceFbo != null) {
              await this.saveProductMarketplacePrice(productId, 'wb', priceFbo, wbCalc, { scheme: 'FBO' });
              markPriced('wb');
              console.log(`[Prices Service] *** Saved WB FBO min price for product ${productId}: ${priceFbo} ₽ ***`);
            }
            if (priceFbs != null) {
              await this.saveProductMarketplacePrice(productId, 'wb', priceFbs, { ...wbCalc, price_scheme: 'FBS' }, { scheme: 'FBS' });
              markPriced('wb');
            }
            await this._saveEnabledExtraSchemeMinPrices({
              productId,
              marketplace: 'wb',
              basePrice,
              calculator: wbCalc,
              product,
              profit,
              taxProfile,
              wbAcquiringPercent,
              wbGemServicesPercent,
              sppPercent: wbSppPercent,
              profileId: product.profile_id ?? product.profileId,
            });
            if (priceFbo == null && priceFbs == null) {
              errors.wb = 'Не удалось рассчитать минимальную цену WB (формула вернула пусто).';
            } else if (priceFbo == null) {
              errors.wb_fbo = 'Нет комиссии FBO WB';
            }
          }
        } else {
          // Live getWBPrices упал — пробуем кэш/сохранённые детали + тариф возврата
          let fallbackCalc = null;
          try {
            const cached = await this._getMpCalculatorCacheRow(productId, 'wb');
            fallbackCalc = cached?.calculator || null;
            if (typeof fallbackCalc === 'string') {
              try { fallbackCalc = JSON.parse(fallbackCalc); } catch { fallbackCalc = null; }
            }
          } catch { /* ignore */ }
          if (!fallbackCalc) {
            try {
              const prev = await query(
                `SELECT calculation_details FROM product_marketplace_prices
                 WHERE product_id = $1 AND marketplace = 'wb' AND calculation_details IS NOT NULL
                 LIMIT 1`,
                [productId]
              );
              fallbackCalc = prev.rows[0]?.calculation_details || null;
              if (typeof fallbackCalc === 'string') {
                try { fallbackCalc = JSON.parse(fallbackCalc); } catch { fallbackCalc = null; }
              }
            } catch { /* ignore */ }
          }
          if (fallbackCalc && hasUsableCommissionPercent(fallbackCalc, 'wb')) {
            const volume = Number(fallbackCalc.volume_weight) || Number(product.volume) || 0;
            let wbCalc = await this._enrichWbCalculatorReturnAmount(fallbackCalc, volume, integrationScope);
            wbCalc = await this._enrichMarketplaceCalculatorAdsPromotion('wb', wbCalc, {
              skuKey: skuWb,
              productId,
              integrationScope,
              configFallbackKeys: ['wb_ads_percent', 'wbAdsPercent', 'ads_promotion_percent'],
            });
            const profit = resolveMarketplaceMinProfit(productForProfit, 'wb', minProfitDefault);
            const taxProfile = resolveMinPriceTaxProfile(product);
            const priceFbo = calculateMinPrice(
              basePrice, wbCalc, 'wb', profit, product, wbAcquiringPercent, wbGemServicesPercent, taxProfile, 'FBO', wbSppPercent
            );
            const priceFbs = calculateMinPrice(
              basePrice, wbCalc, 'wb', profit, product, wbAcquiringPercent, wbGemServicesPercent, taxProfile, 'FBS', wbSppPercent
            );
            if (priceFbo != null) {
              await this.saveProductMarketplacePrice(productId, 'wb', priceFbo, wbCalc, { scheme: 'FBO' });
              markPriced('wb');
            }
            if (priceFbs != null) {
              await this.saveProductMarketplacePrice(productId, 'wb', priceFbs, { ...wbCalc, price_scheme: 'FBS' }, { scheme: 'FBS' });
              markPriced('wb');
            }
            await this._saveEnabledExtraSchemeMinPrices({
              productId,
              marketplace: 'wb',
              basePrice,
              calculator: wbCalc,
              product,
              profit,
              taxProfile,
              wbAcquiringPercent,
              wbGemServicesPercent,
              sppPercent: wbSppPercent,
              profileId: product.profile_id ?? product.profileId,
            });
            if (priceFbo != null || priceFbs != null) {
              errors.wb = `${data?.error || 'WB live tariffs'} — пересчёт из кэша с тарифом возврата`;
              logger.warn(`[Prices Service] recalc WB product ${productId} via cache fallback`, errors.wb);
            } else {
              errors.wb = data?.error || data?.message || 'Не удалось рассчитать цену WB. Проверьте категорию, комиссии и привязку склада WB в настройках.';
              logger.warn(`[Prices Service] recalc WB for product ${productId}:`, errors.wb);
            }
          } else {
            errors.wb = data?.error || data?.message || 'Не удалось рассчитать цену WB. Проверьте категорию, комиссии и привязку склада WB в настройках.';
            logger.warn(`[Prices Service] recalc WB for product ${productId}:`, errors.wb);
          }
        }
      } catch (err) {
        errors.wb = err.message || String(err);
        console.log(`[Prices Service] getWBPrices threw for product ${productId}:`, err.message);
        logger.warn(`[Prices Service] recalc WB for product ${productId}:`, err.message);
      }
    } else if (skuWb) {
      errors.wb = 'Нет категории WB для расчёта. Укажите категорию товара или маппинг категории WB.';
      console.log(`[Prices Service] WB skipped product ${productId}: no category`);
    } else {
      errors.wb = 'Нет артикула WB для расчёта. Добавьте артикул WB в карточке товара или в разделе артикулов маркетплейсов.';
      console.log(`[Prices Service] WB skipped product ${productId}: no sku_wb`);
    }

    if (skuYm && (ymCategoryId || ymUserCategoryId)) {
      try {
        const profit = resolveMarketplaceMinProfit(productForProfit, 'ym', minProfitDefault);
        const taxProfile = resolveMinPriceTaxProfile(product);
        const ymFbsResult = await this.getYMPrices(skuYm, ymCategoryId, ymUserCategoryId, {
          ...mpOpts,
          sellingProgram: 'FBS',
          basePrice,
        });
        const dataFbs = ymFbsResult?.data ?? ymFbsResult;
        if (dataFbs?.found && dataFbs?.calculator) {
          if (!hasUsableCommissionPercent(dataFbs.calculator, 'ym', 'FBS')) {
            errors.ym = 'Нет комиссии YM FBS в калькуляторе — прежняя мин. цена сохранена';
            await notifyCommissionIssue({
              type: 'commission_cache_missing',
              severity: 'error',
              marketplace: 'ym',
              source: 'min_price_recalc',
              dedupeKey: 'ym',
              message: `Товар ${productId} (${skuYm}): нет usable комиссии YM FBS. Мин. цена не пересчитана.`,
              meta: { productId, offerId: skuYm },
            });
          } else {
            const ymCalcFbs = await this._enrichMarketplaceCalculatorAdsPromotion(
              'ym',
              dataFbs.calculator,
              {
                skuKey: skuYm,
                productId,
                integrationScope,
                configFallbackKeys: ['ym_ads_percent', 'ymAdsPercent', 'ads_promotion_percent'],
              }
            );
            const priceFbs = calculateMinPrice(basePrice, ymCalcFbs, 'ym', profit, product, null, null, taxProfile, 'FBS', ymSppPercent);
            if (priceFbs != null) {
              await this.saveProductMarketplacePrice(productId, 'ym', priceFbs, ymCalcFbs, { scheme: 'FBS' });
              markPriced('ym');
            } else {
              errors.ym = 'Не удалось рассчитать минимальную цену YM FBS';
            }
          }
        } else if (dataFbs?.error) {
          errors.ym = dataFbs.error;
          logger.warn(`[Prices Service] recalc YM FBS for product ${productId}:`, dataFbs.error);
        }

        // FBY = FBO на Яндексе (отдельный live-запрос; кэш FBS не подходит)
        try {
          const ymFbyOpts = { ...mpOpts, sellingProgram: 'FBY', source: 'live', basePrice };
          const ymFbyResult = await this.getYMPrices(skuYm, ymCategoryId, ymUserCategoryId, ymFbyOpts);
          const dataFby = ymFbyResult?.data ?? ymFbyResult;
          if (dataFby?.found && dataFby?.calculator) {
            const ymCalcFby = await this._enrichMarketplaceCalculatorAdsPromotion(
              'ym',
              dataFby.calculator,
              {
                skuKey: skuYm,
                productId,
                integrationScope,
                configFallbackKeys: ['ym_ads_percent', 'ymAdsPercent', 'ads_promotion_percent'],
              }
            );
            const priceFbo = calculateMinPrice(basePrice, ymCalcFby, 'ym', profit, product, null, null, taxProfile, 'FBO', ymSppPercent);
            if (priceFbo != null) {
              await this.saveProductMarketplacePrice(
                productId,
                'ym',
                priceFbo,
                { ...ymCalcFby, price_scheme: 'FBY' },
                { scheme: 'FBO' }
              );
              markPriced('ym');
            } else {
              errors.ym_fbo = 'Не удалось рассчитать мин. цену YM FBY';
            }
          } else if (dataFby?.error) {
            errors.ym_fbo = dataFby.error;
          }
        } catch (eFby) {
          errors.ym_fbo = eFby.message || String(eFby);
          logger.warn(`[Prices Service] recalc YM FBY for product ${productId}:`, eFby.message);
        }
      } catch (err) {
        errors.ym = err.message || String(err);
        logger.warn(`[Prices Service] recalc YM for product ${productId}:`, err.message);
      }
    }

    logger.info(`[Prices Service] Recalculated and saved min prices for product ${productId}`);
    try {
      const { recalculateSellingPricesForProduct } = await import('./pricingStrategy.service.js');
      await recalculateSellingPricesForProduct(productId);
    } catch (e) {
      logger.warn('[Prices Service] strategy selling price recalc failed', {
        productId,
        message: e?.message || String(e),
      });
    }
    if (!options.skipMinPricePush && updatedMarketplaces.length) {
      try {
        schedulePushForProduct(productId, 2500, { marketplaces: updatedMarketplaces });
      } catch (e) {
        logger.warn('[Prices Service] schedule min-price push failed', {
          productId,
          message: e?.message || String(e),
        });
      }
    }
    return { errors, updatedMarketplaces };
  }

  /**
   * Пересчитать и сохранить минимальные цены для всех товаров через live API на каждый SKU (медленно при больших каталогах).
   * Для ежесуточного полного прогона предпочтительны: sync калькулятора + {@link recalculateAndSaveAllFromCache}.
   */
  async recalculateAndSaveAll() {
    const productsRepo = repositoryFactory.getProductsRepository();
    const batchSize = 500;
    const delayMs = 800;
    let offset = 0;
    let totalProcessed = 0;
    const updated = [];

    while (true) {
      const products = await productsRepo.findAll({ limit: batchSize, offset });
      if (!products.length) break;

      for (let i = 0; i < products.length; i++) {
        const res = await this.recalculateAndSaveForProduct(products[i].id, { skipMinPricePush: true });
        if (res?.updatedMarketplaces?.length) {
          updated.push({ productId: products[i].id, marketplaces: res.updatedMarketplaces });
        }
        totalProcessed++;
        if (i < products.length - 1) await new Promise(r => setTimeout(r, delayMs));
      }
      logger.info(`[Prices Service] Recalculated batch: ${totalProcessed} products so far`);
      offset += batchSize;
    }

    logger.info(`[Prices Service] Recalculated and saved min prices for ${totalProcessed} products total`);
    return { totalProcessed, updated };
  }

  /**
   * Массовый пересчёт мин. цен только из кэша калькулятора (без HTTP к MP на каждый товар).
   * Сценарий раз в сутки: после обновления комиссий — sync кэша, затем этот метод (или ночной cron).
   */
  async recalculateAndSaveAllFromCache(opts = {}) {
    const productsRepo = repositoryFactory.getProductsRepository();
    const batchSize = opts.batchSize != null ? Number(opts.batchSize) : 500;
    const profileId =
      opts.profileId != null && String(opts.profileId).trim() !== ''
        ? Number(opts.profileId)
        : null;
    let offset = 0;
    let totalProcessed = 0;
    const updated = [];

    while (true) {
      const findOpts = { limit: batchSize, offset };
      if (Number.isFinite(profileId) && profileId > 0) findOpts.profileId = profileId;
      const products = await productsRepo.findAll(findOpts);
      if (!products.length) break;

      for (let i = 0; i < products.length; i++) {
        const res = await this.recalculateAndSaveForProduct(products[i].id, {
          useCalculatorCache: true,
          skipMinPricePush: true,
          skipBuyoutSync: opts.skipBuyoutSync !== false,
        });
        if (res?.updatedMarketplaces?.length) {
          updated.push({ productId: products[i].id, marketplaces: res.updatedMarketplaces });
        }
        totalProcessed++;
      }
      logger.info(
        `[Prices Service] Recalculated from cache batch: ${totalProcessed} products so far` +
          (profileId ? ` (profile ${profileId})` : '')
      );
      offset += batchSize;
    }

    logger.info(
      `[Prices Service] Recalculated from cache for ${totalProcessed} products total` +
        (profileId ? ` (profile ${profileId})` : '')
    );
    return { totalProcessed, updated };
  }
}

export default new PricesService();


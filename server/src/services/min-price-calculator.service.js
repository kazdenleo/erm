/**
 * Расчёт минимальной цены по данным калькулятора маркетплейса.
 * Дублирует логику клиента (Prices.jsx calculateMinPrice) для пересчёта на сервере.
 */

import { resolveEffectiveVolumeLiters } from '../utils/productVolume.js';
import { computeTaxesAndNetProfit, resolveOrganizationTaxProfile } from '../utils/organizationTaxRates.js';
import { resolveMarketplaceBuyoutRate } from '../utils/marketplaceBuyoutRate.js';
import { resolveOzonReturnUnitAmount } from '../utils/ozonReturnAmount.js';
import {
  extractMinPriceCommissionPercent,
  hasUsableCommissionPercent,
  normalizePriceScheme,
  isExtraSellerPriceScheme,
  MIN_USABLE_COMMISSION_PERCENT,
} from '../utils/commissionGuards.js';
import {
  OZON_COMMISSION_TIER_300,
  extractOzonCommissionTierContext,
  resolveOzonSalesCommissionPercent,
} from '../utils/ozonCommissionTiers.js';

function safeExpenseNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * @param {string|null} [scheme] — 'FBS' | 'FBO' (по умолчанию: WB→FBO, остальные→FBS)
 * @param {number|null} [sppPercent] — СПП %: только для базы НДС/УСН, не для комиссий
 */
export function calculateMinPrice(
  basePrice,
  calculator,
  marketplace,
  minProfit,
  product = null,
  wbAcquiringPercent = null,
  wbGemServicesPercent = null,
  taxProfile = null,
  scheme = null,
  sppPercent = null,
  options = null
) {
  const basePriceNum = Number(basePrice) || 0;
  const minProfitNum = (minProfit != null && minProfit !== '' && !isNaN(Number(minProfit))) ? Number(minProfit) : null;
  if (minProfitNum == null || minProfitNum < 0) return null;
  if (!calculator || !calculator.commissions) return null;

  const priceScheme = normalizePriceScheme(scheme, marketplace);

  if (!hasUsableCommissionPercent(calculator, marketplace, priceScheme)) {
    return null;
  }

  const commissions = calculator.commissions;
  // WB: логистика уже в logistics_base/liter — delivery_amount из комиссии не добавляем.
  let commission;
  if (isExtraSellerPriceScheme(priceScheme)) {
    const extra =
      commissions[priceScheme] ||
      commissions.DBS ||
      commissions.FBS ||
      commissions.FBO;
    commission = marketplace === 'wb' ? { ...extra, delivery_amount: 0 } : extra;
  } else if (marketplace === 'wb') {
    const wbBase = priceScheme === 'FBS'
      ? (commissions.FBS || commissions.FBO)
      : (commissions.FBO || commissions.FBS);
    commission = { ...wbBase, delivery_amount: 0 };
  } else if (priceScheme === 'FBO') {
    commission = commissions.FBO || commissions.FBS;
  } else {
    commission = commissions.FBS || commissions.FBO;
  }
  if (!commission || Number(commission.percent) < MIN_USABLE_COMMISSION_PERCENT) {
    return null;
  }

  let acquiring = 0;
  if (marketplace === 'wb') {
    acquiring = (wbAcquiringPercent != null && wbAcquiringPercent !== undefined) ? Number(wbAcquiringPercent) || 0 : 0;
  } else {
    acquiring = (calculator.acquiring != null && calculator.acquiring !== undefined) ? Number(calculator.acquiring) : 0;
  }

  let ymAgencyFixed = 0, ymAgencyPercent = 0, ymPaymentTransferPercent = 0, ymPaymentTransferFixed = 0;
  if (marketplace === 'ym' && calculator.ymTariffs) {
    const agency = calculator.ymTariffs.AGENCY_COMMISSION;
    const payment = calculator.ymTariffs.PAYMENT_TRANSFER;
    const agencyVT = (agency?.valueType || 'absolute').toLowerCase();
    const agencyVal = Number(agency?.value) ?? Number(agency?.amount) ?? 0;
    const paymentVT = (payment?.valueType || 'absolute').toLowerCase();
    const paymentVal = Number(payment?.value) ?? Number(payment?.amount) ?? 0;
    if (agencyVT === 'relative') {
      ymAgencyPercent = agencyVal / 100;
    } else {
      ymAgencyFixed = agencyVal;
    }
    if (paymentVT === 'relative') {
      ymPaymentTransferPercent = paymentVal / 100;
      acquiring = paymentVal;
    } else {
      ymPaymentTransferFixed = paymentVal;
    }
  }

  let processingCost = 0;
  if (marketplace === 'ozon' || marketplace === 'ym') {
    if (priceScheme === 'FBO') {
      // FBO/FBY: обработки «первой мили» FBS нет
      processingCost = 0;
    } else {
      processingCost = (calculator.processing_cost != null) ? Number(calculator.processing_cost) : 0;
    }
  }

  let logisticsCost = 0;
  if (marketplace === 'wb') {
    const schemeKey = priceScheme === 'FBS' ? 'fbs' : 'fbo';
    const baseRaw = calculator[`logistics_base_${schemeKey}`] ?? calculator.logistics_base;
    const literRaw = calculator[`logistics_liter_${schemeKey}`] ?? calculator.logistics_liter;
    const precomputedRaw = calculator[`logistics_cost_${schemeKey}`] ?? calculator.logistics_cost;
    const base = baseRaw != null && baseRaw !== '' && Number.isFinite(Number(baseRaw)) ? Number(baseRaw) : null;
    const liter = literRaw != null && literRaw !== '' && Number.isFinite(Number(literRaw)) ? Number(literRaw) : 0;
    const precomputed =
      precomputedRaw != null && precomputedRaw !== '' && Number.isFinite(Number(precomputedRaw))
        ? Number(precomputedRaw)
        : null;
    // ИЛ WB с 16.11.2026 = 1 для всех поставок. Старый кэш с индексом > 1 не умножаем.
    const il = 1;
    if (base != null) {
      const volume = resolveEffectiveVolumeLiters(calculator, product, marketplace) || 0;
      let volumeCost;
      if (volume > 1) {
        volumeCost = base + liter * Math.ceil(volume - 1);
      } else if (volume > 0) {
        volumeCost = base;
      } else if (precomputed != null && precomputed > 0) {
        logisticsCost = precomputed;
        volumeCost = null;
      } else {
        volumeCost = base;
      }
      if (volumeCost != null) {
        logisticsCost = Math.round(volumeCost * il * 100) / 100;
      }
    } else {
      logisticsCost = precomputed != null ? precomputed : 0;
    }
  } else if (marketplace === 'ozon' && priceScheme === 'FBO') {
    // FBO: логистика склада Ozon — из FBO direct_flow, иначе 0 (доставка покупателю уже в commission.delivery_amount)
    const fboDirect =
      commission.direct_flow_trans_amount != null
        ? Number(commission.direct_flow_trans_amount)
        : (calculator.logistics_cost_fbo != null ? Number(calculator.logistics_cost_fbo) : 0);
    const fboFulfillment = Number(commission.fulfillment_amount) || 0;
    const fboLog = (Number.isFinite(fboDirect) ? fboDirect : 0) + fboFulfillment;
    logisticsCost = fboLog;
    if (logisticsCost > 0) logisticsCost = Math.round(logisticsCost);
  } else {
    logisticsCost = (calculator.logistics_cost != null) ? Number(calculator.logistics_cost) : 0;
    if (marketplace === 'ozon' && logisticsCost > 0) logisticsCost = Math.round(logisticsCost);
  }

  let deliveryToCustomer = safeExpenseNum(commission.delivery_amount);
  let ymDeliveryPercent = 0;
  if (marketplace === 'ym' && calculator.ymTariffs) {
    const addRelative = (t) => (!t || (t.valueType || '').toLowerCase() !== 'relative') ? 0 : (Number(t.value) || 0) / 100;
    ymDeliveryPercent = addRelative(calculator.ymTariffs.DELIVERY_TO_CUSTOMER) + addRelative(calculator.ymTariffs.CROSSREGIONAL_DELIVERY) + addRelative(calculator.ymTariffs.EXPRESS_DELIVERY);
    deliveryToCustomer = 0;
  }

  const buyoutRateInput = product ? resolveMarketplaceBuyoutRate(product, marketplace) : null;
  const returnRate =
    buyoutRateInput != null && buyoutRateInput < 100 ? 1 - buyoutRateInput / 100 : 0;

  const baseCommissionPercent = extractMinPriceCommissionPercent(calculator, marketplace, priceScheme);
  if (baseCommissionPercent == null || baseCommissionPercent < MIN_USABLE_COMMISSION_PERCENT) return null;

  const ozonTierCtx =
    marketplace === 'ozon' ? extractOzonCommissionTierContext(calculator, priceScheme) : null;
  const resolveCommissionPercentAtPrice = (priceNum) => {
    if (marketplace !== 'ozon' || !ozonTierCtx) return baseCommissionPercent;
    return resolveOzonSalesCommissionPercent(priceNum, ozonTierCtx);
  };

  // Сид: категориальная (>300), иначе mid-тир. Цикл всё равно пересчитает по факту цены.
  const seedCommissionPercent =
    marketplace === 'ozon'
      ? resolveOzonSalesCommissionPercent(OZON_COMMISSION_TIER_300 + 1, ozonTierCtx) ??
        resolveOzonSalesCommissionPercent(Math.min(250, OZON_COMMISSION_TIER_300), ozonTierCtx) ??
        baseCommissionPercent
      : baseCommissionPercent;
  const marketplaceCommissionPercent = seedCommissionPercent / 100;
  if (marketplaceCommissionPercent < MIN_USABLE_COMMISSION_PERCENT / 100) return null;

  const acquiringPercent = (Number(acquiring) || 0) / 100;
  let gemServicesPercent = 0;
  if (marketplace === 'wb' && wbGemServicesPercent != null) gemServicesPercent = (Number(wbGemServicesPercent) || 0) / 100;
  const brandPromotionPercent = (calculator.brand_promotion_percent != null && !isNaN(Number(calculator.brand_promotion_percent))) ? Number(calculator.brand_promotion_percent) / 100 : 0;
  const adsPromotionPercent = (calculator.ads_promotion_percent != null && !isNaN(Number(calculator.ads_promotion_percent))) ? Number(calculator.ads_promotion_percent) / 100 : 0;

  const profile = taxProfile || resolveOrganizationTaxProfile(
    product?.organization ||
    (product?.organization_tax_system != null || product?.organization_vat != null
      ? { tax_system: product.organization_tax_system, vat: product.organization_vat }
      : null)
  );
  const sppPct = (() => {
    const n = Number(sppPercent);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.min(n, 99.99);
  })();
  const sellFactor = 1 - sppPct / 100;
  const variableRate =
    marketplaceCommissionPercent +
    acquiringPercent +
    brandPromotionPercent +
    adsPromotionPercent +
    gemServicesPercent +
    (marketplace === 'ym' ? ymDeliveryPercent + ymAgencyPercent : 0);
  const vatR = Number(profile.vatRate) || 0;
  const targetNet = Number(minProfitNum);

  const baseFixedExpenses =
    safeExpenseNum(processingCost) +
    safeExpenseNum(logisticsCost) +
    safeExpenseNum(deliveryToCustomer) +
    (marketplace === 'ym' ? safeExpenseNum(ymAgencyFixed) + safeExpenseNum(ymPaymentTransferFixed) : 0);

  const computeReturnCosts = () => {
    if (!(returnRate > 0)) return { returnCost: 0, returnProcessingCost: 0 };
    let returnAmount = safeExpenseNum(commission.return_amount);
    if (marketplace === 'ozon') {
      returnAmount = resolveOzonReturnUnitAmount(returnAmount, calculator, commission, priceScheme);
    }
    return {
      returnCost: returnAmount * returnRate,
      returnProcessingCost: safeExpenseNum(commission.return_processing_amount) * returnRate,
    };
  };

  const { returnCost, returnProcessingCost } = computeReturnCosts();
  const fixedExpenses =
    baseFixedExpenses + safeExpenseNum(returnCost) + safeExpenseNum(returnProcessingCost);

  const calculateNetProfit = (price) => {
    const priceNum = Number(price) || 0;
    const commissionPct = resolveCommissionPercentAtPrice(priceNum);
    if (commissionPct == null || commissionPct < MIN_USABLE_COMMISSION_PERCENT) {
      return Number.NEGATIVE_INFINITY;
    }
    const commissionAmount = priceNum * (commissionPct / 100);
    let acquiringAmount = priceNum * acquiringPercent;
    if (marketplace === 'ym') {
      acquiringAmount =
        ymAgencyFixed +
        ymPaymentTransferFixed +
        priceNum * ymPaymentTransferPercent +
        priceNum * ymAgencyPercent;
    } else if (marketplace === 'ozon') acquiringAmount = Math.ceil(acquiringAmount);
    const deliveryAmountAtPrice = marketplace === 'ym' ? priceNum * ymDeliveryPercent : 0;
    const mpExpensesWithoutBase =
      fixedExpenses +
      commissionAmount +
      acquiringAmount +
      deliveryAmountAtPrice +
      priceNum * brandPromotionPercent +
      priceNum * adsPromotionPercent +
      priceNum * gemServicesPercent;
    const sellingPrice = priceNum * sellFactor;
    const totalExpenses = basePriceNum + mpExpensesWithoutBase;
    const { vat, incomeTax } = computeTaxesAndNetProfit({
      price: sellingPrice,
      totalExpenses,
      taxProfile: { ...profile, incomeTaxOnRevenue: false },
    });
    return priceNum - totalExpenses - vat - incomeTax;
  };

  const salePriceOpt = options && typeof options === 'object' ? Number(options.salePrice) : NaN;
  if (Number.isFinite(salePriceOpt) && salePriceOpt > 0) {
    const profit = calculateNetProfit(salePriceOpt);
    return Number.isFinite(profit) ? Math.round(profit) : null;
  }

  const solveForReturnCosts = () => {
    const denominator = 1 - variableRate;
    if (denominator <= 0) return null;

    const fixedTotal = basePriceNum + fixedExpenses;
    const taxDrag = sellFactor * (vatR + 0.01);
    let seedDenom = 1 - variableRate - taxDrag;
    let seedNumerator = fixedTotal + targetNet;
    if (!(seedDenom > 0.01)) seedDenom = denominator;

    let recommendedPrice = Math.max(1, Math.round(seedNumerator / seedDenom));
    let netProfit = calculateNetProfit(recommendedPrice);
    const maxIterations = 5000;
    let iterations = 0;
    while (netProfit < targetNet && iterations < maxIterations) {
      recommendedPrice += 1;
      netProfit = calculateNetProfit(recommendedPrice);
      iterations++;
      if (recommendedPrice > basePriceNum * 20 + 1000) break;
    }

    while (recommendedPrice > 1 && calculateNetProfit(recommendedPrice - 1) >= targetNet) {
      recommendedPrice -= 1;
    }

    let finalPrice = recommendedPrice;
    while (calculateNetProfit(finalPrice) < targetNet) {
      finalPrice += 1;
      if (finalPrice > basePriceNum * 20 + 1000) break;
    }

    // Fail-closed: цена >300 ₽ без категориальной ставки Ozon — не занижаем мин. цену ставкой 23%.
    if (
      marketplace === 'ozon' &&
      finalPrice > OZON_COMMISSION_TIER_300 &&
      resolveCommissionPercentAtPrice(finalPrice) == null
    ) {
      return null;
    }
    if (!(calculateNetProfit(finalPrice) >= targetNet)) return null;
    return finalPrice > 0 ? Math.round(finalPrice) : null;
  };

  return solveForReturnCosts();
}

/** Чистая прибыль (₽) при продаже по заданной цене. Та же модель, что у минимальной цены. */
export function netProfitAtSalePrice(
  salePrice,
  basePrice,
  calculator,
  marketplace,
  product = null,
  wbAcquiringPercent = null,
  wbGemServicesPercent = null,
  taxProfile = null,
  scheme = null,
  sppPercent = null
) {
  const price = Number(salePrice);
  if (!Number.isFinite(price) || price <= 0) return null;
  return calculateMinPrice(
    basePrice,
    calculator,
    marketplace,
    0,
    product,
    wbAcquiringPercent,
    wbGemServicesPercent,
    taxProfile,
    scheme,
    sppPercent,
    { salePrice: price }
  );
}

/** Профиль налогов для мин. цены: не давать строке organization затереть tax_system/vat. */
export function resolveMinPriceTaxProfile(product, taxProfile = null) {
  if (taxProfile && typeof taxProfile === 'object') {
    if (
      taxProfile.vatRate != null ||
      taxProfile.incomeTaxRate != null ||
      taxProfile.taxSystemCode != null
    ) {
      return taxProfile;
    }
    return resolveOrganizationTaxProfile(taxProfile);
  }
  if (
    product?.organization_tax_system != null ||
    product?.organization_vat != null ||
    product?.organizationTaxSystem != null ||
    product?.organizationVat != null
  ) {
    return resolveOrganizationTaxProfile({
      tax_system: product.organization_tax_system ?? product.organizationTaxSystem,
      vat: product.organization_vat ?? product.organizationVat,
    });
  }
  if (product?.organization && typeof product.organization === 'object') {
    return resolveOrganizationTaxProfile(product.organization);
  }
  return resolveOrganizationTaxProfile(product);
}

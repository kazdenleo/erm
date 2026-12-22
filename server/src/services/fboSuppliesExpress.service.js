/**
 * Экспресс FBO: скан ГМ → скан товара = приёмка(1 с «в пути») + сборка + упаковка + этикетка.
 */

import { query } from '../config/database.js';
import fboSuppliesCollectService, {
  resolveScanToSupplyItem,
  isWholeKitLabelScan,
} from './fboSuppliesCollect.service.js';
import {
  isKitProductId,
  getKitComponents,
  aggregateKitComponents,
} from './kitStock.service.js';
import fboSuppliesPackingService from './fboSuppliesPacking.service.js';
import fboSupplyReserveService from './fboSupplyReserve.service.js';
import purchasesService from './purchases.service.js';
import { looksLikeCis } from '../utils/chestnyZnak.js';
import {
  expressRequiresPurchase,
  isExpressBlockedByPackedAhead,
  packingNotCollectedMessage,
} from '../utils/fboPackingCollectGate.js';
import { parseEmployeeMetricsSettings } from '../utils/employeeMetricsSettings.js';

function normalizeBarcode(v) {
  return String(v || '').trim();
}

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isNaN(n) ? null : n;
}

async function loadSupply(supplyId, profileId) {
  const pid = normalizeProfileId(profileId);
  const r = await query(
    `SELECT id, profile_id, status, marketplace, organization_id,
            deduction_warehouse_id, deduct_stock
     FROM fbo_supplies
     WHERE id = $1 AND ($2::bigint IS NULL OR profile_id = $2)
     LIMIT 1`,
    [supplyId, pid]
  );
  const row = r.rows?.[0];
  if (!row) {
    const err = new Error('Поставка не найдена');
    err.statusCode = 404;
    throw err;
  }
  return row;
}

/** Режим с вкладки «Экспресс». Пустое значение — взять сохранённый режим профиля. */
function resolveRequestedExpressMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'collect_pack' || v === 'assembly_pack') return 'collect_pack';
  if (v === 'receipt_collect_pack') return 'receipt_collect_pack';
  return null;
}

/** «Сборка — упаковка»: экспресс не принимает из закупки. */
async function loadExpressProgressMode(profileId) {
  const pid = normalizeProfileId(profileId);
  if (pid == null) return 'receipt_collect_pack';
  try {
    const r = await query(
      'SELECT employee_metrics_settings FROM profiles WHERE id = $1 LIMIT 1',
      [pid]
    );
    return parseEmployeeMetricsSettings(r.rows?.[0]?.employee_metrics_settings).fboSupplyProgressMode;
  } catch (e) {
    if (String(e?.message || '').includes('employee_metrics_settings')) return 'receipt_collect_pack';
    throw e;
  }
}

async function findExistingCargo(supplyId, barcode) {
  const code = normalizeBarcode(barcode);
  if (!code) return null;
  try {
    const r = await query(
      `SELECT id, barcode FROM fbo_supply_cargo_units
       WHERE fbo_supply_id = $1 AND (barcode = $2 OR ym_marketplace_barcode = $2)
       LIMIT 1`,
      [supplyId, code]
    );
    return r.rows?.[0] || null;
  } catch (err) {
    if (!/ym_marketplace_barcode/i.test(String(err?.message || ''))) throw err;
    const r = await query(
      `SELECT id, barcode FROM fbo_supply_cargo_units
       WHERE fbo_supply_id = $1 AND barcode = $2
       LIMIT 1`,
      [supplyId, code]
    );
    return r.rows?.[0] || null;
  }
}

/** ШК/SKU строки комплекта для упаковки после сборки (не ШК комплектующей). */
async function resolveExpressPackBarcode(collectResult, resolved, scannedCode) {
  const candidates = [
    collectResult?.item?.sku,
    collectResult?.item?.barcode,
    resolved?.item?.sku,
    resolved?.item?.product_sku,
    resolved?.item?.barcode,
  ];
  for (const c of candidates) {
    const t = normalizeBarcode(c);
    if (t) return t;
  }
  const productId =
    collectResult?.item?.productId ??
    collectResult?.item?.product_id ??
    resolved?.item?.product_id ??
    null;
  if (productId != null && Number(productId) > 0) {
    const r = await query(
      `SELECT TRIM(COALESCE(sku, '')) AS sku,
              (SELECT TRIM(b.barcode) FROM barcodes b
               WHERE b.product_id = p.id AND TRIM(COALESCE(b.barcode, '')) <> ''
               ORDER BY b.id LIMIT 1) AS barcode
       FROM products p WHERE p.id = $1`,
      [Number(productId)]
    );
    const row = r.rows?.[0];
    const sku = normalizeBarcode(row?.sku);
    if (sku) return sku;
    const bc = normalizeBarcode(row?.barcode);
    if (bc) return bc;
  }
  return normalizeBarcode(scannedCode);
}

class FboSuppliesExpressService {
  /**
   * @param {number|string} supplyId
   * @param {{ barcode: string, activeCargoUnitId?: number|null, scanMode?: string, allowOverage?: boolean, allowReceive?: boolean, purchaseId?: number|null, expressMode?: string|null }} body
   * @param {{ profileId?: number|null, userId?: number|null, userName?: string|null }} ctx
   */
  async scan(
    supplyId,
    {
      barcode,
      activeCargoUnitId,
      scanMode,
      allowOverage = false,
      allowReceive = true,
      purchaseId: purchaseIdRaw = null,
      expressMode: expressModeRaw = null,
    } = {},
    { profileId, userId, userName } = {}
  ) {
    const supply = await loadSupply(supplyId, profileId);
    const code = normalizeBarcode(barcode);
    if (!code) {
      const err = new Error('Отсканируйте штрихкод');
      err.statusCode = 400;
      throw err;
    }

    const wantCargo = scanMode === 'cargo';
    const existingCargo = await findExistingCargo(supplyId, code);
    const activeId = activeCargoUnitId != null ? Number(activeCargoUnitId) : null;
    const hasActiveCargo = Number.isFinite(activeId) && activeId > 0;

    // Явный режим «новое ГМ» или скан коробки без активного ГМ — через packing
    // (там же защита: ШК товара нельзя назначить этикеткой коробки).
    if (wantCargo || (existingCargo && !hasActiveCargo)) {
      const packingResult = await fboSuppliesPackingService.scan(
        supplyId,
        {
          barcode: code,
          activeCargoUnitId,
          scanMode: wantCargo ? 'cargo' : undefined,
          allowOverage,
        },
        { profileId }
      );
      return {
        ...packingResult,
        express: true,
      };
    }

    // Есть активное ГМ: даже если ШК совпал с номером коробки — сначала пробуем как товар.
    // (Частый баг: коробку случайно назвали ШК товара в режиме «Новое грузоместо».)
    if (!hasActiveCargo) {
      // Без ГМ: делегируем packing (создание/выбор ГМ + сообщение, если отсканировали товар).
      const packingResult = await fboSuppliesPackingService.scan(
        supplyId,
        { barcode: code, activeCargoUnitId: null, scanMode: undefined, allowOverage },
        { profileId }
      );
      if (
        packingResult?.action === 'cargo_created' ||
        packingResult?.action === 'cargo_selected'
      ) {
        return { ...packingResult, express: true };
      }
      const err = new Error(
        'Сначала отсканируйте штрихкод грузоместа, затем товар'
      );
      err.statusCode = 400;
      err.code = 'EXPRESS_NEED_CARGO';
      throw err;
    }

    if (looksLikeCis(code)) {
      const err = new Error(
        'Это код «Честный знак». В экспрессе отсканируйте штрихкод или артикул товара.'
      );
      err.statusCode = 400;
      err.code = 'CIS_NOT_PRODUCT';
      throw err;
    }

    const resolved = await resolveScanToSupplyItem(supplyId, code, profileId, {
      userId,
      userName,
    });
    if (!resolved?.item) {
      // Не товар — если это номер другой коробки, переключим активное ГМ.
      if (existingCargo) {
        const packingResult = await fboSuppliesPackingService.scan(
          supplyId,
          {
            barcode: code,
            activeCargoUnitId: activeId,
            scanMode: undefined,
            allowOverage,
          },
          { profileId }
        );
        return { ...packingResult, express: true };
      }
      const err = new Error('Товар не найден в этой поставке');
      err.statusCode = 404;
      err.code = 'COLLECT_ITEM_NOT_FOUND';
      throw err;
    }

    const itemId = Number(resolved.item.id);
    const productId =
      resolved.item.product_id != null ? Number(resolved.item.product_id) : null;
    const isKitComponent = resolved.match === 'kit_component';
    const isKit = productId != null ? await isKitProductId(productId) : false;
    const kitComponents = isKit
      ? aggregateKitComponents(await getKitComponents(productId))
      : [];
    if (
      isWholeKitLabelScan({
        match: resolved.match,
        isKit,
        components: kitComponents,
        scannedProductId: resolved.scannedProductId,
        kitProductId: productId,
      })
    ) {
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
        productId,
        sku: kitSku || null,
        name: resolved.item.name || resolved.item.product_name || null,
      };
      throw err;
    }
    // Приёмка с «в пути» — по факту скана: комплектующая или сам товар/комплект.
    const receiveProductId =
      isKitComponent && resolved.scannedProductId != null
        ? Number(resolved.scannedProductId)
        : productId;
    const planned = Math.max(0, parseInt(resolved.item.quantity, 10) || 0);
    const collected = Math.max(0, parseInt(resolved.item.collected_quantity, 10) || 0);

    // До приёмки и сборки: не увеличивать «собрано», если коробка уже впереди
    // и этот скан (сборка + упаковка) разрыв не закроет.
    const packedR = await query(
      `SELECT COALESCE(SUM(cc.quantity), 0)::int AS packed
       FROM fbo_supply_cargo_contents cc
       INNER JOIN fbo_supply_cargo_units cu ON cu.id = cc.cargo_unit_id
       WHERE cu.fbo_supply_id = $1 AND cc.fbo_supply_item_id = $2`,
      [supplyId, itemId]
    );
    const packed = Math.max(0, Number(packedR.rows?.[0]?.packed) || 0);
    const itemLabel =
      resolved.item.product_name || resolved.item.name || resolved.item.sku || 'товар';
    if (isExpressBlockedByPackedAhead(packed, collected)) {
      const err = new Error(packingNotCollectedMessage(itemLabel, packed, collected));
      err.statusCode = 409;
      err.code = 'PACKING_NOT_COLLECTED';
      err.details = {
        supplyItemId: itemId,
        productName: itemLabel,
        sku: resolved.item.sku || null,
        planned,
        packed,
        collected,
      };
      throw err;
    }

    if (!allowOverage && packed >= planned) {
      const err = new Error(
        `Лишний товар: «${itemLabel}». В поставке ${planned} шт., уже упаковано ${packed} шт. Добавить ещё 1 шт.?`
      );
      err.statusCode = 409;
      err.code = 'PACKING_OVERAGE';
      err.details = {
        supplyItemId: itemId,
        productName: itemLabel,
        sku: resolved.item.sku || null,
        planned,
        packed,
      };
      throw err;
    }

    let received = false;
    let receiveInfo = null;
    const selectedPurchaseId =
      purchaseIdRaw != null && purchaseIdRaw !== '' ? Number(purchaseIdRaw) : null;
    const hasSelectedPurchase =
      Number.isFinite(selectedPurchaseId) && selectedPurchaseId > 0;

    if (supply.deduct_stock === true && receiveProductId && allowReceive !== false) {
      const progressMode =
        resolveRequestedExpressMode(expressModeRaw) ||
        (await loadExpressProgressMode(supply.profile_id ?? profileId));
      const enriched = await fboSupplyReserveService.enrichItemsWithReserved(
        [{ id: itemId, productId, quantity: planned }],
        {
          profileId: supply.profile_id ?? null,
          reserveEnabled: true,
        }
      );
      const reservedFromStock = Math.max(0, Number(enriched?.[0]?.reservedFromStock) || 0);
      const needsPurchase = expressRequiresPurchase({
        deductStock: true,
        progressMode,
        collected,
        reservedFromStock,
      });
      // «Сборка — упаковка» или остаток уже с наличия: сразу сборка и упаковка.
      if (needsPurchase) {
      if (!hasSelectedPurchase) {
        const err = new Error(
          'Выберите закупку, из которой принимаете товар в экспрессе'
        );
        err.statusCode = 409;
        err.code = 'EXPRESS_PURCHASE_REQUIRED';
        throw err;
      }

      const whId = Number(supply.deduction_warehouse_id);
      if (!Number.isFinite(whId) || whId < 1) {
        const err = new Error(
          'Не задан склад списания поставки — нельзя принять товар с «в пути»'
        );
        err.statusCode = 400;
        err.code = 'EXPRESS_NO_WAREHOUSE';
        throw err;
      }

      const recv = await purchasesService.receiveOneUnitFromOpenPurchase({
        productId: receiveProductId,
        warehouseId: whId,
        profileId,
        userId,
        purchaseId: selectedPurchaseId,
        meta: {
          fbo_supply_id: Number(supplyId),
          fbo_supply_item_id: itemId,
          ...(isKitComponent ? { kit_component_receive: true } : {}),
        },
      });

      if (!recv) {
        const err = new Error(
          `Не удалось принять товар из закупки №${selectedPurchaseId}`
        );
        err.statusCode = 409;
        err.code = 'COLLECT_NO_STOCK';
        err.details = { purchaseId: selectedPurchaseId };
        throw err;
      }
      received = true;
      receiveInfo = {
        purchaseId: recv.purchaseId,
        receiptId: recv.receiptId,
        warehouseReceiptId: recv.warehouseReceiptId ?? null,
      };
      }
    } else if (
      supply.deduct_stock === true &&
      receiveProductId &&
      allowReceive === false
    ) {
      // Явный запрет приёмки: только если на складе уже хватает резерва с наличия.
      const enriched = await fboSupplyReserveService.enrichItemsWithReserved(
        [{ id: itemId, productId, quantity: planned }],
        {
          profileId: supply.profile_id ?? null,
          reserveEnabled: true,
        }
      );
      const reservedFromStock = Math.max(0, Number(enriched?.[0]?.reservedFromStock) || 0);
      const needCollect = collected + 1;
      if (needCollect > reservedFromStock) {
        const err = new Error(
          reservedFromStock <= 0
            ? 'На складе нет свободного остатка для этой поставки: товар в пути или уже зарезервирован.'
            : `С наличия можно собрать только ${reservedFromStock} шт. Остальное в пути.`
        );
        err.statusCode = 409;
        err.code = 'COLLECT_NO_STOCK';
        throw err;
      }
    }

    // После приёмки с «в пути» резерв мог ещё не отразить +1 (debounce) или комплект
    // ещё не набран по комплектующим — не блокируем сборку повторной проверкой stockCover.
    const collectResult = await fboSuppliesCollectService.scan(
      supplyId,
      { barcode: code, allowOverage, skipStockCover: received === true },
      { profileId, userId, userName }
    );

    if (collectResult?.action === 'kit_progress') {
      const parts = [];
      if (received) parts.push('принята с «в пути»');
      parts.push(collectResult.message || 'комплектующая учтена');
      return {
        action: 'kit_progress',
        express: true,
        message: parts.join(' · '),
        collect: collectResult,
        kitProgress: collectResult.kitProgress || null,
        received,
        receive: receiveInfo,
        activeCargoUnitId: activeId,
        print: null,
        supplyStatus: collectResult.supplyStatus,
        lastCollectAt: collectResult.lastCollectAt,
      };
    }

    // Упаковка строго в ту же строку, что собрали (не перерезолвим ШК — иначе
    // одиночная комплектующая может попасть в уже закрытый комплект).
    const packBarcode = await resolveExpressPackBarcode(collectResult, resolved, code);
    const packItemId =
      Number(collectResult?.item?.id) || Number(resolved?.item?.id) || itemId;
    const unitsToPack = Math.max(1, Number(collectResult?.unitsCompleted) || 1);
    let packingResult = null;
    for (let u = 0; u < unitsToPack; u += 1) {
      packingResult = await fboSuppliesPackingService.scan(
        supplyId,
        {
          barcode: packBarcode,
          supplyItemId: packItemId,
          activeCargoUnitId: activeId,
          scanMode: 'product',
          // Повторные единицы того же скана (редко) — без повторного 409 overage.
          allowOverage: allowOverage || u > 0,
        },
        { profileId }
      );
    }

    const name =
      collectResult?.item?.sku ||
      collectResult?.print?.title ||
      packingResult?.message ||
      'товар';
    const parts = [];
    if (received) parts.push('принят с «в пути»');
    if (isKitComponent) parts.push('комплект собран');
    else parts.push('собран');
    parts.push('упакован');
    const message = `${name}: ${parts.join(' + ')}${
      packingResult?.quantityInCargo != null
        ? ` · в ГМ ${packingResult.quantityInCargo} шт.`
        : ''
    }`;

    return {
      action: 'express_packed',
      express: true,
      message,
      received,
      receive: receiveInfo,
      print: collectResult?.print || null,
      collect: collectResult,
      packing: packingResult?.packing,
      activeCargoUnitId: packingResult?.activeCargoUnitId ?? activeId,
      quantityInCargo: packingResult?.quantityInCargo,
      weightWarning: packingResult?.weightWarning || null,
      supplyStatus: packingResult?.supplyStatus || collectResult?.supplyStatus,
      lastCollectAt: collectResult?.lastCollectAt || null,
      lastPackAt: packingResult?.lastPackAt || null,
      packingAllMatch: packingResult?.packingAllMatch,
      statusReverted: packingResult?.statusReverted,
      statusPromoted: packingResult?.statusPromoted,
    };
  }
}

export default new FboSuppliesExpressService();

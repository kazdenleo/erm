/**
 * Сборка поставки FBO: грузоместа и сканирование товаров.
 */

import { query } from '../config/database.js';
import {
  packingEvalFromItemStats,
  syncSupplyStatusForPacking,
  touchFboSupplyPackActivity,
} from '../utils/fboSupplyPackingCheck.js';
import {
  buildWeightExceededMessage,
  enrichCargoWeightLimits,
  loadFboWeightLimitsForSupply,
  parsePalletTareWeightKg,
} from '../utils/fboPackingLimits.js';
import {
  buildPlacementMixingMessage,
  ozonCargoTypeExportLabel,
  ozonPlacementMixingKey,
  ozonPlacementZoneForExport,
  ozonPlacementZoneLabel,
  ozonPlacementZonesConflict,
} from '../constants/ozonPlacementZones.js';
import { looksLikeCis, productLookupCodesFromScan } from '../utils/chestnyZnak.js';
import {
  isPackingBlockedByCollect,
  packingNotCollectedMessage,
} from '../utils/fboPackingCollectGate.js';
import { findProductIdByScanCode } from '../utils/scanProductLookup.js';
import chestnyZnakOps from './chestnyZnakOps.service.js';
import { formatCargoBarcodeLabel, normalizeWbCargoQrPayload } from '../utils/wbCargoQr.js';
import fboSuppliesImportService from './fboSuppliesImport.service.js';
import { extractYmCargoLabelBarcodes } from './ymCargoLabelsPrint.service.js';
import {
  formatYmInternalCargoLabel,
  isYmInternalCargoBarcode,
  nextYmInternalCargoBoxNo,
  parseYmInternalCargoBoxNo,
  ymInternalCargoBarcode,
} from '../utils/ymInternalCargo.js';

function normalizeBarcode(v) {
  const s = v != null ? String(v).trim() : '';
  if (!s) return '';
  // Двойной скан QR WB: `$Ts;…;TAS$Ts;…;TAS` → один payload
  return normalizeWbCargoQrPayload(s) || s;
}

/** Объём единицы товара, л (из карточки или габаритов мм). */
function productUnitVolumeLiters(row) {
  const vol = row.product_volume != null ? Number(row.product_volume) : NaN;
  if (Number.isFinite(vol) && vol > 0) return vol;
  const l = Number(row.product_length) || 0;
  const w = Number(row.product_width) || 0;
  const h = Number(row.product_height) || 0;
  if (l > 0 && w > 0 && h > 0) return (l * w * h) / 1_000_000;
  return 0;
}

function productUnitWeightGrams(row) {
  const w = Number(row.product_weight);
  return Number.isFinite(w) && w > 0 ? w : 0;
}

function parseOzonTagsJson(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map((t) => String(t).trim()).filter(Boolean);
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v);
      if (Array.isArray(parsed)) return parseOzonTagsJson(parsed);
    } catch {
      /* ignore */
    }
  }
  return [];
}

function mapContentLine(row) {
  const qty = Number(row.quantity);
  const unitVolumeL = productUnitVolumeLiters(row);
  const unitWeightG = productUnitWeightGrams(row);
  const supplyPlacementZone =
    row.item_placement_zone != null ? String(row.item_placement_zone).trim() : null;
  const supplyOzonTags = parseOzonTagsJson(row.item_ozon_tags);
  return {
    id: row.id,
    supplyItemId: row.fbo_supply_item_id,
    productId: row.product_id,
    productName: row.product_name,
    sku: row.sku,
    barcode: row.item_barcode,
    productBarcode:
      row.product_barcode != null && String(row.product_barcode).trim() !== ''
        ? String(row.product_barcode).trim()
        : row.item_barcode != null
          ? String(row.item_barcode).trim()
          : '',
    quantity: qty,
    plannedQuantity: Number(row.planned_qty),
    placementZone: row.placement_zone ?? null,
    supplyPlacementZone,
    supplyOzonTags,
    placementKindLabel: ozonPlacementZoneLabel(supplyPlacementZone, supplyOzonTags),
    expiresAt: row.expires_at ?? null,
    unitVolumeL,
    unitWeightG,
    lineVolumeL: unitVolumeL * qty,
    lineWeightG: unitWeightG * qty,
  };
}

function normalizeProfileId(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? parseInt(v, 10) : Number(v);
  return Number.isNaN(n) ? null : n;
}

const SUPPLY_ITEM_SCAN_SELECT = `i.id, i.product_id, i.quantity, i.barcode, i.sku, i.name,
            i.placement_zone, i.ozon_tags,
            p.name AS product_name`;

async function assertSupplyAccess(supplyId, profileId) {
  const pid = normalizeProfileId(profileId);
  const r = await query(
    `SELECT id, profile_id, organization_id, marketplace, status, deduct_stock,
            external_shipment_number, placement_cluster, marketplace_warehouse_name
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
  const row = r.rows[0];
  return {
    id: row.id,
    profileId: row.profile_id,
    organizationId: row.organization_id,
    marketplace: row.marketplace,
    status: row.status,
    deductStock: row.deduct_stock,
    externalShipmentNumber: row.external_shipment_number,
    placementCluster: row.placement_cluster,
    marketplaceWarehouseName: row.marketplace_warehouse_name,
  };
}

function isOzonSupply(supply) {
  const mp = supply?.marketplace != null ? String(supply.marketplace).trim().toLowerCase() : '';
  return mp !== 'wb' && mp !== 'ym' && mp !== 'yandex';
}

function isYmSupply(supply) {
  const mp = supply?.marketplace != null ? String(supply.marketplace).trim().toLowerCase() : '';
  return mp === 'ym' || mp === 'yandex' || mp.includes('yandex');
}

async function getCargoPlacementMixingKeys(cargoUnitId) {
  const r = await query(
    `SELECT i.placement_zone, i.ozon_tags
     FROM fbo_supply_cargo_contents cc
     JOIN fbo_supply_items i ON i.id = cc.fbo_supply_item_id
     WHERE cc.cargo_unit_id = $1 AND cc.quantity > 0`,
    [cargoUnitId]
  );
  const keys = new Set();
  for (const row of r.rows || []) {
    const key = ozonPlacementMixingKey(row.placement_zone, row.ozon_tags);
    if (key) keys.add(key);
  }
  return keys;
}

async function assertCargoPlacementZoneCompatible(cargoUnitId, supplyItem, supply) {
  if (!isOzonSupply(supply)) return;
  const newKey = ozonPlacementMixingKey(supplyItem.placement_zone, supplyItem.ozon_tags);
  if (!newKey) return;
  const existingKeys = await getCargoPlacementMixingKeys(cargoUnitId);
  for (const existingKey of existingKeys) {
    if (ozonPlacementZonesConflict(existingKey, newKey)) {
      const err = new Error(buildPlacementMixingMessage(existingKey, newKey));
      err.statusCode = 409;
      err.code = 'PLACEMENT_ZONE_CONFLICT';
      throw err;
    }
  }
}

/**
 * Прямое совпадение строки поставки (ШК/SKU самой позиции или карточки).
 * Без комплектующих: иначе скан одиночной щётки уходит в комплект «550 350 Getz»
 * и показывает «Лишний товар» по комплекту.
 */
const SUPPLY_ITEM_DIRECT_MATCH_SQL = `
  (
    TRIM(COALESCE(i.barcode, '')) = $CODE
    OR TRIM(COALESCE(i.sku, '')) = $CODE
    OR TRIM(COALESCE(i.mp_offer_id, '')) = $CODE
    OR TRIM(COALESCE(p.sku, '')) = $CODE
    OR EXISTS (
      SELECT 1 FROM barcodes b
      WHERE b.product_id = p.id AND TRIM(b.barcode) = $CODE
    )
    OR EXISTS (
      SELECT 1 FROM product_skus ps
      WHERE ps.product_id = p.id AND TRIM(ps.sku) = $CODE
    )
  )
`;

/** Скан комплектующей → строка комплекта в поставке. */
const SUPPLY_ITEM_KIT_COMPONENT_MATCH_SQL = `
  EXISTS (
    SELECT 1
    FROM kit_components kc
    JOIN products comp ON comp.id = kc.component_product_id
    WHERE kc.kit_product_id = p.id
      AND (
        TRIM(COALESCE(comp.sku, '')) = $CODE
        OR EXISTS (
          SELECT 1 FROM barcodes b2
          WHERE b2.product_id = comp.id AND TRIM(b2.barcode) = $CODE
        )
        OR EXISTS (
          SELECT 1 FROM product_skus ps2
          WHERE ps2.product_id = comp.id AND TRIM(ps2.sku) = $CODE
        )
      )
  )
`;

/** Прямое ИЛИ комплектующая — для снятия из ГМ (ищем что реально лежит). */
const SUPPLY_ITEM_BARCODE_MATCH_SQL = `
  (
    ${SUPPLY_ITEM_DIRECT_MATCH_SQL}
    OR ${SUPPLY_ITEM_KIT_COMPONENT_MATCH_SQL}
  )
`;

function barcodeMatchSql(codeParamIndex) {
  return SUPPLY_ITEM_BARCODE_MATCH_SQL.replaceAll('$CODE', `$${codeParamIndex}`);
}

function directMatchSql(codeParamIndex) {
  return SUPPLY_ITEM_DIRECT_MATCH_SQL.replaceAll('$CODE', `$${codeParamIndex}`);
}

function kitComponentMatchSql(codeParamIndex) {
  return SUPPLY_ITEM_KIT_COMPONENT_MATCH_SQL.replaceAll('$CODE', `$${codeParamIndex}`);
}

/** Уже упаковано по строке поставки (для приоритета недобора). */
const PACKED_QTY_SQL = `
  COALESCE((
    SELECT SUM(cc.quantity)::int
    FROM fbo_supply_cargo_contents cc
    INNER JOIN fbo_supply_cargo_units cu ON cu.id = cc.cargo_unit_id
    WHERE cu.fbo_supply_id = i.fbo_supply_id AND cc.fbo_supply_item_id = i.id
  ), 0)
`;

/**
 * Dual-role (как в сборке/collect):
 * 1) прямая позиция с недобором — не уходим в комплект, пока одиночки не упакованы;
 * 2) иначе — комплектующая комплекта (сначала недобор);
 * 3) иначе — закрытая прямая позиция (окно «лишний товар» на одиночку).
 */
async function findSupplyItemForScan(supplyId, barcode, profileId) {
  const codes = productLookupCodesFromScan(barcode);
  const toTry = codes.length ? codes : [normalizeBarcode(barcode)];
  for (const code of toTry) {
    const found = await findSupplyItemForScanExact(supplyId, code, profileId);
    if (found) return found;
  }
  return null;
}

function itemStillNeedsPack(row) {
  if (!row) return false;
  const planned = Math.max(0, Number(row.quantity) || 0);
  const packed = Math.max(0, Number(row.packed_qty) || 0);
  return packed < planned;
}

async function findSupplyItemByProductId(supplyId, productId, profileId) {
  const pid = normalizeProfileId(profileId);
  const params = [supplyId, productId];
  let profileFilter = '';
  if (pid != null) {
    params.push(pid);
    profileFilter = ` AND (p.profile_id IS NULL OR p.profile_id = $${params.length})`;
  }
  const selectWithPacked = `${SUPPLY_ITEM_SCAN_SELECT}, (${PACKED_QTY_SQL})::int AS packed_qty`;
  const orderByNeedThenId = `
    CASE WHEN ${PACKED_QTY_SQL} < GREATEST(0, COALESCE(i.quantity, 0)) THEN 0 ELSE 1 END ASC,
    i.id ASC
  `;
  const direct = await query(
    `SELECT ${selectWithPacked}
     FROM fbo_supply_items i
     LEFT JOIN products p ON p.id = i.product_id
     WHERE i.fbo_supply_id = $1 AND i.product_id = $2${profileFilter}
     ORDER BY ${orderByNeedThenId}
     LIMIT 1`,
    params
  );
  const directRow = direct.rows?.[0] || null;
  const viaKit = await query(
    `SELECT ${selectWithPacked}
     FROM fbo_supply_items i
     LEFT JOIN products p ON p.id = i.product_id
     WHERE i.fbo_supply_id = $1${profileFilter}
       AND EXISTS (
         SELECT 1 FROM kit_components kc
         WHERE kc.kit_product_id = p.id AND kc.component_product_id = $2
       )
     ORDER BY ${orderByNeedThenId}
     LIMIT 1`,
    params
  );
  const kitRow = viaKit.rows?.[0] || null;
  if (directRow && itemStillNeedsPack(directRow)) return directRow;
  if (kitRow && itemStillNeedsPack(kitRow)) return kitRow;
  if (kitRow) return kitRow;
  return directRow;
}

async function findSupplyItemForScanExact(supplyId, barcode, profileId) {
  const code = normalizeBarcode(barcode);
  if (!code) return null;

  const productId = await findProductIdByScanCode({ query }, code);
  if (productId != null) {
    const byProduct = await findSupplyItemByProductId(supplyId, productId, profileId);
    if (byProduct) return byProduct;
  }

  const pid = normalizeProfileId(profileId);
  const params = [supplyId, code];
  let profileFilter = '';
  if (pid != null) {
    params.push(pid);
    profileFilter = ` AND (p.profile_id IS NULL OR p.profile_id = $${params.length})`;
  }

  const selectWithPacked = `${SUPPLY_ITEM_SCAN_SELECT}, (${PACKED_QTY_SQL})::int AS packed_qty`;
  const orderByNeedThenId = `
    CASE WHEN ${PACKED_QTY_SQL} < GREATEST(0, COALESCE(i.quantity, 0)) THEN 0 ELSE 1 END ASC,
    i.id ASC
  `;

  const direct = await query(
    `SELECT ${selectWithPacked}
     FROM fbo_supply_items i
     LEFT JOIN products p ON p.id = i.product_id
     WHERE i.fbo_supply_id = $1${profileFilter}
       AND ${directMatchSql(2)}
     ORDER BY ${orderByNeedThenId}
     LIMIT 1`,
    params
  );
  const directRow = direct.rows?.[0] || null;

  const viaKit = await query(
    `SELECT ${selectWithPacked}
     FROM fbo_supply_items i
     LEFT JOIN products p ON p.id = i.product_id
     WHERE i.fbo_supply_id = $1${profileFilter}
       AND ${kitComponentMatchSql(2)}
     ORDER BY ${orderByNeedThenId}
     LIMIT 1`,
    params
  );
  const kitRow = viaKit.rows?.[0] || null;

  if (directRow && itemStillNeedsPack(directRow)) return directRow;
  if (kitRow && itemStillNeedsPack(kitRow)) return kitRow;
  if (kitRow) return kitRow;
  return directRow;
}

/**
 * Снятие: сначала ищем среди позиций, которые реально лежат в активном ГМ
 * (в т.ч. по ШК комплектующей), иначе — по всей поставке.
 */
async function findSupplyItemForRemove(supplyId, cargoUnitId, barcode, profileId) {
  const codes = productLookupCodesFromScan(barcode);
  const toTry = codes.length ? codes : [normalizeBarcode(barcode)];
  const cargoId = Number(cargoUnitId);

  for (const code of toTry) {
    if (!code) continue;
    const pid = normalizeProfileId(profileId);
    const params = [cargoId, supplyId, code];
    let profileFilter = '';
    if (pid != null) {
      params.push(pid);
      profileFilter = ` AND (p.profile_id IS NULL OR p.profile_id = $${params.length})`;
    }
    const inCargo = await query(
      `SELECT ${SUPPLY_ITEM_SCAN_SELECT}, cc.quantity AS cargo_qty
       FROM fbo_supply_cargo_contents cc
       JOIN fbo_supply_items i ON i.id = cc.fbo_supply_item_id
       LEFT JOIN products p ON p.id = i.product_id
       WHERE cc.cargo_unit_id = $1
         AND i.fbo_supply_id = $2
         AND cc.quantity > 0
         ${profileFilter}
         AND ${barcodeMatchSql(3)}
       ORDER BY cc.quantity DESC, i.id ASC
       LIMIT 1`,
      params
    );
    if (inCargo.rows?.[0]) return inCargo.rows[0];

    const found = await findSupplyItemForScanExact(supplyId, code, profileId);
    if (found) return found;
  }
  return null;
}

function normalizeCargoKind(v) {
  return String(v || '').trim().toLowerCase() === 'pallet' ? 'pallet' : 'box';
}

function mapCargoRow(row, supply = null) {
  const kind = normalizeCargoKind(row.cargo_kind);
  const palletTareWeightKg =
    kind === 'pallet' && row.pallet_tare_weight_kg != null
      ? parsePalletTareWeightKg(row.pallet_tare_weight_kg)
      : null;
  const barcode = row.barcode != null ? String(row.barcode) : '';
  const ymMarketplaceBarcode =
    row.ym_marketplace_barcode != null ? String(row.ym_marketplace_barcode).trim() : '';
  const displayLabel =
    supply && isYmSupply(supply) ? formatYmInternalCargoLabel(supply, barcode) : null;
  return {
    id: row.id,
    fboSupplyId: row.fbo_supply_id,
    barcode,
    /** Читаемый номер короба WB; полный QR остаётся в barcode. */
    barcodeLabel: displayLabel || formatCargoBarcodeLabel(barcode),
    displayLabel: displayLabel || null,
    ymMarketplaceBarcode: ymMarketplaceBarcode || null,
    ymInternalBoxNo: supply ? parseYmInternalCargoBoxNo(barcode, supply.id) : null,
    cargoKind: kind,
    palletTareWeightKg,
    transportCargoId: row.transport_cargo_id != null ? Number(row.transport_cargo_id) : null,
    transportCargoBarcode:
      row.transport_cargo_barcode != null ? String(row.transport_cargo_barcode).trim() : null,
    returnedAt: row.returned_at ?? null,
    createdAt: row.created_at,
  };
}

async function withPackingStatusSync(supplyId, packing) {
  const packingEval =
    packing?.itemStats?.length > 0
      ? packingEvalFromItemStats(packing.itemStats)
      : null;
  try {
    await touchFboSupplyPackActivity(supplyId);
  } catch {
    /* метка активности необязательна */
  }
  const sync = await syncSupplyStatusForPacking(supplyId, {
    packingEval: packingEval ?? undefined,
  });
  return {
    packing,
    supplyStatus: sync.status,
    packingAllMatch: sync.allMatch,
    statusReverted: sync.reverted,
    lastPackAt: new Date().toISOString(),
  };
}

class FboSuppliesPackingService {
  async getPackingState(supplyId, { profileId, supply: supplyIn, weightLimits: weightLimitsIn } = {}) {
    const supply = supplyIn || (await assertSupplyAccess(supplyId, profileId));
    const weightLimits =
      weightLimitsIn ?? (await loadFboWeightLimitsForSupply(supply, { profileId }));

    let cargoR;
    let transportCargoes = [];
    try {
      cargoR = await query(
        `SELECT c.id, c.fbo_supply_id, c.barcode, c.ym_marketplace_barcode, c.cargo_kind, c.pallet_tare_weight_kg, c.created_at,
                c.returned_at, c.transport_cargo_id, t.barcode AS transport_cargo_barcode
         FROM fbo_supply_cargo_units c
         LEFT JOIN fbo_supply_transport_cargoes t ON t.id = c.transport_cargo_id
         WHERE c.fbo_supply_id = $1
         ORDER BY c.id ASC`,
        [supplyId]
      );
      const transportR = await query(
        `SELECT t.id, t.fbo_supply_id, t.barcode, t.transport_kind, t.created_at,
                COUNT(c.id)::int AS box_count
         FROM fbo_supply_transport_cargoes t
         LEFT JOIN fbo_supply_cargo_units c ON c.transport_cargo_id = t.id
         WHERE t.fbo_supply_id = $1
         GROUP BY t.id
         ORDER BY t.id ASC`,
        [supplyId]
      );
      transportCargoes = (transportR.rows || []).map((row) => ({
        id: row.id,
        fboSupplyId: row.fbo_supply_id,
        barcode: row.barcode,
        transportKind: 'pallet',
        boxCount: Number(row.box_count) || 0,
        createdAt: row.created_at,
      }));
    } catch (err) {
      // До миграций 230/251 колонки/таблицы может не быть.
      const msg = String(err?.message || '');
      if (!/fbo_supply_transport_cargoes|transport_cargo_id|returned_at|ym_marketplace_barcode/i.test(msg)) {
        throw err;
      }
      try {
        cargoR = await query(
          `SELECT c.id, c.fbo_supply_id, c.barcode, c.cargo_kind, c.pallet_tare_weight_kg, c.created_at,
                  c.returned_at
           FROM fbo_supply_cargo_units c
           WHERE c.fbo_supply_id = $1
           ORDER BY c.id ASC`,
          [supplyId]
        );
      } catch (err2) {
        if (!/returned_at/i.test(String(err2?.message || ''))) throw err2;
        cargoR = await query(
          `SELECT c.id, c.fbo_supply_id, c.barcode, c.cargo_kind, c.pallet_tare_weight_kg, c.created_at
           FROM fbo_supply_cargo_units c
           WHERE c.fbo_supply_id = $1
           ORDER BY c.id ASC`,
          [supplyId]
        );
      }
    }

    const contentsR = await query(
      `SELECT cc.id, cc.cargo_unit_id, cc.fbo_supply_item_id, cc.quantity,
              cc.placement_zone, cc.expires_at,
              i.product_id, i.sku, i.barcode AS item_barcode, i.quantity AS planned_qty,
              TRIM(COALESCE(i.barcode, '')) AS product_barcode,
              i.placement_zone AS item_placement_zone, i.ozon_tags AS item_ozon_tags,
              COALESCE(p.name, i.name) AS product_name,
              p.weight AS product_weight,
              p.volume AS product_volume,
              p.length AS product_length,
              p.width AS product_width,
              p.height AS product_height
       FROM fbo_supply_cargo_contents cc
       JOIN fbo_supply_cargo_units cu ON cu.id = cc.cargo_unit_id
       JOIN fbo_supply_items i ON i.id = cc.fbo_supply_item_id
       LEFT JOIN products p ON p.id = i.product_id
       WHERE cu.fbo_supply_id = $1
       ORDER BY cc.cargo_unit_id, cc.updated_at DESC, cc.id DESC`,
      [supplyId]
    );

    const itemsR = await query(
      `SELECT i.id, i.quantity, i.product_id, i.sku, i.barcode,
              i.placement_zone, i.ozon_tags,
              COALESCE(p.name, i.name) AS product_name
       FROM fbo_supply_items i
       LEFT JOIN products p ON p.id = i.product_id
       WHERE i.fbo_supply_id = $1
       ORDER BY i.id`,
      [supplyId]
    );

    const contentsByCargo = new Map();
    for (const row of contentsR.rows || []) {
      const cid = row.cargo_unit_id;
      if (!contentsByCargo.has(cid)) contentsByCargo.set(cid, []);
      contentsByCargo.get(cid).push(mapContentLine(row));
    }

    const packedByItem = new Map();
    const byCargoForItem = new Map();
    for (const row of contentsR.rows || []) {
      const itemId = row.fbo_supply_item_id;
      const qty = Number(row.quantity);
      packedByItem.set(itemId, (packedByItem.get(itemId) || 0) + qty);
      if (!byCargoForItem.has(itemId)) byCargoForItem.set(itemId, []);
      byCargoForItem.get(itemId).push({
        cargoUnitId: row.cargo_unit_id,
        quantity: qty,
      });
    }

    const cargoUnits = (cargoR.rows || []).map((row) => {
      const cargo = mapCargoRow(row, supply);
      const contents = contentsByCargo.get(row.id) || [];
      cargo.contents = contents;
      cargo.totalQuantity = contents.reduce((s, c) => s + c.quantity, 0);
      cargo.totalVolumeL = contents.reduce((s, c) => s + (c.lineVolumeL || 0), 0);
      cargo.goodsWeightG = contents.reduce((s, c) => s + (c.lineWeightG || 0), 0);
      return enrichCargoWeightLimits(cargo, weightLimits);
    });

    const cargoBarcodeById = new Map(cargoUnits.map((c) => [c.id, c.barcode]));

    const itemStats = (itemsR.rows || []).map((row) => {
      const supplyItemId = row.id;
      const planned = Number(row.quantity);
      const packed = packedByItem.get(supplyItemId) || 0;
      const rawByCargo = byCargoForItem.get(supplyItemId) || [];
      const byCargo = rawByCargo.map((x) => ({
        cargoUnitId: x.cargoUnitId,
        cargoBarcode: cargoBarcodeById.get(x.cargoUnitId) || '',
        quantity: x.quantity,
      }));
      const placementZone =
        row.placement_zone != null ? String(row.placement_zone).trim() : null;
      const ozonTags = parseOzonTagsJson(row.ozon_tags);
      return {
        supplyItemId,
        productId: row.product_id,
        productName: row.product_name,
        sku: row.sku,
        barcode: row.barcode,
        planned,
        packed,
        discrepancy: packed - planned,
        byCargo,
        placementZone,
        ozonTags,
        placementKindLabel: ozonPlacementZoneLabel(placementZone, ozonTags),
      };
    });

    return { cargoUnits, transportCargoes, itemStats, weightLimits };
  }

  async updateCargoUnit(supplyId, cargoUnitId, patch = {}, { profileId } = {}) {
    await assertSupplyAccess(supplyId, profileId);
    const cid = Number(cargoUnitId);
    if (!Number.isFinite(cid)) {
      const err = new Error('Некорректное грузоместо');
      err.statusCode = 400;
      throw err;
    }

    const fields = [];
    const params = [];
    let idx = 1;

    if (patch.cargoKind !== undefined) {
      const kind = normalizeCargoKind(patch.cargoKind);
      fields.push(`cargo_kind = $${idx++}`);
      params.push(kind);
      if (kind === 'box') {
        fields.push('pallet_tare_weight_kg = NULL');
      }
    }

    if (patch.palletTareWeightKg !== undefined) {
      const parsed = parsePalletTareWeightKg(patch.palletTareWeightKg);
      if (patch.palletTareWeightKg != null && String(patch.palletTareWeightKg).trim() !== '' && parsed == null) {
        const err = new Error('Вес паллеты: укажите неотрицательное число');
        err.statusCode = 400;
        throw err;
      }
      fields.push(`pallet_tare_weight_kg = $${idx++}`);
      params.push(parsed);
    }

    if (patch.barcode !== undefined) {
      const code = normalizeBarcode(patch.barcode);
      if (!code) {
        const err = new Error('Укажите штрихкод грузоместа');
        err.statusCode = 400;
        throw err;
      }
      const dup = await query(
        `SELECT id FROM fbo_supply_cargo_units
         WHERE fbo_supply_id = $1 AND barcode = $2 AND id <> $3`,
        [supplyId, code, cid]
      );
      if (dup.rows?.length) {
        const err = new Error('В этой поставке уже есть грузоместо с таким штрихкодом');
        err.statusCode = 409;
        throw err;
      }
      fields.push(`barcode = $${idx++}`);
      params.push(code);
    }

    if (!fields.length) {
      const packing = await this.getPackingState(supplyId, { profileId });
      return { packing };
    }

    params.push(cid, supplyId);
    const r = await query(
      `UPDATE fbo_supply_cargo_units
       SET ${fields.join(', ')}
       WHERE id = $${idx++} AND fbo_supply_id = $${idx}
       RETURNING id`,
      params
    );
    if (!r.rows?.length) {
      const err = new Error('Грузоместо не найдено');
      err.statusCode = 404;
      throw err;
    }

    const packing = await this.getPackingState(supplyId, { profileId });
    return { packing };
  }

  async _createCargoUnit(supplyId, code, { profileId, activeId, supply, weightLimits } = {}) {
    const ins = await query(
      `INSERT INTO fbo_supply_cargo_units (fbo_supply_id, barcode)
       VALUES ($1, $2)
       RETURNING id, fbo_supply_id, barcode, created_at`,
      [supplyId, code]
    );
    const cargo = mapCargoRow(ins.rows[0], supply);
    const packing = await this.getPackingState(supplyId, { profileId, supply, weightLimits });
    const switched = activeId != null && Number.isFinite(activeId) && activeId > 0;
    return {
      action: 'cargo_created',
      message: switched
        ? `Новое грузоместо: ${cargo.barcodeLabel || formatCargoBarcodeLabel(cargo.barcode)}`
        : `Добавлено грузоместо: ${cargo.barcodeLabel || formatCargoBarcodeLabel(cargo.barcode)}`,
      activeCargoUnitId: cargo.id,
      cargoUnit: cargo,
      packing,
    };
  }

  async scan(supplyId, { barcode, activeCargoUnitId, scanMode, allowOverage = false } = {}, { profileId } = {}) {
    const supply = await assertSupplyAccess(supplyId, profileId);
    const weightLimits = await loadFboWeightLimitsForSupply(supply, { profileId });
    const packingCtx = { profileId, supply, weightLimits };
    const code = normalizeBarcode(barcode);
    if (!code) {
      const err = new Error('Укажите штрихкод');
      err.statusCode = 400;
      throw err;
    }

    const mode = looksLikeCis(code) ? 'product' : scanMode === 'cargo' ? 'cargo' : 'product';
    const ozonStrictCargo = isOzonSupply(supply);
    const activeId = activeCargoUnitId != null ? Number(activeCargoUnitId) : null;

    let existingCargoR;
    try {
      existingCargoR = await query(
        `SELECT id, fbo_supply_id, barcode, ym_marketplace_barcode, created_at
         FROM fbo_supply_cargo_units
         WHERE fbo_supply_id = $1 AND (barcode = $2 OR ym_marketplace_barcode = $2)
         LIMIT 1`,
        [supplyId, code]
      );
    } catch (err) {
      if (!/ym_marketplace_barcode/i.test(String(err?.message || ''))) throw err;
      existingCargoR = await query(
        `SELECT id, fbo_supply_id, barcode, created_at
         FROM fbo_supply_cargo_units
         WHERE fbo_supply_id = $1 AND barcode = $2
         LIMIT 1`,
        [supplyId, code]
      );
    }

    // Если штрихкод есть и у ГМ, и у товара — при активном ГМ и режиме «товар»
    // упаковываем товар (иначе экспресс/упаковка вечно «переключают коробку»).
    let existingCargoRow = existingCargoR.rows?.[0] || null;
    if (existingCargoRow) {
      if (mode === 'product' && Number.isFinite(activeId) && activeId > 0) {
        const asProduct = await findSupplyItemForScan(supplyId, code, profileId);
        if (asProduct) {
          existingCargoRow = null;
        }
      }
      if (existingCargoRow) {
        const cargo = mapCargoRow(existingCargoRow, supply);
        const packing = await this.getPackingState(supplyId, packingCtx);
        return {
          action: 'cargo_selected',
          message: `Грузоместо: ${cargo.barcodeLabel || formatCargoBarcodeLabel(cargo.barcode)}`,
          activeCargoUnitId: cargo.id,
          cargoUnit: cargo,
          packing,
        };
      }
    }

    if (mode === 'cargo') {
      const asProduct = await findSupplyItemForScan(supplyId, code, profileId);
      if (asProduct) {
        const name = asProduct.product_name || asProduct.name || asProduct.sku || 'товар';
        const err = new Error(
          `«${name}» — это штрихкод товара, а не грузоместа. Сначала отсканируйте этикетку коробки/паллеты (или создайте грузоместо), затем сканируйте товары внутрь.`
        );
        err.statusCode = 400;
        err.code = 'CARGO_BARCODE_IS_PRODUCT';
        err.productName = name;
        throw err;
      }
      return this._createCargoUnit(supplyId, code, { profileId, activeId, ...packingCtx });
    }

    if (!activeId) {
      const asProductWithoutCargo = await findSupplyItemForScan(supplyId, code, profileId);
      if (asProductWithoutCargo) {
        const name =
          asProductWithoutCargo.product_name ||
          asProductWithoutCargo.name ||
          asProductWithoutCargo.sku ||
          'товар';
        const err = new Error(
          `«${name}» — штрихкод товара. Сначала отсканируйте штрихкод грузоместа (коробки/паллеты), затем кладите товары внутрь.`
        );
        err.statusCode = 400;
        err.code = 'PRODUCT_SCANNED_WITHOUT_CARGO';
        err.productName = name;
        throw err;
      }
      if (!ozonStrictCargo) {
        return this._createCargoUnit(supplyId, code, { profileId, activeId, ...packingCtx });
      }
      const err = new Error(
        isYmSupply(supply)
          ? 'Сначала создайте грузоместо: нажмите «Новое грузоместо»'
          : 'Сначала добавьте грузоместо: нажмите «Новое грузоместо» и отсканируйте штрихкод коробки'
      );
      err.statusCode = 400;
      throw err;
    }

    const supplyItem = await findSupplyItemForScan(supplyId, code, profileId);
    if (supplyItem) {
      const cargoCheck = await query(
        `SELECT id FROM fbo_supply_cargo_units WHERE id = $1 AND fbo_supply_id = $2`,
        [activeId, supplyId]
      );
      if (!cargoCheck.rows?.length) {
        const err = new Error('Активное грузоместо не найдено — выберите грузоместо в списке');
        err.statusCode = 400;
        throw err;
      }

      await assertCargoPlacementZoneCompatible(activeId, supplyItem, supply);

      if (looksLikeCis(code)) {
        const organizationId = supply.organizationId;
        const prev = await chestnyZnakOps.findCis(code, { profileId, organizationId });
        if (
          prev &&
          String(prev.source_type || '') === 'fbo_supply' &&
          Number(prev.source_id) === Number(supplyId)
        ) {
          const packing = await this.getPackingState(supplyId, packingCtx);
          return {
            action: 'ignored_duplicate',
            message: 'Этот код маркировки уже отсканирован в поставке',
            packing,
            activeCargoUnitId: activeId,
          };
        }
      }

      const packStatsR = await query(
        `SELECT
           COALESCE((
             SELECT SUM(cc.quantity)::int
             FROM fbo_supply_cargo_contents cc
             INNER JOIN fbo_supply_cargo_units cu ON cu.id = cc.cargo_unit_id
             WHERE cu.fbo_supply_id = $1 AND cc.fbo_supply_item_id = i.id
           ), 0)::int AS packed,
           COALESCE(i.collected_quantity, 0)::int AS collected,
           COALESCE(i.quantity, 0)::int AS planned
         FROM fbo_supply_items i
         WHERE i.id = $2 AND i.fbo_supply_id = $1`,
        [supplyId, supplyItem.id]
      );
      const packed = Math.max(0, Number(packStatsR.rows?.[0]?.packed) || 0);
      const collected = Math.max(0, Number(packStatsR.rows?.[0]?.collected) || 0);
      const planned = Math.max(
        0,
        Number(packStatsR.rows?.[0]?.planned ?? supplyItem.quantity) || 0
      );
      const itemLabel = supplyItem.product_name || supplyItem.name || supplyItem.sku || 'товар';
      // Упаковка не обгоняет сборку. allowOverage это не снимает: лишняя штука
      // сверх плана тоже сначала должна быть отмечена собранной.
      // Экспресс пишет сборку до этого скана, поэтому собранная только что единица проходит.
      if (isPackingBlockedByCollect(packed, collected)) {
        const err = new Error(packingNotCollectedMessage(itemLabel, packed, collected));
        err.statusCode = 409;
        err.code = 'PACKING_NOT_COLLECTED';
        err.details = {
          supplyItemId: supplyItem.id,
          productName: itemLabel,
          sku: supplyItem.sku || null,
          barcode: supplyItem.barcode || code,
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
          supplyItemId: supplyItem.id,
          productName: itemLabel,
          sku: supplyItem.sku || null,
          barcode: supplyItem.barcode || code,
          planned,
          packed,
        };
        throw err;
      }

      const upsert = await query(
        `INSERT INTO fbo_supply_cargo_contents (cargo_unit_id, fbo_supply_item_id, quantity)
         VALUES ($1, $2, 1)
         ON CONFLICT (cargo_unit_id, fbo_supply_item_id)
         DO UPDATE SET
           quantity = fbo_supply_cargo_contents.quantity + 1,
           updated_at = CURRENT_TIMESTAMP
         RETURNING quantity`,
        [activeId, supplyItem.id]
      );
      const newQty = Number(upsert.rows[0]?.quantity ?? 1);
      const packing = await this.getPackingState(supplyId, packingCtx);
      const name = supplyItem.product_name || supplyItem.name || supplyItem.sku || 'товар';
      const syncMeta = await withPackingStatusSync(supplyId, packing);
      const activeCargo = (packing.cargoUnits || []).find((c) => Number(c.id) === activeId);
      const weightWarning = buildWeightExceededMessage(activeCargo);
      let message = `${name}: ${newQty} шт. в грузоместе`;
      if (weightWarning) message += `. ${weightWarning}`;
      if (looksLikeCis(code)) {
        await chestnyZnakOps.tryBindCis({
          code,
          kind: 'fbo_transfer',
          sourceType: 'fbo_supply',
          sourceId: supplyId,
          productId: supplyItem.product_id ?? supplyItem.productId ?? null,
          profileId,
          organizationId: supply.organizationId,
        });
      }
      return {
        action: 'product_added',
        message,
        weightWarning,
        activeCargoUnitId: activeId,
        supplyItemId: supplyItem.id,
        quantityInCargo: newQty,
        cis: looksLikeCis(code),
        ...syncMeta,
      };
    }

    const activeCargoR = await query(
      `SELECT id, fbo_supply_id, barcode, created_at
       FROM fbo_supply_cargo_units WHERE id = $1 AND fbo_supply_id = $2`,
      [activeId, supplyId]
    );
    if (activeCargoR.rows?.[0] && normalizeBarcode(activeCargoR.rows[0].barcode) === code) {
      const cargo = mapCargoRow(activeCargoR.rows[0], supply);
      const packing = await this.getPackingState(supplyId, packingCtx);
      return {
        action: 'cargo_selected',
        message: `Грузоместо уже активно: ${cargo.barcodeLabel || formatCargoBarcodeLabel(cargo.barcode)}`,
        activeCargoUnitId: cargo.id,
        cargoUnit: cargo,
        packing,
      };
    }

    if (ozonStrictCargo) {
      const err = new Error(
        isYmSupply(supply)
          ? 'Товар не найден в этой поставке. Для нового грузоместа нажмите «Новое грузоместо»'
          : 'Товар не найден в этой поставке. Для нового грузоместа нажмите «Новое грузоместо» и отсканируйте коробку'
      );
      err.statusCode = 400;
      throw err;
    }

    return this._createCargoUnit(supplyId, code, { profileId, activeId, ...packingCtx });
  }

  /**
   * Снять 1 шт. товара из активного грузоместа по скану штрихкода.
   * @param {{ barcode: string, activeCargoUnitId?: number, revertCollect?: boolean }} body
   * revertCollect — для экспресса: также −1 к collected_quantity (скан делал сборку+упаковку).
   */
  async scanRemove(
    supplyId,
    { barcode, activeCargoUnitId, revertCollect = false } = {},
    { profileId } = {}
  ) {
    const supply = await assertSupplyAccess(supplyId, profileId);
    const weightLimits = await loadFboWeightLimitsForSupply(supply, { profileId });
    const packingCtx = { profileId, supply, weightLimits };
    const code = normalizeBarcode(barcode);
    if (!code) {
      const err = new Error('Укажите штрихкод');
      err.statusCode = 400;
      throw err;
    }

    const activeId = activeCargoUnitId != null ? Number(activeCargoUnitId) : null;
    if (!activeId) {
      const err = new Error('Сначала выберите или отсканируйте грузоместо');
      err.statusCode = 400;
      throw err;
    }

    const cargoCheck = await query(
      `SELECT id, barcode FROM fbo_supply_cargo_units WHERE id = $1 AND fbo_supply_id = $2`,
      [activeId, supplyId]
    );
    if (!cargoCheck.rows?.length) {
      const err = new Error('Активное грузоместо не найдено');
      err.statusCode = 400;
      throw err;
    }

    const supplyItem = await findSupplyItemForRemove(supplyId, activeId, code, profileId);
    if (!supplyItem) {
      const err = new Error('Товар не найден в этой поставке (штрихкод, артикул или SKU)');
      err.statusCode = 400;
      throw err;
    }

    const contentR = await query(
      `SELECT cc.id, cc.quantity
       FROM fbo_supply_cargo_contents cc
       WHERE cc.cargo_unit_id = $1 AND cc.fbo_supply_item_id = $2`,
      [activeId, supplyItem.id]
    );
    if (!contentR.rows?.length) {
      const err = new Error('Этого товара нет в активном грузоместе');
      err.statusCode = 400;
      throw err;
    }

    const row = contentR.rows[0];
    const prevQty = Number(row.quantity);
    if (prevQty <= 1) {
      await query(`DELETE FROM fbo_supply_cargo_contents WHERE id = $1`, [row.id]);
    } else {
      await query(
        `UPDATE fbo_supply_cargo_contents
         SET quantity = quantity - 1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [row.id]
      );
    }

    let collectReverted = false;
    if (revertCollect === true) {
      const col = await query(
        `UPDATE fbo_supply_items
         SET collected_quantity = GREATEST(0, COALESCE(collected_quantity, 0) - 1),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND fbo_supply_id = $2
         RETURNING collected_quantity`,
        [supplyItem.id, supplyId]
      );
      collectReverted = Boolean(col.rows?.[0]);
    }

    const packing = await this.getPackingState(supplyId, packingCtx);
    const name = supplyItem.product_name || supplyItem.name || supplyItem.sku || 'товар';
    const newQty = Math.max(0, prevQty - 1);
    const syncMeta = await withPackingStatusSync(supplyId, packing);
    return {
      action: 'product_removed',
      message: `${name}: −1 шт. из грузоместа ${formatCargoBarcodeLabel(cargoCheck.rows[0].barcode)} (осталось ${newQty})${
        collectReverted ? ' · сборка −1' : ''
      }`,
      activeCargoUnitId: activeId,
      supplyItemId: supplyItem.id,
      quantityInCargo: newQty,
      collectReverted,
      ...syncMeta,
    };
  }

  async getPackingExportRows(supplyId, { profileId } = {}) {
    const supply = await assertSupplyAccess(supplyId, profileId);
    const r = await query(
      `SELECT cc.id, cc.quantity, cc.placement_zone AS content_placement_zone, cc.expires_at,
              cu.barcode AS cargo_barcode, cu.cargo_kind,
              TRIM(COALESCE(i.mp_offer_id, i.sku, p.sku, '')) AS article,
              TRIM(COALESCE(
                i.barcode,
                (SELECT b.barcode FROM barcodes b WHERE b.product_id = p.id ORDER BY b.id LIMIT 1),
                ''
              )) AS product_barcode,
              i.placement_zone AS item_placement_zone, i.ozon_tags
       FROM fbo_supply_cargo_contents cc
       JOIN fbo_supply_cargo_units cu ON cu.id = cc.cargo_unit_id
       JOIN fbo_supply_items i ON i.id = cc.fbo_supply_item_id
       LEFT JOIN products p ON p.id = i.product_id
       WHERE cu.fbo_supply_id = $1
       ORDER BY cu.id ASC, cc.id ASC`,
      [supplyId]
    );

    const productRows = (r.rows || []).map((row) => {
      const placementZone =
        row.content_placement_zone != null && String(row.content_placement_zone).trim() !== ''
          ? String(row.content_placement_zone).trim()
          : row.item_placement_zone != null
            ? String(row.item_placement_zone).trim()
            : '';
      const ozonTags = row.ozon_tags;
      return {
        id: row.id,
        quantity: Number(row.quantity),
        placementZone,
        placementZoneLabel: ozonPlacementZoneForExport(placementZone, ozonTags),
        expiresAt: row.expires_at,
        cargoBarcode: row.cargo_barcode,
        cargoTypeLabel: ozonCargoTypeExportLabel(row.cargo_kind),
        article: row.article,
        productBarcode: row.product_barcode,
        isEmptyCargo: false,
      };
    });

    const emptyCargoRes = await query(
      `SELECT cu.barcode AS cargo_barcode, cu.cargo_kind
       FROM fbo_supply_cargo_units cu
       WHERE cu.fbo_supply_id = $1
         AND NOT EXISTS (
           SELECT 1 FROM fbo_supply_cargo_contents cc WHERE cc.cargo_unit_id = cu.id
         )
       ORDER BY cu.id ASC`,
      [supplyId]
    );
    const emptyCargoRows = (emptyCargoRes.rows || []).map((row) => ({
      id: null,
      quantity: '',
      placementZone: '',
      placementZoneLabel: '',
      expiresAt: null,
      cargoBarcode: row.cargo_barcode,
      cargoTypeLabel: ozonCargoTypeExportLabel(row.cargo_kind),
      article: '',
      productBarcode: '',
      isEmptyCargo: true,
    }));

    return {
      marketplace: supply.marketplace,
      rows: [...productRows, ...emptyCargoRows],
    };
  }

  async updateCargoContent(supplyId, contentId, patch = {}, { profileId } = {}) {
    await assertSupplyAccess(supplyId, profileId);
    const cid = Number(contentId);
    if (!Number.isFinite(cid)) {
      const err = new Error('Некорректная строка состава');
      err.statusCode = 400;
      throw err;
    }

    const check = await query(
      `SELECT cc.id
       FROM fbo_supply_cargo_contents cc
       JOIN fbo_supply_cargo_units cu ON cu.id = cc.cargo_unit_id
       WHERE cc.id = $1 AND cu.fbo_supply_id = $2`,
      [cid, supplyId]
    );
    if (!check.rows?.length) {
      const err = new Error('Строка состава не найдена');
      err.statusCode = 404;
      throw err;
    }

    const fields = [];
    const params = [cid];
    let idx = 2;

    if (patch.placementZone !== undefined) {
      const z = patch.placementZone != null ? String(patch.placementZone).trim() : '';
      fields.push(`placement_zone = $${idx}`);
      params.push(z || null);
      idx += 1;
    }
    if (patch.expiresAt !== undefined) {
      const raw = patch.expiresAt;
      let dateVal = null;
      if (raw != null && String(raw).trim() !== '') {
        const s = String(raw).trim().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
          const err = new Error('Срок годности: формат YYYY-MM-DD');
          err.statusCode = 400;
          throw err;
        }
        dateVal = s;
      }
      fields.push(`expires_at = $${idx}`);
      params.push(dateVal);
      idx += 1;
    }

    if (!fields.length) {
      const packing = await this.getPackingState(supplyId, { profileId });
      return { packing };
    }

    await query(
      `UPDATE fbo_supply_cargo_contents
       SET ${fields.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      params
    );

    const packing = await this.getPackingState(supplyId, { profileId });
    return { packing };
  }

  async deleteCargoUnit(supplyId, cargoUnitId, { profileId } = {}) {
    await assertSupplyAccess(supplyId, profileId);
    const r = await query(
      `DELETE FROM fbo_supply_cargo_units
       WHERE id = $1 AND fbo_supply_id = $2
       RETURNING id`,
      [cargoUnitId, supplyId]
    );
    if (!r.rows?.length) {
      const err = new Error('Грузоместо не найдено');
      err.statusCode = 404;
      throw err;
    }
    const packing = await this.getPackingState(supplyId, { profileId });
    return withPackingStatusSync(supplyId, packing);
  }

  /**
   * Грузоместа Маркета создаются в кабинете. Забираем штрихкоды из PDF ярлыков
   * и добавляем в поставку только те, которых ещё нет.
   */
  async syncYmCargoUnits(supplyId, { profileId } = {}) {
    const supply = await assertSupplyAccess(supplyId, profileId);
    if (!isYmSupply(supply)) {
      const err = new Error('Загрузка грузомест Маркета доступна только для поставок Яндекс.Маркета');
      err.statusCode = 400;
      throw err;
    }
    const { buffer } = await fboSuppliesImportService.fetchYmCargoLabelsPdf(supplyId, { profileId });
    const barcodes = extractYmCargoLabelBarcodes(buffer);
    if (!barcodes.length) {
      const err = new Error('В ярлыках Маркета не найдены штрихкоды грузомест');
      err.statusCode = 502;
      throw err;
    }

    let existingR;
    try {
      existingR = await query(
        `SELECT id, barcode, ym_marketplace_barcode
         FROM fbo_supply_cargo_units
         WHERE fbo_supply_id = $1
         ORDER BY id ASC`,
        [supplyId]
      );
    } catch (err) {
      if (!/ym_marketplace_barcode/i.test(String(err?.message || ''))) throw err;
      existingR = await query(
        `SELECT id, barcode FROM fbo_supply_cargo_units WHERE fbo_supply_id = $1 ORDER BY id ASC`,
        [supplyId]
      );
    }

    const rows = existingR.rows || [];
    const haveOfficial = new Set();
    for (const row of rows) {
      const barcode = String(row.barcode || '').trim();
      const official = String(row.ym_marketplace_barcode || '').trim();
      if (barcode) haveOfficial.add(barcode);
      if (official) haveOfficial.add(official);
    }

    const unboundInternal = rows
      .filter((row) => {
        const barcode = String(row.barcode || '').trim();
        const official = String(row.ym_marketplace_barcode || '').trim();
        return isYmInternalCargoBarcode(barcode, supplyId) && !official;
      })
      .sort(
        (a, b) =>
          (parseYmInternalCargoBoxNo(a.barcode, supplyId) || 0) -
          (parseYmInternalCargoBoxNo(b.barcode, supplyId) || 0)
      );

    const created = [];
    let boundCount = 0;
    for (const barcode of barcodes) {
      if (haveOfficial.has(barcode)) continue;
      const internal = unboundInternal.shift();
      if (internal) {
        await query(
          `UPDATE fbo_supply_cargo_units
           SET ym_marketplace_barcode = $1
           WHERE id = $2 AND fbo_supply_id = $3`,
          [barcode, internal.id, supplyId]
        );
        boundCount += 1;
        haveOfficial.add(barcode);
        continue;
      }
      const ins = await query(
        `INSERT INTO fbo_supply_cargo_units (fbo_supply_id, barcode)
         VALUES ($1, $2)
         ON CONFLICT (fbo_supply_id, barcode) DO NOTHING
         RETURNING id, barcode`,
        [supplyId, barcode]
      );
      if (ins.rows?.[0]) {
        created.push({
          cargoUnitId: ins.rows[0].id,
          barcode: ins.rows[0].barcode,
          existed: false,
        });
        haveOfficial.add(barcode);
      }
    }

    const packing = await this.getPackingState(supplyId, { profileId, supply });
    const synced = await withPackingStatusSync(supplyId, packing);
    const createdCount = created.length;
    const parts = [];
    if (boundCount > 0) parts.push(`привязано к внутренним коробам: ${boundCount}`);
    if (createdCount > 0) parts.push(`добавлено новых: ${createdCount}`);
    return {
      ...synced,
      created,
      createdCount,
      boundCount,
      total: barcodes.length,
      message:
        parts.length > 0
          ? `Ярлыки Маркета загружены, ${parts.join(', ')}. Всего ярлыков: ${barcodes.length}.`
          : `Грузоместа Маркета уже в поставке: ${barcodes.length}.`,
    };
  }

  async createYmInternalCargoUnit(supplyId, { profileId } = {}) {
    const supply = await assertSupplyAccess(supplyId, profileId);
    if (!isYmSupply(supply)) {
      const err = new Error('Внутреннее грузоместо можно создать только для поставки Яндекс.Маркета');
      err.statusCode = 400;
      throw err;
    }
    const existingR = await query(
      `SELECT barcode FROM fbo_supply_cargo_units WHERE fbo_supply_id = $1`,
      [supplyId]
    );
    const boxNo = nextYmInternalCargoBoxNo(
      (existingR.rows || []).map((row) => row.barcode),
      supplyId
    );
    const barcode = ymInternalCargoBarcode(supplyId, boxNo);
    const ins = await query(
      `INSERT INTO fbo_supply_cargo_units (fbo_supply_id, barcode)
       VALUES ($1, $2)
       RETURNING id, fbo_supply_id, barcode, created_at`,
      [supplyId, barcode]
    );
    const cargo = mapCargoRow(ins.rows[0], supply);
    const packing = await this.getPackingState(supplyId, { profileId, supply });
    const synced = await withPackingStatusSync(supplyId, packing);
    return {
      ...synced,
      action: 'cargo_created',
      cargoUnit: cargo,
      cargoUnitId: cargo.id,
      activeCargoUnitId: cargo.id,
      created: [{ cargoUnitId: cargo.id, barcode: cargo.barcode, existed: false }],
      message: `Создано грузоместо: ${cargo.barcodeLabel || cargo.barcode}`,
    };
  }
}

export default new FboSuppliesPackingService();

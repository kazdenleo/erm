/**
 * Адресное хранение: настройки склада, ячейки, закрепление товаров, остатки по ячейкам,
 * перемещения, план склада и тепловая карта.
 *
 * Остаток «без адреса» вычисляется: product_warehouse_stock.quantity − SUM(product_location_stock).
 * Уменьшение остатка склада снимает излишек с ячеек триггером в БД (миграция 226).
 */

import { query, transaction } from '../config/database.js';

export const LOCATION_TYPES = [
  'storage',
  'picking',
  'receiving',
  'shipping',
  'defect',
  'returns',
  'quarantine',
  'buffer',
  'pack',
  'crossdock',
];
export const STORAGE_KINDS = ['shelf', 'pallet', 'floor', 'mezzanine'];
export const ZONE_TYPES = [
  'storage',
  'picking',
  'receiving',
  'shipping',
  'pack',
  'buffer',
  'quarantine',
  'returns',
  'defect',
  'crossdock',
];
export const ADDRESS_MODES = ['fixed', 'dynamic', 'mixed'];
const LAYOUT_ITEM_KINDS = ['rack', 'zone', 'wall', 'door', 'table', 'desk', 'shelf', 'label', 'aisle', 'column', 'stairs'];
const LEVEL_ROLES = ['building', 'floor', 'zone', 'aisle', 'rack', 'bay', 'shelf', 'cell'];
const LEVEL_ROLE_BY_LABEL = {
  корпус: 'building',
  здание: 'building',
  этаж: 'floor',
  ярус: 'floor',
  зона: 'zone',
  проход: 'aisle',
  ряд: 'aisle',
  стеллаж: 'rack',
  секция: 'bay',
  полка: 'shelf',
  ячейка: 'cell',
};
const DEFAULT_FLOORS = [{ id: '1', label: '1 этаж', elevationMm: 0 }];

const DEFAULT_LEVELS = [
  { key: 'zone', label: 'Зона' },
  { key: 'rack', label: 'Стеллаж' },
  { key: 'shelf', label: 'Полка' },
  { key: 'cell', label: 'Ячейка' },
];

const MAX_GENERATE = 5000;
const MAX_LAYOUT_ITEMS = 2000;

function httpError(message, statusCode = 400) {
  const e = new Error(message);
  e.statusCode = statusCode;
  return e;
}

function clampMm(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampElevationMm(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(24000, n);
}

const DEFAULT_ITEM_HEIGHT_MM = { rack: 2000, wall: 3000, door: 2200, table: 750, desk: 750, shelf: 40, column: 3000, stairs: 3000 };

/** Объект плана: миллиметры — источник размера, клетки считаются из масштаба. */
function normalizeLayoutItem(it, cellMm) {
  const kind = LAYOUT_ITEM_KINDS.includes(it?.kind) ? it.kind : 'rack';
  const item = {
    id: String(it?.id ?? '').slice(0, 40),
    kind,
    x: Number.isFinite(Number(it?.x)) ? Number(it.x) : 0,
    y: Number.isFinite(Number(it?.y)) ? Number(it.y) : 0,
    w: Number(it?.w) || 2,
    h: Number(it?.h) || 1,
    rot: Number(it?.rot) || 0,
    label: String(it?.label ?? '').slice(0, 64),
    rackKey: kind === 'rack' ? String(it?.rackKey ?? '').slice(0, 64) : '',
    floorId: String(it?.floorId ?? '1').trim().slice(0, 16) || '1',
    lockPos: it?.lockPos === true,
    lockSize: it?.lockSize === true,
  };
  if (kind === 'rack' || kind === 'table') {
    const front = Math.round(Number(it?.front));
    item.front = Number.isFinite(front)
      ? ((Math.round(front / 90) * 90) % 360 + 360) % 360
      : item.w >= item.h
        ? 90
        : 0;
  }
  if (kind === 'rack') {
    item.storageKind = STORAGE_KINDS.includes(it?.storageKind) ? it.storageKind : 'shelf';
  }
  if (kind === 'zone') {
    item.zoneType = ZONE_TYPES.includes(it?.zoneType) ? it.zoneType : 'storage';
  }
  const minSide = kind === 'rack' ? 100 : 50;
  const widthMm = clampMm(it?.widthMm, minSide, 50000, Math.round(item.w * cellMm));
  const depthMm = clampMm(it?.depthMm, minSide, 50000, Math.round(item.h * cellMm));
  const next = {
    ...item,
    widthMm,
    depthMm,
    w: Math.round((widthMm / cellMm) * 100) / 100,
    h: Math.round((depthMm / cellMm) * 100) / 100,
  };
  if (kind === 'shelf') {
    next.heightMm = clampMm(it?.heightMm, 20, 400, DEFAULT_ITEM_HEIGHT_MM.shelf);
    next.elevationMm = clampElevationMm(it?.elevationMm);
  } else if (DEFAULT_ITEM_HEIGHT_MM[kind]) {
    next.heightMm = clampMm(it?.heightMm, kind === 'table' || kind === 'desk' ? 400 : 200, 12000, DEFAULT_ITEM_HEIGHT_MM[kind]);
    if (kind === 'rack') next.elevationMm = clampElevationMm(it?.elevationMm);
  }
  return next;
}

function toPosInt(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function toIntOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

const naturalCollator = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' });

export function compareParts(a = [], b = []) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const c = naturalCollator.compare(String(a[i] ?? ''), String(b[i] ?? ''));
    if (c !== 0) return c;
  }
  return 0;
}

function isPrintableAscii(s) {
  return /^[\x20-\x7E]+$/.test(String(s || ''));
}

/** Внутренний EAN-13 ячеек (префикс 28): обычные сканеры читают как товарные EAN, в отличие от короткого Code128 L{id}. */
const CELL_EAN_PREFIX = '28';

function ean13CheckDigit(d12) {
  const s = String(d12 || '').replace(/\D/g, '');
  if (s.length !== 12) return null;
  let sum = 0;
  for (let i = 0; i < 12; i += 1) {
    sum += Number(s[i]) * (i % 2 === 0 ? 1 : 3);
  }
  return String((10 - (sum % 10)) % 10);
}

/** EAN-13 для ячейки по id (28 + 10 цифр id + контрольная). */
export function locationBarcodeEan13(locationId) {
  const id = Number(locationId);
  if (!Number.isInteger(id) || id <= 0 || id > 9_999_999_999) return null;
  const body = `${CELL_EAN_PREFIX}${String(id).padStart(10, '0')}`;
  const check = ean13CheckDigit(body);
  return check != null ? `${body}${check}` : null;
}

/** Обратно: наш EAN-13 ячейки → id, иначе null. Сканер может отдать 12 цифр без контрольной. */
export function parseLocationEan13(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits.startsWith(CELL_EAN_PREFIX)) return null;
  let body = null;
  if (digits.length === 13) {
    body = digits.slice(0, 12);
    if (ean13CheckDigit(body) !== digits[12]) return null;
  } else if (digits.length === 12) {
    body = digits;
  } else {
    return null;
  }
  const id = Number(body.slice(CELL_EAN_PREFIX.length));
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** true, если скан похож на служебный ШК ячейки (EAN 28… или L{id}) — нельзя предлагать «привязать к товару». */
export function isCellLocationScanCode(raw) {
  const code = normalizeLocationScanCode(raw);
  if (!code) return false;
  if (/^L\d+$/i.test(code)) return true;
  return parseLocationEan13(code) != null;
}

function isSystemLocationBarcode(value, locationId) {
  const s = String(value || '').trim();
  if (!s) return true;
  if (/^L\d+$/i.test(s)) return true;
  if (parseLocationEan13(s) != null) return true;
  if (locationId != null && s === locationBarcodeEan13(locationId)) return true;
  return false;
}

/**
 * Штрихкод ячейки для печати/скана.
 * По умолчанию — EAN-13 (как у товаров), чтобы обычный сканер не молчал на коротком Code128 L{id}.
 * Явно заданный пользователем barcode (не L{id}/не наш EAN и не адрес) оставляем как есть.
 */
export function effectiveBarcode(loc) {
  const custom = loc?.barcode != null ? String(loc.barcode).trim() : '';
  const code = loc?.code != null ? String(loc.code).trim() : '';
  const id = loc?.id != null && String(loc.id).trim() !== '' ? Number(loc.id) : null;

  if (custom && custom !== code && !isSystemLocationBarcode(custom, id)) {
    return custom;
  }
  if (id != null && Number.isFinite(id)) {
    return locationBarcodeEan13(id) || `L${id}`;
  }
  if (isPrintableAscii(code)) return code;
  return custom || '';
}

/** Нормализация скана этикетки ячейки: AIM-префиксы сканеров, юникод-тире, невидимые символы. */
export function normalizeLocationScanCode(raw) {
  let s = String(raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\r\n\t]+/g, '')
    .trim();
  if (!s) return '';
  // AIM / symbology identifier: ровно «]» + буква + цифра (]C1, ]E0, ]A0…).
  // Не {1,3}: иначе ]E028… съедает «E02» и ломает EAN ячейки → «привязать ШК к товару».
  s = s.replace(/^\][A-Za-z][0-9]/, '');
  s = s.replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-');
  return s.trim();
}

function mapLocation(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    warehouseId: Number(row.warehouse_id),
    code: row.code,
    parts: Array.isArray(row.parts) ? row.parts : [],
    type: row.location_type,
    storageKind: STORAGE_KINDS.includes(row.storage_kind) ? row.storage_kind : 'shelf',
    barcode: row.barcode || null,
    effectiveBarcode: effectiveBarcode(row),
    routeOrder: Number(row.route_order) || 0,
    capacity: row.capacity != null ? Number(row.capacity) : null,
    isActive: row.is_active !== false,
    note: row.note || null,
  };
}

function dbOf(client) {
  return client || { query };
}

function inferLevelRole(it) {
  const key = String(it?.key ?? '').trim();
  if (LEVEL_ROLES.includes(key)) return key;
  const label = String(it?.label ?? '')
    .trim()
    .toLowerCase();
  return LEVEL_ROLE_BY_LABEL[label] || '';
}

function normalizeLevels(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const usedRoles = new Set();
  for (const it of list) {
    const label = String(it?.label ?? '').trim().slice(0, 32);
    if (!label) continue;
    const role = inferLevelRole(it);
    const key = role && !usedRoles.has(role) ? role : String(it?.key ?? '').trim().slice(0, 32) || `level${out.length + 1}`;
    if (role) usedRoles.add(role);
    out.push({ key, label });
  }
  if (out.length < 1 || out.length > 8) {
    throw httpError('Шаблон адреса: от 1 до 8 уровней с названиями');
  }
  return out;
}

function normalizeFloors(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const it of list) {
    const id = String(it?.id ?? '').trim().slice(0, 16);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      label: String(it?.label ?? '').trim().slice(0, 32) || `${out.length + 1} этаж`,
      elevationMm: Math.max(0, Math.min(120000, Math.round(Number(it?.elevationMm) || 0))),
    });
  }
  return out.length ? out : DEFAULT_FLOORS.map((f) => ({ ...f }));
}

function normalizeStorageKind(value, fallback = 'shelf') {
  return STORAGE_KINDS.includes(value) ? value : fallback;
}

function mapSettings(row, warehouseId) {
  if (!row) {
    return {
      warehouseId: Number(warehouseId),
      enabled: false,
      mode: 'fixed',
      trackQuantities: false,
      levels: DEFAULT_LEVELS,
      separator: '-',
      labelWidthMm: 58,
      labelHeightMm: 40,
    };
  }
  let levels = DEFAULT_LEVELS;
  try {
    levels = Array.isArray(row.levels) && row.levels.length ? normalizeLevels(row.levels) : DEFAULT_LEVELS;
  } catch {
    levels = DEFAULT_LEVELS;
  }
  return {
    warehouseId: Number(row.warehouse_id),
    enabled: row.enabled === true,
    mode: row.mode,
    trackQuantities: row.track_quantities === true,
    levels,
    separator: row.separator || '-',
    labelWidthMm: Number(row.label_width_mm) || 58,
    labelHeightMm: Number(row.label_height_mm) || 40,
  };
}

/** Токены уровня генератора: «A-C», «01-12», «1..5», «A,B,D». */
export function expandLevelValues(spec) {
  const src = String(spec ?? '').trim();
  if (!src) throw httpError('Укажите значения для каждого уровня');
  const out = [];
  for (const tokenRaw of src.split(/[,;\s]+/)) {
    const token = tokenRaw.trim();
    if (!token) continue;
    const m = token.match(/^([^-.]+)(?:-|\.\.)([^-.]+)$/);
    if (!m) {
      out.push(token);
      continue;
    }
    const [, a, b] = m;
    if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
      const from = Number(a);
      const to = Number(b);
      const pad = a.length > 1 && a.startsWith('0') ? a.length : 0;
      const step = from <= to ? 1 : -1;
      for (let i = from; step > 0 ? i <= to : i >= to; i += step) {
        out.push(pad ? String(i).padStart(pad, '0') : String(i));
        if (out.length > MAX_GENERATE) throw httpError(`Слишком много значений (больше ${MAX_GENERATE})`);
      }
      continue;
    }
    if (a.length === 1 && b.length === 1) {
      const from = a.toUpperCase().charCodeAt(0);
      const to = b.toUpperCase().charCodeAt(0);
      const step = from <= to ? 1 : -1;
      for (let c = from; step > 0 ? c <= to : c >= to; c += step) {
        out.push(String.fromCharCode(c));
      }
      continue;
    }
    out.push(token);
  }
  return [...new Set(out)];
}

function validateParts(parts, separator) {
  const clean = parts.map((p) => String(p ?? '').trim());
  if (clean.some((p) => !p)) throw httpError('Все части адреса должны быть заполнены');
  if (clean.some((p) => p.includes(separator))) {
    throw httpError(`Часть адреса не может содержать разделитель «${separator}»`);
  }
  const code = clean.join(separator);
  if (code.length > 64) throw httpError('Адрес ячейки длиннее 64 символов');
  return { parts: clean, code };
}

class AddressStorageService {
  // ---------- Склады и настройки ----------

  async listWarehouses({ profileId = null, warehouseIds = null } = {}) {
    const params = [];
    const where = [`LOWER(COALESCE(w.type::text, '')) = 'warehouse'`, `w.supplier_id IS NULL`];
    if (profileId != null) {
      params.push(profileId);
      where.push(`w.profile_id = $${params.length}`);
    }
    if (Array.isArray(warehouseIds)) {
      params.push(warehouseIds);
      where.push(`w.id = ANY($${params.length}::bigint[])`);
    }
    const r = await query(
      `SELECT w.id, w.name, w.address, w.organization_id, s.*,
              (SELECT COUNT(*)::int FROM storage_locations l WHERE l.warehouse_id = w.id) AS locations_count
       FROM warehouses w
       LEFT JOIN warehouse_address_settings s ON s.warehouse_id = w.id
       WHERE ${where.join(' AND ')}
       ORDER BY w.id`,
      params
    );
    return r.rows.map((row) => ({
      id: Number(row.id),
      name: row.name || row.address || `Склад #${row.id}`,
      organizationId: row.organization_id != null ? Number(row.organization_id) : null,
      locationsCount: row.locations_count,
      settings: mapSettings(row.warehouse_id != null ? row : null, row.id),
    }));
  }

  async getSettings(warehouseId) {
    const r = await query(`SELECT * FROM warehouse_address_settings WHERE warehouse_id = $1`, [warehouseId]);
    return mapSettings(r.rows[0], warehouseId);
  }

  async saveSettings(warehouseId, body = {}) {
    const cur = await this.getSettings(warehouseId);
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    const next = {
      enabled: has('enabled') ? body.enabled === true : cur.enabled,
      mode: has('mode') ? String(body.mode) : cur.mode,
      trackQuantities: has('trackQuantities') ? body.trackQuantities === true : cur.trackQuantities,
      levels: has('levels') ? normalizeLevels(body.levels) : cur.levels,
      separator: has('separator') ? String(body.separator ?? '') : cur.separator,
      labelWidthMm: has('labelWidthMm') ? toPosInt(body.labelWidthMm) : cur.labelWidthMm,
      labelHeightMm: has('labelHeightMm') ? toPosInt(body.labelHeightMm) : cur.labelHeightMm,
    };
    if (!ADDRESS_MODES.includes(next.mode)) throw httpError('Неизвестный режим хранения');
    if (!next.separator || next.separator.length > 3 || /[\p{L}\p{N}\s]/u.test(next.separator)) {
      throw httpError('Разделитель — 1–3 символа, не буквы, цифры и пробелы');
    }
    for (const [k, v] of [['ширина', next.labelWidthMm], ['высота', next.labelHeightMm]]) {
      if (!v || v < 15 || v > 200) throw httpError(`Этикетка: ${k} от 15 до 200 мм`);
    }
    if (has('levels') || has('separator')) {
      const r = await query(
        `SELECT COUNT(*)::int AS n FROM storage_locations
         WHERE warehouse_id = $1 AND cardinality(parts) <> $2`,
        [warehouseId, next.levels.length]
      );
      if (r.rows[0].n > 0 && next.levels.length !== cur.levels.length) {
        throw httpError(
          'Число уровней адреса нельзя изменить, пока есть ячейки другого формата. Удалите их или оставьте прежнее число уровней.',
          409
        );
      }
    }
    await query(
      `INSERT INTO warehouse_address_settings
         (warehouse_id, enabled, mode, track_quantities, levels, separator, label_width_mm, label_height_mm, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, CURRENT_TIMESTAMP)
       ON CONFLICT (warehouse_id) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         mode = EXCLUDED.mode,
         track_quantities = EXCLUDED.track_quantities,
         levels = EXCLUDED.levels,
         separator = EXCLUDED.separator,
         label_width_mm = EXCLUDED.label_width_mm,
         label_height_mm = EXCLUDED.label_height_mm,
         updated_at = CURRENT_TIMESTAMP`,
      [
        warehouseId,
        next.enabled,
        next.mode,
        next.trackQuantities,
        JSON.stringify(next.levels),
        next.separator,
        next.labelWidthMm,
        next.labelHeightMm,
      ]
    );
    if (has('separator') && next.separator !== cur.separator) {
      await query(
        `UPDATE storage_locations SET code = array_to_string(parts, $2), updated_at = CURRENT_TIMESTAMP
         WHERE warehouse_id = $1`,
        [warehouseId, next.separator]
      );
    }
    return this.getSettings(warehouseId);
  }

  // ---------- Ячейки ----------

  /** Пустая ячейка без закреплённого товара становится неактивной. */
  async syncEmptyLocationsInactive(warehouseId, client = null) {
    await dbOf(client).query(
      `UPDATE storage_locations l
       SET is_active = false, updated_at = CURRENT_TIMESTAMP
       WHERE l.warehouse_id = $1
         AND COALESCE(l.is_active, true) = true
         AND NOT EXISTS (
           SELECT 1 FROM product_storage_assignments a WHERE a.location_id = l.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM product_location_stock s
           WHERE s.location_id = l.id AND COALESCE(s.quantity, 0) > 0
         )`,
      [warehouseId]
    );
  }

  async activateLocation(locationId, client = null) {
    if (!locationId) return;
    await dbOf(client).query(
      `UPDATE storage_locations
       SET is_active = true, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND COALESCE(is_active, true) = false`,
      [locationId]
    );
  }

  /** Лёгкий список ячеек для печати этикеток — без товаров и остатков. */
  async listLocationsForLabels(warehouseId, ids = null) {
    await this.syncEmptyLocationsInactive(warehouseId);
    const params = [warehouseId];
    const idList = Array.isArray(ids)
      ? [...new Set(ids.map(Number).filter((n) => Number.isFinite(n) && n > 0))]
      : null;
    let sql = `SELECT * FROM storage_locations WHERE warehouse_id = $1`;
    if (idList) {
      if (!idList.length) return [];
      params.push(idList);
      sql += ` AND id = ANY($${params.length}::bigint[])`;
    } else {
      sql += ` AND COALESCE(is_active, true) = true`;
    }
    const r = await query(sql, params);
    const rows = r.rows.map((row) => mapLocation(row));
    if (idList) {
      const order = new Map(idList.map((id, i) => [id, i]));
      rows.sort((a, b) => (order.get(Number(a.id)) ?? 0) - (order.get(Number(b.id)) ?? 0));
    } else {
      rows.sort((a, b) => a.routeOrder - b.routeOrder || compareParts(a.parts, b.parts));
    }
    return rows;
  }

  async listLocations(warehouseId) {
    await this.syncEmptyLocationsInactive(warehouseId);
    const r = await query(
      `SELECT l.*,
              COALESCE(st.qty, 0)::int AS stock_qty,
              COALESCE(prod.items, '[]'::json) AS products
       FROM storage_locations l
       LEFT JOIN LATERAL (
         SELECT SUM(quantity)::int AS qty FROM product_location_stock WHERE location_id = l.id
       ) st ON TRUE
       LEFT JOIN LATERAL (
         SELECT json_agg(json_build_object(
                  'productId', x.product_id,
                  'name', p.name,
                  'sku', p.sku,
                  'assigned', x.assigned,
                  'quantity', x.qty,
                  'barcodes', (
                    SELECT COALESCE(json_agg(bc ORDER BY bc), '[]'::json)
                    FROM (
                      SELECT bc.barcode AS bc FROM barcodes bc WHERE bc.product_id = x.product_id
                      UNION
                      SELECT NULLIF(TRIM(b.barcode), '')
                        FROM product_box_packagings b
                       WHERE b.product_id = x.product_id
                      UNION
                      SELECT NULLIF(TRIM(p.box_barcode), '')
                      WHERE NULLIF(TRIM(COALESCE(p.box_barcode, '')), '') IS NOT NULL
                    ) t
                  ),
                  'marketplaceSkus', (
                    SELECT COALESCE(json_agg(s ORDER BY s), '[]'::json)
                    FROM (
                      SELECT NULLIF(TRIM(ps.sku), '') AS s
                        FROM product_skus ps
                       WHERE ps.product_id = x.product_id
                         AND NULLIF(TRIM(ps.sku), '') IS NOT NULL
                      UNION
                      SELECT NULLIF(TRIM(ps.marketplace_product_id::text), '')
                        FROM product_skus ps
                       WHERE ps.product_id = x.product_id
                         AND ps.marketplace_product_id IS NOT NULL
                    ) m
                  )
                ) ORDER BY x.assigned DESC, p.name) AS items
         FROM (
           SELECT product_id, BOOL_OR(assigned) AS assigned, SUM(qty)::int AS qty
           FROM (
             SELECT product_id, TRUE AS assigned, 0 AS qty
             FROM product_storage_assignments WHERE location_id = l.id
             UNION ALL
             SELECT product_id, FALSE, quantity
             FROM product_location_stock WHERE location_id = l.id
           ) u
           GROUP BY product_id
         ) x
         JOIN products p ON p.id = x.product_id
       ) prod ON TRUE
       WHERE l.warehouse_id = $1`,
      [warehouseId]
    );
    const rows = r.rows.map((row) => ({
      ...mapLocation(row),
      stockQty: row.stock_qty,
      products: row.products || [],
    }));
    rows.sort((a, b) => a.routeOrder - b.routeOrder || compareParts(a.parts, b.parts));
    return rows;
  }

  async getLocation(warehouseId, locationId) {
    const r = await query(`SELECT * FROM storage_locations WHERE id = $1 AND warehouse_id = $2`, [
      locationId,
      warehouseId,
    ]);
    if (!r.rows[0]) throw httpError('Ячейка не найдена', 404);
    return mapLocation(r.rows[0]);
  }

  async createLocation(warehouseId, body = {}) {
    const settings = await this.getSettings(warehouseId);
    const rawParts = Array.isArray(body.parts)
      ? body.parts
      : String(body.code ?? '').split(settings.separator);
    if (rawParts.length !== settings.levels.length) {
      throw httpError(`Адрес должен состоять из ${settings.levels.length} частей`);
    }
    const { parts, code } = validateParts(rawParts, settings.separator);
    const type = LOCATION_TYPES.includes(body.type) ? body.type : 'storage';
    const storageKind = normalizeStorageKind(body.storageKind);
    let routeOrder = toIntOrNull(body.routeOrder);
    if (routeOrder == null) {
      // Ставим рядом с соседними адресами, а не в самый конец списка —
      // иначе при пагинации UI новая ячейка «пропадает» за лимитом «Показать ещё».
      const loadNeighbors = async (prefixLen) => {
        if (prefixLen > 0) {
          return query(
            `SELECT route_order, parts FROM storage_locations
             WHERE warehouse_id = $1 AND cardinality(parts) = $2 AND parts[1:$3] = $4::text[]`,
            [warehouseId, parts.length, prefixLen, parts.slice(0, prefixLen)]
          );
        }
        return query(`SELECT route_order, parts FROM storage_locations WHERE warehouse_id = $1`, [
          warehouseId,
        ]);
      };
      let prefixLen = Math.max(0, parts.length - 1);
      let sibR = await loadNeighbors(prefixLen);
      // Если на этом уровне ещё никого нет (например 3Б-7-7) — ищем среди всего стеллажа/склада.
      while (prefixLen > 0 && !(sibR.rows || []).length) {
        prefixLen -= 1;
        sibR = await loadNeighbors(prefixLen);
      }
      const sibs = (sibR.rows || []).map((row) => ({
        routeOrder: Number(row.route_order) || 0,
        parts: Array.isArray(row.parts) ? row.parts : [],
      }));
      const before = sibs.filter((s) => compareParts(s.parts, parts) < 0);
      const after = sibs.filter((s) => compareParts(s.parts, parts) > 0);
      if (before.length && after.length) {
        const lo = Math.max(...before.map((s) => s.routeOrder));
        const hi = Math.min(...after.map((s) => s.routeOrder));
        routeOrder = hi > lo + 1 ? Math.floor((lo + hi) / 2) : lo + 1;
      } else if (before.length) {
        routeOrder = Math.max(...before.map((s) => s.routeOrder)) + 10;
      } else if (after.length) {
        routeOrder = Math.max(0, Math.min(...after.map((s) => s.routeOrder)) - 10);
      } else {
        const maxR = await query(
          `SELECT COALESCE(MAX(route_order), 0)::int AS m FROM storage_locations WHERE warehouse_id = $1`,
          [warehouseId]
        );
        routeOrder = (maxR.rows[0]?.m || 0) + 10;
      }
    }
    try {
      const explicitBc = body.barcode ? String(body.barcode).trim().slice(0, 64) : '';
      const initialBc = explicitBc || (isPrintableAscii(code) ? code : null);
      const r = await query(
        `INSERT INTO storage_locations
           (warehouse_id, code, parts, location_type, storage_kind, barcode, route_order, capacity, note, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false)
         RETURNING *`,
        [
          warehouseId,
          code,
          parts,
          type,
          storageKind,
          initialBc,
          routeOrder,
          toIntOrNull(body.capacity),
          body.note ? String(body.note).slice(0, 500) : null,
        ]
      );
      let row = r.rows[0];
      // Кириллический адрес: на этикетке Code128 = L{id} — сразу пишем в barcode.
      if (row && !row.barcode) {
        const upd = await query(
          `UPDATE storage_locations SET barcode = 'L' || id::text, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 RETURNING *`,
          [row.id]
        );
        row = upd.rows[0] || row;
      }
      return mapLocation(row);
    } catch (e) {
      if (e?.code === '23505') throw httpError(`Ячейка ${code} уже есть`, 409);
      throw e;
    }
  }

  /** Генерация декартова произведения значений уровней. dryRun — только предпросмотр. */
  async generateLocations(warehouseId, body = {}) {
    const settings = await this.getSettings(warehouseId);
    const specs = Array.isArray(body.levels) ? body.levels : [];
    if (specs.length !== settings.levels.length) {
      throw httpError(`Нужно задать значения для ${settings.levels.length} уровней`);
    }
    const lists = specs.map((s) => expandLevelValues(typeof s === 'string' ? s : s?.values));
    const total = lists.reduce((acc, l) => acc * l.length, 1);
    if (total > MAX_GENERATE) throw httpError(`За раз можно создать не больше ${MAX_GENERATE} ячеек (получилось ${total})`);

    let combos = [[]];
    for (const list of lists) {
      const next = [];
      for (const prefix of combos) for (const v of list) next.push([...prefix, v]);
      combos = next;
    }
    const items = combos.map((parts) => validateParts(parts, settings.separator));
    if (body.dryRun) {
      return { total, sample: items.slice(0, 12).map((i) => i.code) };
    }
    const type = LOCATION_TYPES.includes(body.type) ? body.type : 'storage';
    const storageKind = normalizeStorageKind(body.storageKind);
    const capacity = toIntOrNull(body.capacity);
    const maxR = await query(
      `SELECT COALESCE(MAX(route_order), 0)::int AS m FROM storage_locations WHERE warehouse_id = $1`,
      [warehouseId]
    );
    const base = maxR.rows[0].m;
    const r = await query(
      `INSERT INTO storage_locations (warehouse_id, code, parts, location_type, storage_kind, barcode, route_order, capacity, is_active)
       SELECT $1::bigint, t.code, string_to_array(t.parts_joined, E'\\x1f'), $4::varchar, $7::varchar, t.code, $5::int + t.ord * 10, $6::int, false
       FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS t(code, parts_joined, ord)
       ON CONFLICT (warehouse_id, code) DO NOTHING
       RETURNING id`,
      [
        warehouseId,
        items.map((i) => i.code),
        items.map((i) => i.parts.join('\x1f')),
        type,
        base,
        capacity,
        storageKind,
      ]
    );
    return { total, created: r.rowCount, skipped: total - r.rowCount };
  }

  async updateLocation(warehouseId, locationId, body = {}) {
    const cur = await this.getLocation(warehouseId, locationId);
    const settings = await this.getSettings(warehouseId);
    const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
    let parts = cur.parts;
    let code = cur.code;
    if (has('parts') || has('code')) {
      const raw = Array.isArray(body.parts) ? body.parts : String(body.code ?? '').split(settings.separator);
      if (raw.length !== settings.levels.length) {
        throw httpError(`Адрес должен состоять из ${settings.levels.length} частей`);
      }
      ({ parts, code } = validateParts(raw, settings.separator));
    }
    const type = has('type') ? body.type : cur.type;
    if (!LOCATION_TYPES.includes(type)) throw httpError('Неизвестный тип ячейки');
    const storageKind = has('storageKind') ? normalizeStorageKind(body.storageKind, '') : cur.storageKind;
    if (!STORAGE_KINDS.includes(storageKind)) throw httpError('Неизвестный тип хранения');
    try {
      const r = await query(
        `UPDATE storage_locations SET
           code = $3, parts = $4, location_type = $5, storage_kind = $6, barcode = $7, route_order = $8,
           capacity = $9, is_active = $10, note = $11, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND warehouse_id = $2
         RETURNING *`,
        [
          locationId,
          warehouseId,
          code,
          parts,
          type,
          storageKind,
          has('barcode') ? (body.barcode ? String(body.barcode).trim().slice(0, 64) : null) : cur.barcode,
          has('routeOrder') ? toIntOrNull(body.routeOrder) ?? 0 : cur.routeOrder,
          has('capacity') ? toIntOrNull(body.capacity) : cur.capacity,
          has('isActive') ? body.isActive !== false : cur.isActive,
          has('note') ? (body.note ? String(body.note).slice(0, 500) : null) : cur.note,
        ]
      );
      await this.syncEmptyLocationsInactive(warehouseId);
      return this.getLocation(warehouseId, locationId);
    } catch (e) {
      if (e?.code === '23505') throw httpError(`Ячейка с таким адресом или штрихкодом уже есть`, 409);
      throw e;
    }
  }

  async bulkUpdateLocations(warehouseId, ids, patch = {}) {
    const list = (Array.isArray(ids) ? ids : []).map(toPosInt).filter(Boolean);
    if (!list.length) return { updated: 0 };
    const sets = [];
    const params = [warehouseId, list];
    if (patch.type !== undefined) {
      if (!LOCATION_TYPES.includes(patch.type)) throw httpError('Неизвестный тип ячейки');
      params.push(patch.type);
      sets.push(`location_type = $${params.length}`);
    }
    if (patch.storageKind !== undefined) {
      if (!STORAGE_KINDS.includes(patch.storageKind)) throw httpError('Неизвестный тип хранения');
      params.push(patch.storageKind);
      sets.push(`storage_kind = $${params.length}`);
    }
    if (patch.capacity !== undefined) {
      params.push(toIntOrNull(patch.capacity));
      sets.push(`capacity = $${params.length}`);
    }
    if (patch.isActive !== undefined) {
      params.push(patch.isActive !== false);
      sets.push(`is_active = $${params.length}`);
    }
    if (!sets.length) return { updated: 0 };
    const r = await query(
      `UPDATE storage_locations SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE warehouse_id = $1 AND id = ANY($2::bigint[])`,
      params
    );
    await this.syncEmptyLocationsInactive(warehouseId);
    return { updated: r.rowCount };
  }

  async deleteLocations(warehouseId, ids, { force = false } = {}) {
    const list = (Array.isArray(ids) ? ids : []).map(toPosInt).filter(Boolean);
    if (!list.length) return { deleted: 0 };
    if (!force) {
      const r = await query(
        `SELECT l.code FROM storage_locations l
         WHERE l.warehouse_id = $1 AND l.id = ANY($2::bigint[])
           AND EXISTS (SELECT 1 FROM product_location_stock s WHERE s.location_id = l.id)
         LIMIT 5`,
        [warehouseId, list]
      );
      if (r.rows.length) {
        const e = httpError(
          `В ячейках есть товар (${r.rows.map((x) => x.code).join(', ')}). При удалении он перейдёт в «Без адреса».`,
          409
        );
        e.details = { code: 'LOCATION_HAS_STOCK' };
        throw e;
      }
    }
    const r = await query(
      `DELETE FROM storage_locations WHERE warehouse_id = $1 AND id = ANY($2::bigint[])`,
      [warehouseId, list]
    );
    return { deleted: r.rowCount };
  }

  /** Перенумеровать маршрут: по адресу или «змейкой» (каждый второй стеллаж в обратном порядке). */
  async renumberRoute(warehouseId, { strategy = 'code' } = {}) {
    const r = await query(`SELECT id, parts FROM storage_locations WHERE warehouse_id = $1`, [warehouseId]);
    const rows = r.rows.map((x) => ({ id: Number(x.id), parts: x.parts || [] }));
    rows.sort((a, b) => compareParts(a.parts, b.parts));
    let ordered = rows;
    if (strategy === 'serpentine') {
      const groups = [];
      for (const row of rows) {
        const key = row.parts.slice(0, Math.max(1, row.parts.length - 2)).join('\x1f');
        const last = groups[groups.length - 1];
        if (last && last.key === key) last.rows.push(row);
        else groups.push({ key, rows: [row] });
      }
      ordered = groups.flatMap((g, i) => (i % 2 === 1 ? [...g.rows].reverse() : g.rows));
    }
    if (!ordered.length) return { updated: 0 };
    await query(
      `UPDATE storage_locations l SET route_order = t.ord * 10, updated_at = CURRENT_TIMESTAMP
       FROM unnest($2::bigint[]) WITH ORDINALITY AS t(id, ord)
       WHERE l.id = t.id AND l.warehouse_id = $1`,
      [warehouseId, ordered.map((x) => x.id)]
    );
    return { updated: ordered.length };
  }

  async resolveLocationByScan(warehouseId, raw) {
    const code = normalizeLocationScanCode(raw);
    if (!code) return null;
    const m = code.match(/^L(\d+)$/i);
    const idFromL = m ? Number(m[1]) : null;
    const idFromEan = parseLocationEan13(code);
    // Телефон/сканер иногда отдают голый id без префикса L (напр. «111» вместо «L111»).
    // Длинные EAN товара не считаем id ячейки.
    const bareId =
      idFromL == null && idFromEan == null && /^\d{1,8}$/.test(code) ? Number(code) : null;
    const idHint = idFromL ?? idFromEan ?? bareId;
    const r = await query(
      `SELECT * FROM storage_locations
       WHERE warehouse_id = $1
         AND (
           barcode = $2
           OR UPPER(COALESCE(barcode, '')) = UPPER($2)
           OR UPPER(code) = UPPER($2)
           OR UPPER(REPLACE(REPLACE(REPLACE(code, '–', '-'), '—', '-'), '−', '-')) = UPPER($2)
           OR ($3::bigint IS NOT NULL AND id = $3::bigint)
           OR UPPER('L' || id::text) = UPPER($2)
         )
       ORDER BY
         CASE
           WHEN barcode = $2 THEN 0
           WHEN UPPER(COALESCE(barcode, '')) = UPPER($2) THEN 1
           WHEN UPPER('L' || id::text) = UPPER($2) THEN 2
           WHEN $3::bigint IS NOT NULL AND id = $3::bigint THEN 3
           ELSE 4
         END
       LIMIT 1`,
      [warehouseId, code, idHint]
    );
    return mapLocation(r.rows[0]);
  }

  /** Ячейка есть, но на другом складе того же профиля — для понятной ошибки в UI. */
  async findLocationScanElsewhere(warehouseId, raw, { profileId = null } = {}) {
    const code = normalizeLocationScanCode(raw);
    if (!code) return null;
    const m = code.match(/^L(\d+)$/i);
    const idFromL = m ? Number(m[1]) : null;
    const idFromEan = parseLocationEan13(code);
    const bareId =
      idFromL == null && idFromEan == null && /^\d{1,8}$/.test(code) ? Number(code) : null;
    const idHint = idFromL ?? idFromEan ?? bareId;
    const params = [code, idHint, Number(warehouseId)];
    let profileSql = '';
    if (profileId != null) {
      params.push(profileId);
      profileSql = `AND w.profile_id = $${params.length}`;
    }
    const r = await query(
      `SELECT l.*, w.name AS warehouse_name
       FROM storage_locations l
       JOIN warehouses w ON w.id = l.warehouse_id AND w.supplier_id IS NULL
       WHERE l.warehouse_id IS DISTINCT FROM $3
         AND (
           l.barcode = $1
           OR UPPER(COALESCE(l.barcode, '')) = UPPER($1)
           OR UPPER(l.code) = UPPER($1)
           OR UPPER(REPLACE(REPLACE(REPLACE(l.code, '–', '-'), '—', '-'), '−', '-')) = UPPER($1)
           OR ($2::bigint IS NOT NULL AND l.id = $2::bigint)
           OR UPPER('L' || l.id::text) = UPPER($1)
         )
         ${profileSql}
       ORDER BY l.id
       LIMIT 1`,
      params
    );
    if (!r.rows[0]) return null;
    return {
      location: mapLocation(r.rows[0]),
      warehouseId: Number(r.rows[0].warehouse_id),
      warehouseName: r.rows[0].warehouse_name || `Склад #${r.rows[0].warehouse_id}`,
      scanned: code,
    };
  }

  // ---------- Товары ----------

  async assertProductInProfile(productId, profileId) {
    const r = await query(`SELECT id, profile_id, product_type FROM products WHERE id = $1`, [productId]);
    const p = r.rows[0];
    if (!p) throw httpError('Товар не найден', 404);
    if (profileId != null && p.profile_id != null && String(p.profile_id) !== String(profileId)) {
      throw httpError('Товар не найден', 404);
    }
    return p;
  }

  async searchProducts(warehouseId, { q = '', profileId = null, limit = 20 } = {}) {
    const term = String(q ?? '').trim();
    if (!term) return [];
    const params = [warehouseId, `%${term}%`, term, Math.min(50, Math.max(1, Number(limit) || 20))];
    let profileSql = '';
    if (profileId != null) {
      params.push(profileId);
      profileSql = `AND p.profile_id = $${params.length}`;
    }
    const r = await query(
      `SELECT p.id, p.name, p.sku,
              COALESCE(pws.quantity, 0)::int AS wh_qty,
              a.location_id, sl.code AS location_code
       FROM products p
       LEFT JOIN product_warehouse_stock pws ON pws.product_id = p.id AND pws.warehouse_id = $1
       LEFT JOIN product_storage_assignments a ON a.product_id = p.id AND a.warehouse_id = $1
       LEFT JOIN storage_locations sl ON sl.id = a.location_id
       WHERE COALESCE(p.is_archived, false) = false
         AND (p.name ILIKE $2 OR p.sku ILIKE $2 OR p.id::text = $3
              OR EXISTS (SELECT 1 FROM barcodes bc WHERE bc.product_id = p.id AND bc.barcode = $3))
         ${profileSql}
       ORDER BY (p.sku ILIKE $3) DESC, p.name
       LIMIT $4`,
      params
    );
    return r.rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      sku: row.sku,
      warehouseQty: row.wh_qty,
      assignedLocationId: row.location_id != null ? Number(row.location_id) : null,
      assignedLocationCode: row.location_code || null,
    }));
  }

  /**
   * Весь остаток товара на складе — только в закреплённой ячейке.
   * Строки в других ячейках переносятся туда. Без закрепления ничего не делает.
   */
  async _consolidateToAssigned(db, warehouseId, productIds, { userId = null, note = null } = {}) {
    const ids = [...new Set((Array.isArray(productIds) ? productIds : []).map(toPosInt).filter(Boolean))];
    const wid = toPosInt(warehouseId);
    if (!wid || !ids.length) return { products: 0, quantity: 0 };
    const noteText = String(note || 'Сведение в закреплённую ячейку').slice(0, 300);
    const r = await db.query(
      `WITH stray AS (
         SELECT pls.product_id, pls.location_id AS from_id, a.location_id AS to_id, pls.quantity
         FROM product_location_stock pls
         JOIN product_storage_assignments a
           ON a.product_id = pls.product_id AND a.warehouse_id = pls.warehouse_id
         WHERE pls.warehouse_id = $1
           AND pls.product_id = ANY($2::bigint[])
           AND pls.location_id <> a.location_id
       ),
       removed AS (
         DELETE FROM product_location_stock pls
         USING stray s
         WHERE pls.product_id = s.product_id AND pls.location_id = s.from_id
         RETURNING s.product_id, s.from_id, s.to_id, s.quantity
       ),
       added AS (
         INSERT INTO product_location_stock (product_id, location_id, warehouse_id, quantity)
         SELECT product_id, to_id, $1::bigint, SUM(quantity)::int
         FROM removed
         GROUP BY product_id, to_id
         ON CONFLICT (product_id, location_id) DO UPDATE SET
           quantity = product_location_stock.quantity + EXCLUDED.quantity,
           updated_at = CURRENT_TIMESTAMP
         RETURNING product_id
       )
       INSERT INTO storage_location_movements
         (product_id, warehouse_id, from_location_id, to_location_id, quantity, kind, user_id, note)
       SELECT product_id, $1::bigint, from_id, to_id, quantity, 'move', $3::bigint, $4
       FROM removed
       WHERE EXISTS (SELECT 1 FROM added)
       RETURNING product_id, quantity`,
      [wid, ids, userId, noteText]
    );
    const products = new Set(r.rows.map((row) => Number(row.product_id)));
    return {
      products: products.size,
      quantity: r.rows.reduce((sum, row) => sum + (Number(row.quantity) || 0), 0),
    };
  }

  async consolidateWarehouse(warehouseId, { userId = null } = {}) {
    const wid = toPosInt(warehouseId);
    if (!wid) return { products: 0, quantity: 0 };
    const ids = await query(
      `SELECT DISTINCT product_id FROM product_location_stock WHERE warehouse_id = $1`,
      [wid]
    );
    const productIds = ids.rows.map((row) => Number(row.product_id));
    if (!productIds.length) return { products: 0, quantity: 0 };
    return transaction((client) =>
      this._consolidateToAssigned(client, wid, productIds, {
        userId,
        note: 'Сведение в закреплённую ячейку',
      })
    );
  }

  async assignProduct(warehouseId, productId, locationId, { profileId = null } = {}) {
    const p = await this.assertProductInProfile(productId, profileId);
    if (locationId == null || locationId === '') {
      await query(`DELETE FROM product_storage_assignments WHERE product_id = $1 AND warehouse_id = $2`, [
        productId,
        warehouseId,
      ]);
      await this.syncEmptyLocationsInactive(warehouseId);
      return null;
    }
    const loc = await this.getLocation(warehouseId, locationId);
    await transaction(async (client) => {
      await client.query(
        `INSERT INTO product_storage_assignments (product_id, warehouse_id, location_id, updated_at)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
         ON CONFLICT (product_id, warehouse_id) DO UPDATE SET
           location_id = EXCLUDED.location_id, updated_at = CURRENT_TIMESTAMP`,
        [productId, warehouseId, loc.id]
      );
      await this.activateLocation(loc.id, client);
      await this._consolidateToAssigned(client, warehouseId, [productId], {
        note: 'Перенос в закреплённую ячейку',
      });
      await this.syncEmptyLocationsInactive(warehouseId, client);
    });
    return this.getLocation(warehouseId, loc.id);
  }

  /** Импорт закрепления из текста: «артикул<TAB|;|,>адрес» по строке. */
  async importAssignments(warehouseId, text, { profileId = null } = {}) {
    const lines = String(text ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return { assigned: 0, errors: [] };
    if (lines.length > 10000) throw httpError('Не больше 10 000 строк за раз');
    const pairs = [];
    const errors = [];
    for (const [i, line] of lines.entries()) {
      const m = line.match(/^(.+?)[\t;,]+\s*(.+)$/);
      if (!m) {
        errors.push(`Строка ${i + 1}: нужен формат «артикул;адрес»`);
        continue;
      }
      pairs.push({ line: i + 1, sku: m[1].trim(), code: m[2].trim() });
    }
    const skus = [...new Set(pairs.map((p) => p.sku.toLowerCase()))];
    const codes = [...new Set(pairs.map((p) => p.code.toUpperCase()))];
    const params = [skus];
    let profileSql = '';
    if (profileId != null) {
      params.push(profileId);
      profileSql = `AND profile_id = $2`;
    }
    const [prodR, locR] = await Promise.all([
      query(
        `SELECT id, LOWER(sku) AS k FROM products
         WHERE LOWER(sku) = ANY($1::text[]) ${profileSql}`,
        params
      ),
      query(
        `SELECT id, UPPER(code) AS k FROM storage_locations WHERE warehouse_id = $1 AND UPPER(code) = ANY($2::text[])`,
        [warehouseId, codes]
      ),
    ]);
    const prodBy = new Map(prodR.rows.map((r) => [r.k, Number(r.id)]));
    const locBy = new Map(locR.rows.map((r) => [r.k, Number(r.id)]));
    const pids = [];
    const lids = [];
    for (const p of pairs) {
      const pid = prodBy.get(p.sku.toLowerCase());
      const lid = locBy.get(p.code.toUpperCase());
      if (!pid) errors.push(`Строка ${p.line}: товар «${p.sku}» не найден`);
      else if (!lid) errors.push(`Строка ${p.line}: ячейка «${p.code}» не найдена`);
      else {
        pids.push(pid);
        lids.push(lid);
      }
    }
    if (pids.length) {
      await transaction(async (client) => {
        await client.query(
          `INSERT INTO product_storage_assignments (product_id, warehouse_id, location_id, updated_at)
           SELECT DISTINCT ON (t.pid) t.pid, $1::bigint, t.lid, CURRENT_TIMESTAMP
           FROM unnest($2::bigint[], $3::bigint[]) WITH ORDINALITY AS t(pid, lid, ord)
           ORDER BY t.pid, t.ord DESC
           ON CONFLICT (product_id, warehouse_id) DO UPDATE SET
             location_id = EXCLUDED.location_id, updated_at = CURRENT_TIMESTAMP`,
          [warehouseId, pids, lids]
        );
        await this._consolidateToAssigned(client, warehouseId, pids, {
          note: 'Перенос в закреплённую ячейку',
        });
        await client.query(
          `UPDATE storage_locations
           SET is_active = true, updated_at = CURRENT_TIMESTAMP
           WHERE warehouse_id = $1 AND id = ANY($2::bigint[])`,
          [warehouseId, [...new Set(lids)]]
        );
        await this.syncEmptyLocationsInactive(warehouseId, client);
      });
    }
    return { assigned: new Set(pids).size, errors: errors.slice(0, 200), errorsTotal: errors.length };
  }

  /**
   * Где лежит товар: остатки по всем своим складам профиля.
   * Адресные детали (ячейки/закрепление) — только у складов с включённым адресным учётом.
   */
  async getProductLocations(productId, { profileId = null, warehouseIds = null } = {}) {
    await this.assertProductInProfile(productId, profileId);
    // Все склады профиля (в т.ч. без адресного учёта) — иначе FBO и т.п. пропадают и UI видит 0.
    const warehouses = await this.listWarehouses({ profileId, warehouseIds });
    if (!warehouses.length) return { warehouses: [] };
    const wids = warehouses.map((w) => w.id);
    const [pwsR, asgR, stR] = await Promise.all([
      query(
        `SELECT warehouse_id, quantity FROM product_warehouse_stock
         WHERE product_id = $1 AND warehouse_id = ANY($2::bigint[])`,
        [productId, wids]
      ),
      query(
        `SELECT a.warehouse_id, l.* FROM product_storage_assignments a
         JOIN storage_locations l ON l.id = a.location_id
         WHERE a.product_id = $1 AND a.warehouse_id = ANY($2::bigint[])`,
        [productId, wids]
      ),
      query(
        `SELECT s.quantity, l.* FROM product_location_stock s
         JOIN storage_locations l ON l.id = s.location_id
         WHERE s.product_id = $1 AND s.warehouse_id = ANY($2::bigint[])
         ORDER BY l.route_order, l.code`,
        [productId, wids]
      ),
    ]);
    const qtyBy = new Map(pwsR.rows.map((r) => [Number(r.warehouse_id), Number(r.quantity) || 0]));
    const asgBy = new Map(asgR.rows.map((r) => [Number(r.warehouse_id), mapLocation(r)]));

    // Свободный остаток (onHand − резерв) — для перемещений/лимитов в UI.
    const availableBy = new Map();
    try {
      const { getProductSupplySnapshotWithClient } = await import('./sellableQuantity.service.js');
      await Promise.all(
        wids.map(async (wid) => {
          try {
            const snap = await getProductSupplySnapshotWithClient(null, productId, {
              warehouseId: wid,
            });
            availableBy.set(
              Number(wid),
              Math.max(0, Number(snap?.available ?? snap?.availableSupply) || 0)
            );
          } catch {
            availableBy.set(Number(wid), Math.max(0, qtyBy.get(Number(wid)) || 0));
          }
        })
      );
    } catch {
      for (const wid of wids) {
        availableBy.set(Number(wid), Math.max(0, qtyBy.get(Number(wid)) || 0));
      }
    }

    return {
      warehouses: warehouses.map((w) => {
        const addressEnabled = w.settings?.enabled === true;
        const stocks = addressEnabled
          ? stR.rows
              .filter((r) => Number(r.warehouse_id) === w.id)
              .map((r) => ({ location: mapLocation(r), quantity: Number(r.quantity) }))
          : [];
        const placed = stocks.reduce((s, x) => s + x.quantity, 0);
        const total = qtyBy.get(w.id) || 0;
        const availableQty = availableBy.has(w.id) ? availableBy.get(w.id) : total;
        return {
          warehouseId: w.id,
          warehouseName: w.name,
          settings: w.settings,
          warehouseQty: total,
          availableQty,
          assigned: addressEnabled ? asgBy.get(w.id) || null : null,
          stocks,
          unplaced: Math.max(0, total - placed),
        };
      }),
    };
  }

  /**
   * Адреса для списка товаров (сборка, сбор FBO). Порядок: закреплённая, затем ячейки с остатком по маршруту.
   * @returns {Record<number, Array<{warehouseId, locationId, code, routeOrder, assigned, quantity}>>}
   */
  async lookupProducts(productIds, { profileId = null, warehouseIds = null } = {}) {
    const ids = [...new Set((Array.isArray(productIds) ? productIds : []).map(toPosInt).filter(Boolean))].slice(0, 5000);
    if (!ids.length) return {};
    const warehouses = (await this.listWarehouses({ profileId, warehouseIds })).filter((w) => w.settings.enabled);
    if (!warehouses.length) return {};
    const wids = warehouses.map((w) => w.id);
    const r = await query(
      `SELECT u.product_id, u.warehouse_id, l.id AS location_id, l.code, l.route_order,
              BOOL_OR(u.assigned) AS assigned, SUM(u.qty)::int AS quantity
       FROM (
         SELECT product_id, warehouse_id, location_id, TRUE AS assigned, 0 AS qty
         FROM product_storage_assignments
         WHERE product_id = ANY($1::bigint[]) AND warehouse_id = ANY($2::bigint[])
         UNION ALL
         SELECT product_id, warehouse_id, location_id, FALSE, quantity
         FROM product_location_stock
         WHERE product_id = ANY($1::bigint[]) AND warehouse_id = ANY($2::bigint[])
       ) u
       JOIN storage_locations l ON l.id = u.location_id
       GROUP BY u.product_id, u.warehouse_id, l.id, l.code, l.route_order
       ORDER BY u.product_id, BOOL_OR(u.assigned) DESC, l.route_order, l.code`,
      [ids, wids]
    );
    const out = {};
    for (const row of r.rows) {
      const pid = Number(row.product_id);
      (out[pid] ||= []).push({
        warehouseId: Number(row.warehouse_id),
        locationId: Number(row.location_id),
        code: row.code,
        routeOrder: Number(row.route_order) || 0,
        assigned: row.assigned === true,
        quantity: Number(row.quantity) || 0,
      });
    }
    return out;
  }

  /**
   * Для UI приёмки/сборки: включено ли адресное хранение и основная ячейка товара
   * (закреплённая, иначе первая с остатком по маршруту).
   */
  async storageUiForProducts(productIds, { profileId = null, warehouseId = null } = {}) {
    const ids = [...new Set((Array.isArray(productIds) ? productIds : []).map(toPosInt).filter(Boolean))];
    const warehouseIds = warehouseId != null ? [toPosInt(warehouseId)].filter(Boolean) : null;
    const warehouses = (await this.listWarehouses({ profileId, warehouseIds })).filter((w) => w.settings.enabled);
    if (!warehouses.length) return { addressStorageEnabled: false, locations: {} };
    if (!ids.length) return { addressStorageEnabled: true, locations: {} };
    const lookup = await this.lookupProducts(ids, {
      profileId,
      warehouseIds: warehouses.map((w) => w.id),
    });
    const locations = {};
    for (const pid of ids) {
      const list = lookup[pid] || [];
      const preferred = list.find((x) => x.assigned) || list[0] || null;
      locations[pid] = preferred
        ? { code: preferred.code, assigned: preferred.assigned === true, warehouseId: preferred.warehouseId }
        : null;
    }
    return { addressStorageEnabled: true, locations };
  }

  // ---------- Остатки по ячейкам и перемещения ----------

  async moveStock(warehouseId, body = {}, { userId = null, profileId = null } = {}) {
    const productId = toPosInt(body.productId);
    const quantity = toPosInt(body.quantity);
    if (!productId) throw httpError('Укажите товар');
    if (!quantity) throw httpError('Количество должно быть целым числом больше нуля');
    await this.assertProductInProfile(productId, profileId);
    const fromId = toPosInt(body.fromLocationId);
    let toId = toPosInt(body.toLocationId);
    if (!toId && body.toAssigned === true) {
      const a = await query(
        `SELECT location_id FROM product_storage_assignments WHERE product_id = $1 AND warehouse_id = $2`,
        [productId, warehouseId]
      );
      toId = a.rows[0] ? Number(a.rows[0].location_id) : null;
      if (!toId) throw httpError('У товара нет закреплённой ячейки на этом складе');
    }
    if (fromId && toId && fromId === toId) throw httpError('Ячейки «откуда» и «куда» совпадают');
    if (!fromId && !toId) throw httpError('Укажите ячейку «откуда» или «куда»');

    return transaction(async (client) => {
      const pws = await client.query(
        `SELECT quantity FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2 FOR UPDATE`,
        [productId, warehouseId]
      );
      const whQty = Number(pws.rows[0]?.quantity) || 0;
      const locs = await client.query(
        `SELECT id, code, capacity FROM storage_locations WHERE warehouse_id = $1 AND id = ANY($2::bigint[])`,
        [warehouseId, [fromId, toId].filter(Boolean)]
      );
      const locBy = new Map(locs.rows.map((r) => [Number(r.id), r]));
      if (fromId && !locBy.has(fromId)) throw httpError('Ячейка «откуда» не найдена', 404);
      if (toId && !locBy.has(toId)) throw httpError('Ячейка «куда» не найдена', 404);

      let have = 0;
      if (fromId) {
        const src = await client.query(
          `SELECT quantity FROM product_location_stock WHERE product_id = $1 AND location_id = $2 FOR UPDATE`,
          [productId, fromId]
        );
        have = Number(src.rows[0]?.quantity) || 0;
        if (have < quantity) {
          throw httpError(`В ячейке ${locBy.get(fromId).code} только ${have} шт`, 409);
        }
      } else {
        const placed = await client.query(
          `SELECT COALESCE(SUM(quantity), 0)::int AS s FROM product_location_stock
           WHERE product_id = $1 AND warehouse_id = $2`,
          [productId, warehouseId]
        );
        const unplaced = whQty - placed.rows[0].s;
        if (unplaced < quantity) {
          throw httpError(`Без адреса только ${Math.max(0, unplaced)} шт`, 409);
        }
      }

      if (toId && !body.force) {
        const cap = locBy.get(toId).capacity;
        if (cap != null) {
          const inCell = await client.query(
            `SELECT COALESCE(SUM(quantity), 0)::int AS s FROM product_location_stock WHERE location_id = $1`,
            [toId]
          );
          if (inCell.rows[0].s + quantity > Number(cap)) {
            const e = httpError(
              `Ячейка ${locBy.get(toId).code} переполнится: вместимость ${cap}, будет ${inCell.rows[0].s + quantity}`,
              409
            );
            e.details = { code: 'LOCATION_OVER_CAPACITY' };
            throw e;
          }
        }
      }

      if (fromId) {
        // quantity > 0: списание всей ячейки — удалить строку, а не обнулить.
        if (have === quantity) {
          await client.query(
            `DELETE FROM product_location_stock WHERE product_id = $1 AND location_id = $2`,
            [productId, fromId]
          );
        } else {
          await client.query(
            `UPDATE product_location_stock SET quantity = quantity - $3, updated_at = CURRENT_TIMESTAMP
             WHERE product_id = $1 AND location_id = $2`,
            [productId, fromId, quantity]
          );
        }
      }
      if (toId) {
        await client.query(
          `INSERT INTO product_location_stock (product_id, location_id, warehouse_id, quantity)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (product_id, location_id) DO UPDATE SET
             quantity = product_location_stock.quantity + EXCLUDED.quantity, updated_at = CURRENT_TIMESTAMP`,
          [productId, toId, warehouseId, quantity]
        );
      }
      await client.query(
        `INSERT INTO storage_location_movements
           (product_id, warehouse_id, from_location_id, to_location_id, quantity, kind, user_id, note)
         VALUES ($1, $2, $3, $4, $5, 'move', $6, $7)`,
        [
          productId,
          warehouseId,
          fromId,
          toId,
          quantity,
          userId,
          body.note ? String(body.note).slice(0, 300) : null,
        ]
      );
      if (toId) {
        await client.query(
          `INSERT INTO product_storage_assignments (product_id, warehouse_id, location_id, updated_at)
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
           ON CONFLICT (product_id, warehouse_id) DO UPDATE SET
             location_id = EXCLUDED.location_id, updated_at = CURRENT_TIMESTAMP`,
          [productId, warehouseId, toId]
        );
        await this.activateLocation(toId, client);
        await this._consolidateToAssigned(client, warehouseId, [productId], {
          userId,
          note: 'Остаток в закреплённой ячейке',
        });
      }
      await this.syncEmptyLocationsInactive(warehouseId, client);
      return {
        productId,
        quantity,
        from: fromId ? locBy.get(fromId).code : null,
        to: toId ? locBy.get(toId).code : null,
      };
    });
  }

  /**
   * После прихода на склад: если включён учёт по ячейкам и у товара есть закреплённая ячейка —
   * сразу положить принятое количество туда (из «без адреса»). Без закрепления — не трогаем.
   * Переполнение вместимости: не размещаем, товар остаётся без адреса.
   * @returns {{ placed: boolean, code?: string, locationId?: number, reason?: string }}
   */
  async placeInboundToAssigned(warehouseId, productId, quantity, { userId = null, note = null, client = null } = {}) {
    const wid = toPosInt(warehouseId);
    const pid = toPosInt(productId);
    const qty = toPosInt(quantity);
    if (!wid || !pid || !qty) return { placed: false, reason: 'bad_args' };

    const run = async (db) => {
      const settings = await this.getSettings(wid);
      if (!settings.enabled || !settings.trackQuantities) return { placed: false, reason: 'disabled' };

      const p = await db.query(`SELECT id FROM products WHERE id = $1`, [pid]);
      if (!p.rows[0]) return { placed: false, reason: 'not_found' };

      const a = await db.query(
        `SELECT a.location_id, l.code, l.capacity, l.is_active
         FROM product_storage_assignments a
         JOIN storage_locations l ON l.id = a.location_id
         WHERE a.product_id = $1 AND a.warehouse_id = $2`,
        [pid, wid]
      );
      if (!a.rows[0]) return { placed: false, reason: 'no_assignment' };
      const locationId = Number(a.rows[0].location_id);
      if (a.rows[0].is_active === false) await this.activateLocation(locationId, db);
      const code = String(a.rows[0].code);
      await this._consolidateToAssigned(db, wid, [pid], {
        userId,
        note: 'Сведение в закреплённую ячейку',
      });
      const capacity = a.rows[0].capacity != null ? Number(a.rows[0].capacity) : null;

      const pws = await db.query(
        `SELECT quantity FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2 FOR UPDATE`,
        [pid, wid]
      );
      const whQty = Number(pws.rows[0]?.quantity) || 0;
      const placedR = await db.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS s FROM product_location_stock
         WHERE product_id = $1 AND warehouse_id = $2`,
        [pid, wid]
      );
      const unplaced = whQty - Number(placedR.rows[0].s);
      if (unplaced < qty) return { placed: false, reason: 'no_unplaced', unplaced: Math.max(0, unplaced) };

      if (capacity != null) {
        const inCell = await db.query(
          `SELECT COALESCE(SUM(quantity), 0)::int AS s FROM product_location_stock WHERE location_id = $1`,
          [locationId]
        );
        if (Number(inCell.rows[0].s) + qty > capacity) {
          return { placed: false, reason: 'over_capacity', code, locationId };
        }
      }

      await db.query(
        `INSERT INTO product_location_stock (product_id, location_id, warehouse_id, quantity)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (product_id, location_id) DO UPDATE SET
           quantity = product_location_stock.quantity + EXCLUDED.quantity, updated_at = CURRENT_TIMESTAMP`,
        [pid, locationId, wid, qty]
      );
      await db.query(
        `INSERT INTO storage_location_movements
           (product_id, warehouse_id, from_location_id, to_location_id, quantity, kind, user_id, note)
         VALUES ($1, $2, NULL, $3, $4, 'move', $5, $6)`,
        [pid, wid, locationId, qty, userId, note ? String(note).slice(0, 300) : 'Приход в закреплённую ячейку']
      );
      return { placed: true, code, locationId };
    };

    if (client) return run(client);
    return transaction(run);
  }

  /**
   * После прихода на склад: положить qty из «без адреса» в конкретную ячейку этого склада.
   * Используется при межскладском перемещении с указанием ячейки назначения.
   */
  async placeInboundToLocation(
    warehouseId,
    productId,
    quantity,
    locationId,
    { userId = null, note = null, force = false, client = null } = {}
  ) {
    const wid = toPosInt(warehouseId);
    const pid = toPosInt(productId);
    const qty = toPosInt(quantity);
    const lid = toPosInt(locationId);
    if (!wid || !pid || !qty || !lid) return { placed: false, reason: 'bad_args' };

    const run = async (db) => {
      const settings = await this.getSettings(wid);
      if (!settings.enabled || !settings.trackQuantities) return { placed: false, reason: 'disabled' };

      const asg = await db.query(
        `SELECT location_id FROM product_storage_assignments WHERE product_id = $1 AND warehouse_id = $2`,
        [pid, wid]
      );
      const targetId = asg.rows[0] ? Number(asg.rows[0].location_id) : lid;
      if (!asg.rows[0]) {
        await db.query(
          `INSERT INTO product_storage_assignments (product_id, warehouse_id, location_id, updated_at)
           VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
           ON CONFLICT (product_id, warehouse_id) DO NOTHING`,
          [pid, wid, lid]
        );
      }

      const loc = await db.query(
        `SELECT id, code, capacity, is_active FROM storage_locations WHERE id = $1 AND warehouse_id = $2`,
        [targetId, wid]
      );
      if (!loc.rows[0]) throw httpError('Ячейка назначения не найдена на складе', 404);
      if (loc.rows[0].is_active === false) {
        await this.activateLocation(targetId, db);
      }
      const code = String(loc.rows[0].code);
      const capacity = loc.rows[0].capacity != null ? Number(loc.rows[0].capacity) : null;

      const pws = await db.query(
        `SELECT quantity FROM product_warehouse_stock WHERE product_id = $1 AND warehouse_id = $2 FOR UPDATE`,
        [pid, wid]
      );
      const whQty = Number(pws.rows[0]?.quantity) || 0;
      const placedR = await db.query(
        `SELECT COALESCE(SUM(quantity), 0)::int AS s FROM product_location_stock
         WHERE product_id = $1 AND warehouse_id = $2`,
        [pid, wid]
      );
      const unplaced = whQty - Number(placedR.rows[0].s);
      if (unplaced < qty) {
        throw httpError(`После перемещения без адреса только ${Math.max(0, unplaced)} шт`, 409);
      }

      if (capacity != null && !force) {
        const inCell = await db.query(
          `SELECT COALESCE(SUM(quantity), 0)::int AS s FROM product_location_stock WHERE location_id = $1`,
          [targetId]
        );
        if (Number(inCell.rows[0].s) + qty > capacity) {
          const e = httpError(
            `Ячейка ${code} переполнится: вместимость ${capacity}, будет ${Number(inCell.rows[0].s) + qty}`,
            409
          );
          e.details = { code: 'LOCATION_OVER_CAPACITY' };
          throw e;
        }
      }

      await db.query(
        `INSERT INTO product_location_stock (product_id, location_id, warehouse_id, quantity)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (product_id, location_id) DO UPDATE SET
           quantity = product_location_stock.quantity + EXCLUDED.quantity, updated_at = CURRENT_TIMESTAMP`,
        [pid, targetId, wid, qty]
      );
      await db.query(
        `INSERT INTO storage_location_movements
           (product_id, warehouse_id, from_location_id, to_location_id, quantity, kind, user_id, note)
         VALUES ($1, $2, NULL, $3, $4, 'move', $5, $6)`,
        [
          pid,
          wid,
          targetId,
          qty,
          userId,
          note ? String(note).slice(0, 300) : 'Приход в закреплённую ячейку',
        ]
      );
      await this._consolidateToAssigned(db, wid, [pid], {
        userId,
        note: 'Сведение в закреплённую ячейку',
      });
      return { placed: true, code, locationId: targetId };
    };

    if (client) return run(client);
    return transaction(run);
  }

  /** Разместить весь остаток «без адреса» в закреплённые ячейки (первичный переход на учёт по ячейкам). */
  async placeUnplacedToAssigned(warehouseId, { userId = null } = {}) {
    return transaction(async (client) => {
      const r = await client.query(
        `SELECT pws.product_id, a.location_id,
                (pws.quantity - COALESCE(s.placed, 0))::int AS unplaced
         FROM product_warehouse_stock pws
         JOIN product_storage_assignments a
           ON a.product_id = pws.product_id AND a.warehouse_id = pws.warehouse_id
         LEFT JOIN (
           SELECT product_id, SUM(quantity)::int AS placed
           FROM product_location_stock WHERE warehouse_id = $1 GROUP BY product_id
         ) s ON s.product_id = pws.product_id
         WHERE pws.warehouse_id = $1 AND pws.quantity > COALESCE(s.placed, 0)
         FOR UPDATE OF pws`,
        [warehouseId]
      );
      if (!r.rows.length) return { products: 0, quantity: 0 };
      const pids = r.rows.map((x) => Number(x.product_id));
      const lids = r.rows.map((x) => Number(x.location_id));
      const qtys = r.rows.map((x) => Number(x.unplaced));
      await client.query(
        `INSERT INTO product_location_stock (product_id, location_id, warehouse_id, quantity)
         SELECT t.pid, t.lid, $1::bigint, t.q FROM unnest($2::bigint[], $3::bigint[], $4::int[]) AS t(pid, lid, q)
         ON CONFLICT (product_id, location_id) DO UPDATE SET
           quantity = product_location_stock.quantity + EXCLUDED.quantity, updated_at = CURRENT_TIMESTAMP`,
        [warehouseId, pids, lids, qtys]
      );
      await client.query(
        `INSERT INTO storage_location_movements
           (product_id, warehouse_id, from_location_id, to_location_id, quantity, kind, user_id, note)
         SELECT t.pid, $1::bigint, NULL::bigint, t.lid, t.q, 'move', $5::bigint, 'Размещение в закреплённые ячейки'
         FROM unnest($2::bigint[], $3::bigint[], $4::int[]) AS t(pid, lid, q)`,
        [warehouseId, pids, lids, qtys, userId]
      );
      return { products: pids.length, quantity: qtys.reduce((s, q) => s + q, 0) };
    });
  }

  /** unplaced — есть остаток без адреса; unassigned — есть остаток, но нет закреплённой ячейки. */
  async listPending(warehouseId, { kind = 'unplaced', limit = 500 } = {}) {
    const lim = Math.min(2000, Math.max(1, Number(limit) || 500));
    const cond =
      kind === 'unassigned'
        ? `a.location_id IS NULL AND pws.quantity > 0`
        : `pws.quantity > COALESCE(s.placed, 0)`;
    const r = await query(
      `SELECT p.id, p.name, p.sku, pws.quantity::int AS wh_qty,
              COALESCE(s.placed, 0)::int AS placed,
              a.location_id, l.code AS location_code
       FROM product_warehouse_stock pws
       JOIN products p ON p.id = pws.product_id
       LEFT JOIN (
         SELECT product_id, SUM(quantity)::int AS placed
         FROM product_location_stock WHERE warehouse_id = $1 GROUP BY product_id
       ) s ON s.product_id = pws.product_id
       LEFT JOIN product_storage_assignments a ON a.product_id = pws.product_id AND a.warehouse_id = $1
       LEFT JOIN storage_locations l ON l.id = a.location_id
       WHERE pws.warehouse_id = $1 AND ${cond}
       ORDER BY (pws.quantity - COALESCE(s.placed, 0)) DESC, p.name
       LIMIT $2`,
      [warehouseId, lim]
    );
    return r.rows.map((row) => ({
      productId: Number(row.id),
      name: row.name,
      sku: row.sku,
      warehouseQty: row.wh_qty,
      placed: row.placed,
      unplaced: Math.max(0, row.wh_qty - row.placed),
      assignedLocationId: row.location_id != null ? Number(row.location_id) : null,
      assignedLocationCode: row.location_code || null,
    }));
  }

  async listMovements(warehouseId, { limit = 200, productId = null } = {}) {
    const params = [warehouseId, Math.min(1000, Math.max(1, Number(limit) || 200))];
    let extra = '';
    if (toPosInt(productId)) {
      params.push(toPosInt(productId));
      extra = `AND m.product_id = $${params.length}`;
    }
    const r = await query(
      `SELECT m.*, p.name AS product_name, p.sku AS product_sku,
              lf.code AS from_code, lt.code AS to_code,
              COALESCE(NULLIF(TRIM(u.full_name), ''), u.email) AS user_name
       FROM storage_location_movements m
       JOIN products p ON p.id = m.product_id
       LEFT JOIN storage_locations lf ON lf.id = m.from_location_id
       LEFT JOIN storage_locations lt ON lt.id = m.to_location_id
       LEFT JOIN users u ON u.id = m.user_id
       WHERE m.warehouse_id = $1 ${extra}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT $2`,
      params
    );
    return r.rows.map((row) => ({
      id: Number(row.id),
      createdAt: row.created_at,
      productId: Number(row.product_id),
      productName: row.product_name,
      productSku: row.product_sku,
      fromCode: row.from_code || null,
      toCode: row.to_code || null,
      quantity: Number(row.quantity),
      kind: row.kind,
      userName: row.user_name || null,
      note: row.note || null,
    }));
  }

  /** Скан на экране перемещений: ячейка или товар. */
  async locationScanContents(locationId) {
    const [stock, asg] = await Promise.all([
      query(
        `SELECT s.product_id, s.quantity, p.name, p.sku FROM product_location_stock s
         JOIN products p ON p.id = s.product_id WHERE s.location_id = $1 AND s.quantity > 0
         ORDER BY p.name`,
        [locationId]
      ),
      query(
        `SELECT a.product_id, p.name, p.sku FROM product_storage_assignments a
         JOIN products p ON p.id = a.product_id WHERE a.location_id = $1 ORDER BY p.name`,
        [locationId]
      ),
    ]);
    return {
      items: stock.rows.map((r) => ({
        productId: Number(r.product_id),
        name: r.name,
        sku: r.sku,
        quantity: Number(r.quantity),
      })),
      assigned: asg.rows.map((r) => ({
        productId: Number(r.product_id),
        name: r.name,
        sku: r.sku,
      })),
    };
  }

  async resolveScan(warehouseId, raw, { profileId = null } = {}) {
    const scanned = normalizeLocationScanCode(raw);
    const loc = await this.resolveLocationByScan(warehouseId, scanned || raw);
    if (loc) {
      const contents = await this.locationScanContents(loc.id);
      return {
        type: 'location',
        location: loc,
        items: contents.items,
        assigned: contents.assigned,
      };
    }
    const { default: productsService } = await import('./products.service.js');
    const product = await productsService
      .getByBarcode(scanned || String(raw ?? '').trim())
      .catch(() => null);
    if (product?.id) {
      if (profileId != null && product.profile_id != null && String(product.profile_id) !== String(profileId)) {
        /* чужой профиль — как «не найдено» */
      } else {
        const where = await this.getProductLocations(product.id, { profileId });
        const wh = where.warehouses.find((w) => w.warehouseId === Number(warehouseId)) || null;
        return {
          type: 'product',
          product: { id: Number(product.id), name: product.name, sku: product.sku },
          warehouse: wh,
        };
      }
    }

    const elsewhere = await this.findLocationScanElsewhere(warehouseId, scanned || raw, { profileId });
    if (elsewhere) {
      // Сразу отдаём остаток и закрепления — клиенту не нужен второй resolveScan.
      const contents = await this.locationScanContents(elsewhere.location.id);
      const e = httpError(
        `Ячейка «${elsewhere.location.code}» относится к складу «${elsewhere.warehouseName}», а выбран «другой». Смените склад.`,
        404
      );
      e.details = {
        code: 'LOCATION_OTHER_WAREHOUSE',
        scanned: elsewhere.scanned,
        locationId: elsewhere.location.id,
        locationCode: elsewhere.location.code,
        warehouseId: elsewhere.warehouseId,
        warehouseName: elsewhere.warehouseName,
        location: elsewhere.location,
        items: contents.items,
        assigned: contents.assigned,
      };
      throw e;
    }
    return null;
  }

  // ---------- Тепловая карта и план ----------

  async getHeatmap(warehouseId, { days = 30 } = {}) {
    const d = Math.min(365, Math.max(1, Number(days) || 30));
    const r = await query(
      `WITH cell_products AS (
         SELECT location_id, product_id FROM product_storage_assignments WHERE warehouse_id = $1
         UNION
         SELECT location_id, product_id FROM product_location_stock WHERE warehouse_id = $1
       ),
       sales AS (
         SELECT product_id, SUM(-quantity_change)::int AS shipped, MAX(created_at) AS last_at
         FROM stock_movements
         WHERE warehouse_id = $1 AND type = 'shipment' AND quantity_change < 0
           AND created_at >= NOW() - ($2::int * INTERVAL '1 day')
         GROUP BY product_id
       ),
       last_any AS (
         SELECT product_id, MAX(created_at) AS last_at
         FROM stock_movements WHERE warehouse_id = $1 GROUP BY product_id
       )
       SELECT l.id,
              COALESCE((SELECT SUM(quantity) FROM product_location_stock s WHERE s.location_id = l.id), 0)::int AS qty,
              COUNT(cp.product_id)::int AS products,
              COALESCE(SUM(sa.shipped), 0)::int AS shipped,
              MAX(la.last_at) AS last_movement_at
       FROM storage_locations l
       LEFT JOIN cell_products cp ON cp.location_id = l.id
       LEFT JOIN sales sa ON sa.product_id = cp.product_id
       LEFT JOIN last_any la ON la.product_id = cp.product_id
       WHERE l.warehouse_id = $1
       GROUP BY l.id`,
      [warehouseId, d]
    );
    const now = Date.now();
    return {
      days: d,
      cells: r.rows.map((row) => ({
        locationId: Number(row.id),
        quantity: row.qty,
        products: row.products,
        shipped: row.shipped,
        idleDays: row.last_movement_at
          ? Math.floor((now - new Date(row.last_movement_at).getTime()) / 86400000)
          : null,
      })),
    };
  }

  async getLayout(warehouseId) {
    const r = await query(`SELECT * FROM warehouse_layouts WHERE warehouse_id = $1`, [warehouseId]);
    const row = r.rows[0];
    const cellMm = row ? Number(row.cell_mm) || 500 : 500;
    const floors = normalizeFloors(row?.floors);
    const floorIds = new Set(floors.map((f) => f.id));
    const items = row && Array.isArray(row.items)
      ? row.items.map((it) => {
          const next = normalizeLayoutItem(it, cellMm);
          if (!floorIds.has(next.floorId)) next.floorId = floors[0].id;
          return next;
        })
      : [];
    return {
      warehouseId: Number(warehouseId),
      width: row ? Number(row.width) : 40,
      height: row ? Number(row.height) : 24,
      cellMm,
      floors,
      items,
      updatedAt: row?.updated_at || null,
    };
  }

  async saveLayout(warehouseId, body = {}) {
    const width = toPosInt(body.width) || 40;
    const height = toPosInt(body.height) || 24;
    if (width > 300 || height > 300) throw httpError('План: не больше 300×300 клеток');
    const cellMm = Math.min(5000, Math.max(50, Math.round(Number(body.cellMm) || 500)));
    const raw = Array.isArray(body.items) ? body.items : [];
    if (raw.length > MAX_LAYOUT_ITEMS) throw httpError(`План: не больше ${MAX_LAYOUT_ITEMS} элементов`);
    // Повёрнутые элементы двигаются не по сетке, поэтому координаты храним с точностью до сотых.
    const num = (v, min, max, def) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return def;
      return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
    };
    const angle = (v) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) ? ((n % 360) + 360) % 360 : 0;
    };
    const floors = normalizeFloors(body.floors);
    const floorIds = new Set(floors.map((f) => f.id));
    const items = raw.map((it, i) => {
      const kind = LAYOUT_ITEM_KINDS.includes(it?.kind) ? it.kind : 'rack';
      const next = normalizeLayoutItem({
        id: String(it?.id ?? `i${i}`).slice(0, 40),
        kind,
        // У повёрнутой стены начало может быть левее или выше плана, иначе после сохранения она съезжает.
        x: num(it?.x, -300, 300, 0),
        y: num(it?.y, -300, 300, 0),
        w: num(it?.w, 0.05, 300, 2),
        h: num(it?.h, 0.05, 300, 1),
        rot: angle(it?.rot),
        label: String(it?.label ?? '').slice(0, 64),
        rackKey: kind === 'rack' ? String(it?.rackKey ?? '').slice(0, 64) : '',
        front: kind === 'rack' || kind === 'table' ? it?.front : undefined,
        storageKind: kind === 'rack' ? it?.storageKind : undefined,
        zoneType: kind === 'zone' ? it?.zoneType : undefined,
        floorId: it?.floorId,
        lockPos: it?.lockPos,
        lockSize: it?.lockSize,
        widthMm: it?.widthMm,
        depthMm: it?.depthMm,
        heightMm: it?.heightMm,
        elevationMm: it?.elevationMm,
      }, cellMm);
      if (!floorIds.has(next.floorId)) next.floorId = floors[0].id;
      return next;
    });
    await query(
      `INSERT INTO warehouse_layouts (warehouse_id, width, height, cell_mm, floors, items, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, CURRENT_TIMESTAMP)
       ON CONFLICT (warehouse_id) DO UPDATE SET
         width = EXCLUDED.width, height = EXCLUDED.height, cell_mm = EXCLUDED.cell_mm,
         floors = EXCLUDED.floors, items = EXCLUDED.items,
         updated_at = CURRENT_TIMESTAMP`,
      [warehouseId, width, height, cellMm, JSON.stringify(floors), JSON.stringify(items)]
    );
    return this.getLayout(warehouseId);
  }
}

export default new AddressStorageService();

/**
 * Поиск открытой закупки поставщика для накопления позиций.
 * Только точное совпадение bucket в note: [auto-arrival:cutoff:…] и т.д.
 * Не сливает с закупкой другого bucket и не подхватывает устаревшие окна.
 */

import {
  autoArrivalNoteMarker,
  autoArrivalNoteText,
  parseArrivalBucketFromPurchaseNote,
  normalizeArrivalBucket,
  resolveProcurementArrivalBucketFromApiConfig,
  resolveWarehouseForProcurementBucket,
  isProcurementBucketOpenForNewOrders,
  isPurchaseCreatedInProcurementWindow,
} from './supplierProcurementArrival.js';
import { loadWarehouseWeekendDays } from './warehouseProcurementCalendar.js';
import { trySessionAdvisoryLock } from './sessionAdvisoryLock.js';

/** Namespace сессионного lock: создание/поиск open-закупки на profile+supplier+bucket. */
export const OPEN_PURCHASE_LOCK_NS = 8843213;

export function hashOpenPurchaseBucketLockKey({
  profileId,
  supplierId,
  arrivalBucket,
  warehouseId = null,
}) {
  const wid =
    warehouseId != null && Number.isFinite(Number(warehouseId)) && Number(warehouseId) > 0
      ? Number(warehouseId)
      : 0;
  const s = `${Number(profileId) || 0}|${Number(supplierId) || 0}|${String(arrivalBucket || '').trim()}|${wid}`;
  let hash = 0;
  for (let i = 0; i < s.length; i += 1) {
    hash = (hash * 31 + s.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 2147483647;
}

/**
 * Сериализует find/create open-закупки: два параллельных прогона не создадут две open.
 * @returns {Promise<(() => Promise<void>) | null>}
 */
export async function tryOpenPurchaseBucketLock({
  profileId,
  supplierId,
  arrivalBucket,
  warehouseId = null,
}) {
  const key = hashOpenPurchaseBucketLockKey({
    profileId,
    supplierId,
    arrivalBucket,
    warehouseId,
  });
  return trySessionAdvisoryLock(OPEN_PURCHASE_LOCK_NS, key);
}

function parseApiConfig(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function loadSupplierWarehouseForWindow(client, { profileId, supplierId, now }) {
  const sid = Number(supplierId);
  const pid = Number(profileId);
  if (!Number.isFinite(sid) || sid < 1 || !Number.isFinite(pid)) return null;
  const sup = await client.query(
    `SELECT api_config, code FROM suppliers WHERE id = $1 AND profile_id = $2 LIMIT 1`,
    [sid, pid]
  );
  const row = sup.rows?.[0];
  if (!row) return null;
  const apiConfig = parseApiConfig(row.api_config);
  return resolveWarehouseForProcurementBucket(apiConfig.warehouses, now, row.code ?? null);
}

/**
 * @param {import('pg').PoolClient | { query: Function }} client
 * @param {object} opts
 * @param {number|null} [opts.warehouseId] — склад получателя: закупки разных складов не смешиваем
 */
export async function findOpenAutoPurchaseId(
  client,
  {
    profileId,
    supplierId,
    arrivalBucket,
    warehouseId = null,
    now = new Date(),
    warehouseWeekendDays = null,
  }
) {
  const bucket = normalizeArrivalBucket(arrivalBucket);
  if (!isProcurementBucketOpenForNewOrders(bucket, now, warehouseWeekendDays)) {
    return null;
  }

  const markerLike = `${autoArrivalNoteMarker(bucket)}%`;
  const supplierWarehouse = await loadSupplierWarehouseForWindow(client, {
    profileId,
    supplierId,
    now,
  });

  const params = [profileId, supplierId, markerLike];
  let warehouseFilter = '';
  const wid = Number(warehouseId);
  if (Number.isFinite(wid) && wid > 0) {
    params.push(wid);
    warehouseFilter = ` AND warehouse_id = $${params.length}`;
  }

  const exact = await client.query(
    `SELECT id, note, created_at FROM purchases
     WHERE profile_id = $1 AND supplier_id = $2 AND status = 'open'
       AND note LIKE $3${warehouseFilter}
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    params
  );
  const exactRow = exact.rows?.[0];
  if (exactRow) {
    const parsed = parseArrivalBucketFromPurchaseNote(exactRow.note);
    if (!parsed || parsed === bucket) {
      if (
        !isPurchaseCreatedInProcurementWindow(
          exactRow.created_at,
          bucket,
          now,
          warehouseWeekendDays,
          supplierWarehouse
        )
      ) {
        return null;
      }
      return Number(exactRow.id);
    }
  }

  return null;
}

/**
 * Добавить метку [auto-arrival:…] к старой закупке при первом дополнении.
 */
export async function upgradeLegacyPurchaseArrivalNote(
  client,
  purchaseId,
  arrivalBucket,
  {
    extraSuffix = null,
    now = new Date(),
    warehouseWeekendDays = null,
    supplierWarehouse = null,
  } = {}
) {
  const purId = Number(purchaseId);
  const bucket = normalizeArrivalBucket(arrivalBucket);
  if (!Number.isFinite(purId) || purId < 1) return;

  const r = await client.query(
    `SELECT note, created_at FROM purchases WHERE id = $1 LIMIT 1`,
    [purId]
  );
  const row = r.rows?.[0];
  const note = String(row?.note || '').trim();
  if (note.includes('[auto-arrival:')) return;
  if (
    !isPurchaseCreatedInProcurementWindow(
      row?.created_at,
      bucket,
      now,
      warehouseWeekendDays,
      supplierWarehouse
    )
  ) {
    return;
  }

  const prefix = autoArrivalNoteText(bucket);
  let newNote = note ? `${prefix} · ${note}` : prefix;
  if (extraSuffix && !note.includes(extraSuffix)) {
    newNote = `${newNote} · ${extraSuffix}`;
  }
  await client.query(
    `UPDATE purchases SET note = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [purId, newNote]
  );
}

/**
 * Префикс note для новой закупки из заказов (если ещё нет метки bucket).
 */
export async function enrichProcurementNote(
  note,
  { supplierId, warehouseId, profileId, now = new Date() } = {}
) {
  const bucket = await resolveArrivalBucketForSupplier({ supplierId, warehouseId, profileId, now });
  if (!bucket) {
    const raw = note != null ? String(note).trim() : '';
    return raw || null;
  }
  const raw = note != null ? String(note).trim() : '';
  if (parseArrivalBucketFromPurchaseNote(raw)) return raw || null;
  const prefix = autoArrivalNoteText(bucket);
  return raw ? `${prefix} · ${raw}` : prefix;
}

export async function resolveArrivalBucketForSupplier({
  supplierId,
  warehouseId,
  profileId,
  now = new Date(),
} = {}) {
  const sid = Number(supplierId);
  const wid = Number(warehouseId);
  const pid = profileId != null ? Number(profileId) : null;
  if (!Number.isFinite(sid) || sid < 1 || !Number.isFinite(pid)) return null;

  const { query } = await import('../config/database.js');
  const sup = await query(
    `SELECT api_config, code FROM suppliers WHERE id = $1 AND profile_id = $2 LIMIT 1`,
    [sid, pid]
  );
  const apiConfig = parseApiConfig(sup.rows?.[0]?.api_config);
  const supplierCode = sup.rows?.[0]?.code ?? null;
  const warehouseWeekendDays =
    Number.isFinite(wid) && wid > 0 ? await loadWarehouseWeekendDays(wid, pid) : null;
  return resolveProcurementArrivalBucketFromApiConfig(
    apiConfig,
    now,
    warehouseWeekendDays,
    supplierCode
  );
}

export { normalizeArrivalBucket };

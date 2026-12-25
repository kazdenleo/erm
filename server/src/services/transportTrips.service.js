/**
 * Перевозки и учёт ЭТрН.
 * Карточка собирается из отгрузки, поставки FBO, закупки или складского документа.
 * Юридически значимую накладную пока оформляют у оператора ЭДО, сюда вносят УИД.
 */

import { query, transaction } from '../config/database.js';
import shipmentsService from './shipments.service.js';
import {
  DELIVERY_METHODS,
  ETRN_OPERATORS,
  MARKETPLACE_CONSIGNEES,
  SOURCE_TYPES,
  TRIP_STATUSES,
  etrnRequirement,
  etrnStatusLabel,
  normalizeDeliveryMethod,
} from '../utils/etrnRequirement.js';

const SOURCE_TYPE_IDS = new Set(Object.keys(SOURCE_TYPES));
const STATUS_IDS = new Set(Object.keys(TRIP_STATUSES));
const OPERATOR_IDS = new Set(Object.keys(ETRN_OPERATORS));

function httpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function text(value, max = 2000) {
  return String(value ?? '').trim().slice(0, max);
}

function digits(value, max) {
  return String(value ?? '').replace(/\D/g, '').slice(0, max);
}

function optionalInt(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

function optionalNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 1000) / 1000;
}

function optionalTs(value) {
  if (value == null || value === '') return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function positiveId(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function gramsToKg(grams) {
  const n = Number(grams);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round((n / 1000) * 1000) / 1000;
}

function mapCarrier(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    name: row.name || '',
    inn: row.inn || '',
    kpp: row.kpp || '',
    phone: row.phone || '',
    address: row.address || '',
    notes: row.notes || '',
    isActive: row.is_active !== false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSource(row) {
  return {
    id: Number(row.id),
    sourceType: row.source_type,
    sourceId: String(row.source_id),
    sourceLabel: row.source_label || '',
    sourceTypeLabel: SOURCE_TYPES[row.source_type] || row.source_type,
  };
}

function mapTrip(row, sources = []) {
  const requirement = etrnRequirement(row.delivery_method);
  return {
    id: Number(row.id),
    number: row.number,
    organizationId: row.organization_id != null ? Number(row.organization_id) : null,
    direction: row.direction,
    deliveryMethod: row.delivery_method,
    deliveryMethodLabel: DELIVERY_METHODS[row.delivery_method]?.label || row.delivery_method,
    status: row.status,
    statusLabel: TRIP_STATUSES[row.status] || row.status,
    carrierId: row.carrier_id != null ? Number(row.carrier_id) : null,
    carrierName: row.carrier_name || '',
    driverName: row.driver_name || '',
    driverPhone: row.driver_phone || '',
    vehiclePlate: row.vehicle_plate || '',
    shipperName: row.shipper_name || '',
    shipperInn: row.shipper_inn || '',
    shipperAddress: row.shipper_address || '',
    consigneeName: row.consignee_name || '',
    consigneeInn: row.consignee_inn || '',
    consigneeKpp: row.consignee_kpp || '',
    consigneePhone: row.consignee_phone || '',
    consigneeAddress: row.consignee_address || '',
    loadingAddress: row.loading_address || '',
    unloadingAddress: row.unloading_address || '',
    cargoPlaces: row.cargo_places != null ? Number(row.cargo_places) : null,
    cargoWeightKg: row.cargo_weight_kg != null ? Number(row.cargo_weight_kg) : null,
    cargoDescription: row.cargo_description || '',
    plannedAt: row.planned_at,
    etrnUid: row.etrn_uid || '',
    etrnOperator: row.etrn_operator || '',
    notes: row.notes || '',
    etrnRequired: requirement.required,
    etrnHint: requirement.hint,
    etrnStatusLabel: etrnStatusLabel({
      method: row.delivery_method,
      status: row.status,
      uid: row.etrn_uid,
    }),
    sources,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const TRIP_SELECT = `
  SELECT t.*, c.name AS carrier_name
  FROM transport_trips t
  LEFT JOIN carriers c ON c.id = t.carrier_id
`;

async function loadSources(tripIds) {
  const ids = (tripIds || []).map(Number).filter((id) => id > 0);
  const map = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return map;
  const r = await query(
    `SELECT * FROM transport_trip_sources
     WHERE trip_id = ANY($1::bigint[])
     ORDER BY id ASC`,
    [ids]
  );
  for (const row of r.rows || []) {
    const list = map.get(Number(row.trip_id)) || [];
    list.push(mapSource(row));
    map.set(Number(row.trip_id), list);
  }
  return map;
}

async function assertOrganization(profileId, organizationId) {
  if (organizationId == null) return null;
  const r = await query(
    `SELECT id, profile_id, name, inn, address
     FROM organizations WHERE id = $1 LIMIT 1`,
    [organizationId]
  );
  const row = r.rows?.[0];
  if (!row) throw httpError('Организация не найдена', 404);
  if (row.profile_id != null && Number(row.profile_id) !== Number(profileId)) {
    throw httpError('Организация другого аккаунта', 403);
  }
  return row;
}

async function assertCarrier(profileId, carrierId) {
  if (carrierId == null) return null;
  const r = await query(
    `SELECT id FROM carriers WHERE id = $1 AND profile_id = $2 LIMIT 1`,
    [carrierId, profileId]
  );
  if (!r.rows?.[0]) throw httpError('Перевозчик не найден', 404);
  return carrierId;
}

async function findOpenTripForSource(profileId, sourceType, sourceId) {
  const r = await query(
    `SELECT t.id, t.number, t.status
     FROM transport_trip_sources s
     JOIN transport_trips t ON t.id = s.trip_id
     WHERE t.profile_id = $1
       AND t.status <> 'cancelled'
       AND s.source_type = $2
       AND s.source_id = $3
     ORDER BY t.id DESC
     LIMIT 1`,
    [profileId, sourceType, String(sourceId)]
  );
  return r.rows?.[0] || null;
}

function normalizeTripInput(body = {}, { partial = false } = {}) {
  const out = {};
  const take = (key, fn) => {
    if (!partial || Object.prototype.hasOwnProperty.call(body, key)) out[key] = fn(body[key]);
  };

  take('direction', (v) => (v === 'inbound' ? 'inbound' : 'outbound'));
  take('deliveryMethod', (v) => {
    const id = normalizeDeliveryMethod(v || (partial ? '' : 'hired_carrier'));
    if (!id) throw httpError('Укажите способ доставки');
    return id;
  });
  take('status', (v) => {
    const id = String(v || (partial ? '' : 'draft'));
    if (!STATUS_IDS.has(id)) throw httpError('Неизвестный статус перевозки');
    return id;
  });
  take('carrierId', (v) => (v == null || v === '' ? null : positiveId(v)));
  take('driverName', (v) => text(v, 255));
  take('driverPhone', (v) => text(v, 50));
  take('vehiclePlate', (v) => text(v, 32));
  take('shipperName', (v) => text(v, 500));
  take('shipperInn', (v) => digits(v, 12));
  take('shipperAddress', (v) => text(v, 1000));
  take('consigneeName', (v) => text(v, 500));
  take('consigneeInn', (v) => digits(v, 12));
  take('consigneeKpp', (v) => digits(v, 9));
  take('consigneePhone', (v) => text(v, 50));
  take('consigneeAddress', (v) => text(v, 1000));
  take('loadingAddress', (v) => text(v, 1000));
  take('unloadingAddress', (v) => text(v, 1000));
  take('cargoPlaces', (v) => optionalInt(v));
  take('cargoWeightKg', (v) => optionalNumber(v));
  take('cargoDescription', (v) => text(v, 2000));
  take('plannedAt', (v) => optionalTs(v));
  take('etrnUid', (v) => text(v, 128));
  take('etrnOperator', (v) => {
    const id = text(v, 20);
    if (!OPERATOR_IDS.has(id)) throw httpError('Неизвестный оператор ЭДО');
    return id;
  });
  take('notes', (v) => text(v, 4000));
  if (!partial || Object.prototype.hasOwnProperty.call(body, 'organizationId')) {
    out.organizationId = body.organizationId == null || body.organizationId === ''
      ? null
      : positiveId(body.organizationId);
  }
  return out;
}

function normalizeSources(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const sourceType = String(item?.sourceType || item?.source_type || '').trim();
    const sourceId = String(item?.sourceId || item?.source_id || '').trim();
    if (!SOURCE_TYPE_IDS.has(sourceType) || !sourceId) continue;
    const key = `${sourceType}:${sourceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      sourceType,
      sourceId: sourceId.slice(0, 64),
      sourceLabel: text(item?.sourceLabel || item?.source_label, 500),
    });
  }
  return out;
}

async function warehouseAddress(warehouseId) {
  const id = positiveId(warehouseId);
  if (!id) return { name: '', address: '' };
  const r = await query(
    `SELECT name, address FROM warehouses WHERE id = $1 LIMIT 1`,
    [id]
  );
  const row = r.rows?.[0];
  return {
    name: row?.name || '',
    address: row?.address || row?.name || '',
  };
}

async function orgParty(organizationId) {
  const id = positiveId(organizationId);
  if (!id) return { name: '', inn: '', address: '' };
  const r = await query(
    `SELECT name, inn, address FROM organizations WHERE id = $1 LIMIT 1`,
    [id]
  );
  const row = r.rows?.[0] || {};
  return {
    name: row.name || '',
    inn: row.inn || '',
    address: row.address || '',
  };
}

async function productWeightGrams(sql, params) {
  const r = await query(sql, params);
  return Number(r.rows?.[0]?.grams) || 0;
}

class TransportTripsService {
  catalogs() {
    return {
      deliveryMethods: Object.values(DELIVERY_METHODS),
      statuses: Object.entries(TRIP_STATUSES).map(([id, label]) => ({ id, label })),
      sourceTypes: Object.entries(SOURCE_TYPES).map(([id, label]) => ({ id, label })),
      operators: Object.entries(ETRN_OPERATORS)
        .filter(([id]) => id)
        .map(([id, label]) => ({ id, label })),
    };
  }

  async listCarriers(profileId, { search = '', includeInactive = false } = {}) {
    const params = [profileId];
    const where = ['profile_id = $1'];
    if (!includeInactive) where.push('is_active = TRUE');
    const q = text(search, 120);
    if (q) {
      params.push(`%${q.toLowerCase()}%`);
      where.push(`(LOWER(name) LIKE $${params.length} OR inn LIKE $${params.length})`);
    }
    const r = await query(
      `SELECT * FROM carriers WHERE ${where.join(' AND ')} ORDER BY LOWER(name), id`,
      params
    );
    return (r.rows || []).map(mapCarrier);
  }

  async createCarrier(profileId, body = {}) {
    const name = text(body.name, 255);
    if (!name) throw httpError('Укажите название перевозчика');
    const r = await query(
      `INSERT INTO carriers (profile_id, name, inn, kpp, phone, address, notes, is_active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [
        profileId,
        name,
        digits(body.inn, 12),
        digits(body.kpp, 9),
        text(body.phone, 50),
        text(body.address, 1000),
        text(body.notes, 2000),
        body.isActive !== false && body.is_active !== false,
      ]
    );
    return mapCarrier(r.rows[0]);
  }

  async updateCarrier(profileId, carrierId, body = {}) {
    const id = positiveId(carrierId);
    if (!id) throw httpError('Некорректный перевозчик');
    const current = await query(
      `SELECT * FROM carriers WHERE id = $1 AND profile_id = $2 LIMIT 1`,
      [id, profileId]
    );
    if (!current.rows?.[0]) throw httpError('Перевозчик не найден', 404);
    const row = current.rows[0];
    const name = body.name != null ? text(body.name, 255) : row.name;
    if (!name) throw httpError('Укажите название перевозчика');
    const r = await query(
      `UPDATE carriers SET
         name = $3,
         inn = $4,
         kpp = $5,
         phone = $6,
         address = $7,
         notes = $8,
         is_active = $9,
         updated_at = NOW()
       WHERE id = $1 AND profile_id = $2
       RETURNING *`,
      [
        id,
        profileId,
        name,
        body.inn != null ? digits(body.inn, 12) : row.inn,
        body.kpp != null ? digits(body.kpp, 9) : row.kpp,
        body.phone != null ? text(body.phone, 50) : row.phone,
        body.address != null ? text(body.address, 1000) : row.address,
        body.notes != null ? text(body.notes, 2000) : row.notes,
        body.isActive != null ? body.isActive !== false : body.is_active != null ? body.is_active !== false : row.is_active,
      ]
    );
    return mapCarrier(r.rows[0]);
  }

  async listTrips(profileId, { organizationId = null, search = '', status = '', etrn = '' } = {}) {
    const params = [profileId];
    const where = ['t.profile_id = $1'];
    const orgId = positiveId(organizationId);
    if (orgId) {
      params.push(orgId);
      where.push(`(t.organization_id = $${params.length} OR t.organization_id IS NULL)`);
    }
    if (status && STATUS_IDS.has(status)) {
      params.push(status);
      where.push(`t.status = $${params.length}`);
    }
    const q = text(search, 120);
    if (q) {
      params.push(`%${q.toLowerCase()}%`);
      where.push(`(
        LOWER(t.number) LIKE $${params.length}
        OR LOWER(t.consignee_name) LIKE $${params.length}
        OR LOWER(t.shipper_name) LIKE $${params.length}
        OR LOWER(COALESCE(c.name, '')) LIKE $${params.length}
        OR LOWER(t.etrn_uid) LIKE $${params.length}
      )`);
    }
    const r = await query(
      `${TRIP_SELECT}
       WHERE ${where.join(' AND ')}
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT 300`,
      params
    );
    const sources = await loadSources((r.rows || []).map((row) => row.id));
    let items = (r.rows || []).map((row) => mapTrip(row, sources.get(Number(row.id)) || []));
    if (etrn === 'needed') items = items.filter((item) => item.etrnRequired && !item.etrnUid);
    if (etrn === 'not_required') items = items.filter((item) => !item.etrnRequired);
    if (etrn === 'recorded') items = items.filter((item) => item.etrnRequired && item.etrnUid);
    return items;
  }

  async getTrip(profileId, tripId) {
    const id = positiveId(tripId);
    if (!id) throw httpError('Некорректная перевозка');
    const r = await query(`${TRIP_SELECT} WHERE t.id = $1 AND t.profile_id = $2 LIMIT 1`, [id, profileId]);
    if (!r.rows?.[0]) throw httpError('Перевозка не найдена', 404);
    const sources = await loadSources([id]);
    return mapTrip(r.rows[0], sources.get(id) || []);
  }

  async findBySource(profileId, sourceType, sourceId) {
    const type = String(sourceType || '').trim();
    const id = String(sourceId || '').trim();
    if (!SOURCE_TYPE_IDS.has(type) || !id) throw httpError('Укажите документ-основание');
    const hit = await findOpenTripForSource(profileId, type, id);
    if (!hit) return null;
    return this.getTrip(profileId, hit.id);
  }

  async createTrip(profileId, body = {}, userId = null) {
    const input = normalizeTripInput(body);
    const org = await assertOrganization(profileId, input.organizationId);
    await assertCarrier(profileId, input.carrierId);
    const sources = normalizeSources(body.sources);
    for (const source of sources) {
      const existing = await findOpenTripForSource(profileId, source.sourceType, source.sourceId);
      if (existing) {
        throw httpError(`По документу уже есть перевозка ${existing.number}`, 409);
      }
    }
    if (input.etrnUid && input.status === 'draft') input.status = 'uid_recorded';

    const created = await transaction(async (client) => {
      const ins = await client.query(
        `INSERT INTO transport_trips (
           profile_id, organization_id, number, direction, delivery_method, status, carrier_id,
           driver_name, driver_phone, vehicle_plate,
           shipper_name, shipper_inn, shipper_address,
           consignee_name, consignee_inn, consignee_kpp, consignee_phone, consignee_address,
           loading_address, unloading_address, cargo_places, cargo_weight_kg, cargo_description,
           planned_at, etrn_uid, etrn_operator, notes, created_by_user_id
         ) VALUES (
           $1,$2,'tmp',$3,$4,$5,$6,
           $7,$8,$9,
           $10,$11,$12,
           $13,$14,$15,$16,$17,
           $18,$19,$20,$21,$22,
           $23,$24,$25,$26,$27
         ) RETURNING id`,
        [
          profileId,
          org ? Number(org.id) : input.organizationId,
          input.direction,
          input.deliveryMethod,
          input.status,
          input.carrierId,
          input.driverName,
          input.driverPhone,
          input.vehiclePlate,
          input.shipperName,
          input.shipperInn,
          input.shipperAddress,
          input.consigneeName,
          input.consigneeInn,
          input.consigneeKpp,
          input.consigneePhone,
          input.consigneeAddress,
          input.loadingAddress,
          input.unloadingAddress,
          input.cargoPlaces,
          input.cargoWeightKg,
          input.cargoDescription,
          input.plannedAt,
          input.etrnUid,
          input.etrnOperator,
          input.notes,
          positiveId(userId),
        ]
      );
      const id = Number(ins.rows[0].id);
      await client.query(
        `UPDATE transport_trips SET number = $2, updated_at = NOW() WHERE id = $1`,
        [id, `ПВ-${id}`]
      );
      for (const source of sources) {
        await client.query(
          `INSERT INTO transport_trip_sources (trip_id, source_type, source_id, source_label)
           VALUES ($1,$2,$3,$4)`,
          [id, source.sourceType, source.sourceId, source.sourceLabel]
        );
      }
      return id;
    });
    return this.getTrip(profileId, created);
  }

  async updateTrip(profileId, tripId, body = {}) {
    const current = await this.getTrip(profileId, tripId);
    if (current.status === 'cancelled') throw httpError('Отменённую перевозку нельзя менять');
    const input = normalizeTripInput(body, { partial: true });
    if (input.organizationId !== undefined) await assertOrganization(profileId, input.organizationId);
    if (input.carrierId !== undefined) await assertCarrier(profileId, input.carrierId);

    const next = {
      organizationId: input.organizationId !== undefined ? input.organizationId : current.organizationId,
      direction: input.direction ?? current.direction,
      deliveryMethod: input.deliveryMethod ?? current.deliveryMethod,
      status: input.status ?? current.status,
      carrierId: input.carrierId !== undefined ? input.carrierId : current.carrierId,
      driverName: input.driverName ?? current.driverName,
      driverPhone: input.driverPhone ?? current.driverPhone,
      vehiclePlate: input.vehiclePlate ?? current.vehiclePlate,
      shipperName: input.shipperName ?? current.shipperName,
      shipperInn: input.shipperInn ?? current.shipperInn,
      shipperAddress: input.shipperAddress ?? current.shipperAddress,
      consigneeName: input.consigneeName ?? current.consigneeName,
      consigneeInn: input.consigneeInn ?? current.consigneeInn,
      consigneeKpp: input.consigneeKpp ?? current.consigneeKpp,
      consigneePhone: input.consigneePhone ?? current.consigneePhone,
      consigneeAddress: input.consigneeAddress ?? current.consigneeAddress,
      loadingAddress: input.loadingAddress ?? current.loadingAddress,
      unloadingAddress: input.unloadingAddress ?? current.unloadingAddress,
      cargoPlaces: input.cargoPlaces !== undefined ? input.cargoPlaces : current.cargoPlaces,
      cargoWeightKg: input.cargoWeightKg !== undefined ? input.cargoWeightKg : current.cargoWeightKg,
      cargoDescription: input.cargoDescription ?? current.cargoDescription,
      plannedAt: input.plannedAt !== undefined ? input.plannedAt : current.plannedAt,
      etrnUid: input.etrnUid ?? current.etrnUid,
      etrnOperator: input.etrnOperator ?? current.etrnOperator,
      notes: input.notes ?? current.notes,
    };
    if (next.etrnUid && (next.status === 'draft' || next.status === 'prepared')) {
      next.status = 'uid_recorded';
    }
    if (!etrnRequirement(next.deliveryMethod).required) {
      next.etrnUid = input.etrnUid !== undefined ? next.etrnUid : '';
    }

    await query(
      `UPDATE transport_trips SET
         organization_id = $3,
         direction = $4,
         delivery_method = $5,
         status = $6,
         carrier_id = $7,
         driver_name = $8,
         driver_phone = $9,
         vehicle_plate = $10,
         shipper_name = $11,
         shipper_inn = $12,
         shipper_address = $13,
         consignee_name = $14,
         consignee_inn = $15,
         consignee_kpp = $16,
         consignee_phone = $17,
         consignee_address = $18,
         loading_address = $19,
         unloading_address = $20,
         cargo_places = $21,
         cargo_weight_kg = $22,
         cargo_description = $23,
         planned_at = $24,
         etrn_uid = $25,
         etrn_operator = $26,
         notes = $27,
         updated_at = NOW()
       WHERE id = $1 AND profile_id = $2`,
      [
        current.id,
        profileId,
        next.organizationId,
        next.direction,
        next.deliveryMethod,
        next.status,
        next.carrierId,
        next.driverName,
        next.driverPhone,
        next.vehiclePlate,
        next.shipperName,
        next.shipperInn,
        next.shipperAddress,
        next.consigneeName,
        next.consigneeInn,
        next.consigneeKpp,
        next.consigneePhone,
        next.consigneeAddress,
        next.loadingAddress,
        next.unloadingAddress,
        next.cargoPlaces,
        next.cargoWeightKg,
        next.cargoDescription,
        next.plannedAt,
        next.etrnUid,
        next.etrnOperator,
        next.notes,
      ]
    );
    return this.getTrip(profileId, current.id);
  }

  async cancelTrip(profileId, tripId) {
    const current = await this.getTrip(profileId, tripId);
    await query(
      `UPDATE transport_trips SET status = 'cancelled', updated_at = NOW()
       WHERE id = $1 AND profile_id = $2`,
      [current.id, profileId]
    );
    return this.getTrip(profileId, current.id);
  }

  async addSource(profileId, tripId, body = {}) {
    const trip = await this.getTrip(profileId, tripId);
    const [source] = normalizeSources([body]);
    if (!source) throw httpError('Укажите документ-основание');
    const existing = await findOpenTripForSource(profileId, source.sourceType, source.sourceId);
    if (existing && Number(existing.id) !== trip.id) {
      throw httpError(`По документу уже есть перевозка ${existing.number}`, 409);
    }
    await query(
      `INSERT INTO transport_trip_sources (trip_id, source_type, source_id, source_label)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (trip_id, source_type, source_id) DO UPDATE
         SET source_label = EXCLUDED.source_label`,
      [trip.id, source.sourceType, source.sourceId, source.sourceLabel]
    );
    return this.getTrip(profileId, trip.id);
  }

  async removeSource(profileId, tripId, sourceRowId) {
    const trip = await this.getTrip(profileId, tripId);
    const id = positiveId(sourceRowId);
    if (!id) throw httpError('Некорректный документ');
    await query(
      `DELETE FROM transport_trip_sources WHERE id = $1 AND trip_id = $2`,
      [id, trip.id]
    );
    return this.getTrip(profileId, trip.id);
  }

  async prefill(profileId, { sourceType, sourceId, organizationId = null } = {}) {
    const type = String(sourceType || '').trim();
    const id = String(sourceId || '').trim();
    if (!SOURCE_TYPE_IDS.has(type) || !id) throw httpError('Укажите документ-основание');

    const existing = await this.findBySource(profileId, type, id);
    if (existing) return { existingTrip: existing, draft: null };

    if (type === 'shipment') return { existingTrip: null, draft: await this.prefillShipment(profileId, id, organizationId) };
    if (type === 'fbo_supply') return { existingTrip: null, draft: await this.prefillFbo(profileId, id) };
    if (type === 'purchase') return { existingTrip: null, draft: await this.prefillPurchase(profileId, id) };
    return { existingTrip: null, draft: await this.prefillReceipt(profileId, id, type) };
  }

  async prefillShipment(profileId, shipmentId, organizationId) {
    const ship = await shipmentsService.getShipmentById(shipmentId, { profileId, organizationId });
    if (!ship) throw httpError('Отгрузка не найдена', 404);
    const wh = await warehouseAddress(ship.warehouseId);
    const org = await orgParty(organizationId);
    const mp = String(ship.marketplace || '').toLowerCase();
    const isManual = mp === 'manual';
    let consigneeName = '';
    let consigneePhone = '';
    let consigneeAddress = '';
    if (isManual && Array.isArray(ship.orderIds) && ship.orderIds.length) {
      const order = await query(
        `SELECT customer_name, customer_phone, delivery_address, customer_id
         FROM orders
         WHERE profile_id = $1
           AND marketplace = 'manual'
           AND (order_id = $2 OR order_group_id = $2)
         ORDER BY id ASC
         LIMIT 1`,
        [profileId, String(ship.orderIds[0])]
      );
      const row = order.rows?.[0];
      consigneeName = row?.customer_name || '';
      consigneePhone = row?.customer_phone || '';
      consigneeAddress = row?.delivery_address || '';
      if (row?.customer_id && !consigneeAddress) {
        const cust = await query(`SELECT name, phone, address FROM customers WHERE id = $1 LIMIT 1`, [row.customer_id]);
        consigneeName = consigneeName || cust.rows?.[0]?.name || '';
        consigneePhone = consigneePhone || cust.rows?.[0]?.phone || '';
        consigneeAddress = cust.rows?.[0]?.address || '';
      }
    }
    const marketplaceConsignee = MARKETPLACE_CONSIGNEES[mp] || null;
    return {
      organizationId: organizationId != null ? Number(organizationId) : null,
      direction: 'outbound',
      deliveryMethod: isManual ? 'hired_carrier' : 'marketplace_pickup',
      shipperName: org.name,
      shipperInn: org.inn,
      shipperAddress: org.address || wh.address,
      loadingAddress: wh.address,
      consigneeName: marketplaceConsignee?.name || consigneeName,
      consigneeInn: marketplaceConsignee?.inn || '',
      consigneeKpp: marketplaceConsignee?.kpp || '',
      consigneePhone,
      consigneeAddress: consigneeAddress || marketplaceConsignee?.name || '',
      unloadingAddress: consigneeAddress,
      cargoDescription: `Отгрузка ${ship.name || ship.id}`,
      sources: [{
        sourceType: 'shipment',
        sourceId: String(ship.id),
        sourceLabel: ship.name || `Отгрузка ${ship.id}`,
      }],
      note: isManual
        ? 'Для ручной отгрузки выберите, везёт ли груз перевозчик.'
        : 'Отгрузка на маркетплейс часто сдаётся в пункт приёма. Если везёт транспортная компания, смените способ доставки.',
    };
  }

  async prefillFbo(profileId, supplyId) {
    const id = positiveId(supplyId);
    if (!id) throw httpError('Некорректная поставка');
    const r = await query(
      `SELECT s.*, o.name AS organization_name, o.inn AS organization_inn, o.address AS organization_address
       FROM fbo_supplies s
       LEFT JOIN organizations o ON o.id = s.organization_id
       WHERE s.id = $1 LIMIT 1`,
      [id]
    );
    const supply = r.rows?.[0];
    if (!supply) throw httpError('Поставка не найдена', 404);
    if (supply.profile_id != null && Number(supply.profile_id) !== Number(profileId)) {
      throw httpError('Поставка другого аккаунта', 403);
    }
    const wh = await warehouseAddress(supply.deduction_warehouse_id);
    const mp = String(supply.marketplace || '').toLowerCase();
    const consignee = MARKETPLACE_CONSIGNEES[mp] || { name: '', inn: '', kpp: '' };
    const places = await query(
      `SELECT COUNT(*)::int AS n FROM fbo_supply_cargo_units WHERE fbo_supply_id = $1`,
      [id]
    );
    const grams = await productWeightGrams(
      `SELECT COALESCE(SUM(i.quantity * COALESCE(NULLIF(p.weight, 0), p.product_weight, 0)), 0) AS grams
       FROM fbo_supply_items i
       LEFT JOIN products p ON p.id = i.product_id
       WHERE i.fbo_supply_id = $1`,
      [id]
    );
    const number = supply.external_shipment_number || supply.external_supply_id || String(supply.id);
    return {
      organizationId: supply.organization_id != null ? Number(supply.organization_id) : null,
      direction: 'outbound',
      deliveryMethod: 'hired_carrier',
      shipperName: supply.organization_name || '',
      shipperInn: supply.organization_inn || '',
      shipperAddress: supply.organization_address || wh.address,
      loadingAddress: wh.address,
      consigneeName: consignee.name,
      consigneeInn: consignee.inn,
      consigneeKpp: consignee.kpp,
      consigneeAddress: supply.marketplace_warehouse_name || '',
      unloadingAddress: supply.marketplace_warehouse_name || '',
      cargoPlaces: places.rows?.[0]?.n || null,
      cargoWeightKg: gramsToKg(grams),
      cargoDescription: `Поставка FBO ${number}`,
      notes: mp === 'ozon' || mp === 'wb'
        ? `Номер поставки для накладной: ${number}. Реквизиты грузополучателя сверьте с кабинетом площадки.`
        : '',
      sources: [{
        sourceType: 'fbo_supply',
        sourceId: String(supply.id),
        sourceLabel: `FBO ${number}`,
      }],
    };
  }

  async prefillPurchase(profileId, purchaseId) {
    const id = positiveId(purchaseId);
    if (!id) throw httpError('Некорректная закупка');
    const r = await query(
      `SELECT p.*, s.name AS supplier_name, s.inn AS supplier_inn, s.kpp AS supplier_kpp,
              o.name AS organization_name, o.inn AS organization_inn, o.address AS organization_address
       FROM purchases p
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       LEFT JOIN organizations o ON o.id = p.organization_id
       WHERE p.id = $1 LIMIT 1`,
      [id]
    );
    const purchase = r.rows?.[0];
    if (!purchase) throw httpError('Закупка не найдена', 404);
    if (purchase.profile_id != null && Number(purchase.profile_id) !== Number(profileId)) {
      throw httpError('Закупка другого аккаунта', 403);
    }
    const grams = await productWeightGrams(
      `SELECT COALESCE(SUM(i.expected_quantity * COALESCE(NULLIF(pr.weight, 0), pr.product_weight, 0)), 0) AS grams
       FROM purchase_items i
       LEFT JOIN products pr ON pr.id = i.product_id
       WHERE i.purchase_id = $1`,
      [id]
    );
    return {
      organizationId: purchase.organization_id != null ? Number(purchase.organization_id) : null,
      direction: 'inbound',
      deliveryMethod: 'hired_carrier',
      shipperName: purchase.supplier_name || '',
      shipperInn: purchase.supplier_inn || '',
      consigneeName: purchase.organization_name || '',
      consigneeInn: purchase.organization_inn || '',
      consigneeAddress: purchase.organization_address || '',
      unloadingAddress: purchase.organization_address || '',
      cargoWeightKg: gramsToKg(grams),
      cargoDescription: `Закупка №${purchase.id}`,
      notes: 'Входящая перевозка: вы грузополучатель. Титул приёмки подписывается у оператора ЭДО.',
      sources: [{
        sourceType: 'purchase',
        sourceId: String(purchase.id),
        sourceLabel: `Закупка №${purchase.id}`,
      }],
    };
  }

  async prefillReceipt(profileId, receiptId, requestedType) {
    const id = positiveId(receiptId);
    if (!id) throw httpError('Некорректный складской документ');
    const r = await query(
      `SELECT r.*, s.name AS supplier_name, s.inn AS supplier_inn, s.kpp AS supplier_kpp,
              o.name AS organization_name, o.inn AS organization_inn, o.address AS organization_address,
              o.profile_id AS organization_profile_id,
              w.address AS warehouse_address, w.name AS warehouse_name, w.profile_id AS warehouse_profile_id,
              tw.address AS to_warehouse_address, tw.name AS to_warehouse_name
       FROM warehouse_receipts r
       LEFT JOIN suppliers s ON s.id = r.supplier_id
       LEFT JOIN organizations o ON o.id = r.organization_id
       LEFT JOIN warehouses w ON w.id = r.warehouse_id
       LEFT JOIN warehouses tw ON tw.id = r.to_warehouse_id
       WHERE r.id = $1 LIMIT 1`,
      [id]
    );
    const receipt = r.rows?.[0];
    if (!receipt) throw httpError('Складской документ не найден', 404);
    const owner = receipt.organization_profile_id ?? receipt.warehouse_profile_id;
    if (owner != null && Number(owner) !== Number(profileId)) {
      throw httpError('Документ другого аккаунта', 403);
    }
    const docType = String(receipt.document_type || 'receipt');
    const sourceType = docType === 'return'
      ? 'return_supplier'
      : docType === 'transfer'
        ? 'transfer'
        : 'warehouse_receipt';
    if (requestedType !== 'warehouse_receipt' && requestedType !== sourceType) {
      throw httpError('Тип документа не совпадает');
    }
    const grams = await productWeightGrams(
      `SELECT COALESCE(SUM(l.quantity * COALESCE(NULLIF(p.weight, 0), p.product_weight, 0)), 0) AS grams
       FROM warehouse_receipt_lines l
       LEFT JOIN products p ON p.id = l.product_id
       WHERE l.receipt_id = $1`,
      [id]
    );
    const label = receipt.receipt_number || `Документ №${receipt.id}`;
    const fromAddress = receipt.warehouse_address || receipt.warehouse_name || '';
    if (sourceType === 'transfer') {
      return {
        organizationId: receipt.organization_id != null ? Number(receipt.organization_id) : null,
        direction: 'outbound',
        deliveryMethod: 'own_transport',
        shipperName: receipt.organization_name || '',
        shipperInn: receipt.organization_inn || '',
        shipperAddress: receipt.organization_address || fromAddress,
        consigneeName: receipt.organization_name || '',
        consigneeInn: receipt.organization_inn || '',
        consigneeAddress: receipt.to_warehouse_address || receipt.to_warehouse_name || '',
        loadingAddress: fromAddress,
        unloadingAddress: receipt.to_warehouse_address || receipt.to_warehouse_name || '',
        cargoWeightKg: gramsToKg(grams),
        cargoDescription: `Перемещение ${label}`,
        notes: 'Между своими складами ЭТрН нужна, только если везёт нанятый перевозчик.',
        sources: [{ sourceType, sourceId: String(receipt.id), sourceLabel: label }],
      };
    }
    if (sourceType === 'return_supplier') {
      return {
        organizationId: receipt.organization_id != null ? Number(receipt.organization_id) : null,
        direction: 'outbound',
        deliveryMethod: 'hired_carrier',
        shipperName: receipt.organization_name || '',
        shipperInn: receipt.organization_inn || '',
        shipperAddress: receipt.organization_address || fromAddress,
        loadingAddress: fromAddress,
        consigneeName: receipt.supplier_name || '',
        consigneeInn: receipt.supplier_inn || '',
        consigneeKpp: receipt.supplier_kpp || '',
        cargoWeightKg: gramsToKg(grams),
        cargoDescription: `Возврат поставщику ${label}`,
        sources: [{ sourceType, sourceId: String(receipt.id), sourceLabel: label }],
      };
    }
    return {
      organizationId: receipt.organization_id != null ? Number(receipt.organization_id) : null,
      direction: 'inbound',
      deliveryMethod: 'hired_carrier',
      shipperName: receipt.supplier_name || '',
      shipperInn: receipt.supplier_inn || '',
      consigneeName: receipt.organization_name || '',
      consigneeInn: receipt.organization_inn || '',
      consigneeAddress: receipt.organization_address || fromAddress,
      unloadingAddress: fromAddress,
      cargoWeightKg: gramsToKg(grams),
      cargoDescription: `Приёмка ${label}`,
      sources: [{ sourceType: 'warehouse_receipt', sourceId: String(receipt.id), sourceLabel: label }],
    };
  }
}

export default new TransportTripsService();

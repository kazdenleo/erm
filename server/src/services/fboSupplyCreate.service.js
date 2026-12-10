/**
 * Создание поставки FBO на маркетплейсе из MySell.
 * Ozon — заявка (черновик → склад → таймслот → заявка).
 * Wildberries — черновик FBW; склад и дату выбирают в кабинете.
 */

import { query } from '../config/database.js';
import integrationsService from './integrations.service.js';
import fboSuppliesService from './fboSupplies.service.js';
import { getFetchProxyAgent } from '../utils/fetchAgent.js';
import { ozonApiPostWithRetry } from '../utils/ozonSellerApi.js';

const WB_SUPPLIES_API = 'https://supplies-api.wildberries.ru';
const clusterCache = new Map();

function httpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeSupplyType(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (raw === 'CROSSDOCK' || raw === 'CROSS_DOCK' || raw === 'XDOCK') return 'CROSSDOCK';
  return 'DIRECT';
}

function ozonDropOffType(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) return '';
  if (raw.startsWith('WAREHOUSE_TYPE_')) return raw.slice('WAREHOUSE_TYPE_'.length);
  return raw;
}

const DROP_OFF_TYPE_LABEL = {
  DELIVERY_POINT: 'Пункт выдачи',
  ORDERS_RECEIVING_POINT: 'Пункт приёма',
  SORTING_CENTER: 'Сортировочный центр',
  CROSS_DOCK: 'Кросс-док',
  FULL_FILLMENT: 'Фулфилмент',
};

function ymd(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function parseExtra(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function supplyWarehouseId(value, supplyType) {
  if (normalizeSupplyType(supplyType) === 'CROSSDOCK' && Number(value) === 0) return 0;
  return positiveInt(value);
}

export function ozonSkuFromProductRow(row) {
  const extra = parseExtra(row?.mp_extra);
  const fromExtra = positiveInt(extra?.ozonSku ?? extra?.ozon_sku ?? extra?.sku);
  if (fromExtra) return fromExtra;
  return positiveInt(row?.marketplace_product_id);
}

export function formatOzonDraftErrors(errors) {
  const list = Array.isArray(errors) ? errors : errors ? [errors] : [];
  const parts = [];
  for (const item of list) {
    const message = item?.message || item?.error_message;
    if (message && message !== 'UNSPECIFIED') parts.push(String(message));
    const skus = Array.isArray(item?.skus) ? item.skus.filter(Boolean) : [];
    if (skus.length) parts.push(`SKU: ${skus.slice(0, 8).join(', ')}`);
    const rejected = item?.items_validation?.flatMap?.((v) => v?.rejected_items || []) || [];
    for (const row of rejected.slice(0, 8)) {
      const reasons = (row?.reasons || []).filter((r) => r && r !== 'UNSPECIFIED');
      parts.push(`SKU ${row?.sku}${reasons.length ? `: ${reasons.join(', ')}` : ''}`);
    }
  }
  return parts.filter(Boolean).join('; ');
}

function meaningfulReasons(list) {
  return (Array.isArray(list) ? list : [])
    .map((item) => String(item || '').trim())
    .filter((item) => item && item !== 'UNSPECIFIED' && item !== 'UNDEFINED');
}

export function pickWbDraftId(data) {
  const root = data?.result ?? data?.data ?? data ?? {};
  const direct = root.draftId ?? root.draftID ?? root.draft_id ?? root.id ?? null;
  return direct != null && String(direct).trim() !== '' ? String(direct).trim() : null;
}

export function warehouseIsOpen(warehouse) {
  const state = String(
    warehouse?.availability_status?.state ?? warehouse?.status?.state ?? ''
  ).toUpperCase();
  const invalid = String(
    warehouse?.availability_status?.invalid_reason ?? warehouse?.status?.invalid_reason ?? ''
  ).toUpperCase();
  if (warehouse?.status?.is_available === false) return false;
  if (state.includes('NOT_AVAILABLE') || state.includes('UNAVAILABLE') || state.includes('INVALID')) {
    return false;
  }
  if (invalid && !invalid.includes('UNSPECIFIED')) return false;
  return true;
}

function mapClusterRows(clusters) {
  const byId = new Map();
  for (const cluster of clusters || []) {
    const id = positiveInt(
      cluster?.macrolocal_cluster_id ??
        cluster?.macrolocalClusterId ??
        cluster?.data?.macrolocal_cluster_id
    );
    const name = String(
      cluster?.name ??
        cluster?.cluster_name ??
        cluster?.data?.macrolocal_cluster?.name ??
        cluster?.data?.name ??
        ''
    ).trim();
    if (!id || !name || byId.has(id)) continue;
    byId.set(id, { id, name });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

function crossdockClusterOption(info, fallbackClusterId) {
  const clusters = Array.isArray(info?.clusters) ? info.clusters : [];
  const cluster =
    clusters.find((row) => positiveInt(row?.macrolocal_cluster_id) === fallbackClusterId) ||
    clusters[0];
  if (!cluster) return [];
  const warehouses = Array.isArray(cluster.warehouses) ? cluster.warehouses : [];
  const open = warehouses.filter((warehouse) => warehouseIsOpen(warehouse));
  if (warehouses.length && !open.length) return [];
  const clusterId = positiveInt(cluster?.macrolocal_cluster_id) || fallbackClusterId;
  const clusterName = String(cluster?.cluster_name || cluster?.name || '').trim();
  return [
    {
      warehouseId: 0,
      name: clusterName || 'Склад кластера',
      address: '',
      clusterId,
      clusterName,
      open: true,
      state: 'FULL_AVAILABLE',
      assignedByOzon: true,
    },
  ];
}

function mapDraftWarehouses(info, fallbackClusterId) {
  const rows = [];
  for (const cluster of info?.clusters || []) {
    const clusterId = positiveInt(cluster?.macrolocal_cluster_id) || fallbackClusterId;
    const clusterName = String(cluster?.cluster_name || cluster?.name || '').trim();
    for (const warehouse of cluster?.warehouses || []) {
      const storage = warehouse?.storage_warehouse ?? warehouse?.supply_warehouse ?? {};
      const warehouseId = positiveInt(storage?.warehouse_id ?? storage?.id ?? warehouse?.warehouse_id);
      if (!warehouseId) continue;
      rows.push({
        warehouseId,
        name: String(storage?.name || warehouse?.name || `Склад ${warehouseId}`).trim(),
        address: String(storage?.address || '').trim(),
        clusterId,
        clusterName,
        open: warehouseIsOpen(warehouse),
        state: String(warehouse?.availability_status?.state ?? warehouse?.status?.state ?? '').trim(),
      });
    }
  }
  const open = rows.filter((row) => row.open);
  return open.length ? open : rows;
}

const SLOT_MONTHS = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];
const SLOT_WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];

function parseSlotStamp(value) {
  const match = String(value || '')
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const dateKey = `${match[1]}-${match[2]}-${match[3]}`;
  const weekday = SLOT_WEEKDAYS[new Date(Date.UTC(Number(match[1]), month - 1, day)).getUTCDay()];
  return {
    dateKey,
    dateLabel: `${day} ${SLOT_MONTHS[month - 1]}, ${weekday}`,
    time: `${pad(hour)}:${pad(minute)}`,
    sortKey: `${dateKey}T${pad(hour)}:${pad(minute)}`,
  };
}

function flattenTimeslots(data) {
  const block =
    data?.result?.drop_off_warehouse_timeslots ??
    data?.drop_off_warehouse_timeslots ??
    null;
  const days = Array.isArray(block?.days)
    ? block.days
    : Array.isArray(block)
      ? block.flatMap((item) => item?.days || [])
      : [];
  const slots = [];
  const seen = new Set();
  for (const day of days) {
    for (const slot of day?.timeslots || []) {
      const from = slot?.from_in_timezone;
      const to = slot?.to_in_timezone;
      const start = parseSlotStamp(from);
      const end = parseSlotStamp(to);
      if (!from || !to || !start || !end) continue;
      const key = `${start.sortKey}|${end.sortKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const sameDay = start.dateKey === end.dateKey;
      const timeLabel = sameDay ? `${start.time}–${end.time}` : `${start.time}–${end.dateLabel} ${end.time}`;
      slots.push({
        from,
        to,
        dateKey: start.dateKey,
        dateLabel: start.dateLabel,
        timeLabel,
        label: sameDay ? `${start.dateLabel} · ${timeLabel}` : `${start.dateLabel} ${start.time} – ${end.dateLabel} ${end.time}`,
      });
    }
  }
  slots.sort((a, b) => {
    const left = parseSlotStamp(a.from)?.sortKey || '';
    const right = parseSlotStamp(b.from)?.sortKey || '';
    return left.localeCompare(right) || String(a.to).localeCompare(String(b.to));
  });
  return slots;
}

async function ozonOpts(profileId, organizationId) {
  const ozonCfg = await integrationsService.getMarketplaceConfig('ozon', {
    profileId,
    organizationId,
  });
  const clientId = ozonCfg?.client_id ?? ozonCfg?.clientId;
  const apiKey = ozonCfg?.api_key ?? ozonCfg?.apiKey;
  if (!clientId || !apiKey) {
    throw httpError('Не настроены Client ID и API Key Ozon. Укажите их в «Интеграции».');
  }
  return {
    profileId,
    organizationId: organizationId ?? null,
    ozonOverride: ozonCfg,
    priority: 'high',
    maxAttempts: 2,
  };
}

async function ozonPost(path, body, opts) {
  return integrationsService._ozonApiPost(path, body, opts);
}

/** Список кластеров не должен ждать очередь остатков и синка заказов. */
function ozonPostNow(path, body, opts) {
  return ozonApiPostWithRetry(path, body, opts, {
    priority: 'interactive',
    maxAttempts: 1,
    timeoutMs: 20000,
  });
}

async function loadProducts(profileId, productIds) {
  const ids = [...new Set(productIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))];
  if (!ids.length) throw httpError('Добавьте хотя бы один товар');
  if (ids.length > 500) throw httpError('В одной поставке не больше 500 товаров');
  const pid = Number(profileId);
  const products = await query(
    `SELECT p.id, p.sku, p.name,
            ps.marketplace_product_id, ps.mp_extra
     FROM products p
     LEFT JOIN product_skus ps
       ON ps.product_id = p.id AND LOWER(TRIM(ps.marketplace)) = 'ozon'
     WHERE p.id = ANY($1::int[])
       AND ($2::bigint IS NULL OR p.profile_id = $2)`,
    [ids, Number.isFinite(pid) && pid > 0 ? pid : null]
  );
  const barcodes = await query(
    `SELECT product_id, barcode
     FROM barcodes
     WHERE product_id = ANY($1::int[])
     ORDER BY id`,
    [ids]
  );
  const barcodeByProduct = new Map();
  for (const row of barcodes.rows || []) {
    if (!barcodeByProduct.has(Number(row.product_id)) && row.barcode) {
      barcodeByProduct.set(Number(row.product_id), String(row.barcode).trim());
    }
  }
  const byId = new Map();
  for (const row of products.rows || []) {
    const id = Number(row.id);
    byId.set(id, {
      ...row,
      barcode: barcodeByProduct.get(id) || null,
    });
  }
  return { ids, byId };
}

function lineQty(lines, productId) {
  const line = (lines || []).find((item) => Number(item.productId) === Number(productId));
  const qty = positiveInt(line?.quantity ?? line?.qty);
  if (!qty) throw httpError('Укажите количество больше нуля');
  return qty;
}

async function pollOzonDraft(draftId, opts) {
  let last = null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (attempt > 0) await sleep(2000);
    last = await ozonPost('/v2/draft/create/info', { draft_id: draftId }, opts);
    const status = String(last?.status || '').toUpperCase();
    if (status === 'SUCCESS') return last;
    if (status === 'FAILED') {
      const text = formatOzonDraftErrors(last?.errors) || 'Ozon не создал черновик поставки';
      throw httpError(text);
    }
  }
  throw httpError('Ozon ещё считает черновик. Подождите минуту и повторите.');
}

async function pollOzonSupply(draftId, opts) {
  let last = null;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    if (attempt > 0) await sleep(2000);
    last = await ozonPost('/v2/draft/supply/create/status', { draft_id: draftId }, opts);
    const status = String(last?.status || '').toUpperCase();
    const reasons = meaningfulReasons(last?.error_reasons);
    if (status === 'SUCCESS') {
      const orderId = positiveInt(last?.order_id);
      if (!orderId) throw httpError('Ozon создал заявку, но не вернул её номер');
      return orderId;
    }
    if (status === 'FAILED') {
      throw httpError(reasons.join('; ') || 'Ozon не создал заявку на поставку');
    }
    if (reasons.length && status !== 'IN_PROGRESS') throw httpError(reasons.join('; '));
  }
  throw httpError(
    'Ozon ещё создаёт заявку. Проверьте кабинет через минуту и загрузите её кнопкой «Загрузить с маркетплейса».'
  );
}

class FboSupplyCreateService {
  async listOzonClusters({ profileId, organizationId } = {}) {
    const cacheKey = `${profileId || ''}:${organizationId || ''}`;
    const cached = clusterCache.get(cacheKey);
    if (cached && cached.until > Date.now()) return cached.clusters;

    const opts = await ozonOpts(profileId, organizationId);
    let clusters = [];
    let lastError = null;
    try {
      const data = await ozonPostNow('/v2/cluster/list', {}, opts);
      clusters = mapClusterRows(data?.result ?? data?.clusters ?? data?.result?.clusters ?? []);
    } catch (error) {
      lastError = error;
    }
    if (!clusters.length) {
      try {
        const data = await ozonPostNow('/v1/cluster/list', { cluster_type: 'CLUSTER_TYPE_OZON' }, opts);
        clusters = mapClusterRows(data?.clusters ?? data?.result?.clusters ?? data?.result ?? []);
      } catch (error) {
        lastError = error;
      }
    }
    if (!clusters.length) {
      throw httpError(lastError?.message || 'Ozon не вернул кластеры поставки');
    }
    clusterCache.set(cacheKey, { until: Date.now() + 10 * 60 * 1000, clusters });
    return clusters;
  }

  async listOzonDropOffPoints({ profileId, organizationId, search } = {}) {
    const queryText = String(search || '').trim();
    if (queryText.length < 4) {
      throw httpError('Введите хотя бы 4 символа: город или название точки');
    }
    const opts = await ozonOpts(profileId, organizationId);
    const data = await ozonPost(
      '/v1/warehouse/fbo/list',
      { filter_by_supply_type: ['CREATE_TYPE_CROSSDOCK'], search: queryText },
      opts
    );
    const rows = data?.search ?? data?.result?.search ?? [];
    return (Array.isArray(rows) ? rows : [])
      .map((row) => {
        const warehouseType = ozonDropOffType(row?.warehouse_type);
        return {
          warehouseId: positiveInt(row?.warehouse_id),
          name: String(row?.name || '').trim(),
          address: String(row?.address || '').trim(),
          warehouseType,
          warehouseTypeLabel: DROP_OFF_TYPE_LABEL[warehouseType] || warehouseType,
        };
      })
      .filter((row) => row.warehouseId && row.name);
  }

  async prepareOzonDraft({
    profileId,
    organizationId,
    clusterId,
    lines,
    supplyType,
    dropOffWarehouseId,
    dropOffWarehouseType,
  } = {}) {
    const macrolocalClusterId = positiveInt(clusterId);
    if (!macrolocalClusterId) throw httpError('Выберите кластер Ozon');
    const opts = await ozonOpts(profileId, organizationId);
    const { ids, byId } = await loadProducts(profileId, (lines || []).map((line) => line.productId));
    const items = [];
    const missing = [];
    for (const id of ids) {
      const product = byId.get(id);
      if (!product) {
        missing.push(String(id));
        continue;
      }
      const sku = ozonSkuFromProductRow(product);
      if (!sku) {
        missing.push(product.sku || product.name || String(id));
        continue;
      }
      items.push({ sku, quantity: lineQty(lines, id) });
    }
    if (missing.length) {
      throw httpError(
        `Нет SKU Ozon у товаров: ${missing.slice(0, 5).join(', ')}. Подтяните карточку Ozon.`
      );
    }
    const type = normalizeSupplyType(supplyType);
    let created;
    if (type === 'CROSSDOCK') {
      const dropOffId = positiveInt(dropOffWarehouseId);
      const dropOffType = ozonDropOffType(dropOffWarehouseType);
      if (!dropOffId || !dropOffType) {
        throw httpError('Выберите точку, куда сдадите товар');
      }
      created = await ozonPost(
        '/v1/draft/crossdock/create',
        {
          cluster_info: { macrolocal_cluster_id: macrolocalClusterId, items },
          deletion_sku_mode: 'PARTIAL',
          delivery_info: {
            type: 'DROPOFF',
            drop_off_warehouse: { warehouse_id: dropOffId, warehouse_type: dropOffType },
          },
        },
        opts
      );
    } else {
      created = await ozonPost(
        '/v1/draft/direct/create',
        {
          cluster_info: { macrolocal_cluster_id: macrolocalClusterId, items },
          deletion_sku_mode: 'PARTIAL',
        },
        opts
      );
    }
    const draftError = formatOzonDraftErrors(created?.errors);
    const draftId = positiveInt(created?.draft_id);
    if (!draftId) throw httpError(draftError || 'Ozon не вернул черновик поставки');
    const info = await pollOzonDraft(draftId, opts);
    const infoError = formatOzonDraftErrors(info?.errors);
    const warehouses = type === 'CROSSDOCK'
      ? crossdockClusterOption(info, macrolocalClusterId)
      : mapDraftWarehouses(info, macrolocalClusterId);
    if (!warehouses.length) {
      throw httpError(
        infoError ||
          draftError ||
          (type === 'CROSSDOCK'
            ? 'Ozon не принимает кросс-докинг в этот кластер'
            : 'Ozon не предложил склад для этого кластера')
      );
    }
    return {
      draftId,
      clusterId: macrolocalClusterId,
      supplyType: type,
      warehouses,
      warning: infoError || draftError || null,
    };
  }

  async listOzonTimeslots({
    profileId,
    organizationId,
    draftId,
    clusterId,
    warehouseId,
    supplyType,
  } = {}) {
    const opts = await ozonOpts(profileId, organizationId);
    const draft = positiveInt(draftId);
    const cluster = positiveInt(clusterId);
    const warehouse = supplyWarehouseId(warehouseId, supplyType);
    if (!draft || !cluster || warehouse == null) throw httpError('Выберите склад поставки');
    const from = new Date();
    const to = new Date();
    to.setDate(to.getDate() + 14);
    const data = await ozonPost(
      '/v2/draft/timeslot/info',
      {
        draft_id: draft,
        date_from: ymd(from),
        date_to: ymd(to),
        supply_type: normalizeSupplyType(supplyType),
        selected_cluster_warehouses: [
          { macrolocal_cluster_id: cluster, storage_warehouse_id: warehouse },
        ],
      },
      opts
    );
    const reason = meaningfulReasons([data?.error_reason]);
    const timeslots = flattenTimeslots(data);
    if (!timeslots.length) {
      throw httpError(reason.join('; ') || 'На ближайшие 14 дней нет свободного окна поставки');
    }
    return timeslots;
  }

  async createOzonSupply({
    profileId,
    organizationId,
    userId,
    draftId,
    clusterId,
    clusterName,
    warehouseId,
    warehouseName,
    timeslot,
    lines,
    supplyType,
    dropOffName,
    dropOffWarehouseId,
    deductionWarehouseId,
  } = {}) {
    const opts = await ozonOpts(profileId, organizationId);
    const draft = positiveInt(draftId);
    const cluster = positiveInt(clusterId);
    const warehouse = supplyWarehouseId(warehouseId, supplyType);
    const from = timeslot?.from;
    const to = timeslot?.to;
    if (!draft || !cluster || warehouse == null || !from || !to) {
      throw httpError('Выберите склад и окно поставки');
    }
    const { ids, byId } = await loadProducts(profileId, (lines || []).map((line) => line.productId));
    const created = await ozonPost(
      '/v2/draft/supply/create',
      {
        draft_id: draft,
        supply_type: normalizeSupplyType(supplyType),
        selected_cluster_warehouses: [
          { macrolocal_cluster_id: cluster, storage_warehouse_id: warehouse },
        ],
        timeslot: { from_in_timezone: from, to_in_timezone: to },
      },
      opts
    );
    const createReasons = meaningfulReasons(created?.error_reasons);
    if (createReasons.length) throw httpError(createReasons.join('; '));
    const orderId = await pollOzonSupply(draft, opts);

    let orderNumber = null;
    let supplyId = null;
    try {
      const details = await ozonPost('/v1/supply-order/details', { order_id: orderId }, opts);
      const root = details?.result ?? details ?? {};
      const order = root.orders?.[0] ?? root.order ?? root;
      const supply = order.supplies?.[0] ?? order.supply ?? {};
      orderNumber = order.order_number ?? order.supply_order_number ?? null;
      supplyId = supply.supply_id ?? supply.id ?? null;
    } catch {
      orderNumber = null;
    }

    const items = ids.map((id) => {
      const product = byId.get(id);
      const qty = lineQty(lines, id);
      return {
        productId: id,
        quantity: qty,
        sku: product?.sku || null,
        name: product?.name || null,
        barcode: product?.barcode || null,
        mpProductId: ozonSkuFromProductRow(product),
      };
    });
    const type = normalizeSupplyType(supplyType);
    const dropOffNote = type === 'CROSSDOCK' && String(dropOffName || '').trim()
      ? ` Точка отгрузки: ${String(dropOffName).trim()}.`
      : '';
    const savedWarehouseId = warehouse || positiveInt(dropOffWarehouseId);
    const externalShipmentNumber = String(orderNumber || `OZ-${orderId}`).trim();
    const supply = await fboSuppliesService.create(
      {
        marketplace: 'ozon',
        organizationId: positiveInt(organizationId),
        externalShipmentNumber,
        externalSupplyId: supplyId != null ? String(supplyId) : String(orderId),
        placementCluster: clusterName || null,
        marketplaceWarehouseId: savedWarehouseId ? String(savedWarehouseId) : null,
        marketplaceWarehouseName: warehouseName || null,
        readyAt: String(from).slice(0, 10),
        status: 'new',
        source: 'api',
        deductStock: true,
        deductionWarehouseId: positiveInt(deductionWarehouseId),
        note: `Создано из MySell${type === 'CROSSDOCK' ? ', кросс-докинг' : ''}. Заявка Ozon ${orderId}.${dropOffNote}`,
        items,
      },
      { profileId, userId, lightReturn: true }
    );
    return { supply, orderId, externalShipmentNumber };
  }

  async createWbDraft({ profileId, organizationId, userId, lines, deductionWarehouseId } = {}) {
    const cfg = await integrationsService.getMarketplaceConfig('wildberries', {
      profileId,
      organizationId,
    });
    const apiKey = cfg?.api_key ?? cfg?.apiKey ?? cfg?.token;
    if (!apiKey) {
      throw httpError('Не настроен токен Wildberries категории «Поставки». Укажите его в «Интеграции».');
    }
    const { ids, byId } = await loadProducts(profileId, (lines || []).map((line) => line.productId));
    const items = [];
    const missing = [];
    const localItems = [];
    for (const id of ids) {
      const product = byId.get(id);
      if (!product) {
        missing.push(String(id));
        continue;
      }
      const barcode = String(product.barcode || '').trim();
      if (!barcode) {
        missing.push(product.sku || product.name || String(id));
        continue;
      }
      const quantity = lineQty(lines, id);
      items.push({ sku: barcode, quantity });
      localItems.push({
        productId: id,
        quantity,
        sku: product.sku || null,
        name: product.name || null,
        barcode,
      });
    }
    if (missing.length) {
      throw httpError(`Нет штрихкода у товаров: ${missing.slice(0, 5).join(', ')}`);
    }

    const draft = await wbFbwRequest('/api/supplies/v1/drafts', { apiKey, method: 'POST', body: {} });
    const draftId = pickWbDraftId(draft);
    if (!draftId) throw httpError('Wildberries не вернул номер черновика');
    const added = await wbFbwRequest(`/api/supplies/v1/drafts/${encodeURIComponent(draftId)}/items`, {
      apiKey,
      method: 'POST',
      body: { items },
    });
    const rejected = Array.isArray(added?.results) ? added.results : Array.isArray(added) ? added : [];
    const problems = rejected
      .map((row) => {
        const reason = row?.error?.detail || row?.error || row?.message || row?.reason;
        if (!reason) return null;
        return `${row?.sku || 'товар'}: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`;
      })
      .filter(Boolean);
    if (problems.length) {
      throw httpError(`Wildberries не принял товары: ${problems.slice(0, 5).join('; ')}`);
    }

    const supply = await fboSuppliesService.create(
      {
        marketplace: 'wb',
        organizationId: positiveInt(organizationId),
        externalShipmentNumber: `WB-DRAFT-${draftId}`.slice(0, 120),
        externalSupplyId: String(draftId),
        status: 'new',
        source: 'api',
        deductStock: false,
        deductionWarehouseId: positiveInt(deductionWarehouseId),
        note: `Черновик Wildberries ${draftId}. Тип поставки, пункт отгрузки и дату выберите в кабинете, раздел «Поставки (FBW)» → «Черновики».`,
        items: localItems,
      },
      { profileId, userId, lightReturn: true }
    );
    return { supply, draftId };
  }
}

async function wbFbwRequest(path, { apiKey, method = 'GET', body = null } = {}) {
  const raw = String(apiKey || '').trim();
  const tokenClean =
    typeof integrationsService?._normalizeWbToken === 'function'
      ? integrationsService._normalizeWbToken(raw)
      : raw.replace(/\s+/g, '').replace(/\uFEFF/g, '').trim();
  const auth = tokenClean.toLowerCase().startsWith('bearer ') ? tokenClean : `Bearer ${tokenClean}`;
  const agent = getFetchProxyAgent();
  const url = `${WB_SUPPLIES_API}${path.startsWith('/') ? path : `/${path}`}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: auth,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: controller.signal,
      ...(agent && { agent }),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text().catch(() => '');
    let data = {};
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text.slice(0, 300) };
      }
    }
    if (!response.ok) {
      const detail = data?.message || data?.detail || data?.title || text.slice(0, 200);
      if (response.status === 401 || response.status === 403) {
        throw httpError(
          'Wildberries не пустил к черновикам. Нужен персональный токен категории «Поставки», базовый токен черновики не создаёт.'
        );
      }
      throw httpError(`Wildberries ${response.status}${detail ? `: ${detail}` : ''}`, 502);
    }
    return data;
  } catch (error) {
    if (error?.statusCode) throw error;
    if (error?.name === 'AbortError') throw httpError('Таймаут запроса к Wildberries', 502);
    throw httpError(error?.message || 'Не удалось обратиться к Wildberries', 502);
  } finally {
    clearTimeout(timer);
  }
}

export default new FboSupplyCreateService();

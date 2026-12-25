/**
 * Orders Page
 * Страница управления заказами: выбор заказов и отправка на сборку
 */

import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { Link, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { useOrders } from '../../hooks/useOrders';
import { requestNewOrdersSoundCheck } from '../../hooks/useNewOrdersSound';
import { useWarehouses } from '../../hooks/useWarehouses';
import { useOrganizations } from '../../hooks/useOrganizations';
import { ordersApi } from '../../services/orders.api';
import { productsApi } from '../../services/products.api';
import { purchasesApi } from '../../services/purchases.api';
import { suppliersApi } from '../../services/suppliers.api';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { ProductSearchInput } from '../../components/common/ProductSearchInput/ProductSearchInput';
import { CustomerSearchInput } from '../../components/common/CustomerSearchInput/CustomerSearchInput';
import { customersApi } from '../../services/customers.api';
import { formatProductOptionLabel } from '../../utils/productSearch';
import { manualOrderAvailabilityLabel } from '../../utils/kitStockMetrics';
import {
  getOrderStatusLabel,
  getOrderProcurementSupplierName,
  isOrderStatusEligibleForProcurement,
  isOrderStatusEligibleForSupplierOrder,
} from '../../constants/orderStatuses';
import {
  OrderCardActions,
  OrderDetailContent,
  OrderSummaryFromList,
  ManualOrderWarehouseReturnButton,
  ProductTitleLink,
} from './OrderDetail';
import { ManualProcurementModal } from '../../components/orders/ManualProcurementModal/ManualProcurementModal';
import { OrderStickerDisplay } from '../../components/orders/OrderStickerDisplay';
import { onNavigationClick } from '../../utils/navigationClick.js';
import { getApiErrorMessage, PURCHASE_TIMEOUT_HINT } from '../../utils/apiErrorMessage.js';
import {
  normalizeMarketplaceForUI,
  orderGroupKey,
  manualOrderGroupKeyFromOrderId,
  singleOrderListGroupKey,
  marketplaceOrderIdForApi
} from '../../utils/orderListGroupKey';
import {
  isAssemblyLikeStatus,
  orderStickerCellValue,
  shouldShowOrdersStickerColumn
} from '../../utils/orderStickerDisplay';
import {
  groupReserveCoverageKind,
  reserveBadgeClassName,
  orderReserveBadgeCounts,
  formatOrderReserveBadgeTitle
} from '../../utils/orderReserveBadge.js';
import {
  buildProcurementEditableLines,
  productsMapFromStockList,
  warehouseOptionsForOrganization,
} from '../../utils/procurementPreview.js';
import {
  isProfileProcurementStatusEnabled,
  isProfileProductSupplierBindingEnabled,
  getProfileSalesSchemeFlags,
} from '../../utils/profileFlags.js';
import { salesSchemeLabel } from '../../constants/marketplaceSalesSchemes.js';
import { resolveOrderIncomingWarehouseTitle } from '../../utils/warehouseMappingMarketplaces.js';
import { warehouseMappingsApi } from '../../services/warehouseMappings.api.js';
import {
  manualOrderCanAcceptWarehouseReturn,
  isManualMarketplaceOrder,
} from '../../utils/orderActions.js';
import './Orders.css';
import './OrderDetail.css';

import { appConfirm } from '../../utils/uiFeedback.js';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

const MANUAL_IMPORT_DAYS_OPTIONS = [7, 14, 28, 90];

function buildOrdersSyncDoneMessage(lastStatus, { forceImport = false, daysBack = null } = {}) {
  const r = lastStatus?.lastSyncResult;
  if (!r) return 'Синхронизация завершена. Список обновлён.';
  const oz = r.ozon?.success ?? 0;
  const wb = r.wildberries?.success ?? 0;
  const ym = r.yandex?.success ?? 0;
  const reasonBits = [r.ozon?.reason, r.wildberries?.reason, r.yandex?.reason].filter(Boolean);
  const reasonTail = reasonBits.length ? ` — ${reasonBits.join('; ')}` : '';
  if (forceImport) {
    const period = daysBack != null ? ` за ${daysBack} дн.` : '';
    return (
      `Импорт${period} завершён: Ozon ${oz}, WB ${wb}, Яндекс ${ym}${reasonTail}. ` +
      'Если заказ не виден во «Новых», откройте фильтр «Все» или другой статус.'
    );
  }
  return `Синхронизация завершена: Ozon ${oz}, WB ${wb}, Яндекс ${ym}${reasonTail}.`;
}

function orderKey(o) {
  const mp = normalizeMarketplaceForUI(o.marketplace);
  return `${mp}|${o.orderId ?? ''}`;
}

function OrderQuantityWithReserve({
  qty,
  reservedQty,
  needQty,
  coverageKind,
  groupOrders,
  isGroup,
}) {
  const { reserved: r, need: n, displayQty } = orderReserveBadgeCounts({
    qty,
    reservedQty,
    needQty,
  });
  if (r <= 0) {
    return <span className="orders-qty-value">{displayQty}</span>;
  }
  return (
    <span
      className={`orders-qty-value ${reserveBadgeClassName(coverageKind, { reservedQty: r, needQty: n })}`}
      title={formatOrderReserveBadgeTitle({
        reservedQty: r,
        needQty: n,
        orders: groupOrders,
        isGroup,
        coverageKind,
      })}
    >
      {displayQty}
    </span>
  );
}

/** Сообщение «на сборку», если поставка WB заведена только в ERM без ключа API */
function appendLocalWbOnlyAssemblyHint(msg, shipments) {
  if (!Array.isArray(shipments) || !shipments.some((s) => s.localWbOnly)) return msg;
  return `${msg} Wildberries: без ключа API поставка только в ERM; в личном кабинете WB не создаётся. Добавьте токен WB в «Интеграции» для привязки к МП.`.trim();
}

function appendAssemblyWarnings(msg, warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) return msg;
  const parts = warnings
    .map((w) => {
      const mp = w?.marketplace ? String(w.marketplace) : 'mp';
      const m = w?.message ? String(w.message) : '';
      const failed = Array.isArray(w?.failedOrderIds) ? w.failedOrderIds.filter(Boolean).slice(0, 8).join(', ') : '';
      return `${mp}: ${m}${failed ? ` (не удалось: ${failed})` : ''}`.trim();
    })
    .filter(Boolean);
  if (parts.length === 0) return msg;
  return `${msg} Предупреждения МП: ${parts.join('; ')}`.trim();
}

function appendShipmentsPendingHint(msg, result) {
  if (!result?.shipmentsPending) return msg;
  return `${msg} Отгрузки на маркетплейсах создаются в фоне — обновите список заказов через 1–2 минуты.`.trim();
}

/**
 * Один запрос to-procurement на группу в БД: по сырому order_group_id, даже если UI не склеивает строки
 * (например, ненадёжный WB uid в orderGroupKey возвращает пустую строку).
 */
function procurementStatusUpdateDedupeKey(o) {
  if (!o) return '';
  const rawGid = o.orderGroupId ?? o.order_group_id;
  const gid = rawGid != null ? String(rawGid).trim() : '';
  if (gid !== '') {
    const mp = normalizeMarketplaceForUI(o.marketplace);
    return `procgrp|${mp}|${gid}`;
  }
  return orderKey(o);
}

/**
 * @param {Array<*>} orderPool — полный пул заказов для выбранных позиций (все страницы).
 * @param {Set<string>} selectedKeys
 */
function expandSelectedOrdersForBulkActions(orderPool, selectedKeys) {
  const toSend = [];
  const added = new Set();
  for (const o of orderPool) {
    if (!selectedKeys.has(orderKey(o))) continue;
    const gid = orderGroupKey(o);
    if (gid) {
      for (const g of orderPool) {
        if (orderGroupKey(g) !== gid) continue;
        const k = orderKey(g);
        if (!added.has(k)) {
          added.add(k);
          toSend.push(g);
        }
      }
    } else {
      const k = orderKey(o);
      if (!added.has(k)) {
        added.add(k);
        toSend.push(o);
      }
    }
  }
  return toSend;
}

/** По одному представителю на группу — для return-to-new / to-procurement в нашей БД */
function representativesForGroupScopedApi(toSend) {
  const byGid = new Map();
  const singles = [];
  for (const o of toSend) {
    const gid = orderGroupKey(o);
    if (gid) {
      if (!byGid.has(gid)) byGid.set(gid, o);
    } else {
      singles.push(o);
    }
  }
  return [...byGid.values(), ...singles];
}

/** Артикул для списка: внутренний SKU каталога, иначе offer_id / id на МП */
function orderArticleLabel(o) {
  if (!o) return '—';
  const v =
    o.productSku ??
    o.product_sku ??
    o.offerId ??
    o.offer_id ??
    (o.sku != null && o.sku !== '' ? String(o.sku) : null);
  const s = v != null ? String(v).trim() : '';
  return s !== '' ? s : '—';
}

/** Наш склад MySell, на который пришёл заказ. Числовой ID склада МП не показываем. */
function orderIncomingWarehouseLabel(order, warehouses, mappings) {
  const asTitle = (value) => {
    const t = String(value ?? '').trim();
    if (!t || /^\d{1,20}$/.test(t)) return '';
    return t;
  };
  const wid = order?.warehouseId ?? order?.warehouse_id;
  if (wid != null && String(wid).trim() !== '') {
    const wh = (warehouses || []).find((w) => String(w.id) === String(wid));
    const fromErp = asTitle(wh?.name) || asTitle(wh?.address);
    if (fromErp) return fromErp;
  }
  const raw = order?.deliveryAddress ?? order?.delivery_address ?? '';
  const fromMap = asTitle(
    resolveOrderIncomingWarehouseTitle(raw, {
      warehouses,
      mappings,
      marketplace: order?.marketplace,
    })
  );
  return fromMap || '—';
}

const ARTICLE_SORT_LOCALE_OPTS = { sensitivity: 'base', numeric: true };

/**
 * Ключ сортировки группы заказов по артикулу: минимальный артикул среди позиций
 * (составной заказ упорядочивается по «раннему» коду в алфавите).
 */
function displayRowPrimaryArticleKey(row) {
  if (!row?.orders?.length) return null;
  const labels = row.orders.map(orderArticleLabel).filter((s) => s && s !== '—');
  if (labels.length === 0) return null;
  return [...labels].sort((a, b) => a.localeCompare(b, 'ru', ARTICLE_SORT_LOCALE_OPTS))[0];
}

function fmtPurchaseDraftLabel(p) {
  const dt =
    p?.created_at != null
      ? new Date(p.created_at).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
      : '';
  const sup = p?.supplier_name || 'без поставщика';
  const n = p?.items_count != null ? `${p.items_count} поз.` : '';
  return [dt, sup, n].filter(Boolean).join(' · ');
}

/** Форматирует время появления заказа на маркетплейсе (createdAt) для отображения в списке */
function formatMarketplaceDate(createdAt) {
  if (createdAt == null || createdAt === '') return '—';
  try {
    const d = new Date(createdAt);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return '—';
  }
}

const ORDER_ELAPSED_MS_HOUR = 60 * 60 * 1000;
const ORDER_ELAPSED_MS_DAY = 24 * ORDER_ELAPSED_MS_HOUR;

/** Сколько прошло с createdAt (для списка заказов). */
function formatOrderElapsedSince(createdAt, nowMs = Date.now()) {
  if (createdAt == null || createdAt === '') return null;
  const t = new Date(createdAt).getTime();
  if (Number.isNaN(t)) return null;
  const ms = Math.max(0, nowMs - t);
  const hours = Math.floor(ms / ORDER_ELAPSED_MS_HOUR);
  const mins = Math.floor((ms % ORDER_ELAPSED_MS_HOUR) / 60000);
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const remH = hours % 24;
    return remH > 0 ? `${days} д ${remH} ч` : `${days} д`;
  }
  if (hours > 0) return mins > 0 ? `${hours} ч ${mins} мин` : `${hours} ч`;
  return mins > 0 ? `${mins} мин` : '< 1 мин';
}

function isOrderElapsedWithin24h(createdAt, nowMs = Date.now()) {
  if (createdAt == null || createdAt === '') return false;
  const t = new Date(createdAt).getTime();
  if (Number.isNaN(t)) return false;
  return nowMs - t < ORDER_ELAPSED_MS_DAY;
}

function OrderArrivalCell({ createdAt, nowMs }) {
  const elapsed = formatOrderElapsedSince(createdAt, nowMs);
  const fresh = isOrderElapsedWithin24h(createdAt, nowMs);
  return (
    <div className="orders-arrival-cell">
      <span className="orders-arrival-date">{formatMarketplaceDate(createdAt)}</span>
      {elapsed ? (
        <span
          className={`orders-arrival-elapsed${fresh ? ' orders-arrival-elapsed--fresh' : ' orders-arrival-elapsed--stale'}`}
          title="Прошло с момента появления заказа"
        >
          Прошло: {elapsed}
        </span>
      ) : null}
    </div>
  );
}

/** Дата отгрузки с МП: только дата, если время нулевое / дата без времени. */
function formatShipmentDate(shipmentDate) {
  if (shipmentDate == null || shipmentDate === '') return '—';
  try {
    const raw = String(shipmentDate).trim();
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return '—';
    const dateOnly =
      /^\d{4}-\d{2}-\d{2}$/.test(raw) ||
      /^\d{1,2}\.\d{1,2}\.\d{4}$/.test(raw) ||
      /T00:00:00(\.\d+)?(Z|[+-]00:00)?$/i.test(raw) ||
      (d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0);
    return dateOnly
      ? d.toLocaleDateString('ru-RU', { timeZone: 'UTC' })
      : d.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return '—';
  }
}

function orderSupportsFbsShipment(marketplace) {
  const mp = normalizeMarketplaceForUI(marketplace);
  return ['wildberries', 'ozon', 'yandex', 'manual'].includes(mp);
}

function orderCanAddToOpenShipment(first) {
  if (!first || first.status !== 'assembled') return false;
  if (first.localShipmentId || first.localShipmentName) return false;
  return orderSupportsFbsShipment(first.marketplace);
}

function OrderShipmentNameCell({ name, closed }) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  const parts = raw.split(/\s·\s/);
  const head = parts[0] || raw;
  const tail = parts.slice(1).join(' · ');
  return (
    <div className="orders-shipment-cell" title={raw}>
      <span className="orders-shipment-cell__name">
        {closed ? '✓ ' : ''}
        {head}
      </span>
      {tail ? <span className="orders-shipment-cell__id">{tail}</span> : null}
    </div>
  );
}

function orderRowHasAnyAction(first) {
  if (first.status === 'new') return true;
  if (first.status === 'in_procurement') return true;
  if (first.status === 'in_assembly' || first.status === 'assembled') return true;
  if (orderCanAddToOpenShipment(first)) return true;
  if (
    manualOrderCanAcceptWarehouseReturn(first.marketplace, first.status, {
      shipmentClosed: first.localShipmentClosed === true,
    })
  ) {
    return true;
  }
  if (isManualMarketplaceOrder(first.marketplace)) return true;
  return false;
}

function manualOrderShowMarkShipped(first) {
  if (!isManualMarketplaceOrder(first?.marketplace)) return false;
  const st = String(first?.status || '').trim().toLowerCase();
  return !['shipped', 'in_transit', 'delivered', 'cancelled'].includes(st);
}

function manualOrderCanEdit(first) {
  return normalizeMarketplaceForUI(first?.marketplace) === 'manual' && first?.status === 'new';
}

/** Состав строки списка для закупки: `orders: []` не скрывает позицию — берём first */
function ordersArrayForPurchaseRow(row) {
  if (!row) return [];
  if (Array.isArray(row.orders) && row.orders.length > 0) return row.orders;
  if (row.first) return [row.first];
  return [];
}

/** Сколько разных заказов на МП в выборке (по order_group_id / orderUid или по паре мп+order_id). */
function uniqueMarketplaceOrdersFromBulkRows(rows) {
  const keys = new Set();
  for (const r of rows || []) {
    for (const o of ordersArrayForPurchaseRow(r)) {
      const mp = normalizeMarketplaceForUI(o.marketplace);
      const g = orderGroupKey(o);
      if (g) {
        keys.add(`${mp}|g:${g}`);
        continue;
      }
      if (mp === 'yandex') {
        const oid = String(o.orderId ?? '').trim();
        const base = oid.includes(':') ? oid.slice(0, oid.indexOf(':')) : oid;
        keys.add(`${mp}|o:${base}`);
        continue;
      }
      keys.add(`${mp}|o:${String(o.orderId ?? '').trim()}`);
    }
  }
  return keys.size;
}

/** Сумма полей quantity по всем выбранным строкам заказов (физические единицы, а не число строк БД). */
function totalOrderUnitsFromBulkRows(rows) {
  let sum = 0;
  for (const r of rows || []) {
    for (const o of ordersArrayForPurchaseRow(r)) {
      const q = Number(o.quantity);
      sum += Number.isFinite(q) && q > 0 ? q : 1;
    }
  }
  return sum;
}

/** Позиции заказа для строки списка (группа или одна строка) → закупка */
function purchaseLinesFromDisplayRow(row) {
  const orders = ordersArrayForPurchaseRow(row);
  return orders.map((o) => {
    const rawId = o.productId ?? o.product_id;
    const n = rawId != null && rawId !== '' ? Number(rawId) : NaN;
    const q = Number(o.quantity);
    const quantity = Number.isFinite(q) && q > 0 ? q : 1;
    return {
      productId: Number.isInteger(n) && n >= 1 ? n : null,
      quantity,
      name: o.productName || o.product_name || '—',
      article: orderArticleLabel(o),
      sourceOrder: { marketplace: o.marketplace, orderId: String(o.orderId ?? '') },
    };
  });
}

/** Одна строка закупки на артикул / product_id: суммируем количество, склеиваем заказы-источники */
function mergePurchaseLinesByArticle(lines) {
  const map = new Map();
  const soKey = (x) => `${String(x.marketplace || '').toLowerCase()}|${String(x.orderId ?? '')}`;

  for (const l of lines) {
    const pid = l.productId != null ? Number(l.productId) : NaN;
    const hasPid = Number.isInteger(pid) && pid >= 1;
    const art = String(l.article || '').trim().toUpperCase();
    const groupKey = hasPid ? `p:${pid}` : `a:${art || '_'}`;

    const chunk =
      l.sourceOrder && l.sourceOrder.marketplace != null && l.sourceOrder.orderId != null
        ? [
            {
              marketplace: String(l.sourceOrder.marketplace).trim(),
              orderId: String(l.sourceOrder.orderId).trim(),
            },
          ]
        : [];

    let cur = map.get(groupKey);
    if (!cur) {
      cur = {
        productId: hasPid ? pid : l.productId,
        quantity: 0,
        name: l.name,
        article: l.article,
        sourceOrders: [],
        _soKeys: new Set(),
      };
      map.set(groupKey, cur);
    }
    cur.quantity += Number(l.quantity) > 0 ? Number(l.quantity) : 1;
    for (const c of chunk) {
      const k = soKey(c);
      if (!c.marketplace || !c.orderId || k.endsWith('|')) continue;
      if (!cur._soKeys.has(k)) {
        cur._soKeys.add(k);
        cur.sourceOrders.push(c);
      }
    }
  }

  return [...map.values()].map(({ _soKeys, ...rest }) => rest);
}

/** Если в заказе нет product_id, но артикул совпадает с products.sku — подставить id для закупки */
async function resolvePurchaseLinesByCatalogSku(lines) {
  const need = lines.filter((l) => !l.productId && l.article && l.article !== '—');
  if (need.length === 0) return lines;
  try {
    const data = await productsApi.getAll({ cacheBust: true, limit: 500, listView: 'stock' });
    const products = Array.isArray(data) ? data : data?.data ?? data?.products ?? [];
    if (!Array.isArray(products) || products.length === 0) return lines;
    const bySku = new Map();
    for (const p of products) {
      const sku = p?.sku != null ? String(p.sku).trim() : '';
      if (!sku) continue;
      const u = sku.toUpperCase();
      if (!bySku.has(u)) bySku.set(u, Number(p.id));
    }
    return lines.map((l) => {
      if (l.productId) return l;
      const a = String(l.article || '').trim().toUpperCase();
      const id = bySku.get(a);
      return id != null && Number.isInteger(id) && id >= 1 ? { ...l, productId: id } : l;
    });
  } catch {
    return lines;
  }
}

const ORDERS_LIST_PAGE_SIZES = [50, 100, 200];

export function Orders() {
  const navigate = useNavigate();
  const location = useLocation();
  const { profile, selectedOrganizationId: contextOrganizationId, setSelectedOrganizationId } = useAuth();
  const allowPrivateOrders = profile?.allow_private_orders === true;
  const supplierSyncEnabled = profile?.supplier_sync_enabled !== false;
  const procurementStatusEnabled = isProfileProcurementStatusEnabled(profile);
  const supplierBindingEnabled = isProfileProductSupplierBindingEnabled(profile);
  const schemeFlags = getProfileSalesSchemeFlags(profile);
  const enabledExtraSchemes = useMemo(() => {
    const out = [];
    if (schemeFlags.dbs) out.push('dbs');
    if (schemeFlags.edbs) out.push('edbs');
    if (schemeFlags.cnc) out.push('cnc');
    if (schemeFlags.rfbs) out.push('rfbs');
    if (schemeFlags.booking) out.push('booking');
    return out;
  }, [schemeFlags.dbs, schemeFlags.edbs, schemeFlags.cnc, schemeFlags.rfbs, schemeFlags.booking]);
  const showSchemeFilter = enabledExtraSchemes.length > 0;
  const { warehouses, loadWarehouses } = useWarehouses();
  const [warehouseMappings, setWarehouseMappings] = useState([]);
  const { organizations } = useOrganizations();
  const { orders, meta, loading, error, loadOrders, patchOrders } = useOrders({
    autoLoad: false,
    skipAutoReserve: true,
  });
  useEffect(() => {
    let cancelled = false;
    warehouseMappingsApi
      .list()
      .then((data) => {
        if (!cancelled) setWarehouseMappings(Array.isArray(data) ? data : []);
      })
      .catch(() => {
        if (!cancelled) setWarehouseMappings([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const ordersHydratedRef = useRef(false);
  const [, setOrdersHydrateTick] = useState(0);
  const assembledCount = useMemo(() => orders.filter(o => o.status === 'assembled').length, [orders]);
  const [syncLoading, setSyncLoading] = useState(false);
  const [syncKind, setSyncKind] = useState(null);
  const [manualImportDays, setManualImportDays] = useState(14);
  const [importPeriodOpen, setImportPeriodOpen] = useState(false);
  const [syncError, setSyncError] = useState(null);
  const [syncInfo, setSyncInfo] = useState(null);
  /** Пауза фоновой синхронизации с МП + таймер обновления списка на этой странице */
  const [ordersAutoSyncPaused, setOrdersAutoSyncPaused] = useState(false);
  const [ordersAutoSyncPauseLoaded, setOrdersAutoSyncPauseLoaded] = useState(false);
  const [marketplaceFilter, setMarketplaceFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('new');
  /** fbs = контур FBS (по умолчанию); all = все схемы; dbs/edbs/cnc/… = только схема */
  const [salesSchemeFilter, setSalesSchemeFilter] = useState('fbs');
  const [listRefreshing, setListRefreshing] = useState(false);
  const listFilterChangeRef = useRef(false);
  /** Ключ фильтров, под который уже загружен текущий `orders` (чтобы не показывать «пусто» во время смены вкладки). */
  const [loadedListKey, setLoadedListKey] = useState('');
  const pendingListKeyRef = useRef('');
  const schemePickupEnabled = schemeFlags.cnc === true;
  const schemeCourierEnabled = schemeFlags.dbs === true || schemeFlags.edbs === true;
  useEffect(() => {
    if (!procurementStatusEnabled && statusFilter === 'in_procurement') {
      setStatusFilter('new');
    }
  }, [procurementStatusEnabled, statusFilter]);
  useEffect(() => {
    if (!schemePickupEnabled && statusFilter === 'ready_for_pickup') {
      setStatusFilter('new');
    }
    if (!schemeCourierEnabled && statusFilter === 'out_for_delivery') {
      setStatusFilter('new');
    }
  }, [schemePickupEnabled, schemeCourierEnabled, statusFilter]);
  /** Колонка «Отгрузка» — только на вкладке «Собран» */
  const showShipmentColumn = statusFilter === 'assembled';
  /** Колонка «Стикер» — на сборке и у собранных (не на «Новый» / «В закупке») */
  const showStickerColumn = shouldShowOrdersStickerColumn(statusFilter);
  const [orderSearchQuery, setOrderSearchQuery] = useState('');
  /** Обновление «прошло с появления» в колонке «Появился» (раз в минуту). */
  const [orderElapsedNowMs, setOrderElapsedNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setOrderElapsedNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    const sp = new URLSearchParams(location.search);
    const q = sp.get('search');
    if (q != null && String(q).trim() !== '') {
      setOrderSearchQuery(String(q).trim());
    }
  }, [location.search]);
  const [statusCounts, setStatusCounts] = useState({ all: 0 });
  const [countsByMarketplace, setCountsByMarketplace] = useState({});
  /** Игнорируем устаревшие ответы status-counts (гонка при частых опросах/смене фильтра). */
  const statusCountsSeqRef = useRef(0);
  /** null — порядок с сервера; asc/desc — по минимальному артикулу в группе */
  const [sortByArticle, setSortByArticle] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(() => {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('ordersListPageSize') : null;
      const n = parseInt(raw, 10);
      return ORDERS_LIST_PAGE_SIZES.includes(n) ? n : 50;
    } catch {
      return 50;
    }
  });
  const [markShippedLoadingKey, setMarkShippedLoadingKey] = useState(null);

  // Если организация ещё не выбрана — выберем первую доступную,
  // иначе X-Organization-Id не уйдёт и "На сборку" не переведёт заказы на маркетплейсе.
  useEffect(() => {
    if (contextOrganizationId) return;
    const first = (organizations || [])[0];
    if (first?.id != null) {
      setSelectedOrganizationId(String(first.id));
    }
  }, [contextOrganizationId, organizations, setSelectedOrganizationId]);
  const [returnToNewLoadingKey, setReturnToNewLoadingKey] = useState(null);
  const [releaseReserveLoadingKey, setReleaseReserveLoadingKey] = useState(null);
  const [procurementLoadingKey, setProcurementLoadingKey] = useState(null);
  const [supplierOrderLoadingKey, setSupplierOrderLoadingKey] = useState(null);
  const [supplierSubmitLoadingKey, setSupplierSubmitLoadingKey] = useState(null);
  const [supplierOrderMessage, setSupplierOrderMessage] = useState(null);
  const supplierOrderMessageRef = useRef(null);
  const [manualProcurementTarget, setManualProcurementTarget] = useState(null);
  /** Сброс нативного select «Статус в системе» после применения */
  const [bulkErmStatusKey, setBulkErmStatusKey] = useState(0);
  const [bulkLocalErmStatusLoading, setBulkLocalErmStatusLoading] = useState(false);
  const [sendToAssemblyRowKey, setSendToAssemblyRowKey] = useState(null);
  const [refreshError, setRefreshError] = useState(null);
  const [selectedKeys, setSelectedKeys] = useState(new Set());
  /** Снапшот заказа по `orderKey` — чтобы «В закупку»/сборка/ERM по всем страницам, а не только по текущей. */
  const [selectedOrderByKey, setSelectedOrderByKey] = useState({});
  const [assemblyLoading, setAssemblyLoading] = useState(false);
  const [assemblyMessage, setAssemblyMessage] = useState(null);
  const [addOrderOpen, setAddOrderOpen] = useState(false);
  const [editManualOrderGroupId, setEditManualOrderGroupId] = useState(null);
  const [addOrderCustomerName, setAddOrderCustomerName] = useState('');
  const [addOrderCustomerPhone, setAddOrderCustomerPhone] = useState('');
  /** Клиент из базы, к которому привязывается ручной заказ ({ id, name, phone }) */
  const [addOrderCustomer, setAddOrderCustomer] = useState(null);
  const [addOrderWarehouseId, setAddOrderWarehouseId] = useState('');
  const [addOrderItems, setAddOrderItems] = useState([
    { productId: '', productLabel: '', searchText: '', quantity: 1, price: '' },
  ]);
  const [addOrderLoading, setAddOrderLoading] = useState(false);
  const [addOrderError, setAddOrderError] = useState(null);
  const [productsList, setProductsList] = useState([]);
  const [detailModalRow, setDetailModalRow] = useState(null);
  const [detailModalData, setDetailModalData] = useState(null);
  const [detailModalLoading, setDetailModalLoading] = useState(false);
  const [detailModalError, setDetailModalError] = useState(null);

  /** Модалка «В закупку»: создать закупку или добавить в черновик */
  const [procurementModalRow, setProcurementModalRow] = useState(null);
  /** Для кнопки панели: исходные строки таблицы (по одной на заказ/группу), чтобы перевести каждую в in_procurement */
  const [procurementModalBulkSourceRows, setProcurementModalBulkSourceRows] = useState(null);
  const [procurementModalLoading, setProcurementModalLoading] = useState(false);
  const [procurementModalErr, setProcurementModalErr] = useState(null);
  const [procurementDraftPurchases, setProcurementDraftPurchases] = useState([]);
  const [procurementSuppliers, setProcurementSuppliers] = useState([]);
  const [procurementChoice, setProcurementChoice] = useState('existing');
  const [procurementExistingId, setProcurementExistingId] = useState('');
  const [procurementSupplierId, setProcurementSupplierId] = useState('');
  const [procurementOrganizationId, setProcurementOrganizationId] = useState('');
  const [procurementWarehouseId, setProcurementWarehouseId] = useState('');
  /** Сортировка таблицы позиций в модалке закупки по количеству */
  const [procurementPreviewQtySort, setProcurementPreviewQtySort] = useState(null);
  /** Фильтр позиций закупки по привязанному поставщику (если включена настройка). */
  const [procurementFilterSupplierId, setProcurementFilterSupplierId] = useState('');
  /** Редактируемые позиции закупки (кол-во, исключение, подсказка по складу) */
  const [procurementEditableLines, setProcurementEditableLines] = useState([]);
  const [procurementLinesReady, setProcurementLinesReady] = useState(false);
  const [procurementSubmitting, setProcurementSubmitting] = useState(false);
  const procurementModalErrRef = useRef(null);

  const procurementWarehouseOptions = useMemo(
    () => warehouseOptionsForOrganization(warehouses, procurementOrganizationId),
    [warehouses, procurementOrganizationId]
  );

  const manualOrderWarehouseOptions = useMemo(
    () => (warehouses || []).filter((w) => w?.type === 'warehouse' && !w?.supplier_id),
    [warehouses]
  );

  const showProcurementModalError = useCallback((msg) => {
    setProcurementModalErr(msg);
    requestAnimationFrame(() => {
      procurementModalErrRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    });
  }, []);

  /** Подставить организацию из глобального переключателя (Auth), если в модалке «Новая закупка» и поле пустое */
  useEffect(() => {
    if (!procurementModalRow || procurementModalLoading) return;
    if (procurementChoice !== 'new') return;
    if (procurementOrganizationId) return;
    const so = contextOrganizationId;
    if (!so) return;
    if (!(organizations || []).some((o) => String(o.id) === String(so))) return;
    setProcurementOrganizationId(String(so));
    (async () => {
      try {
        await loadWarehouses(String(so));
      } catch {
        // ошибка в хуке
      }
    })();
  }, [
    procurementModalRow,
    procurementModalLoading,
    procurementChoice,
    procurementOrganizationId,
    contextOrganizationId,
    organizations,
    loadWarehouses,
  ]);

  /** Если у выбранной организации ровно один подходящий склад — выбрать его */
  useEffect(() => {
    if (!procurementModalRow || procurementModalLoading) return;
    if (procurementChoice !== 'new') return;
    if (procurementWarehouseId) return;
    if (!procurementOrganizationId) return;
    if (procurementWarehouseOptions.length !== 1) return;
    setProcurementWarehouseId(String(procurementWarehouseOptions[0].id));
  }, [
    procurementModalRow,
    procurementModalLoading,
    procurementChoice,
    procurementOrganizationId,
    procurementWarehouseId,
    procurementWarehouseOptions,
  ]);

  const procurementDisplayLines = useMemo(() => {
    let lines = procurementEditableLines;
    if (supplierBindingEnabled && String(procurementFilterSupplierId || '').trim()) {
      const sid = Number(procurementFilterSupplierId);
      if (Number.isFinite(sid) && sid > 0) {
        lines = lines.filter((l) => {
          const lsid = l.supplierId != null ? Number(l.supplierId) : null;
          return lsid == null || lsid === sid;
        });
      }
    }
    if (procurementPreviewQtySort == null) return lines;
    const dir = procurementPreviewQtySort === 'asc' ? 1 : -1;
    const q = (l) => {
      const n = Number(l.quantity);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    return [...lines].sort((a, b) => {
      if (a.excluded !== b.excluded) return a.excluded ? 1 : -1;
      const d = q(a) - q(b);
      if (d !== 0) return d * dir;
      return String(a.article || '').localeCompare(String(b.article || ''), 'ru', { numeric: true });
    });
  }, [procurementEditableLines, procurementPreviewQtySort, supplierBindingEnabled, procurementFilterSupplierId]);

  const procurementActiveLineCount = useMemo(
    () => procurementEditableLines.filter((l) => !l.excluded).length,
    [procurementEditableLines]
  );

  const procurementExcludedOnHandCount = useMemo(
    () => procurementEditableLines.filter((l) => l.excluded && l.stockStatus === 'on_hand').length,
    [procurementEditableLines]
  );

  useEffect(() => {
    setProcurementPreviewQtySort(null);
    setProcurementEditableLines([]);
    setProcurementLinesReady(false);
  }, [procurementModalRow?.key]);

  useEffect(() => {
    if (!procurementModalRow || procurementModalLoading) return undefined;
    let cancelled = false;
    setProcurementLinesReady(false);
    (async () => {
      try {
        const rawLines = purchaseLinesFromDisplayRow(procurementModalRow);
        const resolved = await resolvePurchaseLinesByCatalogSku(rawLines);
        const merged = mergePurchaseLinesByArticle(resolved);
        const sourceOrders =
          procurementModalBulkSourceRows && procurementModalBulkSourceRows.length > 0
            ? procurementModalBulkSourceRows.flatMap((r) => ordersArrayForPurchaseRow(r))
            : ordersArrayForPurchaseRow(procurementModalRow);
        const pids = [
          ...new Set(
            merged.map((l) => Number(l.productId)).filter((id) => Number.isInteger(id) && id >= 1)
          ),
        ];
        let productsById = new Map();
        if (pids.length > 0) {
          const data = await productsApi.getAll({ cacheBust: true, limit: 2000, listView: 'stock' });
          const products = Array.isArray(data) ? data : data?.data ?? data?.products ?? [];
          productsById = productsMapFromStockList(products);
        }
        const editable = buildProcurementEditableLines(merged, sourceOrders, productsById);
        if (!cancelled) {
          setProcurementEditableLines(editable);
          setProcurementLinesReady(true);
        }
      } catch {
        if (!cancelled) {
          setProcurementEditableLines([]);
          setProcurementLinesReady(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [procurementModalRow, procurementModalBulkSourceRows, procurementModalLoading]);

  const setProcurementLineQuantity = (lineKey, rawQty) => {
    const n = parseInt(rawQty, 10);
    const quantity = Number.isFinite(n) ? Math.max(0, n) : 0;
    setProcurementEditableLines((prev) =>
      prev.map((l) =>
        l.lineKey === lineKey ? { ...l, quantity, excluded: quantity <= 0 ? l.excluded : false } : l
      )
    );
  };

  const removeProcurementLine = (lineKey) => {
    setProcurementEditableLines((prev) =>
      prev.map((l) => (l.lineKey === lineKey ? { ...l, excluded: true, quantity: 0 } : l))
    );
  };

  const restoreProcurementLine = (lineKey) => {
    setProcurementEditableLines((prev) =>
      prev.map((l) => {
        if (l.lineKey !== lineKey) return l;
        const qty = Math.max(0, Number(l.orderNeed) || 0);
        return {
          ...l,
          excluded: false,
          quantity: l.stockStatus === 'on_hand' ? 0 : qty > 0 ? qty : 1,
        };
      })
    );
  };

  useEffect(() => {
    if (!allowPrivateOrders) {
      setMarketplaceFilter((f) => (f === 'manual' ? 'all' : f));
      setAddOrderOpen(false);
    }
  }, [allowPrivateOrders]);

  useEffect(() => {
    if (!addOrderOpen) return;
    if (!editManualOrderGroupId) {
      const defaultWh =
        profile?.manual_orders_warehouse_id != null && profile.manual_orders_warehouse_id !== ''
          ? String(profile.manual_orders_warehouse_id)
          : profile?.manualOrdersWarehouseId != null && profile.manualOrdersWarehouseId !== ''
            ? String(profile.manualOrdersWarehouseId)
            : '';
      setAddOrderWarehouseId(defaultWh);
    }
  }, [addOrderOpen, editManualOrderGroupId, profile]);

  const loadManualOrderProducts = useCallback((warehouseId) => {
    const wh = warehouseId != null && String(warehouseId).trim() !== '' ? String(warehouseId).trim() : null;
    const params = { limit: 400, listView: wh ? 'stock' : 'full' };
    if (wh) params.warehouseId = wh;
    return productsApi
      .getAll(params)
      .then((data) => {
        const list = Array.isArray(data) ? data : data?.data ?? data?.products ?? [];
        setProductsList(list.filter((p) => p?.id != null));
      })
      .catch(() => setProductsList([]));
  }, []);

  useEffect(() => {
    if (!addOrderOpen) return;
    void loadManualOrderProducts(addOrderWarehouseId);
  }, [addOrderOpen, addOrderWarehouseId, loadManualOrderProducts]);

  const buildOrdersListParams = useCallback(
    (page = currentPage) => {
      const params = {
        limit: pageSize,
        offset: Math.max(0, page - 1) * pageSize,
      };
      if (marketplaceFilter !== 'all') params.marketplace = marketplaceFilter;
      if (statusFilter !== 'all') params.status = statusFilter;
      if (salesSchemeFilter && salesSchemeFilter !== 'fbs') {
        params.salesScheme = salesSchemeFilter;
      }
      const query = String(orderSearchQuery || '').trim();
      if (query) params.search = query;
      return params;
    },
    [currentPage, pageSize, marketplaceFilter, statusFilter, salesSchemeFilter, orderSearchQuery]
  );

  const currentListKey = useMemo(
    () =>
      [
        marketplaceFilter,
        statusFilter,
        salesSchemeFilter,
        String(orderSearchQuery || '').trim(),
        String(pageSize),
        String(currentPage),
      ].join('|'),
    [marketplaceFilter, statusFilter, salesSchemeFilter, orderSearchQuery, pageSize, currentPage]
  );

  const listFiltersSettled = loadedListKey === currentListKey && !listRefreshing;

  const reloadOrders = useCallback(
    async (options = {}) => {
      const page = options.page ?? currentPage;
      const params = {
        ...buildOrdersListParams(page),
        ...(options.params || {}),
      };
      return await loadOrders({
        ...options,
        params,
      });
    },
    [buildOrdersListParams, currentPage, loadOrders]
  );
  const reloadOrdersRef = useRef(reloadOrders);
  reloadOrdersRef.current = reloadOrders;

  const beginListFilterChange = useCallback(() => {
    listFilterChangeRef.current = true;
    setListRefreshing(true);
    setCurrentPage(1);
  }, []);

  const handleMarketplaceFilterChange = useCallback(
    (next) => {
      if (next === marketplaceFilter) return;
      beginListFilterChange();
      setMarketplaceFilter(next);
    },
    [beginListFilterChange, marketplaceFilter]
  );

  const handleStatusFilterChange = useCallback(
    (next) => {
      if (next === statusFilter) return;
      beginListFilterChange();
      setStatusFilter(next);
    },
    [beginListFilterChange, statusFilter]
  );

  useEffect(() => {
    let cancelled = false;
    const requestKey = currentListKey;
    pendingListKeyRef.current = requestKey;
    setListRefreshing(true);
    // Silent: не прячем таблицу через loading — иначе при медленном API кажется, что заказов нет.
    const settleOk = () => {
      if (cancelled || pendingListKeyRef.current !== requestKey) return;
      setLoadedListKey(requestKey);
      if (!ordersHydratedRef.current) {
        ordersHydratedRef.current = true;
        setOrdersHydrateTick((n) => n + 1);
      }
      listFilterChangeRef.current = false;
      setListRefreshing(false);
    };
    // Страховка: не держим opacity 0.55, если запрос завис / эффект пересоздался.
    const safetyTimer = window.setTimeout(() => {
      settleOk();
    }, 20000);
    void (async () => {
      try {
        let result = await reloadOrdersRef.current({ silent: true });
        if (cancelled || pendingListKeyRef.current !== requestKey) return;
        // Перебит другим loadOrders — один повтор (фоновые ephemeral больше не сбивают seq).
        if (result?.stale) {
          result = await reloadOrdersRef.current({ silent: true });
          if (cancelled || pendingListKeyRef.current !== requestKey) return;
        }
        if (result?.stale) {
          // Не держим opacity навсегда: данные уже мог применить победивший запрос.
          settleOk();
          return;
        }
        settleOk();
      } catch (e) {
        if (cancelled || pendingListKeyRef.current !== requestKey) return;
        setRefreshError(e?.message || 'Не удалось загрузить заказы');
        settleOk();
      }
    })();
    return () => {
      cancelled = true;
      window.clearTimeout(safetyTimer);
    };
  }, [currentListKey]);

  const loadStatusCounts = useCallback(
    async ({ silent = false } = {}) => {
      const seq = ++statusCountsSeqRef.current;
      try {
        const params = {};
        if (marketplaceFilter !== 'all') params.marketplace = marketplaceFilter;
        if (statusFilter && statusFilter !== 'all') params.status = statusFilter;
        const q = String(orderSearchQuery || '').trim();
        if (q) params.search = q;
        const data = await ordersApi.getStatusCounts(params);
        if (seq !== statusCountsSeqRef.current) return;
        const payload = data && typeof data === 'object' ? data : { all: 0 };
        const { byMarketplace, ...statusOnly } = payload;
        const nextCounts = { all: 0 };
        if (statusOnly && typeof statusOnly === 'object') {
          for (const [k, v] of Object.entries(statusOnly)) {
            nextCounts[k] = Number(v) || 0;
          }
        }
        setStatusCounts(nextCounts);
        if (byMarketplace && typeof byMarketplace === 'object') {
          const nextMp = {};
          for (const [k, v] of Object.entries(byMarketplace)) {
            nextMp[k] = Number(v) || 0;
          }
          setCountsByMarketplace(nextMp);
        }
        requestNewOrdersSoundCheck();
      } catch (e) {
        // Не блокируем UI счётчиков на ошибке — просто оставляем прошлые значения.
      }
    },
    [marketplaceFilter, statusFilter, orderSearchQuery]
  );

  /** Список + кнопки статусов (после «В закупку», «На сборку» и т.п.). */
  const refreshOrdersAndStatusCounts = useCallback(
    async ({ silent = true } = {}) => {
      await reloadOrders({ silent });
      void loadStatusCounts({ silent: true });
    },
    [reloadOrders, loadStatusCounts]
  );

  /** Обновление списка и счётчиков без блокировки UI (после отправки поставщику). */
  const refreshOrdersInBackground = useCallback(() => {
    void reloadOrders({ silent: true, ephemeral: true });
    void loadStatusCounts({ silent: true });
  }, [reloadOrders, loadStatusCounts]);

  const orderRowProcurementKey = useCallback((o) => {
    const mp = String(o?.marketplace || '').toLowerCase();
    const id = String(o?.orderId ?? o?.order_id ?? '');
    return `${mp}|${id}`;
  }, []);

  const markOrdersProcurementLocally = useCallback(
    (orderRows) => {
      const rows = Array.isArray(orderRows) ? orderRows : [];
      if (!rows.length) return;
      const keys = new Set(rows.map(orderRowProcurementKey).filter((k) => k !== '|'));
      patchOrders((prev) => {
        if (statusFilter === 'new' && procurementStatusEnabled) {
          return prev.filter((o) => !keys.has(orderRowProcurementKey(o)));
        }
        return prev.map((o) =>
          keys.has(orderRowProcurementKey(o)) ? { ...o, status: 'in_procurement' } : o
        );
      });
    },
    [patchOrders, statusFilter, procurementStatusEnabled, orderRowProcurementKey]
  );

  const applyProcurementListUi = useCallback(
    (orderRows, { procurementUpdated = 0, hasPurchase = false } = {}) => {
      const shouldMark =
        procurementStatusEnabled &&
        (procurementUpdated > 0 || hasPurchase);
      if (shouldMark) {
        markOrdersProcurementLocally(orderRows);
      }
      refreshOrdersInBackground();
    },
    [procurementStatusEnabled, markOrdersProcurementLocally, refreshOrdersInBackground]
  );

  useEffect(() => {
    // Обновляем счётчики при смене marketplace и (с debounce) поиска.
    const t = setTimeout(() => {
      void loadStatusCounts({ silent: false });
    }, 250);
    return () => clearTimeout(t);
  }, [marketplaceFilter, statusFilter, orderSearchQuery, loadStatusCounts]);

  // Звук "Новый заказ" перенесён в глобальный опрос (Layout) — чтобы работать на любой странице
  // и не срабатывать при открытии страницы «Заказы».

  useEffect(() => {
    const t = setTimeout(() => {
      setCurrentPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [orderSearchQuery]);

  useEffect(() => {
    if (!detailModalRow) {
      setDetailModalData(null);
      setDetailModalError(null);
      return;
    }
    const { first, orders: modalOrders } = detailModalRow;
    const marketplace = first.marketplace;
    const orderId = marketplaceOrderIdForApi(modalOrders ?? [first], marketplace);
    const supportsDetailApi =
      marketplace === 'ozon' ||
      marketplace === 'wildberries' ||
      marketplace === 'wb' ||
      marketplace === 'yandex' ||
      marketplace === 'manual';
    if (!supportsDetailApi) {
      setDetailModalData(null);
      setDetailModalError(null);
      setDetailModalLoading(false);
      return;
    }
    setDetailModalLoading(true);
    setDetailModalError(null);
    setDetailModalData(null);
    ordersApi.getOrderDetail(marketplace, orderId, { fast: true })
      .then((result) => {
        setDetailModalData(result);
        setDetailModalError(null);
      })
      .catch((e) => {
        setDetailModalError(e.response?.data?.message || e.message || 'Не удалось загрузить детали');
        setDetailModalData(null);
      })
      .finally(() => setDetailModalLoading(false));
  }, [detailModalRow]);

  const syncInFlightRef = useRef(false);

  const runSync = useCallback(
    async (silent = false, opts = {}) => {
      const forceImport = opts.force === true;
      // Тихий опрос при открытии страницы не блокирует ручной «Импорт».
      if (syncInFlightRef.current && !silent && !forceImport) {
        setSyncInfo({ message: 'Синхронизация уже выполняется, подождите…' });
        return;
      }
      if (syncInFlightRef.current && !silent && forceImport) {
        try {
          await ordersApi.resetSyncFbs();
        } catch {
          /* ignore */
        }
      }
      syncInFlightRef.current = true;
      const refreshStatuses = opts.refreshStatuses === true;
      const daysBack =
        opts.daysBack != null && MANUAL_IMPORT_DAYS_OPTIONS.includes(Number(opts.daysBack))
          ? Number(opts.daysBack)
          : null;
      try {
        if (!silent) {
          setSyncLoading(true);
          setSyncKind(forceImport ? 'import' : 'refresh');
          setSyncError(null);
          const periodHint = daysBack != null ? ` (${daysBack} дн.)` : '';
          setSyncInfo({
            message: forceImport
              ? `Импорт заказов с маркетплейсов${periodHint}…`
              : `Обновление статусов заказов${periodHint}…`
          });
        }
        const syncStart = await ordersApi.syncFbs({
          force: forceImport,
          refreshStatuses,
          daysBack: daysBack ?? undefined
        });
        if (!silent) {
          const periodHint = daysBack != null ? ` (${daysBack} дн.)` : '';
          const alreadyRunning = syncStart?.started === false && syncStart?.inProgress === true;
          setSyncInfo({
            message: alreadyRunning
              ? 'На сервере уже идёт синхронизация — ждём завершения…'
              : forceImport
                ? `Импорт заказов с маркетплейсов${periodHint}…`
                : `Обновление статусов заказов${periodHint}…`
          });
        }

        const startedAt = Date.now();
        const MAX_WAIT_MS = 600000;
        let lastStatus = null;
        let sawInProgress = false;
        while (Date.now() - startedAt < MAX_WAIT_MS) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, 1500));
          // eslint-disable-next-line no-await-in-loop
          lastStatus = await ordersApi.getSyncFbsStatus().catch(() => null);
          if (lastStatus?.inProgress) sawInProgress = true;
          const elapsed = Date.now() - startedAt;
          const elapsedSec = Math.floor(elapsed / 1000);
          if (!silent && lastStatus?.inProgress) {
            setSyncInfo({
              message: forceImport
                ? `Импорт заказов с маркетплейсов… (${elapsedSec} с)`
                : `Синхронизация… (${elapsedSec} с)`
            });
          }
          if (!lastStatus?.inProgress && (sawInProgress || elapsed >= 5000)) break;
          if (elapsed > 120000 && lastStatus?.inProgress && !silent) {
            setSyncInfo({
              message: `Импорт всё ещё идёт на сервере (${elapsedSec} с). Можно обновить список.`
            });
          }
        }

        const ym = lastStatus?.lastSyncResult?.yandex;
        if (lastStatus?.lastSyncError && !silent) {
          setSyncError(String(lastStatus.lastSyncError));
          setSyncInfo(null);
        } else if (forceImport && ym && Number(ym.success) === 0 && ym.reason && !silent) {
          setSyncError(`Яндекс.Маркет: ${ym.reason}`);
        } else if (lastStatus?.inProgress && !silent) {
          setSyncError(
            'Синхронизация на сервере ещё идёт. Подождите минуту и нажмите «Обновить список» или повторите импорт.'
          );
        } else if (!silent) {
          setSyncInfo({
            message: buildOrdersSyncDoneMessage(lastStatus, { forceImport })
          });
        }

        if (forceImport) setCurrentPage(1);
        const loaded = await reloadOrders({ silent: true, page: forceImport ? 1 : undefined });
        void loadStatusCounts({ silent: true });
        if (forceImport) {
          const r = lastStatus?.lastSyncResult;
          const totalImported =
            (r?.ozon?.success ?? 0) + (r?.wildberries?.success ?? 0) + (r?.yandex?.success ?? 0);
          const listEmpty = Array.isArray(loaded?.data) ? loaded.data.length === 0 : false;
          if (listEmpty && totalImported > 0 && statusFilter !== 'all') {
            // Частый кейс: импорт принёс заказы, но текущий фильтр («Новые») их скрывает.
            setStatusFilter('all');
            await reloadOrders({ silent: true, page: 1 });
            void loadStatusCounts({ silent: true });
            if (!silent) {
              setSyncInfo({
                message:
                  (buildOrdersSyncDoneMessage(lastStatus, { forceImport, daysBack }) || 'Импорт завершён.') +
                  ' Показан фильтр «Все», т.к. по текущему фильтру список оказался пустым.'
              });
            }
          }
        }
      } catch (e) {
        const status = e.response?.status;
        const data = e.response?.data;
        const msg = data?.message || data?.error || (typeof data?.message === 'string' ? data.message : null) || e.message;
        console.error('Ошибка синхронизации заказов:', e.message, status ? `[${status}]` : '', data || '');
        try {
          await reloadOrders({ silent: true });
          void loadStatusCounts({ silent: true });
        } catch (_) {
          /* ignore */
        }
        if (!silent) {
          if (status === 404) {
            setSyncError('Эндпоинт синхронизации не найден (404). Проверьте, что бэкенд запущен и адрес API указан верно (REACT_APP_API_URL).');
          } else if (status === 429) {
            setSyncError(msg || 'Слишком частые запросы. Подождите перед повторной синхронизацией.');
          } else if (e.code === 'ECONNABORTED' || /timeout/i.test(String(e.message || ''))) {
            setSyncError(
              'Таймаут запроса. Импорт мог запуститься на сервере — подождите 1–2 минуты и обновите список. Проверьте логи pm2 при повторной ошибке.'
            );
          } else if (!e.response) {
            setSyncError(`Нет связи с сервером: ${e.message || 'сетевая ошибка'}. Проверьте, что бэкенд запущен и доступен по адресу ${process.env.REACT_APP_API_URL || 'http://localhost:3001/api'}.`);
          } else {
            setSyncError(msg || `Ошибка синхронизации${status ? ` (${status})` : ''}`);
          }
        }
      } finally {
        syncInFlightRef.current = false;
        if (!silent) {
          setSyncLoading(false);
          setSyncKind(null);
        }
      }
    },
    [reloadOrders, loadStatusCounts, statusFilter]
  );

  const handleSync = () => runSync(false, { refreshStatuses: true, daysBack: 14 });
  const openImportPeriod = () => {
    if (syncLoading) return;
    setImportPeriodOpen(true);
  };
  const confirmImportOrders = () => {
    setImportPeriodOpen(false);
    void runSync(false, { force: true, daysBack: manualImportDays });
  };

  useEffect(() => {
    let cancelled = false;
    ordersApi
      .getOrdersFbsSyncPause()
      .then((d) => {
        if (!cancelled) setOrdersAutoSyncPaused(Boolean(d?.paused));
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setOrdersAutoSyncPauseLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Фон на сервере подтягивает заказы (ORDERS_FBS_SYNC_CRON). На клиенте — только обновление списка,
  // без POST /sync-fbs (иначе пул БД забивается параллельно с cron и десятками GET при открытии страницы).
  useEffect(() => {
    if (!ordersAutoSyncPauseLoaded || ordersAutoSyncPaused) return undefined;
    let mounted = true;
    let timerId = null;
    const POLL_VISIBLE_MS = 30 * 1000;
    const POLL_HIDDEN_MS = 90 * 1000;

    const pollMs = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden'
        ? POLL_HIDDEN_MS
        : POLL_VISIBLE_MS;

    const refreshListAndCounts = () =>
      void reloadOrders({ silent: true, ephemeral: true })
        .finally(() => {
          // Список обновляется с сервера, но бейджи статусов («Новый» и т.д.) — отдельный API.
          // Без этого после cron/импорта заказ уже в таблице, а «Новый» остаётся 0.
          void loadStatusCounts({ silent: true });
          requestNewOrdersSoundCheck();
        })
        .finally(() => scheduleNext());

    const scheduleNext = () => {
      if (!mounted) return;
      if (timerId) clearTimeout(timerId);
      timerId = setTimeout(() => {
        if (!mounted) return;
        refreshListAndCounts();
      }, pollMs());
    };

    const t0 = setTimeout(() => {
      if (!mounted) return;
      refreshListAndCounts();
    }, 5000);

    const onVisibility = () => {
      if (!mounted || document.visibilityState !== 'visible') return;
      if (timerId) clearTimeout(timerId);
      refreshListAndCounts();
    };

    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      mounted = false;
      clearTimeout(t0);
      if (timerId) clearTimeout(timerId);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [reloadOrders, loadStatusCounts, runSync, ordersAutoSyncPauseLoaded, ordersAutoSyncPaused]);

  const handleMarkShipped = async (marketplace, orderId, rowKey) => {
    try {
      setMarkShippedLoadingKey(rowKey);
      setRefreshError(null);
      await ordersApi.markShipped(marketplace, orderId);
      await refreshOrdersAndStatusCounts();
    } catch (e) {
      console.error('Ошибка смены статуса на «Отгружен»:', e);
      setRefreshError(e.response?.data?.message || e.message || 'Не удалось изменить статус');
    } finally {
      setMarkShippedLoadingKey(null);
    }
  };

  const handleReturnToNew = async (marketplace, orderId, rowKey) => {
    try {
      setReturnToNewLoadingKey(rowKey);
      setRefreshError(null);
      await ordersApi.returnToNew(marketplace, orderId);
      await refreshOrdersAndStatusCounts();
    } catch (e) {
      console.error('Ошибка возврата в «Новый»:', e);
      setRefreshError(e.response?.data?.message || e.message || 'Не удалось вернуть заказ в статус «Новый»');
    } finally {
      setReturnToNewLoadingKey(null);
    }
  };

  const handleReleaseReserve = async (marketplace, orderId, rowKey) => {
    if (!await appConfirm('Снять весь резерв по этому заказу?')) return;
    try {
      setReleaseReserveLoadingKey(rowKey);
      setRefreshError(null);
      await ordersApi.setOrderReserve(marketplace, orderId, { action: 'unreserve' });
      await reloadOrders({ silent: true });
    } catch (e) {
      console.error('Ошибка снятия резерва:', e);
      setRefreshError(e.response?.data?.message || e.message || 'Не удалось снять резерв');
    } finally {
      setReleaseReserveLoadingKey(null);
    }
  };

  const openProcurementModal = async (row) => {
    setProcurementModalErr(null);
    setProcurementModalBulkSourceRows(null);
    setProcurementModalRow(row);
    setProcurementExistingId('');
    setProcurementSupplierId('');
    setProcurementOrganizationId('');
    setProcurementWarehouseId('');
    setProcurementModalLoading(true);
    try {
      const [drafts, supRes] = await Promise.all([
        purchasesApi.list({ activeOnly: true, limit: 50 }),
        suppliersApi.getAll(),
      ]);
      const listDrafts = Array.isArray(drafts) ? drafts : [];
      setProcurementDraftPurchases(listDrafts);
      setProcurementChoice(listDrafts.length > 0 ? 'existing' : 'new');
      const rawSup =
        supRes && supRes.ok && Array.isArray(supRes.data)
          ? supRes.data
          : Array.isArray(supRes)
            ? supRes
            : [];
      setProcurementSuppliers(rawSup);
      if (listDrafts.length > 0) {
        setProcurementExistingId(String(listDrafts[0].id));
      }
    } catch (e) {
      setProcurementChoice('new');
      setProcurementModalErr(e.response?.data?.message || e.message || 'Не удалось загрузить закупки и поставщиков');
    } finally {
      setProcurementModalLoading(false);
    }
  };

  const closeProcurementModal = () => {
    setProcurementModalRow(null);
    setProcurementModalBulkSourceRows(null);
    setProcurementModalErr(null);
    setProcurementPreviewQtySort(null);
    setProcurementEditableLines([]);
    setProcurementLinesReady(false);
    setProcurementSubmitting(false);
    setProcurementFilterSupplierId('');
    setProcurementOrganizationId('');
    setProcurementWarehouseId('');
  };

  const submitProcurementFromOrder = async () => {
    if (!procurementModalRow) return;
    if (!procurementLinesReady) {
      showProcurementModalError('Подождите, пока загрузится список позиций для закупки.');
      return;
    }
    const activeLines = procurementEditableLines.filter(
      (l) => !l.excluded && l.productId && Number(l.quantity) > 0
    );
    const missingCatalog = procurementEditableLines.filter((l) => !l.excluded && !l.productId);
    if (missingCatalog.length > 0) {
      const names = missingCatalog.map((l) => l.article || l.name || '?').join(', ');
      showProcurementModalError(
        `Не удалось определить товар в каталоге для: ${names}. Убедитесь, что в карточке товара указан такой же артикул (SKU), либо добавьте сопоставление SKU маркетплейса в каталоге. Обновите список заказов после правок.`
      );
      return;
    }
    const items = activeLines.map((l) => ({
      productId: l.productId,
      quantity: Math.max(1, parseInt(l.quantity, 10) || 1),
      sourceOrders: l.sourceOrders ?? [],
    }));
    if (items.length === 0) {
      showProcurementModalError(
        procurementExcludedOnHandCount > 0
          ? 'Все позиции уже на складе или сняты с закупки. Верните строку в список или укажите количество хотя бы для одной позиции.'
          : 'Нет позиций для закупки — добавьте количество хотя бы для одной строки.'
      );
      return;
    }
    if (procurementChoice === 'existing') {
      const pid = parseInt(procurementExistingId, 10);
      if (!Number.isInteger(pid) || pid < 1) {
        showProcurementModalError('Выберите существующую закупку');
        return;
      }
    } else {
      if (!String(procurementSupplierId || '').trim()) {
        showProcurementModalError('Выберите поставщика');
        return;
      }
      if (supplierBindingEnabled) {
        const sid = Number(procurementSupplierId);
        const mismatch = activeLines.filter((l) => {
          const lsid = l.supplierId != null ? Number(l.supplierId) : null;
          return lsid != null && lsid !== sid;
        });
        if (mismatch.length > 0) {
          const arts = mismatch.map((l) => l.article || l.name || '?').join(', ');
          showProcurementModalError(
            `У позиций (${arts}) указан другой поставщик в карточке товара. Смените поставщика закупки или отвяжите товар.`
          );
          return;
        }
      }
      if (!String(procurementOrganizationId || '').trim()) {
        showProcurementModalError(
          'Выберите организацию (получателя). Без неё закупку создать нельзя — это отдельное поле над складом.'
        );
        return;
      }
      if (!String(procurementWarehouseId || '').trim()) {
        showProcurementModalError('Выберите склад назначения для выбранной организации');
        return;
      }
    }
    const sourceRows =
      procurementModalBulkSourceRows && procurementModalBulkSourceRows.length > 0
        ? procurementModalBulkSourceRows
        : [procurementModalRow];
    const { first } = procurementModalRow;
    setProcurementModalErr(null);
    setProcurementSubmitting(true);
    setProcurementLoadingKey(procurementModalRow.key);
    setRefreshError(null);
    try {
      const procurementItems = [];
      const seenProcKeys = new Set();
      for (const item of items) {
        for (const o of item.sourceOrders || []) {
          const dk = procurementStatusUpdateDedupeKey(o);
          if (seenProcKeys.has(dk)) continue;
          seenProcKeys.add(dk);
          procurementItems.push({
            marketplace: o.marketplace,
            orderId: o.orderId,
          });
        }
      }
      const note =
        sourceRows.length > 1
          ? `Из заказов (${sourceRows.length}): ${sourceRows.map((r) => r.first.orderId).join(', ')}`
          : `Из заказа ${first.orderId} (${first.marketplace})`;
      const procurePayload = {
        procurementItems,
        items,
        note,
      };
      if (procurementChoice === 'existing') {
        procurePayload.existingPurchaseId = parseInt(procurementExistingId, 10);
      } else {
        procurePayload.supplierId = parseInt(String(procurementSupplierId).trim(), 10);
        procurePayload.organizationId = parseInt(String(procurementOrganizationId).trim(), 10);
        procurePayload.warehouseId = parseInt(String(procurementWarehouseId).trim(), 10);
      }
      const result = await purchasesApi.procureFromOrders(procurePayload);
      closeProcurementModal();
      const purchaseId = result?.purchaseId ?? result?.id;
      const procUpdated = result?.procurement?.updated ?? procurementItems.length;
      let successMsg = purchaseId
        ? `Закупка №${purchaseId} создана`
        : 'Закупка оформлена';
      if (procUpdated > 0 && procurementStatusEnabled) {
        successMsg += `, заказов переведено в «В закупке»: ${procUpdated}`;
      } else if (procurementItems.length > 0 && !procurementStatusEnabled) {
        successMsg += '. Статус заказов не менялся (отключён «В закупке»), резерв обновляется';
      } else if (procurementItems.length === 0) {
        successMsg += '. Статус заказов не менялся (уже «В закупке» или не подходят под правила)';
      }
      successMsg += '.';
      setAssemblyMessage(successMsg);
      if (procUpdated > 0 && procurementStatusEnabled) {
        for (const r of sourceRows) {
          markOrdersProcurementLocally(ordersArrayForPurchaseRow(r));
        }
      }
      refreshOrdersInBackground();
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        for (const r of sourceRows) {
          for (const o of ordersArrayForPurchaseRow(r)) {
            next.delete(orderKey(o));
          }
        }
        return next;
      });
      setSelectedOrderByKey((prev) => {
        const n = { ...prev };
        for (const r of sourceRows) {
          for (const o of ordersArrayForPurchaseRow(r)) {
            delete n[orderKey(o)];
          }
        }
        return n;
      });
    } catch (e) {
      console.error('Ошибка «В закупку»:', e);
      const msg = getApiErrorMessage(e, 'Не удалось оформить закупку и обновить заказ', {
        timeoutHint: PURCHASE_TIMEOUT_HINT,
      });
      showProcurementModalError(msg);
      setRefreshError(msg);
    } finally {
      setProcurementSubmitting(false);
      setProcurementLoadingKey(null);
    }
  };

  const handleSendOneToAssembly = async (row, opts = {}) => {
    const toSend = row.orders || [row.first];
    const items = toSend.map(o => ({ marketplace: o.marketplace, orderId: o.orderId }));
    if (items.length === 0) return;
    if (!contextOrganizationId) {
      setAssemblyMessage('Выберите организацию (вверху/в настройках аккаунта), затем повторите «На сборку».');
      return;
    }
    try {
      setSendToAssemblyRowKey(row.key);
      setAssemblyMessage(null);
      setRefreshError(null);
      const result = await ordersApi.sendToAssembly(items, {
        preserveAssembled: opts.preserveAssembled === true
      });
      const updated = result?.updated ?? items.length;
      const preserved = result?.statusPreserved ?? 0;
      const logicalCount = representativesForGroupScopedApi(toSend).length || 1;
      const allPreserved = preserved >= items.length && updated === 0;
      let msg = allPreserved
        ? `Заказ добавлен в отгрузку, статус «Собран» сохранён.`
        : `На сборку отправлено заказов: ${logicalCount}.`;
      if (preserved > 0 && !allPreserved) {
        msg += ` Статус «Собран» сохранён у ${preserved} заказ(ов).`;
      }
      if (result?.shipments?.length) {
        msg += ` Отгрузки: ${result.shipments.map(s => `${s.marketplace}: ${s.shipmentName}`).join('; ')}.`;
      }
      msg = appendAssemblyWarnings(msg, result?.warnings);
      msg = appendShipmentsPendingHint(msg, result);
      setAssemblyMessage(appendLocalWbOnlyAssemblyHint(msg, result?.shipments));
      await refreshOrdersAndStatusCounts();
    } catch (e) {
      setAssemblyMessage(e.response?.data?.message || e.message || 'Ошибка отправки на сборку');
    } finally {
      setSendToAssemblyRowKey(null);
    }
  };

  const openManualProcurement = (marketplace, orderId) => {
    if (!marketplace || !orderId) return;
    setManualProcurementTarget({ marketplace, orderId: String(orderId) });
  };

  const showSupplierOrderMessage = useCallback((msg) => {
    setSupplierOrderMessage(msg);
    requestAnimationFrame(() => {
      supplierOrderMessageRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    });
  }, []);

  const handleSendToProcurement = async (row) => {
    const toSend = row.orders || [row.first];
    const first = toSend[0];
    const marketplace = first?.marketplace;
    const orderId = marketplaceOrderIdForApi(toSend, marketplace);
    if (!marketplace || !orderId) {
      const msg = 'Не удалось определить маркетплейс или номер заказа';
      showSupplierOrderMessage(msg);
      setRefreshError(msg);
      return;
    }
    try {
      setSupplierOrderLoadingKey(row.key);
      setSupplierOrderMessage(null);
      setRefreshError(null);
      const result = await ordersApi.sendToProcurement(marketplace, orderId);
      let msg = result?.message || 'Заказ отправлен в закупку';
      if (result?.purchases?.length) {
        const ids = result.purchases.map((p) => p.purchaseId).filter(Boolean);
        if (ids.length) msg += `. Закупки: №${ids.join(', №')}`;
      } else if (result?.reserveOnly) {
        msg =
          result.message ||
          (result.totalPurchased > 0
            ? 'Позиция уже отмечена как закупленная'
            : 'Товар уже на складе — закупка не требуется');
      }
      if (result?.manualLines?.length) {
        const reason = result.manualLines.find((l) => l.manualReason)?.manualReason;
        if (reason && !msg.includes(reason)) msg += `. ${reason}`;
        msg += `. Ручной выбор: ${result.manualLines.length} поз.`;
        openManualProcurement(marketplace, orderId);
      }
      showSupplierOrderMessage(msg);
      const procUpdated = result?.procurementStatus?.updated ?? 0;
      const hasPurchase = Array.isArray(result?.purchases) && result.purchases.some((p) => p.purchaseId);
      applyProcurementListUi(toSend, { procurementUpdated: procUpdated, hasPurchase });
    } catch (e) {
      const details = e.response?.data?.details;
      let msg = getApiErrorMessage(e, 'Не удалось отправить заказ в закупку', {
        timeoutHint: PURCHASE_TIMEOUT_HINT,
      });
      const manualReason = details?.manualLines?.find((l) => l.manualReason)?.manualReason;
      if (manualReason && !msg.includes(manualReason)) {
        msg = `${msg}. ${manualReason}`;
      }
      showSupplierOrderMessage(msg);
      setRefreshError(msg);
      if (details?.manualLines?.length || e.response?.status === 422) {
        openManualProcurement(marketplace, orderId);
      }
    } finally {
      setSupplierOrderLoadingKey(null);
    }
  };

  const handleSubmitToSupplier = async (row) => {
    const toSend = row.orders || [row.first];
    const first = toSend[0];
    const marketplace = first?.marketplace;
    const orderId = marketplaceOrderIdForApi(toSend, marketplace);
    if (!marketplace || !orderId) {
      const msg = 'Не удалось определить маркетплейс или номер заказа';
      showSupplierOrderMessage(msg);
      setRefreshError(msg);
      return;
    }
    try {
      setSupplierSubmitLoadingKey(row.key);
      setSupplierOrderMessage(null);
      setRefreshError(null);
      const result = await ordersApi.submitToSupplier(marketplace, orderId);
      showSupplierOrderMessage(result?.message || 'Заказ отправлен поставщику');
      const procUpdated = result?.procurementStatus?.updated ?? 0;
      const hasPurchase = Array.isArray(result?.purchases) && result.purchases.some((p) => p.purchaseId);
      applyProcurementListUi(toSend, {
        procurementUpdated: procUpdated,
        hasPurchase,
      });
    } catch (e) {
      const msg = getApiErrorMessage(e, 'Не удалось отправить заказ поставщику');
      showSupplierOrderMessage(msg);
      if (!ordersHydratedRef.current) {
        ordersHydratedRef.current = true;
        setOrdersHydrateTick((n) => n + 1);
      }
    } finally {
      setSupplierSubmitLoadingKey(null);
    }
  };

  // Маркетплейсы для фильтра; «Ручной» — только если включены частные заказы в настройках аккаунта
  const allMarketplaces = useMemo(
    () => {
      const base = [
        { name: 'Ozon', code: 'ozon', icon: '🟠', badgeClass: 'ozon', shortLabel: 'OZ' },
        { name: 'Wildberries', code: 'wildberries', icon: '🟣', badgeClass: 'wb', shortLabel: 'WB' },
        { name: 'Яндекс Маркет', code: 'yandex', icon: '🔴', badgeClass: 'ym', shortLabel: 'YM' },
        { name: 'Ручной', code: 'manual', icon: '✏️', badgeClass: 'manual', shortLabel: 'РУЧ' },
      ];
      return allowPrivateOrders ? base : base.filter((mp) => mp.code !== 'manual');
    },
    [allowPrivateOrders]
  );

  const defaultPriceFromProduct = (p) => {
    if (!p || typeof p !== 'object') return '';
    const c = p.cost != null ? Number(p.cost) : NaN;
    if (Number.isFinite(c) && c >= 0) return c;
    const pr = p.price != null ? Number(p.price) : NaN;
    return Number.isFinite(pr) && pr >= 0 ? pr : '';
  };

  const handleAddOrderSelectCustomer = (customer) => {
    if (!customer?.id) {
      setAddOrderCustomer(null);
      return;
    }
    setAddOrderCustomer({ id: String(customer.id), name: customer.name || '', phone: customer.phone || '' });
    setAddOrderCustomerName(customer.name || '');
    setAddOrderCustomerPhone(customer.phone || '');
  };

  const openAddOrderModal = (customer = null) => {
    setAddOrderError(null);
    setEditManualOrderGroupId(null);
    setAddOrderCustomer(null);
    setAddOrderCustomerName('');
    setAddOrderCustomerPhone('');
    if (customer) handleAddOrderSelectCustomer(customer);
    setAddOrderItems([{ productId: '', productLabel: '', searchText: '', quantity: 1, price: '' }]);
    setAddOrderOpen(true);
  };

  const handleAddOrderOpen = () => openAddOrderModal();

  /** /orders?newOrderCustomer=ID — открыть создание заказа для клиента из карточки клиента. */
  const newOrderCustomerParam = new URLSearchParams(location.search).get('newOrderCustomer');
  useEffect(() => {
    if (!newOrderCustomerParam || !allowPrivateOrders) return undefined;
    let cancelled = false;
    const sp = new URLSearchParams(location.search);
    sp.delete('newOrderCustomer');
    const rest = sp.toString();
    navigate({ pathname: location.pathname, search: rest ? `?${rest}` : '' }, { replace: true });
    customersApi
      .getById(newOrderCustomerParam)
      .then((c) => {
        if (!cancelled) openAddOrderModal(c);
      })
      .catch(() => {
        if (!cancelled) openAddOrderModal();
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newOrderCustomerParam, allowPrivateOrders]);

  const handleEditManualOrderOpen = (row) => {
    const ordersInGroup = ordersArrayForPurchaseRow(row);
    if (!ordersInGroup.length) return;
    const first = ordersInGroup[0];
    if (!manualOrderCanEdit(first)) return;
    const groupId =
      orderGroupKey(first) ||
      manualOrderGroupKeyFromOrderId(first.orderId ?? first.order_id) ||
      String(first.orderId ?? first.order_id ?? '').trim();
    if (!groupId) return;
    setAddOrderError(null);
    setEditManualOrderGroupId(groupId);
    const firstName = String(first.customerName ?? first.customer_name ?? '').trim();
    const firstPhone = String(first.customerPhone ?? first.customer_phone ?? '').trim();
    const firstCustomerId = first.customerId ?? first.customer_id ?? null;
    setAddOrderCustomerName(firstName);
    setAddOrderCustomerPhone(firstPhone);
    setAddOrderCustomer(
      firstCustomerId != null && firstCustomerId !== ''
        ? { id: String(firstCustomerId), name: firstName, phone: firstPhone }
        : null
    );
    const wh = first.warehouseId ?? first.warehouse_id;
    setAddOrderWarehouseId(wh != null && wh !== '' ? String(wh) : '');
    setAddOrderItems(
      ordersInGroup.map((o) => {
        const productId = o.productId ?? o.product_id;
        const name = o.productName ?? o.product_name ?? '';
        const sku = o.offerId ?? o.offer_id ?? o.marketplaceSku ?? o.marketplace_sku ?? '';
        const label =
          name && sku ? `${name} (${sku})` : name || (productId ? `Товар #${productId}` : '');
        return {
          id: o.id,
          productId: productId != null ? Number(productId) : '',
          productLabel: label,
          searchText: '',
          quantity: Math.max(1, parseInt(o.quantity, 10) || 1),
          price: o.price != null && o.price !== '' ? Number(o.price) : '',
        };
      })
    );
    setAddOrderOpen(true);
  };

  const manualOrderProductById = useCallback(
    (productId) => {
      if (productId == null || productId === '') return null;
      return productsList.find((p) => String(p.id) === String(productId)) ?? null;
    },
    [productsList]
  );

  const renderManualOrderProductOption = useCallback(
    (product) => {
      const avail = manualOrderAvailabilityLabel(product, productsList, {
        warehouseId: addOrderWarehouseId,
      });
      return (
        <>
          <div className="product-search-input__row">
            <div className="product-search-input__sku">{product.sku || '—'}</div>
            {avail != null ? (
              <div className="product-search-input__meta">Доступно: {avail}</div>
            ) : null}
          </div>
          <div className="product-search-input__name">
            {product.name || formatProductOptionLabel(product)}
          </div>
        </>
      );
    },
    [productsList, addOrderWarehouseId]
  );

  const handleManualOrderModalClose = () => {
    setAddOrderOpen(false);
    setEditManualOrderGroupId(null);
  };

  const addOrderAddRow = () => {
    setAddOrderItems((prev) => [
      ...prev,
      { productId: '', productLabel: '', searchText: '', quantity: 1, price: '' },
    ]);
  };

  const addOrderRemoveRow = (index) => {
    setAddOrderItems((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((_, i) => i !== index);
    });
  };

  const addOrderUpdateRow = (index, field, value) => {
    setAddOrderItems((prev) =>
      prev.map((row, i) => (i === index ? { ...row, [field]: value } : row))
    );
  };

  const addOrderSelectProduct = (index, product) => {
    if (!product?.id) return;
    const productId = Number(product.id);
    if (!Number.isFinite(productId) || productId < 1) return;
    setProductsList((prev) => {
      if (prev.some((x) => Number(x.id) === productId)) return prev;
      return [...prev, product];
    });
    setAddOrderItems((prev) =>
      prev.map((row, i) => {
        if (i !== index) return row;
        const next = {
          ...row,
          productId,
          productLabel: formatProductOptionLabel(product),
          searchText: '',
        };
        const def = defaultPriceFromProduct(product);
        if (def !== '') next.price = def;
        return next;
      })
    );
  };

  const addOrderClearProduct = (index) => {
    setAddOrderItems((prev) =>
      prev.map((row, i) =>
        i === index
          ? { ...row, productId: '', productLabel: '', searchText: '' }
          : row
      )
    );
  };

  const handleAddOrderSubmit = async (e) => {
    e.preventDefault();
    const customerName = String(addOrderCustomerName || '').trim();
    const customerPhone = String(addOrderCustomerPhone || '').trim();
    if (!customerName) {
      setAddOrderError('Укажите ФИО покупателя');
      return;
    }
    if (!customerPhone) {
      setAddOrderError('Укажите телефон покупателя');
      return;
    }
    const warehouseId = String(addOrderWarehouseId || '').trim();
    if (!warehouseId) {
      setAddOrderError('Выберите склад списания');
      return;
    }
    const items = [];
    for (const row of addOrderItems) {
      if (row.productId === '' || row.productId == null) continue;
      const productId = Number(row.productId);
      if (!Number.isFinite(productId) || productId < 1) continue;
      const quantity = Math.max(1, parseInt(row.quantity, 10) || 1);
      const unitPrice = row.price === '' || row.price == null ? NaN : Number(row.price);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        setAddOrderError('Укажите цену за единицу для каждой выбранной позиции (неотрицательное число)');
        return;
      }
      items.push({
        productId,
        quantity,
        price: unitPrice,
        ...(row.id != null && row.id !== '' ? { id: Number(row.id) } : {}),
      });
    }
    if (items.length === 0) {
      setAddOrderError('Добавьте хотя бы один товар с количеством и ценой');
      return;
    }
    setAddOrderLoading(true);
    setAddOrderError(null);
    const customerId = addOrderCustomer?.id ?? null;
    try {
      if (editManualOrderGroupId) {
        await ordersApi.updateManual(editManualOrderGroupId, {
          items,
          customerName,
          customerPhone,
          customerId,
          warehouseId,
        });
      } else {
        await ordersApi.createManual({ items, customerName, customerPhone, customerId, warehouseId });
      }
      await refreshOrdersAndStatusCounts();
      handleManualOrderModalClose();
    } catch (err) {
      setAddOrderError(
        err.response?.data?.message ||
          err.message ||
          (editManualOrderGroupId ? 'Не удалось сохранить изменения' : 'Не удалось добавить заказ')
      );
    } finally {
      setAddOrderLoading(false);
    }
  };
  
  const uniqueStatuses = useMemo(() => {
    const base = [
      'new',
      ...(procurementStatusEnabled ? ['in_procurement'] : []),
      'in_assembly',
      'assembled',
      ...(schemePickupEnabled ? ['ready_for_pickup'] : []),
      ...(schemeCourierEnabled ? ['out_for_delivery'] : []),
      'shipped',
      'in_transit',
      'delivered',
      'cancelled',
      ...orders.map((o) => o.status).filter((s) => s && s !== 'processing'),
    ];
    const hide = new Set();
    if (!procurementStatusEnabled) hide.add('in_procurement');
    if (!schemePickupEnabled) hide.add('ready_for_pickup');
    if (!schemeCourierEnabled) hide.add('out_for_delivery');
    return Array.from(new Set(base.filter((s) => !hide.has(s))));
  }, [orders, procurementStatusEnabled, schemePickupEnabled, schemeCourierEnabled]);

  /** Для WB техстатусы до резолва API — в UI считаем тем же «Новый», что и `new` (без дублей в фильтре). */
  const normalizeWbNewLikeStatus = (status) => {
    const s = String(status ?? '').trim();
    const sNorm = s.toLowerCase();
    if (sNorm === 'wb_status_unknown' || s === '__wb_status_pending__') return 'new';
    return s;
  };

  const statusFilterOptions = useMemo(() => {
    const raw = uniqueStatuses;
    const out = [];
    const seenUi = new Set();
    for (const st of raw) {
      const uiKey = getOrderStatusLabel(st);
      if (seenUi.has(uiKey)) continue;
      seenUi.add(uiKey);
      out.push(st);
    }
    return out;
  }, [uniqueStatuses]);

  const filteredOrders = useMemo(() => {
    const matched = orders.filter((o) => {
      const orderMarketplace = normalizeMarketplaceForUI(o.marketplace);
      const byMarketplace =
        marketplaceFilter === 'all' || orderMarketplace === marketplaceFilter;
      const q = String(orderSearchQuery || '').trim().toLowerCase();
      const includesQuery = (value) => String(value ?? '').toLowerCase().includes(q);
      const bySearch =
        !q ||
        includesQuery(o.orderId) ||
        includesQuery(o.orderGroupId || o.order_group_id) ||
        includesQuery(o.productName || o.product_name) ||
        includesQuery(o.productSku || o.product_sku) ||
        includesQuery(o.offerId || o.offer_id) ||
        includesQuery(o.marketplaceSku || o.marketplace_sku) ||
        includesQuery(o.sku);
      const mpLower = String(o.marketplace || '').toLowerCase();
      const isWb = mpLower === 'wb' || mpLower === 'wildberries';
      const stNorm = isWb ? normalizeWbNewLikeStatus(o.status) : String(o.status ?? '');
      // Всегда режем по статусу вкладки: иначе при !listFiltersSettled в «Новый»
      // остаются собранные/отгруженные из предыдущего ответа и бейджи расходятся с БД.
      const byStatus =
        statusFilter === 'all' ||
        stNorm === statusFilter ||
        (statusFilter === 'in_assembly' && o.status === 'wb_assembly') ||
        (!isWb && o.status === statusFilter);
      return byMarketplace && byStatus && bySearch;
    });
    if (!listFiltersSettled || statusFilter === 'all' || matched.length === 0) {
      return matched;
    }
    // YM/Ozon multi-item: если в фильтр попала одна позиция группы — показываем все товары заказа.
    const keepGroupKeys = new Set();
    for (const o of matched) {
      const gid = orderGroupKey(o);
      if (gid) keepGroupKeys.add(`${normalizeMarketplaceForUI(o.marketplace)}|${gid}`);
    }
    if (keepGroupKeys.size === 0) return matched;
    const byId = new Map(matched.map((o) => [orderKey(o), o]));
    for (const o of orders) {
      const orderMarketplace = normalizeMarketplaceForUI(o.marketplace);
      const byMarketplace =
        marketplaceFilter === 'all' || orderMarketplace === marketplaceFilter;
      if (!byMarketplace) continue;
      const gid = orderGroupKey(o);
      if (!gid) continue;
      if (!keepGroupKeys.has(`${orderMarketplace}|${gid}`)) continue;
      // Не подмешиваем в вкладку «Новый» позиции группы с другим статусом (напр. assembled).
      const mpLower = String(o.marketplace || '').toLowerCase();
      const isWb = mpLower === 'wb' || mpLower === 'wildberries';
      const stNorm = isWb ? normalizeWbNewLikeStatus(o.status) : String(o.status ?? '');
      const statusOk =
        statusFilter === 'all' ||
        stNorm === statusFilter ||
        (statusFilter === 'in_assembly' && o.status === 'wb_assembly');
      if (!statusOk) continue;
      const k = orderKey(o);
      if (!byId.has(k)) byId.set(k, o);
    }
    return [...byId.values()];
  }, [orders, marketplaceFilter, statusFilter, orderSearchQuery, listFiltersSettled]);

  const filteredKeys = useMemo(() => new Set(filteredOrders.map(orderKey)), [filteredOrders]);

  /** Пул заказов для выбранных чекбоксов: сначала свежие объекты с текущей страницы, иначе снапшот с другой страницы. */
  const orderPoolForSelection = useMemo(() => {
    const fromPage = new Map();
    for (const o of filteredOrders) {
      const k = orderKey(o);
      if (selectedKeys.has(k)) fromPage.set(k, o);
    }
    const out = [];
    const seen = new Set();
    for (const k of selectedKeys) {
      const o = fromPage.get(k) ?? selectedOrderByKey[k];
      if (o && !seen.has(k)) {
        seen.add(k);
        out.push(o);
      }
    }
    return out;
  }, [selectedKeys, selectedOrderByKey, filteredOrders]);

  const mpFilterRowTotal = useMemo(
    () => Object.values(countsByMarketplace).reduce((a, b) => a + (Number(b) || 0), 0),
    [countsByMarketplace]
  );

  const countsByStatus = statusCounts;

  /** Склейка строк списка по group_id; общая логика для текущей страницы и для пула «все выделенные». */
  const buildGroupedDisplayRowsFromOrderList = useCallback((list) => {
    const byGroup = new Map();
    for (const o of list) {
      const ogk = orderGroupKey(o);
      const gid = ogk || singleOrderListGroupKey(o);
      if (!byGroup.has(gid)) byGroup.set(gid, []);
      byGroup.get(gid).push(o);
    }
    return Array.from(byGroup.entries()).map(([gid, groupOrders]) => {
      const first = groupOrders[0];
      const isGroup = groupOrders.length > 1;
      return {
        key: isGroup ? gid : orderKey(first),
        orderGroupId: isGroup ? gid : null,
        orders: groupOrders,
        first,
        isGroup
      };
    });
  }, []);

  // Группируем заказы с одним order_group_id в одну строку (один заказ — несколько товаров).
  // Маркетплейс нормализуем — иначе две строки одного заказа (wb vs wildberries) не слипаются.
  const groupedDisplayRows = useMemo(
    () => buildGroupedDisplayRowsFromOrderList(filteredOrders),
    [buildGroupedDisplayRowsFromOrderList, filteredOrders]
  );

  const applyArticleSortToGroupedRows = useCallback(
    (rows) => {
      if (sortByArticle == null) return rows;
      const dir = sortByArticle === 'asc' ? 1 : -1;
      const tieBreak = (a, b) => {
        const ta = new Date(a.first.createdAt || 0).getTime();
        const tb = new Date(b.first.createdAt || 0).getTime();
        return tb - ta;
      };
      return [...rows].sort((a, b) => {
        const ka = displayRowPrimaryArticleKey(a);
        const kb = displayRowPrimaryArticleKey(b);
        const aMiss = ka == null;
        const bMiss = kb == null;
        if (aMiss && bMiss) return tieBreak(a, b);
        if (aMiss) return 1;
        if (bMiss) return -1;
        const c = ka.localeCompare(kb, 'ru', ARTICLE_SORT_LOCALE_OPTS);
        if (c !== 0) return c * dir;
        return tieBreak(a, b);
      });
    },
    [sortByArticle]
  );

  const sortedGroupedDisplayRows = useMemo(
    () => applyArticleSortToGroupedRows(groupedDisplayRows),
    [groupedDisplayRows, applyArticleSortToGroupedRows]
  );

  const totalOrders = meta?.total ?? orders.length;
  const totalPages = meta?.total != null ? Math.max(1, Math.ceil(meta.total / Math.max(1, pageSize))) : 1;
  const pageOffset = meta?.offset ?? Math.max(0, currentPage - 1) * pageSize;
  const goToPage = (page) => {
    const next = Math.min(Math.max(1, page), totalPages);
    if (next !== currentPage) setCurrentPage(next);
  };

  const handleOrdersPageSizeChange = (e) => {
    const next = parseInt(e.target.value, 10);
    if (!ORDERS_LIST_PAGE_SIZES.includes(next)) return;
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('ordersListPageSize', String(next));
    } catch {
      /* ignore */
    }
    setPageSize(next);
    setCurrentPage(1);
  };

  const renderOrdersListPager = (placement) => {
    const idSuffix = placement === 'top' ? 'top' : 'bottom';
    return (
      <div
        className={`orders-list-pager orders-list-pager--${placement} d-flex justify-content-between align-items-center flex-nowrap gap-3`}
      >
        <div className="orders-list-pager__side d-flex align-items-center flex-nowrap gap-3 text-muted small">
          <span className="text-nowrap">
            Показано: {sortedGroupedDisplayRows.length} из {totalOrders}
          </span>
          {placement === 'top' ? (
            <div className="erp-filter-search-wrap orders-list-search">
              <input
                type="text"
                value={orderSearchQuery}
                onChange={(e) => setOrderSearchQuery(e.target.value)}
                placeholder="Номер, название или артикул"
                className="form-control form-control-sm"
                aria-label="Поиск по номеру, названию или артикулу"
              />
              {orderSearchQuery.trim() ? (
                <Button
                  variant="secondary"
                  size="small"
                  onClick={() => setOrderSearchQuery('')}
                  title="Очистить поиск"
                >
                  ✕
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="orders-list-pager__side d-flex align-items-center justify-content-end flex-nowrap gap-3 text-muted small">
          <span className="text-nowrap">
            Страница <strong>{currentPage}</strong> из <strong>{totalPages}</strong>
          </span>
          <label className="d-inline-flex align-items-center gap-2 mb-0 text-nowrap" htmlFor={`orders-list-page-size-${idSuffix}`}>
            <span>На странице</span>
            <select
              id={`orders-list-page-size-${idSuffix}`}
              className="form-select form-select-sm"
              style={{ width: 'auto', minWidth: '4.5rem' }}
              value={pageSize}
              onChange={handleOrdersPageSizeChange}
              disabled={loading}
            >
              {ORDERS_LIST_PAGE_SIZES.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <div className="d-flex align-items-center flex-nowrap gap-2">
          <Button
            variant="secondary"
            size="small"
            onClick={() => goToPage(currentPage - 1)}
            disabled={currentPage <= 1 || loading}
          >
            Назад
          </Button>
          <Button
            variant="secondary"
            size="small"
            onClick={() => goToPage(currentPage + 1)}
            disabled={currentPage >= totalPages || loading}
          >
            Вперёд
          </Button>
          </div>
        </div>
      </div>
    );
  };

  /** Кнопка «В закупку»: та же модалка, сигнатура как у прочих действий строки */
  const handleSetToProcurement = (marketplace, orderId, rowKey) => {
    const row =
      sortedGroupedDisplayRows.find((r) => r.key === rowKey) ||
      sortedGroupedDisplayRows.find(
        (r) =>
          r.first &&
          r.first.marketplace === marketplace &&
          String(r.first.orderId ?? '') === String(orderId ?? '')
      );
    if (row) void openProcurementModal(row);
  };

  const allFilteredSelected = filteredOrders.length > 0 && filteredOrders.every(o => selectedKeys.has(orderKey(o)));
  // Выделение должно сохраняться между страницами, поэтому считаем все выбранные ключи, а не только текущую страницу.
  const selectedCount = selectedKeys.size;
  /** Одна группа (несколько товаров) = один заказ в счётчике «На сборку». */
  const selectedOrderCount = useMemo(() => {
    const keys = new Set();
    for (const o of orderPoolForSelection) {
      const gid = orderGroupKey(o);
      keys.add(gid ? `${normalizeMarketplaceForUI(o.marketplace)}|${gid}` : orderKey(o));
    }
    return keys.size || selectedCount;
  }, [orderPoolForSelection, selectedCount]);

  const toggleSelectGroup = (row) => {
    const keys = row.orders.map(orderKey);
    const allSelected = keys.every((k) => selectedKeys.has(k));
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (allSelected) keys.forEach((k) => next.delete(k));
      else keys.forEach((k) => next.add(k));
      return next;
    });
    setSelectedOrderByKey((prev) => {
      const n = { ...prev };
      if (allSelected) {
        keys.forEach((k) => {
          delete n[k];
        });
      } else {
        for (const o of row.orders) {
          n[orderKey(o)] = o;
        }
      }
      return n;
    });
  };

  const toggleSelectAll = () => {
    if (allFilteredSelected) {
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        filteredKeys.forEach((k) => next.delete(k));
        return next;
      });
      setSelectedOrderByKey((prev) => {
        const n = { ...prev };
        filteredKeys.forEach((k) => {
          delete n[k];
        });
        return n;
      });
    } else {
      setSelectedKeys((prev) => new Set([...prev, ...filteredKeys]));
      setSelectedOrderByKey((prev) => {
        const n = { ...prev };
        for (const o of filteredOrders) {
          n[orderKey(o)] = o;
        }
        return n;
      });
    }
  };

  const handleSendToAssembly = async () => {
    // При выборе одного заказа из группы (orderGroupId) отправляем на сборку всю группу (все выделенные страницы)
    const toSend = expandSelectedOrdersForBulkActions(orderPoolForSelection, selectedKeys);
    if (toSend.length === 0) return;
    if (!contextOrganizationId) {
      setAssemblyMessage('Выберите организацию (вверху/в настройках аккаунта), затем повторите «На сборку».');
      return;
    }
    setAssemblyLoading(true);
    setAssemblyMessage(null);
    try {
      const result = await ordersApi.sendToAssembly(toSend.map(o => ({ marketplace: o.marketplace, orderId: o.orderId })));
      const logicalCount = representativesForGroupScopedApi(toSend).length || toSend.length;
      let msg = `На сборку отправлено заказов: ${logicalCount}.`;
      if (result?.shipments?.length) {
        msg += ` Отгрузки: ${result.shipments.map(s => `${s.marketplace}: ${s.shipmentName}`).join('; ')}.`;
      }
      msg = appendAssemblyWarnings(msg, result?.warnings);
      msg = appendShipmentsPendingHint(msg, result);
      setAssemblyMessage(appendLocalWbOnlyAssemblyHint(msg, result?.shipments));
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        toSend.forEach((o) => next.delete(orderKey(o)));
        return next;
      });
      setSelectedOrderByKey((prev) => {
        const n = { ...prev };
        toSend.forEach((o) => {
          delete n[orderKey(o)];
        });
        return n;
      });
      await refreshOrdersAndStatusCounts();
    } catch (e) {
      setAssemblyMessage(e.response?.data?.message || e.message || 'Ошибка отправки на сборку');
    } finally {
      setAssemblyLoading(false);
    }
  };

  /** Массовая смена статуса только в нашей БД (ERM), не запросы к маркетплейсам */
  const handleBulkLocalErmStatus = async (targetStatus) => {
    const toSend = expandSelectedOrdersForBulkActions(orderPoolForSelection, selectedKeys);
    if (toSend.length === 0 || !targetStatus) return;
    setBulkLocalErmStatusLoading(true);
    setAssemblyMessage(null);
    setRefreshError(null);
    try {
      if (targetStatus === 'new') {
        const reps = representativesForGroupScopedApi(toSend);
        const items = reps.map((o) => ({ marketplace: o.marketplace, orderId: o.orderId }));
        try {
          const result = await ordersApi.bulkReturnToNew(items);
          const ok = result?.updated ?? items.length;
          const skipped = result?.skipped ?? 0;
          setAssemblyMessage(
            skipped > 0
              ? `В «Новый» переведено: ${ok}. Пропущено: ${skipped}. Резерв дозаполняется в фоне.`
              : `В «Новый» переведено: ${ok}. Резерв дозаполняется в фоне.`
          );
        } catch (e) {
          setAssemblyMessage(e.response?.data?.message || e.message || 'Ошибка возврата в «Новый»');
        }
      } else if (targetStatus === 'in_procurement') {
        if (!procurementStatusEnabled) {
          setAssemblyMessage('Статус «В закупке» отключён в настройках аккаунта.');
          return;
        }
        const reps = representativesForGroupScopedApi(toSend);
        const items = reps
          .filter((o) => isOrderStatusEligibleForProcurement(o.marketplace, o.status))
          .map((o) => ({ marketplace: o.marketplace, orderId: o.orderId }));
        const skipped = reps.length - items.length;
        try {
          const result = await ordersApi.bulkSetToProcurement(items);
          const ok = result?.updated ?? items.length;
          setAssemblyMessage(
            [
              `В «В закупке» переведено: ${ok}.`,
              skipped ? ` Пропущено (нет права из текущего статуса): ${skipped}.` : '',
            ].join('')
          );
          if (ok > 0) {
            markOrdersProcurementLocally(toSend);
          }
        } catch (e) {
          setAssemblyMessage(
            `Не удалось перевести в «В закупке»: ${e.response?.data?.message || e.message}`
          );
        }
      } else if (targetStatus === 'in_assembly') {
        if (!contextOrganizationId) {
          setAssemblyMessage('Выберите организацию (вверху/в настройках аккаунта), затем повторите перевод «На сборке».');
          return;
        }
        const result = await ordersApi.sendToAssembly(
          toSend.map((o) => ({ marketplace: o.marketplace, orderId: o.orderId }))
        );
        const updated = result?.updated ?? toSend.length;
        let msg = `В системе статус «На сборке» обновлён для строк: ${updated} из ${toSend.length}.`;
        msg = appendAssemblyWarnings(msg, result?.warnings);
        msg = appendShipmentsPendingHint(msg, result);
        setAssemblyMessage(appendLocalWbOnlyAssemblyHint(msg, result?.shipments));
      }
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        toSend.forEach((o) => next.delete(orderKey(o)));
        return next;
      });
      setSelectedOrderByKey((prev) => {
        const n = { ...prev };
        toSend.forEach((o) => {
          delete n[orderKey(o)];
        });
        return n;
      });
      await refreshOrdersAndStatusCounts();
    } catch (e) {
      const msg = e.response?.data?.message || e.message || 'Не удалось изменить статус';
      setAssemblyMessage(msg);
      setRefreshError(msg);
    } finally {
      setBulkLocalErmStatusLoading(false);
      setBulkErmStatusKey((k) => k + 1);
    }
  };

  /**
   * Строки для массовой закупки: те же правила, что у «На сборку» / смены статуса —
   * expand по группе внутри выбранного пула, затем только заказы, доступные к закупке.
   */
  const bulkProcurementSelectedRows = useMemo(() => {
    const expanded = expandSelectedOrdersForBulkActions(orderPoolForSelection, selectedKeys);
    const eligible = expanded.filter((o) =>
      isOrderStatusEligibleForProcurement(o.marketplace, o.status)
    );
    if (eligible.length === 0) return [];
    return applyArticleSortToGroupedRows(buildGroupedDisplayRowsFromOrderList(eligible));
  }, [
    orderPoolForSelection,
    selectedKeys,
    buildGroupedDisplayRowsFromOrderList,
    applyArticleSortToGroupedRows,
  ]);

  const openBulkProcurementModal = async () => {
    const rows = bulkProcurementSelectedRows;
    if (rows.length === 0) {
      setAssemblyMessage(
        selectedCount > 0
          ? 'Среди отмеченных заказов нет строк, доступных к закупке («Новый», «На сборке» или у WB — пока статус не получен). Снимите выбор с «Собран», «В закупке» и отгруженных.'
          : 'Отметьте чекбоксами строки заказов, доступных к закупке («Новый», «На сборке» или у WB — пока статус не получен), затем снова нажмите «В закупку».'
      );
      return;
    }
    setProcurementModalErr(null);
    setProcurementModalBulkSourceRows(rows);
    setProcurementExistingId('');
    setProcurementSupplierId('');
    setProcurementOrganizationId('');
    setProcurementWarehouseId('');
    const synthetic = {
      key: '__bulk__',
      orders: rows.flatMap((r) => ordersArrayForPurchaseRow(r)),
      first: rows[0].first,
      isGroup: rows.length > 1 || rows.some((r) => r.isGroup),
    };
    setProcurementModalRow(synthetic);
    setProcurementExistingId('');
    setProcurementSupplierId('');
    setProcurementModalLoading(true);
    try {
      const [drafts, supRes] = await Promise.all([
        purchasesApi.list({ activeOnly: true, limit: 50 }),
        suppliersApi.getAll(),
      ]);
      const listDrafts = Array.isArray(drafts) ? drafts : [];
      setProcurementDraftPurchases(listDrafts);
      setProcurementChoice('new');
      const rawSup =
        supRes && supRes.ok && Array.isArray(supRes.data)
          ? supRes.data
          : Array.isArray(supRes)
            ? supRes
            : [];
      setProcurementSuppliers(rawSup);
      if (listDrafts.length > 0) {
        setProcurementExistingId(String(listDrafts[0].id));
      }
    } catch (e) {
      setProcurementChoice('new');
      setProcurementModalErr(e.response?.data?.message || e.message || 'Не удалось загрузить закупки и поставщиков');
    } finally {
      setProcurementModalLoading(false);
    }
  };

  const isInitialLoading = !ordersHydratedRef.current && loading && orders.length === 0;
  if (isInitialLoading) {
    return <div className="loading">Загрузка заказов...</div>;
  }

  if (error) {
    return <div className="error">Ошибка: {error}</div>;
  }

  return (
    <div className="card orders-page" data-tour="page-orders">
      {ordersAutoSyncPaused && (
        <div
          role="status"
          style={{
            marginBottom: '14px',
            padding: '12px 14px',
            borderRadius: '8px',
            background: 'var(--warning-bg, #fff8e6)',
            border: '1px solid var(--warning-border, #e6c200)',
            color: 'var(--text, inherit)',
          }}
        >
          <strong>Автообновление заказов с маркетплейсов приостановлено.</strong> Статусы не меняются по расписанию сервера,
          список здесь тоже не опрашивается по таймеру. Кнопки «Обновить статусы» и «Импортировать заказы» ниже — ручная
          синхронизация. Включить снова:{' '}
          <Link to="/organizations">Настройки → Организации</Link>.
        </div>
      )}
      <div className="orders-page-header">
        <div className="orders-page-header__main">
          <PageHeading iconClass="pe-7s-note2">Заказы</PageHeading>
        </div>
        <div className="orders-page-header__actions">
          <Button
            variant="primary"
            size="small"
            onClick={handleSync}
            disabled={syncLoading}
          >
            {syncLoading && syncKind === 'refresh' ? 'Обновление...' : 'Обновить статусы'}
          </Button>
          <Button
            variant="secondary"
            size="small"
            onClick={openImportPeriod}
            disabled={syncLoading}
            title="Загрузка заказов с Ozon, Wildberries и Яндекс.Маркет за выбранный период"
          >
            {syncLoading && syncKind === 'import' ? 'Импорт...' : 'Импортировать заказы'}
          </Button>
          <Button
            variant="secondary"
            size="small"
            onClick={() => navigate('/assembly')}
            title="Перейти к экрану сборки заказов"
          >
            {assembledCount > 0 ? `Сборка (${assembledCount})` : 'Сборка'}
          </Button>
          <Button
            variant="secondary"
            size="small"
            onClick={() => navigate('/shipments')}
            title="Перейти к отгрузкам"
          >
            Отгрузки
          </Button>
          <Button
            variant="secondary"
            size="small"
            onClick={() => navigate('/transport')}
            title="Перевозки и электронные транспортные накладные"
          >
            Перевозки
          </Button>
          {selectedCount > 0 && (
            <Button
              variant="secondary"
              size="small"
              onClick={() => void openBulkProcurementModal()}
              disabled={
                bulkProcurementSelectedRows.length === 0 ||
                !!procurementLoadingKey ||
                syncLoading ||
                bulkLocalErmStatusLoading
              }
              title={
                bulkProcurementSelectedRows.length === 0
                  ? selectedCount > 0
                    ? 'Среди отмеченных нет заказов в статусе «Новый» / «На сборке» (доступных к закупке)'
                    : 'Отметьте строки заказов в статусе «Новый» или «На сборке»'
                  : procurementStatusEnabled
                    ? 'Выберите существующую закупку или создайте новую — позиции попадут туда, заказы перейдут в «В закупке»'
                    : 'Создать или дополнить закупку; заказы останутся в «Новый», резерв обновится'
              }
            >
              {procurementLoadingKey === '__bulk__'
                ? '…'
                : procurementStatusEnabled
                  ? `🛒 В закупку (${bulkProcurementSelectedRows.length || 0})`
                  : `🛒 Закупка (${bulkProcurementSelectedRows.length || 0})`}
            </Button>
          )}
          {selectedCount > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <label htmlFor={`orders-bulk-erm-status-${bulkErmStatusKey}`} style={{ fontSize: 13, whiteSpace: 'nowrap' }}>
                Статус в системе
              </label>
              <select
                key={bulkErmStatusKey}
                id={`orders-bulk-erm-status-${bulkErmStatusKey}`}
                className="form-control"
                defaultValue=""
                disabled={
                  bulkLocalErmStatusLoading ||
                  assemblyLoading ||
                  !!procurementLoadingKey ||
                  syncLoading
                }
                style={{ minWidth: 220, padding: '6px 10px', fontSize: 13 }}
                title={
                  '«Новый» и «В закупке» — только наша база. «На сборке» — как кнопка «Отправить на сборку» ' +
                  '(для Ozon/WB/Я.Маркет дополнительно создаётся/пополняется отгрузка на стороне МП; для ручных — локальная отгрузка по складу).'
                }
                onChange={(e) => {
                  const v = e.target.value;
                  if (!v) return;
                  void handleBulkLocalErmStatus(v);
                }}
              >
                <option value="">— выберите —</option>
                <option value="new">Новый</option>
                {procurementStatusEnabled ? <option value="in_procurement">В закупке</option> : null}
                <option value="in_assembly">На сборке</option>
              </select>
            </div>
          )}
          {selectedCount > 0 && (
            <Button
              variant="primary"
              size="small"
              onClick={handleSendToAssembly}
              disabled={assemblyLoading || bulkLocalErmStatusLoading}
            >
              {assemblyLoading ? 'Отправка...' : `➡️ Отправить на сборку (${selectedOrderCount})`}
            </Button>
          )}
          {allowPrivateOrders && (
            <Button variant="secondary" size="small" onClick={handleAddOrderOpen}>
              Добавить заказ
            </Button>
          )}
        </div>
      </div>

      {syncError && (
        <div className="error" style={{ marginBottom: 16 }} role="alert">
          {syncError}
        </div>
      )}
      {syncInfo && (
        <div className="info" style={{ marginBottom: 16 }} role="status">
          {syncInfo.rateLimited
            ? `Слишком частые запросы. Подождите ${syncInfo.retryAfterSeconds} секунд.`
            : syncInfo.message || 'Синхронизация завершена. Список обновлён.'}
        </div>
      )}

      <Modal
        isOpen={importPeriodOpen}
        onClose={() => setImportPeriodOpen(false)}
        title="Импорт заказов"
        size="small"
      >
        <p className="form-hint" style={{ marginBottom: 12 }}>
          Загрузить заказы с Ozon, Wildberries и Яндекс.Маркета за выбранный период.
        </p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
          <span>Период</span>
          <select
            className="warehouse-ops-select"
            value={manualImportDays}
            onChange={(e) => setManualImportDays(Number(e.target.value))}
            style={{ minWidth: 88 }}
          >
            {MANUAL_IMPORT_DAYS_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {d} дн.
              </option>
            ))}
          </select>
        </label>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
          <Button variant="secondary" size="small" type="button" onClick={() => setImportPeriodOpen(false)}>
            Отмена
          </Button>
          <Button variant="primary" size="small" type="button" onClick={confirmImportOrders}>
            Импортировать
          </Button>
        </div>
      </Modal>

      <Modal
        isOpen={addOrderOpen && allowPrivateOrders}
        onClose={handleManualOrderModalClose}
        title={editManualOrderGroupId ? 'Редактировать заказ' : 'Добавить заказ'}
        size="large"
      >
        <form onSubmit={handleAddOrderSubmit} className="orders-add-form">
          {addOrderError && (
            <div className="error" style={{ marginBottom: '12px' }}>{addOrderError}</div>
          )}
          <p className="form-hint" style={{ marginBottom: '12px' }}>
            Укажите покупателя и позиции. Поиск товара — по артикулу, штрихкоду или названию.
          </p>
          <div className="form-group" style={{ marginBottom: '12px' }}>
            <label className="label" htmlFor="manual-order-customer-search">Клиент из базы</label>
            {addOrderCustomer ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13 }}>
                <span>
                  <strong>{addOrderCustomer.name || addOrderCustomerName}</strong>
                  {addOrderCustomer.phone ? ` · ${addOrderCustomer.phone}` : ''}
                </span>
                <Link to={`/customers/${addOrderCustomer.id}`} target="_blank" rel="noopener noreferrer">
                  Карточка
                </Link>
                <button
                  type="button"
                  className="btn btn-link btn-sm p-0"
                  onClick={() => setAddOrderCustomer(null)}
                  disabled={addOrderLoading}
                >
                  Сменить
                </button>
              </div>
            ) : (
              <>
                <CustomerSearchInput
                  id="manual-order-customer-search"
                  onSelect={handleAddOrderSelectCustomer}
                  disabled={addOrderLoading}
                />
                <p className="text-muted small" style={{ marginTop: 6, marginBottom: 0 }}>
                  Если клиента нет в базе, он будет добавлен автоматически по ФИО и телефону.
                </p>
              </>
            )}
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: '12px',
              marginBottom: '16px',
            }}
            className="orders-add-customer-grid"
          >
            <div className="form-group">
              <label className="label">ФИО покупателя</label>
              <input
                type="text"
                className="form-control"
                value={addOrderCustomerName}
                onChange={(e) => setAddOrderCustomerName(e.target.value)}
                autoComplete="name"
                placeholder="Иванов Иван Иванович"
              />
            </div>
            <div className="form-group">
              <label className="label">Телефон</label>
              <input
                type="tel"
                className="form-control"
                value={addOrderCustomerPhone}
                onChange={(e) => {
                  const v = e.target.value;
                  setAddOrderCustomerPhone(v);
                  if (
                    addOrderCustomer?.phone &&
                    v.trim() !== String(addOrderCustomer.phone).trim()
                  ) {
                    setAddOrderCustomer(null);
                  }
                }}
                autoComplete="tel"
                placeholder="+7 …"
              />
            </div>
          </div>
          <div className="form-group" style={{ marginBottom: '16px' }}>
            <label className="label">Склад списания</label>
            <select
              className="form-control"
              value={addOrderWarehouseId}
              onChange={(e) => setAddOrderWarehouseId(e.target.value)}
              disabled={addOrderLoading}
            >
              <option value="">— выберите склад —</option>
              {manualOrderWarehouseOptions.map((w) => (
                <option key={w.id} value={String(w.id)}>
                  {w.address ? `${w.address} (#${w.id})` : `Склад #${w.id}`}
                </option>
              ))}
            </select>
            {manualOrderWarehouseOptions.length === 0 && (
              <p className="text-muted small" style={{ marginTop: 6, marginBottom: 0 }}>
                Нет складов типа «Склад». Создайте склад в разделе «Склады».
              </p>
            )}
            {!addOrderWarehouseId ? (
              <p className="text-muted small" style={{ marginTop: 6, marginBottom: 0 }}>
                Выберите склад — в списке товаров будет показана доступность на этом складе.
              </p>
            ) : null}
          </div>
          {addOrderItems.map((row, index) => (
            <div key={index} className="orders-add-row" style={{ display: 'flex', gap: '12px', alignItems: 'flex-end', marginBottom: '12px', flexWrap: 'wrap' }}>
              <div className="form-group" style={{ flex: '1 1 240px', minWidth: 200 }}>
                <label className="label">Товар</label>
                {row.productId ? (
                  <div style={{ marginBottom: 6 }}>
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        fontSize: 13,
                      }}
                    >
                      <span style={{ fontWeight: 600 }}>{row.productLabel || `Товар #${row.productId}`}</span>
                      <button
                        type="button"
                        className="btn btn-link btn-sm p-0"
                        onClick={() => addOrderClearProduct(index)}
                      >
                        Сменить
                      </button>
                    </div>
                    {addOrderWarehouseId ? (
                      <div className="text-muted small" style={{ marginTop: 4 }}>
                        Доступно на складе:{' '}
                        {manualOrderAvailabilityLabel(manualOrderProductById(row.productId), productsList, {
                          warehouseId: addOrderWarehouseId,
                        }) ?? '—'}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <ProductSearchInput
                    id={`manual-order-product-${index}`}
                    className="form-control"
                    value={row.searchText || ''}
                    onChange={(v) => addOrderUpdateRow(index, 'searchText', v)}
                    onSelect={(p) => addOrderSelectProduct(index, p)}
                    products={productsList}
                    organizationId={contextOrganizationId}
                    warehouseId={addOrderWarehouseId || null}
                    renderOption={renderManualOrderProductOption}
                    placeholder="Артикул, штрихкод или название"
                    disabled={addOrderLoading}
                  />
                )}
              </div>
              <div className="form-group" style={{ width: '88px' }}>
                <label className="label">Кол-во</label>
                <input
                  type="number"
                  min={1}
                  value={row.quantity}
                  onChange={(e) => addOrderUpdateRow(index, 'quantity', e.target.value)}
                  className="form-control"
                />
              </div>
              <div className="form-group" style={{ width: '120px' }}>
                <label className="label">Цена за ед., ₽</label>
                <input
                  type="number"
                  min={0}
                  step="0.01"
                  value={row.price}
                  onChange={(e) => addOrderUpdateRow(index, 'price', e.target.value)}
                  className="form-control"
                  placeholder="0"
                />
              </div>
              <div className="form-group" style={{ flexShrink: 0 }}>
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  onClick={() => addOrderRemoveRow(index)}
                  disabled={addOrderItems.length <= 1}
                  title={addOrderItems.length <= 1 ? 'Должна остаться хотя бы одна строка' : 'Удалить строку'}
                >
                  ✕
                </Button>
              </div>
            </div>
          ))}
          <div style={{ display: 'flex', gap: '12px', marginTop: '16px', justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <Button type="button" variant="secondary" size="small" onClick={addOrderAddRow}>
              + Добавить товар
            </Button>
            <div style={{ display: 'flex', gap: '12px' }}>
              <Button type="button" variant="secondary" onClick={handleManualOrderModalClose}>
                Отмена
              </Button>
              <Button type="submit" variant="primary" disabled={addOrderLoading}>
                {addOrderLoading
                  ? editManualOrderGroupId
                    ? 'Сохранение...'
                    : 'Добавление...'
                  : editManualOrderGroupId
                    ? 'Сохранить'
                    : 'Добавить заказ'}
              </Button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={!!procurementModalRow}
        onClose={closeProcurementModal}
        title={
          procurementModalBulkSourceRows && procurementModalBulkSourceRows.length > 0
            ? `Закупка: выбрано строк — ${procurementModalBulkSourceRows.length}`
            : 'Закупка по заказу'
        }
        size="xl"
      >
        {procurementModalRow && (
          <div className="orders-procurement-modal">
            {procurementModalErr && (
              <div ref={procurementModalErrRef} className="error" style={{ marginBottom: 12 }}>
                {procurementModalErr}
              </div>
            )}
            {procurementModalLoading ? (
              <div className="loading">Загрузка закупок и поставщиков…</div>
            ) : (
              <>
                <p className="muted" style={{ marginBottom: 12 }}>
                  {procurementModalBulkSourceRows && procurementModalBulkSourceRows.length > 0 ? (
                    <>
                      Строк в списке: <strong>{procurementModalBulkSourceRows.length}</strong>
                      {' · '}
                      Уникальных заказов МП:{' '}
                      <strong>{uniqueMarketplaceOrdersFromBulkRows(procurementModalBulkSourceRows)}</strong>
                      {' · '}
                      Товарных позиций (строк заказов в БД):{' '}
                      <strong>
                        {procurementModalBulkSourceRows.reduce(
                          (n, r) => n + ordersArrayForPurchaseRow(r).length,
                          0
                        )}
                      </strong>
                      {' · '}
                      Всего единиц (Σ «кол-во»):{' '}
                      <strong>{totalOrderUnitsFromBulkRows(procurementModalBulkSourceRows)}</strong>
                      {' · '}
                      Уникальных строк закупки (после объединения по артикулу):{' '}
                      <strong>{procurementEditableLines.length}</strong>
                      {procurementExcludedOnHandCount > 0 ? (
                        <>
                          {' '}
                          · на складе (не закупаем): <strong>{procurementExcludedOnHandCount}</strong>
                        </>
                      ) : null}
                      . Совпадение «заказов МП» и «позиций» бывает, если заказ — одна строка в БД с количеством больше 1. После
                      подтверждения строки попадут в закупку; каждая позиция заказа — в статус «В закупке».
                    </>
                  ) : (
                    <>
                      Заказ <strong>{procurementModalRow.first.orderId}</strong>. Позиции попадут в закупку, затем заказ
                      переведётся в статус «В закупке».
                    </>
                  )}
                </p>
                {!procurementLinesReady ? (
                  <p className="muted" style={{ marginBottom: 16 }}>
                    Подготовка списка и проверка остатков на складе…
                  </p>
                ) : (
                  <>
                    {procurementExcludedOnHandCount > 0 ? (
                      <p className="orders-procurement-stock-hint" style={{ marginBottom: 10 }}>
                        Позиции с пометкой «На складе» уже покрыты доступным остатком (без учёта резерва под
                        заказы) — по умолчанию не попадают в закупку. При необходимости верните строку и укажите
                        количество.
                      </p>
                    ) : null}
                    {supplierBindingEnabled ? (
                      <div className="form-group" style={{ marginBottom: 12, maxWidth: 420 }}>
                        <label className="label">Фильтр по поставщику (привязка в карточке)</label>
                        <select
                          className="form-control"
                          value={procurementFilterSupplierId}
                          onChange={(e) => setProcurementFilterSupplierId(e.target.value)}
                        >
                          <option value="">Все позиции</option>
                          {procurementSuppliers.map((s) => (
                            <option key={s.id} value={String(s.id)}>
                              {s.name || `Поставщик №${s.id}`}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : null}
                    <table className="table orders-procurement-lines-table" style={{ marginBottom: 16, fontSize: 14 }}>
                      <thead>
                        <tr>
                          <th>Товар</th>
                          <th>Артикул</th>
                          <th>Склад</th>
                          <th className="orders-procurement-th-need">По заказу</th>
                          <th
                            className={`orders-th-sortable orders-procurement-th-qty${procurementPreviewQtySort ? ' orders-th-sortable--active' : ''}`}
                          >
                            <button
                              type="button"
                              className="orders-th-sortable-btn"
                              aria-label={
                                procurementPreviewQtySort == null
                                  ? 'Сортировать по количеству к закупке по возрастанию'
                                  : procurementPreviewQtySort === 'asc'
                                    ? 'Сортировать по количеству к закупке по убыванию'
                                    : 'Сбросить сортировку по количеству'
                              }
                              onClick={() =>
                                setProcurementPreviewQtySort((prev) =>
                                  prev == null ? 'asc' : prev === 'asc' ? 'desc' : null
                                )
                              }
                            >
                              К закупке
                              {procurementPreviewQtySort === 'asc' ? ' ↑' : ''}
                              {procurementPreviewQtySort === 'desc' ? ' ↓' : ''}
                            </button>
                          </th>
                          <th className="orders-procurement-th-actions" aria-label="Действия" />
                        </tr>
                      </thead>
                      <tbody>
                        {procurementDisplayLines.map((line) => {
                          const dimmed = line.excluded;
                          const rowClass = [
                            dimmed ? 'orders-procurement-line--excluded' : '',
                            line.stockStatus === 'on_hand' && !dimmed ? 'orders-procurement-line--on-hand' : '',
                            line.stockStatus === 'partial' && !dimmed ? 'orders-procurement-line--partial' : '',
                          ]
                            .filter(Boolean)
                            .join(' ');
                          return (
                            <tr key={line.lineKey} className={rowClass || undefined}>
                              <td>{line.name}</td>
                              <td>{line.article}</td>
                              <td className="orders-procurement-stock-cell">
                                {line.stockStatus === 'on_hand' ? (
                                  <span
                                    className="orders-procurement-stock-badge orders-procurement-stock-badge--on-hand"
                                    title={`Доступно: ${line.available ?? 0}, по заказу: ${line.orderNeed}`}
                                  >
                                    На складе
                                  </span>
                                ) : line.stockStatus === 'partial' ? (
                                  <span
                                    className="orders-procurement-stock-badge orders-procurement-stock-badge--partial"
                                    title={`Доступно ${line.available ?? 0}, к закупке ${line.quantity} из ${line.orderNeed}`}
                                  >
                                    Частично
                                  </span>
                                ) : (
                                  <span className="text-muted">—</span>
                                )}
                              </td>
                              <td className="orders-procurement-need-cell">{line.orderNeed}</td>
                              <td className="orders-procurement-qty-cell">
                                {dimmed ? (
                                  <span className="text-muted">—</span>
                                ) : (
                                  <input
                                    type="number"
                                    className="form-control orders-procurement-qty-input"
                                    min={0}
                                    max={9999}
                                    value={line.quantity}
                                    onChange={(e) => setProcurementLineQuantity(line.lineKey, e.target.value)}
                                    aria-label={`Количество к закупке: ${line.article || line.name}`}
                                  />
                                )}
                              </td>
                              <td className="orders-procurement-actions-cell">
                                {dimmed ? (
                                  <button
                                    type="button"
                                    className="orders-procurement-restore-btn"
                                    onClick={() => restoreProcurementLine(line.lineKey)}
                                  >
                                    Вернуть
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="orders-procurement-remove-btn"
                                    title="Убрать из закупки"
                                    aria-label={`Убрать из закупки: ${line.article || line.name}`}
                                    onClick={() => removeProcurementLine(line.lineKey)}
                                  >
                                    ×
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {procurementActiveLineCount === 0 && procurementLinesReady ? (
                      <p className="muted" style={{ marginBottom: 12 }}>
                        Нет активных позиций для закупки. Верните строку из списка или измените количество.
                      </p>
                    ) : null}
                  </>
                )}

                {procurementDraftPurchases.length > 0 && (
                  <div className="form-group" style={{ marginBottom: 14 }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                        <input
                          type="radio"
                          name="procurementChoice"
                          checked={procurementChoice === 'existing'}
                          onChange={() => setProcurementChoice('existing')}
                        />
                        <span>Добавить в существующую закупку</span>
                      </label>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                        <input
                          type="radio"
                          name="procurementChoice"
                          checked={procurementChoice === 'new'}
                          onChange={() => setProcurementChoice('new')}
                        />
                        <span>Новая закупка</span>
                      </label>
                    </div>
                    {procurementChoice === 'existing' && (
                      <select
                        className="form-control"
                        style={{ marginTop: 8, maxWidth: 420 }}
                        value={procurementExistingId}
                        onChange={(e) => setProcurementExistingId(e.target.value)}
                      >
                        {procurementDraftPurchases.map((p) => (
                          <option key={p.id} value={String(p.id)}>
                            №{p.id} · {fmtPurchaseDraftLabel(p)}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}

                {procurementChoice === 'new' && (
                  <>
                    <p className="muted" style={{ marginBottom: 10, fontSize: 14 }}>
                      Для новой закупки укажите поставщика, организацию (получателя) и склад назначения — так же, как в разделе «Закупки».
                    </p>
                    <div className="form-group" style={{ marginBottom: 12 }}>
                      <label className="label">Поставщик *</label>
                      <select
                        className="form-control"
                        style={{ maxWidth: 420 }}
                        value={procurementSupplierId}
                        onChange={(e) => setProcurementSupplierId(e.target.value)}
                      >
                        <option value="">— Выберите поставщика —</option>
                        {procurementSuppliers.map((s) => (
                          <option key={s.id} value={String(s.id)}>
                            {s.name || `Поставщик №${s.id}`}
                          </option>
                        ))}
                      </select>
                      {procurementSuppliers.length === 0 && (
                        <p className="muted" style={{ fontSize: 13, marginTop: 6 }}>
                          Поставщиков нет. Создайте карточку в разделе «Поставщики».
                        </p>
                      )}
                    </div>
                    <div className="form-group" style={{ marginBottom: 12 }}>
                      <label className="label">Получатель (организация) *</label>
                      <select
                        className="form-control"
                        style={{ maxWidth: 420 }}
                        value={procurementOrganizationId}
                        onChange={async (e) => {
                          const v = e.target.value;
                          setProcurementOrganizationId(v);
                          setProcurementWarehouseId('');
                          try {
                            await loadWarehouses(v);
                          } catch {
                            // ошибка в хуке
                          }
                        }}
                      >
                        <option value="">— Выберите организацию —</option>
                        {(organizations || []).map((o) => (
                          <option key={o.id} value={String(o.id)}>
                            {o.name || `Организация №${o.id}`}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="form-group" style={{ marginBottom: 16 }}>
                      <label className="label">Склад назначения *</label>
                      <select
                        className="form-control"
                        style={{ maxWidth: 420 }}
                        value={procurementWarehouseId}
                        disabled={!procurementOrganizationId}
                        onChange={(e) => setProcurementWarehouseId(e.target.value)}
                      >
                        <option value="">
                          {procurementOrganizationId
                            ? '— Выберите склад —'
                            : '— Сначала выберите организацию —'}
                        </option>
                        {procurementWarehouseOptions.map((w) => (
                          <option key={w.id} value={String(w.id)}>
                            {w.name || w.address || w.city || `Склад №${w.id}`}
                          </option>
                        ))}
                      </select>
                      {procurementOrganizationId && procurementWarehouseOptions.length === 0 ? (
                        <p className="muted" style={{ fontSize: 13, marginTop: 6 }}>
                          Нет складов для этой организации. Создайте склад в настройках.
                        </p>
                      ) : null}
                    </div>
                  </>
                )}

                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                  <Button
                    variant="primary"
                    onClick={() => void submitProcurementFromOrder()}
                    disabled={
                      procurementSubmitting ||
                      procurementModalLoading ||
                      !procurementLinesReady ||
                      procurementActiveLineCount === 0
                    }
                  >
                    {procurementSubmitting ? 'Создание…' : 'Создать / добавить и перевести в закупку'}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={closeProcurementModal}
                    disabled={procurementSubmitting}
                  >
                    Отмена
                  </Button>
                  <Link to="/stock-levels/purchases" className="order-detail-row-link" style={{ fontSize: 14 }}>
                    Все закупки →
                  </Link>
                </div>
              </>
            )}
          </div>
        )}
      </Modal>

      <Modal
        isOpen={!!detailModalRow}
        onClose={() => setDetailModalRow(null)}
        title={detailModalRow ? `Заказ ${marketplaceOrderIdForApi(detailModalRow.orders ?? [detailModalRow.first], detailModalRow.first.marketplace)} (${allMarketplaces.find(m => m.code === detailModalRow.first.marketplace)?.name ?? detailModalRow.first.marketplace})` : 'Заказ'}
        size="large"
      >
        {detailModalRow && (
          <div className="order-detail-modal-body">
            <OrderCardActions
              marketplace={detailModalRow.first.marketplace}
              orderId={marketplaceOrderIdForApi(
                detailModalRow.orders ?? [detailModalRow.first],
                detailModalRow.first.marketplace
              )}
              status={detailModalData?.ermStatus ?? detailModalRow.first.status}
              onDeleted={() => {
                setDetailModalRow(null);
                reloadOrders({ silent: true });
              }}
              onCancelled={() => {
                reloadOrders({ silent: true });
                const mp = detailModalRow.first.marketplace;
                const oid = marketplaceOrderIdForApi(
                  detailModalRow.orders ?? [detailModalRow.first],
                  mp
                );
                ordersApi
                  .getOrderDetail(mp, oid, { fast: true })
                  .then((pack) => {
                    setDetailModalData(pack);
                    setDetailModalError(null);
                  })
                  .catch(() => {});
              }}
              onError={(msg) => setDetailModalError(msg)}
              onOpenManualProcurement={() => {
                const mp = detailModalRow.first.marketplace;
                const oid = marketplaceOrderIdForApi(
                  detailModalRow.orders ?? [detailModalRow.first],
                  mp
                );
                openManualProcurement(mp, oid);
              }}
              onSupplierOrdered={(result) => {
                let msg = result?.message || 'Заказ отправлен в закупку';
                if (result?.purchases?.length) {
                  const ids = result.purchases.map((p) => p.purchaseId).filter(Boolean);
                  if (ids.length) msg += ` (закупка №${ids.join(', №')})`;
                }
                if (result?.manualLines?.length) {
                  msg += `. Ручной выбор: ${result.manualLines.length} поз.`;
                  const mp = detailModalRow.first.marketplace;
                  const oid = marketplaceOrderIdForApi(
                    detailModalRow.orders ?? [detailModalRow.first],
                    mp
                  );
                  openManualProcurement(mp, oid);
                }
                setSupplierOrderMessage(msg);
                const toSend = detailModalRow.orders ?? [detailModalRow.first];
                const procUpdated = result?.procurementStatus?.updated ?? 0;
                const hasPurchase =
                  Array.isArray(result?.purchases) && result.purchases.some((p) => p.purchaseId);
                applyProcurementListUi(toSend, { procurementUpdated: procUpdated, hasPurchase });
                const mp = detailModalRow.first.marketplace;
                const oid = marketplaceOrderIdForApi(
                  detailModalRow.orders ?? [detailModalRow.first],
                  mp
                );
                ordersApi
                  .getOrderDetail(mp, oid, { fast: true })
                  .then((pack) => {
                    setDetailModalData(pack);
                    setDetailModalError(null);
                  })
                  .catch(() => {});
              }}
            />
            {detailModalLoading && !detailModalData && (
              <div className="loading" style={{ marginBottom: 12 }}>
                Загрузка деталей…
              </div>
            )}
            {detailModalError && (
              <div className="error" style={{ marginBottom: 16 }}>{detailModalError}</div>
            )}
            {detailModalData &&
              ['ozon', 'wildberries', 'wb', 'yandex', 'manual'].includes(detailModalData.marketplace) && (
                <OrderDetailContent
                  data={detailModalData}
                  orderId={marketplaceOrderIdForApi(detailModalRow.orders ?? [detailModalRow.first], detailModalRow.first.marketplace)}
                  organizationId={contextOrganizationId}
                  displayRow={detailModalRow}
                  shipmentClosed={detailModalRow.first.localShipmentClosed === true}
                  onReserveChange={(r) => {
                    setDetailModalData((d) => (d ? { ...d, reserve: r } : d));
                    reloadOrders({ silent: true });
                  }}
                />
              )}
            {(!detailModalData ||
              detailModalError ||
              !['ozon', 'wildberries', 'wb', 'yandex', 'manual'].includes(
                detailModalData?.marketplace ?? detailModalRow.first.marketplace
              )) && (
                <>
                  {isManualMarketplaceOrder(detailModalRow.first.marketplace) ? (
                    <ManualOrderWarehouseReturnButton
                      marketplace={detailModalRow.first.marketplace}
                      status={detailModalData?.ermStatus ?? detailModalRow.first.status}
                      displayRow={detailModalRow}
                      orderId={marketplaceOrderIdForApi(
                        detailModalRow.orders ?? [detailModalRow.first],
                        detailModalRow.first.marketplace
                      )}
                      organizationId={contextOrganizationId}
                      shipmentClosed={detailModalRow.first.localShipmentClosed === true}
                      warehouseId={detailModalRow.first.warehouseId ?? detailModalRow.first.warehouse_id ?? null}
                      orderGroupId={
                        detailModalRow.orderGroupId ??
                        detailModalRow.first.orderGroupId ??
                        detailModalRow.first.order_group_id ??
                        null
                      }
                    />
                  ) : null}
                  <OrderSummaryFromList
                    orders={detailModalRow.orders}
                    marketplace={detailModalRow.first.marketplace}
                    reserve={detailModalData?.reserve}
                    onReserveChange={() => reloadOrders({ silent: true, ephemeral: true })}
                  />
                </>
              )}
          </div>
        )}
      </Modal>

      <ManualProcurementModal
        isOpen={Boolean(manualProcurementTarget)}
        onClose={() => setManualProcurementTarget(null)}
        marketplace={manualProcurementTarget?.marketplace}
        orderId={manualProcurementTarget?.orderId}
        contextOrganizationId={contextOrganizationId}
        organizations={organizations}
        warehouses={warehouses}
        loadWarehouses={loadWarehouses}
        onSuccess={(msg) => {
          setSupplierOrderMessage(msg);
          reloadOrders({ silent: true });
        }}
      />

      {refreshError && (
        <div className="error" style={{marginBottom: '16px'}}>
          {refreshError}
        </div>
      )}

      {assemblyMessage && (
        <div className={assemblyMessage.startsWith('Ошибка') ? 'error' : 'info'} style={{marginBottom: '16px'}}>
          {assemblyMessage}
        </div>
      )}
      {supplierOrderMessage && (
        <div
          ref={supplierOrderMessageRef}
          className={
            supplierOrderMessage.includes('Не удалось') ||
            supplierOrderMessage.includes('нет ') ||
            supplierOrderMessage.includes('Нет ') ||
            supplierOrderMessage.includes('не отправлен')
              ? 'error'
              : 'info'
          }
          style={{ marginBottom: '16px' }}
          role="status"
        >
          {supplierOrderMessage}
        </div>
      )}

      <div className="orders-page-filters">
        <div className="erp-filter-row" role="group" aria-label="Фильтр по маркетплейсу">
          <button
            type="button"
            className={`erp-filter-btn${marketplaceFilter === 'all' ? ' erp-filter-btn--active' : ''}`}
            onClick={() => handleMarketplaceFilterChange('all')}
          >
            Все
            <span className="erp-filter-btn__count">{mpFilterRowTotal}</span>
          </button>
          {allMarketplaces.map((mp) => (
            <button
              key={mp.code}
              type="button"
              className={`erp-filter-btn${marketplaceFilter === mp.code ? ' erp-filter-btn--active' : ''}`}
              onClick={() => handleMarketplaceFilterChange(mp.code)}
              title={mp.name}
              aria-label={`${mp.name}, ${countsByMarketplace[mp.code] ?? 0} заказов`}
            >
              {mp.badgeClass && mp.shortLabel ? (
                <span className={`mp-badge ${mp.badgeClass}`}>{mp.shortLabel}</span>
              ) : (
                <span aria-hidden>{mp.icon}</span>
              )}
              <span className="erp-filter-btn__count">{countsByMarketplace[mp.code] ?? 0}</span>
            </button>
          ))}
        </div>

        <div className="erp-filter-row" role="group" aria-label="Фильтр по статусу заказа">
          {statusFilterOptions.map((st) => (
            <button
              key={st}
              type="button"
              className={`erp-filter-btn${statusFilter === st ? ' erp-filter-btn--active' : ''}`}
              onClick={() => handleStatusFilterChange(st)}
            >
              <span className="erp-filter-btn__label">{getOrderStatusLabel(st)}</span>
              <span className="erp-filter-btn__count">{countsByStatus[st] ?? 0}</span>
            </button>
          ))}
          <button
            type="button"
            className={`erp-filter-btn${statusFilter === 'all' ? ' erp-filter-btn--active' : ''}`}
            onClick={() => handleStatusFilterChange('all')}
          >
            <span className="erp-filter-btn__label">Все заказы</span>
            <span className="erp-filter-btn__count">{countsByStatus.all ?? 0}</span>
          </button>
        </div>

        {showSchemeFilter ? (
          <div className="erp-filter-row" role="group" aria-label="Фильтр по схеме продаж">
            <button
              type="button"
              className={`erp-filter-btn${salesSchemeFilter === 'fbs' ? ' erp-filter-btn--active' : ''}`}
              onClick={() => {
                beginListFilterChange();
                setSalesSchemeFilter('fbs');
              }}
            >
              <span className="erp-filter-btn__label">FBS</span>
            </button>
            {enabledExtraSchemes.map((sch) => (
              <button
                key={sch}
                type="button"
                className={`erp-filter-btn${salesSchemeFilter === sch ? ' erp-filter-btn--active' : ''}`}
                onClick={() => {
                  beginListFilterChange();
                  setSalesSchemeFilter(sch);
                }}
              >
                <span className="erp-filter-btn__label">{salesSchemeLabel(sch)}</span>
              </button>
            ))}
            <button
              type="button"
              className={`erp-filter-btn${salesSchemeFilter === 'all' ? ' erp-filter-btn--active' : ''}`}
              onClick={() => {
                beginListFilterChange();
                setSalesSchemeFilter('all');
              }}
            >
              <span className="erp-filter-btn__label">Все схемы</span>
            </button>
          </div>
        ) : null}

        {renderOrdersListPager('top')}

        <div className={`orders-list${listRefreshing ? ' orders-list--refreshing' : ''}`}>
        {!loading && listFiltersSettled && sortedGroupedDisplayRows.length === 0 ? (
          <div className="empty-state">
            <p>Заказов пока нет</p>
            <p className="empty-state__hint">
              {statusFilter !== 'all' || salesSchemeFilter !== 'all' || orderSearchQuery
                ? 'По текущим фильтрам ничего не найдено. Сбросьте фильтры или импортируйте заказы с МП.'
                : 'Подключите кабинет маркетплейса и импортируйте заказы.'}
            </p>
            <div className="empty-state__actions">
              {statusFilter !== 'all' ? (
                <button
                  type="button"
                  className="btn btn-sm btn-outline-primary"
                  onClick={() => handleStatusFilterChange('all')}
                >
                  Все статусы
                </button>
              ) : null}
              {salesSchemeFilter !== 'all' ? (
                <button
                  type="button"
                  className="btn btn-sm btn-outline-primary"
                  onClick={() => {
                    beginListFilterChange();
                    setSalesSchemeFilter('all');
                  }}
                >
                  Все схемы
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={openImportPeriod}
                disabled={syncLoading}
              >
                {syncLoading && syncKind === 'import' ? 'Импорт...' : 'Импортировать заказы'}
              </button>
              <Link className="btn btn-sm btn-outline-primary" to="/integrations">
                Интеграции
              </Link>
            </div>
          </div>
        ) : (
          <>
            <table className="orders-table table">
            <colgroup>
              <col className="orders-col-check" />
              <col className="orders-col-num" />
              <col className="orders-col-mp" />
              <col className="orders-col-order-id" />
              <col className="orders-col-arrived" />
              <col className="orders-col-ship-mp" />
              <col className="orders-col-warehouse" />
              <col className="orders-col-products" />
              <col className="orders-col-article" />
              <col className="orders-col-qty" />
              <col className="orders-col-price" />
              {showStickerColumn ? <col className="orders-col-sticker" /> : null}
              {showShipmentColumn ? <col className="orders-col-shipment" /> : null}
              <col className="orders-col-actions" />
            </colgroup>
            <thead>
              <tr>
                <th className="orders-col-check">
                  <label className="orders-checkbox-label">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAll}
                      title={allFilteredSelected ? 'Снять выделение' : 'Выбрать все'}
                      aria-label={allFilteredSelected ? 'Снять выделение' : 'Выбрать все'}
                    />
                  </label>
                </th>
                <th className="orders-col-num" title="№">
                  №
                </th>
                <th className="orders-col-mp" title="Маркетплейс">
                  МП
                </th>
                <th className="orders-col-order-id">ID заказа</th>
                <th>Дата</th>
                <th title="Плановая дата отгрузки с маркетплейса">Отгрузить</th>
                <th className="orders-col-warehouse" title="Наш склад, на который пришёл заказ">
                  Склад
                </th>
                <th className="orders-col-products">Товары</th>
                <th
                  className={`orders-col-article orders-th-sortable${sortByArticle ? ' orders-th-sortable--active' : ''}`}
                >
                  <button
                    type="button"
                    className="orders-th-sortable-btn"
                    aria-label={
                      sortByArticle == null
                        ? 'Включить сортировку по артикулу по возрастанию'
                        : sortByArticle === 'asc'
                          ? 'Сортировка по возрастанию. Переключить на убывание'
                          : 'Сортировка по убыванию. Сбросить сортировку'
                    }
                    onClick={() =>
                      setSortByArticle((prev) => (prev == null ? 'asc' : prev === 'asc' ? 'desc' : null))
                    }
                    title={
                      sortByArticle == null
                        ? 'Нажмите: сортировать А→Я по артикулу'
                        : sortByArticle === 'asc'
                          ? 'Сейчас А→Я. Нажмите — Я→А'
                          : 'Сейчас Я→А. Нажмите — порядок как с сервера'
                    }
                  >
                    Артикул
                    {sortByArticle === 'asc' ? ' ↑' : ''}
                    {sortByArticle === 'desc' ? ' ↓' : ''}
                  </button>
                </th>
                <th className="orders-col-qty">Количество</th>
                <th className="orders-col-price">Цена</th>
                {showStickerColumn ? <th className="orders-col-sticker">Стикер</th> : null}
                {showShipmentColumn ? <th>Отгрузка</th> : null}
                <th className="orders-col-actions">Действия</th>
              </tr>
            </thead>
            <tbody>
              {sortedGroupedDisplayRows.map((row, idx) => {
                const { first, orders: groupOrders, isGroup } = row;
                const keys = groupOrders.map(orderKey);
                const checked = keys.every(k => selectedKeys.has(k));
                const orderIdDisplay = !isGroup ? first.orderId : (first.orderGroupId || first.orderId);
                const productsDisplay = isGroup
                  ? groupOrders.map(o => o.productName || o.product_name || '—').join('; ')
                  : (first.productName || first.product_name || '—');
                const articlesDisplay = orderArticleLabel(first);
                const lineQty = (o) => {
                  const n = Number(o?.quantity);
                  return Number.isFinite(n) && n > 0 ? n : 1;
                };
                const lineNeed = (o) =>
                  Math.max(1, Number(o?.needQty ?? o?.need_qty ?? o?.quantity) || 1);
                const mergedGroupLines = (() => {
                  if (!isGroup) return [];
                  const byKey = new Map();
                  for (const o of groupOrders || []) {
                    const name = o?.productName || o?.product_name || '—';
                    const article = orderArticleLabel(o);
                    const pidRaw = o?.productId ?? o?.product_id;
                    const pid = pidRaw != null && pidRaw !== '' ? Number(pidRaw) : NaN;
                    const hasPid = Number.isFinite(pid) && pid > 0;
                    const artNorm = String(article || '').trim().toUpperCase();
                    const nameNorm = String(name || '').trim().toLowerCase();
                    // Для WB одна «корзина» может прийти несколькими строками.
                    // Склеиваем в UI в первую очередь по артикулу (он наиболее стабильный для пользователя),
                    // а productId используем как fallback.
                    const key =
                      artNorm && artNorm !== '—'
                        ? `a:${artNorm}`
                        : hasPid
                          ? `p:${pid}`
                          : `n:${nameNorm || '_'}`;
                    const cur = byKey.get(key);
                    const add = lineQty(o);
                    const reserved = Number(o.reservedQty ?? o.reserved_qty) || 0;
                    const need = lineNeed(o);
                    if (!cur) {
                      byKey.set(key, {
                        name,
                        article,
                        productId: hasPid ? pid : null,
                        quantity: add,
                        reservedQty: reserved,
                        needQty: need,
                        orders: [o],
                      });
                    } else {
                      byKey.set(key, {
                        ...cur,
                        productId: cur.productId ?? (hasPid ? pid : null),
                        quantity: (cur.quantity || 0) + add,
                        reservedQty: (cur.reservedQty || 0) + reserved,
                        needQty: (cur.needQty || 0) + need,
                        orders: [...(cur.orders || []), o],
                      });
                    }
                  }
                  return [...byKey.values()].map((line) => ({
                    ...line,
                    coverageKind: groupReserveCoverageKind(line.orders || []),
                  }));
                })();
                const sq = Number(first?.quantity);
                const singleQty = Number.isFinite(sq) && sq > 0 ? sq : 1;
                const groupRowTitle = isGroup
                  ? groupOrders
                      .map(
                        (o) =>
                          `${o.productName || o.product_name || '—'} · ${orderArticleLabel(o)} · ${lineQty(o)} шт.`
                      )
                      .join('\n')
                  : undefined;
                const priceDisplay = isGroup ? '—' : first.price;
                const showProcurementSupplier = first.status === 'in_procurement';
                const procurementSupplierForOrders = (orderRows) => {
                  for (const o of orderRows || []) {
                    const n = getOrderProcurementSupplierName(o);
                    if (n) return n;
                  }
                  return '';
                };
                const procurementPurchaseIdForOrders = (orderRows) => {
                  for (const o of orderRows || []) {
                    const pid = o.procurementPurchaseId ?? o.procurement_purchase_id;
                    if (pid != null && String(pid).trim() !== '') return pid;
                  }
                  return null;
                };
                // Раньше показывали "✓ Есть на складе" по hasReserve, но это вводило в заблуждение:
                // резерв может быть за счёт incoming (в пути) или быть частичным.
                // Для "Новый" показываем только прогресс резерва X/Y.
                const reservedQty = isGroup
                  ? groupOrders.reduce(
                      (s, o) => s + (Number(o.reservedQty ?? o.reserved_qty) || 0),
                      0
                    )
                  : Number(first.reservedQty ?? first.reserved_qty ?? 0) || 0;
                const needQty = isGroup
                  ? groupOrders.reduce((s, o) => s + lineNeed(o), 0)
                  : lineNeed(first);
                const showReserveCell = reservedQty > 0;
                const reserveCoverageKind = isGroup
                  ? groupReserveCoverageKind(groupOrders)
                  : groupReserveCoverageKind([first]);
                const orderFullyReserved = needQty > 0 && reservedQty >= needQty;
                const reserveActionVariant =
                  showReserveCell && reserveCoverageKind === 'on_hand' && orderFullyReserved
                    ? 'success'
                    : 'secondary';
                const stickerAsmOrders = isGroup
                  ? groupOrders.filter((o) => isAssemblyLikeStatus(o.status))
                  : null;
                const stickerOrder =
                  stickerAsmOrders?.length ? stickerAsmOrders[0] : first;
                const stickerGroup =
                  stickerAsmOrders?.length > 1 ? stickerAsmOrders : stickerAsmOrders;
                const stickerTitle = orderStickerCellValue(stickerOrder, {
                  groupOrders: stickerGroup,
                });
                return (
                <tr
                  key={row.key + idx}
                  className={`orders-row-clickable ${checked ? 'orders-row-selected' : ''} ${isGroup ? 'orders-row-multi' : ''}`}
                  onClick={onNavigationClick(() => setDetailModalRow(row), {
                    ignoreClosest:
                      'input, textarea, select, label, .orders-col-check, .orders-col-num, .orders-col-actions, [data-no-nav-click]',
                  })}
                  title={groupRowTitle ?? 'Открыть карточку заказа'}
                >
                  <td className="orders-col-check" onClick={e => e.stopPropagation()}>
                    <label className="orders-checkbox-label">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleSelectGroup(row)}
                        onClick={e => e.stopPropagation()}
                      />
                    </label>
                  </td>
                  <td className="orders-col-num">{pageOffset + idx + 1}</td>
                  <td className="orders-col-mp">
                    {(() => {
                      const mpNorm = normalizeMarketplaceForUI(first.marketplace);
                      const meta = allMarketplaces.find((m) => m.code === mpNorm);
                      const label = meta?.name ?? String(first.marketplace ?? '—');
                      const sch = String(first.salesScheme || first.sales_scheme || '')
                        .trim()
                        .toLowerCase();
                      const schLabel = sch ? salesSchemeLabel(sch) : null;
                      const jitBadge =
                        schemeFlags.jitFbs &&
                        (!sch || sch === 'fbs') &&
                        String(first.status || '').toLowerCase() === 'in_procurement';
                      return (
                        <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                          {meta?.badgeClass && meta.shortLabel ? (
                            <span className={`mp-badge ${meta.badgeClass}`} title={label} aria-label={label}>
                              {meta.shortLabel}
                            </span>
                          ) : (
                            <span className="mp-badge mp-unknown" title={label} aria-label={label}>
                              ?
                            </span>
                          )}
                          {schLabel && sch !== 'fbs' ? (
                            <span className="mp-badge mp-unknown mp-badge--scheme" title={`Схема ${schLabel}`}>
                              {schLabel}
                            </span>
                          ) : null}
                          {jitBadge ? (
                            <span className="mp-badge mp-unknown mp-badge--scheme" title="JIT под FBS">
                              JIT
                            </span>
                          ) : null}
                        </span>
                      );
                    })()}
                  </td>
                  <td className="orders-col-order-id" title={orderIdDisplay || ''}>
                    {orderIdDisplay}
                  </td>
                  <td
                    className="orders-col-date"
                    title={first.createdAt ? new Date(first.createdAt).toLocaleString() : ''}
                  >
                    <OrderArrivalCell createdAt={first.createdAt} nowMs={orderElapsedNowMs} />
                  </td>
                  <td
                    className="orders-col-date"
                    title={
                      first.shipmentDate || first.shipment_date
                        ? new Date(first.shipmentDate || first.shipment_date).toLocaleString('ru-RU')
                        : 'Дата отгрузки на маркетплейсе не указана'
                    }
                  >
                    {formatShipmentDate(first.shipmentDate ?? first.shipment_date)}
                  </td>
                  <td
                    className="orders-col-warehouse"
                    title={orderIncomingWarehouseLabel(first, warehouses, warehouseMappings)}
                  >
                    {orderIncomingWarehouseLabel(first, warehouses, warehouseMappings)}
                  </td>
                  <td
                    className="orders-col-products"
                    title={isGroup ? productsDisplay : String(productsDisplay || '')}
                  >
                    {isGroup ? (
                      <div className="orders-stacked-lines">
                        {mergedGroupLines.map((o, i) => {
                          const supplierName = showProcurementSupplier
                            ? procurementSupplierForOrders(o.orders)
                            : '';
                          const purchaseId = showProcurementSupplier
                            ? procurementPurchaseIdForOrders(o.orders)
                            : null;
                          return (
                          <div key={i} className="orders-stacked-line orders-stacked-line--product">
                            <ProductTitleLink
                              productId={o.productId}
                              className="orders-product-cell-text"
                            >
                              <span title={o.name || '—'}>{o.name || '—'}</span>
                            </ProductTitleLink>
                            {supplierName ? (
                              <span
                                className="orders-procurement-supplier"
                                title={
                                  purchaseId != null
                                    ? `Закупка №${purchaseId}`
                                    : 'Поставщик из закупки'
                                }
                              >
                                Поставщик: {supplierName}
                              </span>
                            ) : null}
                          </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="orders-product-single-cell">
                        <ProductTitleLink
                          productId={first.productId ?? first.product_id}
                          className="orders-product-cell-text"
                        >
                          <span title={String(productsDisplay || '')}>{productsDisplay}</span>
                        </ProductTitleLink>
                        {showProcurementSupplier && getOrderProcurementSupplierName(first) ? (
                          <span
                            className="orders-procurement-supplier"
                            title={
                              first.procurementPurchaseId ?? first.procurement_purchase_id
                                ? `Закупка №${first.procurementPurchaseId ?? first.procurement_purchase_id}`
                                : 'Поставщик из закупки'
                            }
                          >
                            Поставщик: {getOrderProcurementSupplierName(first)}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </td>
                  <td className="orders-col-article">
                    {isGroup ? (
                      <div className="orders-stacked-lines">
                        {mergedGroupLines.map((o, i) => (
                          <div key={i} className="orders-stacked-line orders-stacked-line--ellipsis" title={o.article}>
                            {o.article}
                          </div>
                        ))}
                      </div>
                    ) : (
                      articlesDisplay
                    )}
                  </td>
                  <td className="orders-col-qty">
                    {isGroup ? (
                      <div className="orders-stacked-lines orders-stacked-lines--qty">
                        {mergedGroupLines.map((line, i) => {
                          const lineReserved = Number(line.reservedQty) || 0;
                          const lineNeed = Number(line.needQty) || line.quantity || 1;
                          return (
                            <div key={i} className="orders-stacked-line orders-stacked-line--qty-row">
                              <OrderQuantityWithReserve
                                qty={line.quantity}
                                reservedQty={lineReserved}
                                needQty={lineNeed}
                                coverageKind={line.coverageKind}
                                groupOrders={line.orders}
                                isGroup={(line.orders || []).length > 1}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <OrderQuantityWithReserve
                        qty={singleQty}
                        reservedQty={reservedQty}
                        needQty={needQty}
                        coverageKind={reserveCoverageKind}
                        groupOrders={groupOrders}
                        isGroup={isGroup}
                      />
                    )}
                  </td>
                  <td className="orders-col-price">{priceDisplay}</td>
                  {showStickerColumn ? (
                    <td className="orders-col-sticker" title={stickerTitle !== '—' ? stickerTitle : ''}>
                      <OrderStickerDisplay order={stickerOrder} groupOrders={stickerGroup} />
                    </td>
                  ) : null}
                  {showShipmentColumn && first.status === 'assembled' ? (
                    <td className="orders-col-shipment" title={first.localShipmentName || ''}>
                      {first.localShipmentName ? (
                        <OrderShipmentNameCell
                          name={first.localShipmentName}
                          closed={first.localShipmentClosed}
                        />
                      ) : orderSupportsFbsShipment(first.marketplace) ? (
                        <span className="text-muted">—</span>
                      ) : (
                        '—'
                      )}
                    </td>
                  ) : showShipmentColumn ? (
                    <td className="orders-col-shipment">—</td>
                  ) : null}
                  <td className="orders-col-actions" onClick={e => e.stopPropagation()}>
                    <div className="orders-actions">
                      {showReserveCell && reservedQty > 0 && (
                        <Button
                          variant={reserveActionVariant}
                          size="small"
                          className="orders-action-icon orders-action-icon--reserve"
                          onClick={() => handleReleaseReserve(first.marketplace, first.orderId, row.key)}
                          disabled={
                            releaseReserveLoadingKey === row.key || procurementLoadingKey === row.key
                          }
                          title={
                            reserveCoverageKind === 'on_hand' && orderFullyReserved
                              ? 'Резерв со склада (полностью). Снять резерв'
                              : 'Снять весь резерв по заказу'
                          }
                          aria-label="Снять резерв"
                        >
                          {releaseReserveLoadingKey === row.key ? (
                            <span className="orders-action-icon__busy" aria-hidden>…</span>
                          ) : (
                            <i className="pe-7s-unlock" aria-hidden />
                          )}
                        </Button>
                      )}
                      {procurementStatusEnabled &&
                        groupOrders.some((o) =>
                          isOrderStatusEligibleForProcurement(o.marketplace, o.status)
                        ) && (
                          <Button
                            variant="secondary"
                            size="small"
                            className="orders-action-icon"
                            onClick={() => handleSetToProcurement(first.marketplace, first.orderId, row.key)}
                            disabled={
                              procurementLoadingKey === row.key || procurementLoadingKey === '__bulk__'
                            }
                            title="Перевести заказ в статус «В закупке»"
                            aria-label="В закупке"
                          >
                            {procurementLoadingKey === row.key ? (
                              <span className="orders-action-icon__busy" aria-hidden>…</span>
                            ) : (
                              <i className="pe-7s-cart" aria-hidden />
                            )}
                          </Button>
                        )}
                      {supplierSyncEnabled &&
                        groupOrders.some((o) =>
                          isOrderStatusEligibleForSupplierOrder(o.marketplace, o.status)
                        ) && (
                          <>
                          <Button
                            variant="secondary"
                            size="small"
                            className="orders-action-icon orders-action-icon--supplier-order"
                            onClick={() => handleSendToProcurement(row)}
                            disabled={
                              supplierOrderLoadingKey === row.key ||
                              supplierSubmitLoadingKey === row.key ||
                              procurementLoadingKey === row.key ||
                              releaseReserveLoadingKey === row.key
                            }
                            title="Отправить в закупку (резерв + закупка дефицита, без API поставщика)"
                            aria-label="Отправить в закупку"
                          >
                            {supplierOrderLoadingKey === row.key ? (
                              <span className="orders-action-icon__busy" aria-hidden>…</span>
                            ) : (
                              <i className="pe-7s-cart" aria-hidden />
                            )}
                          </Button>
                          <Button
                            variant="secondary"
                            size="small"
                            className="orders-action-icon orders-action-icon--supplier-submit"
                            onClick={() => handleSubmitToSupplier(row)}
                            disabled={
                              supplierOrderLoadingKey === row.key ||
                              supplierSubmitLoadingKey === row.key ||
                              procurementLoadingKey === row.key ||
                              releaseReserveLoadingKey === row.key
                            }
                            title="Отправить заказ поставщику (API Moskvorechie / Mikado, только позиции этого заказа)"
                            aria-label="Отправить поставщику"
                          >
                            {supplierSubmitLoadingKey === row.key ? (
                              <span className="orders-action-icon__busy" aria-hidden>…</span>
                            ) : (
                              <i className="pe-7s-upload" aria-hidden />
                            )}
                          </Button>
                          <Button
                            variant="secondary"
                            size="small"
                            className="orders-action-icon orders-action-icon--manual-procurement"
                            onClick={() =>
                              openManualProcurement(
                                groupOrders[0]?.marketplace || first.marketplace,
                                groupOrders[0]?.orderId || first.orderId
                              )
                            }
                            disabled={
                              supplierOrderLoadingKey === row.key ||
                              supplierSubmitLoadingKey === row.key ||
                              procurementLoadingKey === row.key
                            }
                            title="Выбрать поставщика вручную"
                            aria-label="Выбрать поставщика"
                          >
                            <i className="pe-7s-id" aria-hidden />
                          </Button>
                          </>
                        )}
                      {first.status === 'in_procurement' && (
                        <>
                          <Button
                            variant="secondary"
                            size="small"
                            className="orders-action-icon"
                            onClick={() => handleReturnToNew(first.marketplace, first.orderId, row.key)}
                            disabled={returnToNewLoadingKey === row.key}
                            title="Вернуть заказ в статус «Новый»"
                            aria-label="Вернуть в «Новый»"
                          >
                            {returnToNewLoadingKey === row.key ? (
                              <span className="orders-action-icon__busy" aria-hidden>…</span>
                            ) : (
                              <i className="pe-7s-back" aria-hidden />
                            )}
                          </Button>
                          <Button
                            variant="primary"
                            size="small"
                            className="orders-action-icon"
                            onClick={() => handleSendOneToAssembly(row)}
                            disabled={sendToAssemblyRowKey === row.key}
                            title="Отправить заказ на сборку"
                            aria-label="На сборку"
                          >
                            {sendToAssemblyRowKey === row.key ? (
                              <span className="orders-action-icon__busy" aria-hidden>…</span>
                            ) : (
                              <i className="pe-7s-box2" aria-hidden />
                            )}
                          </Button>
                        </>
                      )}
                      {(first.status === 'in_assembly' || first.status === 'assembled') && (
                        <Button
                          variant="secondary"
                          size="small"
                          className="orders-action-icon"
                          onClick={() => handleReturnToNew(first.marketplace, first.orderId, row.key)}
                          disabled={returnToNewLoadingKey === row.key}
                          title="Вернуть заказ в статус «Новый»"
                          aria-label="Вернуть в новые"
                        >
                          {returnToNewLoadingKey === row.key ? (
                            <span className="orders-action-icon__busy" aria-hidden>…</span>
                          ) : (
                            <i className="pe-7s-back" aria-hidden />
                          )}
                        </Button>
                      )}
                      {first.status === 'assembled' && (
                        <Button
                          variant="primary"
                          size="small"
                          className="orders-action-icon"
                          onClick={() => handleSendOneToAssembly(row)}
                          disabled={sendToAssemblyRowKey === row.key}
                          title="Вернуть заказ на сборку"
                          aria-label="Вернуть на сборку"
                        >
                          {sendToAssemblyRowKey === row.key ? (
                            <span className="orders-action-icon__busy" aria-hidden>…</span>
                          ) : (
                            <i className="pe-7s-box2" aria-hidden />
                          )}
                        </Button>
                      )}
                      {orderCanAddToOpenShipment(first) && (
                        <Button
                          variant="primary"
                          size="small"
                          className="orders-action-icon"
                          onClick={() => handleSendOneToAssembly(row, { preserveAssembled: true })}
                          disabled={sendToAssemblyRowKey === row.key}
                          title="Добавить в открытую отгрузку (статус «Собран» не меняется)"
                          aria-label="В отгрузку"
                        >
                          {sendToAssemblyRowKey === row.key ? (
                            <span className="orders-action-icon__busy" aria-hidden>…</span>
                          ) : (
                            <i className="pe-7s-box2" aria-hidden />
                          )}
                        </Button>
                      )}
                      {isManualMarketplaceOrder(first.marketplace) && (
                        <>
                          {manualOrderCanEdit(first) && (
                            <Button
                              variant="secondary"
                              size="small"
                              className="orders-action-icon"
                              onClick={() => handleEditManualOrderOpen(row)}
                              title="Редактировать заказ"
                              aria-label="Редактировать заказ"
                            >
                              <i className="pe-7s-pen" aria-hidden />
                            </Button>
                          )}
                          <ManualOrderWarehouseReturnButton
                            marketplace={first.marketplace}
                            status={first.status}
                            displayRow={row}
                            organizationId={contextOrganizationId}
                            shipmentClosed={first.localShipmentClosed === true}
                            warehouseId={first.warehouseId ?? first.warehouse_id ?? null}
                            orderGroupId={row.orderGroupId ?? first.orderGroupId ?? first.order_group_id ?? null}
                            orderId={first.orderId}
                            compact
                          />
                          {manualOrderShowMarkShipped(first) && (
                            <Button
                              variant="secondary"
                              size="small"
                              className="orders-action-icon"
                              onClick={() => handleMarkShipped(first.marketplace, first.orderId, row.key)}
                              disabled={markShippedLoadingKey === row.key || returnToNewLoadingKey === row.key}
                              title={`Поставить статус «${getOrderStatusLabel('shipped')}» (для тестирования)`}
                              aria-label={getOrderStatusLabel('shipped')}
                            >
                              {markShippedLoadingKey === row.key ? (
                                <span className="orders-action-icon__busy" aria-hidden>…</span>
                              ) : (
                                <i className="pe-7s-plane" aria-hidden />
                              )}
                            </Button>
                          )}
                        </>
                      )}
                      {!orderRowHasAnyAction(first) && (
                        <span style={{ color: 'var(--muted)', fontSize: 12 }}>—</span>
                      )}
                    </div>
                  </td>
                </tr>
              );
              })}
            </tbody>
          </table>
            {renderOrdersListPager('bottom')}
          </>
        )}
        </div>
      </div>
    </div>
  );
}



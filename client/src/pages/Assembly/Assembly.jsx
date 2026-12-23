/**
 * Assembly Page
 * Сборка FBS: на экране собираемый заказ.
 * Собранные заказы — списком под карточкой, каждый раскрывается той же карточкой.
 * Скан сначала пробует заказ с левой карточки (очередь), затем — первый из списка
 * с этим товаром. Пока текущий состав не закрыт — остаёмся на нём, если скан ещё нужен;
 * если отсканирован «чужой» артикул, ищем в очереди комплект из уже снятых + нового.
 */

import React, { useMemo, useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { productCardPath } from '../../utils/productCardPath.js';
import { Button } from '../../components/common/Button/Button';
import { OrderLabelIcon } from '../../components/common/OrderLabelIcon/OrderLabelIcon';
import { MarketplaceBadge } from '../../components/common/MarketplaceBadge/MarketplaceBadge.jsx';
import { MARKETPLACE_TABLE_BADGES } from '../../constants/marketplaceUi.js';
import { ordersApi, assemblyApi } from '../../services/orders.api';
import api from '../../services/api';
import { playEventSound, SOUND_EVENTS } from '../../utils/soundSettings';
import { clearScanField } from '../../utils/scanInput';
import { FastScanInput } from '../../components/common/FastScanInput/FastScanInput';
import { useChestnyZnakEnabled } from '../../hooks/useChestnyZnakEnabled.js';
import { getStoredLabelSize } from '../Settings/Labels';
import {
  appendAccessTokenToUrl,
  fetchPrintHelperHealth,
  printViaPrintHelper,
  printViaPrintHelperNavigation,
} from '../../utils/printHelperClient.js';
import {
  isAssemblyLikeStatus,
  orderHasAssemblySticker,
  ozonStickerMissing,
} from '../../utils/orderStickerDisplay';
import { getAssemblyOrderCompositionLines } from '../../utils/assemblyOrderComposition';
import {
  buildAssemblyNextRecommendation,
  pickAssemblyStageGroups,
  assemblyStageLabel,
} from '../../utils/assemblyNextRecommendation';
import { prioritizeAssemblyListOrder } from '../../utils/prioritizeAssemblyListOrder';
import {
  applyPickedToStock,
  nextRecommendationScanOverlay,
} from '../../utils/assemblyWarehouseStock';
import { AssemblyHintCard } from './AssemblyHintCard';
import { AssemblyWarehouseMap } from './AssemblyWarehouseMap';
import {
  orderGroupKey,
  singleOrderListGroupKey,
  marketplaceOrderIdForApi,
} from '../../utils/orderListGroupKey';
import { OrderStickerDisplay } from '../../components/orders/OrderStickerDisplay';
import {
  assemblyLineScanKey,
  scannedQtyForAssemblyLine,
  applyAssemblyBarcodeScan,
  applyAssemblyPickScan,
  assemblyPickedItemsList,
  isAssemblyCompositionComplete,
  scannedProductStillNeededOnOrder,
  shouldPreferCurrentAssemblyOrder,
  orderItemMatchesScannedProduct,
  isKitSkuScanForOrder,
  isRootKitSkuScanForOrder,
  scannedProductIdsFromQuantities,
  findAssemblyGroupMatchingProductIds,
  seedScannedQuantitiesForProductIds,
} from '../../utils/assemblyKitScan.js';
import { stockMovementsApi } from '../../services/stockMovements.api';
import { useProductAddresses } from '../../hooks/useProductAddresses';
import { useToastMessage } from '../../context/UiFeedbackContext.jsx';
import './Assembly.css';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

function resolveApiBaseUrl() {
  const env = process.env.REACT_APP_API_URL;
  // На HTTPS-странице браузер блокирует любые запросы к http:// (Mixed Content).
  // Поэтому при HTTPS всегда используем относительный '/api' (тот же origin).
  try {
    if (typeof window !== 'undefined' && window.location?.protocol === 'https:') {
      if (env && /^http:\/\//i.test(String(env))) return '/api';
    }
  } catch {
    // ignore
  }
  return env || '/api';
}

const API_BASE = resolveApiBaseUrl();
/** По умолчанию пробуем локальный Print Helper — без настройки сервера достаточно запустить exe */
const PRINT_HELPER_URL_DEFAULT = process.env.REACT_APP_PRINT_HELPER_URL || 'http://127.0.0.1:9100';
/** Ozon create/get этикетки на сервере может занимать 30+ с — обрыв раньше даёт «не напечаталось». */
const PRINT_HELPER_FETCH_MS = 90000;
/** Опрос кэша этикетки на сервере (fallback, если mark-collected не успел скачать). */
const LABEL_STATUS_POLL_MS = 45000;
const LABEL_RECHECK_MS = 20000;
const LABEL_STATUS_POLL_INTERVAL_MS = 400;

const marketplaceLabels = MARKETPLACE_TABLE_BADGES.filter((m) => m.code !== 'manual');

function AssemblyCheckIcon({ size = 18 }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function AssemblyUndoIcon({ size = 18 }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 10h10a5 5 0 0 1 0 10H9" />
      <path d="M7 6 3 10l4 4" />
    </svg>
  );
}

function AssemblyWaitIcon({ size = 18 }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

/**
 * Страница /orders/.../label/print сама вызывает печать после загрузки.
 * window.open после async (скан → markCollected → печать) часто блокируется; iframe — нет.
 */
function openLabelPrintFallbackPage(url) {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.title = 'Печать этикетки';
  iframe.style.cssText =
    'position:fixed;width:0;height:0;border:0;left:0;top:0;clip:rect(0,0,0,0);visibility:hidden';
  iframe.src = url;
  const remove = () => {
    try {
      iframe.remove();
    } catch {
      /* ignore */
    }
  };
  setTimeout(remove, 180000);
  document.body.appendChild(iframe);
}

function rowCategoryId(o) {
  const id = Number(o?.productCategoryId ?? o?.product_category_id);
  return Number.isFinite(id) && id > 0 ? String(id) : '';
}

function groupMatchesCategory(rows, categoryFilter) {
  if (!categoryFilter) return true;
  return (rows || []).some((o) => rowCategoryId(o) === categoryFilter);
}

function assemblySearchHaystack(order) {
  const parts = [
    order?.orderId,
    order?.order_id,
    order?.orderGroupId,
    order?.order_group_id,
    order?.productName,
    order?.product_name,
    order?.productSku,
    order?.product_sku,
    order?.offerId,
    order?.offer_id,
    order?.sku,
    order?.marketplaceSku,
    order?.marketplace_sku,
    assemblyOrderArticleKey(order),
  ];
  const barcodes = order?.searchBarcodes ?? order?.search_barcodes;
  if (Array.isArray(barcodes)) parts.push(...barcodes);
  const lines = order?.assemblyCompositionLines ?? order?.assembly_composition_lines;
  if (Array.isArray(lines)) {
    for (const line of lines) {
      parts.push(
        line?.article,
        line?.sku,
        line?.name,
        line?.productName,
        line?.product_name,
        line?.offerId,
        line?.offer_id
      );
      if (Array.isArray(line?.barcodes)) parts.push(...line.barcodes);
    }
  }
  return parts
    .map((v) => String(v ?? '').trim().toLowerCase())
    .filter(Boolean);
}

function assemblyRowsMatchSearch(rows, query) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  return (rows || []).some((order) => assemblySearchHaystack(order).some((value) => value.includes(q)));
}

function filterAssemblyRowsBySearch(rows, query) {
  const q = String(query ?? '').trim();
  if (!q) return rows;
  const groups = groupAssemblyRowsBySessionKey(rows);
  const matched = new Set(
    groups.filter((g) => assemblyRowsMatchSearch(g.rows, q)).map((g) => g.key)
  );
  return (rows || []).filter((o) => matched.has(assemblyOrderSessionKey(o)));
}

function normMarketplace(o) {
  const m = (o?.marketplace || '').toLowerCase();
  if (m === 'wb') return 'wildberries';
  if (m === 'ym' || m === 'yandexmarket') return 'yandex';
  return m;
}

const ARTICLE_SORT_LOCALE_OPTS = { sensitivity: 'base', numeric: true };

/** Артикул для сортировки списка сборки (SKU каталога → offerId МП). */
function formatCollectedFeedTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** «Казаков Денис Леонидович» → «Казаков Д. Л.» */
function personShortName(name) {
  const parts = String(name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length <= 1) return parts[0] || '';
  const initials = parts
    .slice(1)
    .map((part) => `${part.charAt(0).toUpperCase()}.`)
    .join(' ');
  return `${parts[0]} ${initials}`;
}

function assemblyOrderArticleKey(o) {
  if (!o) return '';
  const v =
    o.productSku ??
    o.product_sku ??
    o.offerId ??
    o.offer_id ??
    o.marketplaceSku ??
    o.marketplace_sku ??
    '';
  return String(v).trim();
}

/** Ручные заказы — без этикетки МП; остальные маркетплейсы требуют стикер до завершения сборки. */
function orderRequiresMarketplaceLabel(order) {
  const mp = normMarketplace(order);
  return mp === 'ozon' || mp === 'wildberries' || mp === 'yandex';
}

const NO_STICKER_MESSAGE =
  'У заказа нет стикера маркетплейса — собирать его нельзя. Обновите стикер кнопкой с часами.';

function labelNotReadyAssemblyMessage(marketplace) {
  const mp = normMarketplace({ marketplace });
  if (mp === 'ozon') {
    return (
      'Этикетка Ozon ещё не загружена. Нажмите часы — заказ будет переведён в «Ожидает отгрузки» и PDF подтянется. ' +
      'Если не помогает, проверьте статус в ЛК Ozon (для юрлиц сначала заполните данные отправления).'
    );
  }
  if (mp === 'wildberries') {
    return (
      'Стикер WB ещё не загружен. Подождите или проверьте, что заказ переведён в сборку в кабинете Wildberries.'
    );
  }
  if (mp === 'yandex') {
    return 'Этикетка Яндекс.Маркета ещё не загружена. Подождите или проверьте статус заказа в кабинете.';
  }
  return 'Этикетка заказа ещё не загружена на сервер. Подождите и повторите.';
}

/**
 * Один заказ на сборке для группы МП (несколько строк в БД с разным orderId).
 * Ключ сессии должен быть стабильным — иначе при скане второй позиции приходит другая строка,
 * меняется orderId, фронт сбрасывает счётчики «осталось отсканировать».
 */
function AssemblyCompositionCell({ rows }) {
  const lines = getAssemblyOrderCompositionLines(rows);
  if (!lines.length) return '—';
  const title = lines.join('\n');
  return (
    <div className="assembly-composition-lines" title={title}>
      {lines.map((line, i) => (
        <div key={`${line}-${i}`} className="assembly-composition-line">
          {line}
        </div>
      ))}
    </div>
  );
}

function assemblyOrderSessionKey(order) {
  if (!order) return '';
  const mp = normMarketplace(order);
  const ogk = orderGroupKey(order);
  if (ogk) return `${mp}|g:${ogk}`;
  return singleOrderListGroupKey(order);
}

function groupAssemblyRowsBySessionKey(rows) {
  const keyOrder = [];
  const byKey = new Map();
  for (const o of rows || []) {
    const k = assemblyOrderSessionKey(o);
    if (!byKey.has(k)) {
      byKey.set(k, []);
      keyOrder.push(k);
    }
    byKey.get(k).push(o);
  }
  return keyOrder.map((k) => {
    const groupRows = byKey.get(k);
    return { key: k, rows: groupRows, primary: groupRows[0] };
  });
}

/** Строка состава: «offerId/строка заказа, название - Nшт»; внутренний productId не показываем */
function formatAssemblyCompositionLine(item) {
  const externalId = String(item.offerId ?? item.orderLineId ?? '').trim();
  const name = item.productName || item.product_name || '—';
  const attr = String(item.displayAttributeValue ?? item.display_attribute_value ?? '').trim();
  const nameWithAttr = attr ? `${name} · ${attr}` : name;
  const q = item.quantity ?? 1;
  if (externalId) {
    return `${externalId}, ${nameWithAttr} - ${q}шт`;
  }
  return `${nameWithAttr} - ${q}шт`;
}

/** Атрибут «как упаковывать» у строки заказа FBS. */
function assemblyLinePacking(order) {
  const own = String(
    order?.packingDisplayValue ??
      order?.packing_display_value ??
      order?.displayAttributeValue ??
      order?.display_attribute_value ??
      ''
  ).trim();
  if (own) return own;
  const lines = order?.assemblyCompositionLines ?? order?.assembly_composition_lines;
  if (!Array.isArray(lines)) return '';
  const values = [];
  for (const line of lines) {
    const value = String(line?.displayAttributeValue ?? line?.display_attribute_value ?? '').trim();
    if (value && !values.includes(value)) values.push(value);
  }
  return values.join(', ');
}

function assemblyLineProductId(item) {
  const raw = item?.productId ?? item?.product_id;
  const n = raw != null && raw !== '' ? Number(raw) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : null;
}

/** Товары с полки для строки: сам товар/комплект и его комплектующие (комплект тоже может быть закреплён за ячейкой). */
function assemblyLinePickProductIds(item) {
  const linePid = assemblyLineProductId(item);
  const lines = item?.assemblyCompositionLines ?? item?.assembly_composition_lines;
  const compPids = Array.isArray(lines)
    ? lines
        .map((l) => Number(l?.productId ?? l?.product_id))
        .filter((n) => Number.isInteger(n) && n >= 1 && n !== linePid)
    : [];
  return [...new Set([...(linePid ? [linePid] : []), ...compPids])];
}

const ASSEMBLY_SORT_STORAGE_KEY = 'assembly.sort';
const ASSEMBLY_SORT_FIELDS = ['name', 'article', 'route'];

function readStoredAssemblySort() {
  try {
    const saved = JSON.parse(localStorage.getItem(ASSEMBLY_SORT_STORAGE_KEY) || 'null');
    if (saved && ASSEMBLY_SORT_FIELDS.includes(saved.field)) {
      return { field: saved.field, dir: saved.dir === 'desc' ? 'desc' : 'asc' };
    }
  } catch {
    /* ignore */
  }
  return { field: 'name', dir: 'asc' };
}

/** Части строки состава: название можно сделать ссылкой на карточку товара в MySell */
function assemblyCompositionParts(item, quantityOverride) {
  const externalId = String(item.offerId ?? item.orderLineId ?? '').trim();
  const name = item.productName || item.product_name || '—';
  const displayAttributeValue = String(
    item.displayAttributeValue ?? item.display_attribute_value ?? ''
  ).trim();
  const q = quantityOverride ?? item.quantity ?? 1;
  const productId = assemblyLineProductId(item);
  return {
    externalId,
    name,
    displayAttributeValue,
    q,
    productId,
    fallbackText: formatAssemblyCompositionLine({ ...item, quantity: q })
  };
}

function AssemblySessionPanel({
  currentOrderData,
  showScanStickerFinish,
  waitingForOrderLabel,
  finishScanSubmitting,
  onFinish,
  labelReadyByOrderId,
  onPrintLabel,
}) {
  if (!currentOrderData || !showScanStickerFinish) return null;
  return (
    <div className="assembly-current-order assembly-current-order--embedded">
      {showScanStickerFinish && (
        <div className="assembly-sticker-finish">
          <p className="assembly-ready-text">
            {waitingForOrderLabel
              ? 'Все позиции отсканированы. Загружаем этикетку с маркетплейса — сборка начнётся автоматически, как только стикер будет готов.'
              : finishScanSubmitting
                ? 'Все позиции отсканированы. Отмечаем собранным и отправляем этикетку на печать…'
                : 'Все позиции отсканированы. Этикетка отправляется в печать автоматически…'}
          </p>
          {waitingForOrderLabel && currentOrderData.order && (
            <p
              className="assembly-label-wait-hint"
              style={{ marginTop: 8, fontSize: '0.92rem', opacity: 0.9 }}
            >
              {labelNotReadyAssemblyMessage(currentOrderData.order.marketplace)}
            </p>
          )}
          <div
            style={{ marginTop: 12, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}
          >
            <Button
              variant="primary"
              onClick={() => void onFinish()}
              disabled={finishScanSubmitting || waitingForOrderLabel}
              title={waitingForOrderLabel ? 'Дождитесь загрузки этикетки' : undefined}
            >
              {finishScanSubmitting
                ? '…'
                : waitingForOrderLabel
                  ? 'Ожидание этикетки…'
                  : 'Завершить сборку и напечатать'}
            </Button>
            {labelReadyByOrderId?.[String(currentOrderData.order.orderId)] === true && (
              <button
                type="button"
                className="assembly-label-link assembly-label-link-inline"
                title="Только печать этикетки (без смены статуса)"
                aria-label="Печать этикетки заказа"
                disabled={finishScanSubmitting}
                onClick={() => onPrintLabel(currentOrderData.order.orderId)}
              >
                <OrderLabelIcon size={20} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Остатки «на полке» по товару и складу. cache — общий для обеих карточек: заказ, переехавший
 * вправо после сборки, сразу показывает известный остаток, свежий подтягивается в фоне.
 * cache.generation растёт при локальной правке кеша — ответы, запрошенные раньше, не затирают её.
 */
function useAssemblyHintStock(recommendation, epoch, cache) {
  const [stock, setStock] = useState(null);
  const productId = recommendation?.productId;
  const warehouseId = recommendation?.warehouseId;
  useEffect(() => {
    let cancelled = false;
    if (!productId || !warehouseId) {
      setStock(null);
      return undefined;
    }
    const key = `${productId}|${warehouseId}`;
    setStock(cache.entries.get(key) ?? null);
    const generation = cache.generation;
    stockMovementsApi
      .getWarehouseStock(productId, warehouseId)
      .then((data) => {
        if (cancelled || generation !== cache.generation) return;
        const next = data && typeof data === 'object' ? data : { quantity: 0 };
        cache.entries.set(key, next);
        setStock(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [productId, warehouseId, epoch, cache]);
  return { stock };
}

/** Раскрытая карточка собранного заказа — тот же вид, что у собираемого. */
function CollectedOrderCard({
  group,
  mpDisplay,
  stockEpoch,
  stockCache,
  onPrint,
  assembledBy = '',
}) {
  const recommendation = useMemo(() => buildAssemblyNextRecommendation(group), [group]);
  const { stock } = useAssemblyHintStock(recommendation, stockEpoch, stockCache);
  const productIds = useMemo(() => {
    const ids = [];
    if (!recommendation) return ids;
    const items =
      Array.isArray(recommendation.items) && recommendation.items.length > 0
        ? recommendation.items
        : [recommendation];
    for (const item of items) {
      ids.push(item.productId);
      for (const c of item.components || []) ids.push(c.productId ?? c.product_id);
    }
    for (const c of stock?.components || []) ids.push(c.productId);
    return ids;
  }, [recommendation, stock]);
  const { addressFor } = useProductAddresses(productIds);
  const orderId =
    recommendation?.order?.orderId != null ? String(recommendation.order.orderId) : '';
  const when = formatCollectedFeedTime(group?.primary?.assembledAt);
  return (
    <div className="assembly-stage__current assembly-feed__card">
      <AssemblyHintCard
        readable
        label={when}
        recommendation={recommendation}
        hintStock={stock}
        mpDisplay={mpDisplay}
        showPacking
        addressFor={addressFor}
        assembledBy={assembledBy}
        stickerAction={
          orderId ? (
            <button
              type="button"
              className="assembly-label-link assembly-label-link-inline"
              title="Печать этикетки заказа"
              aria-label="Печать этикетки заказа"
              onClick={() => onPrint(orderId)}
            >
              <OrderLabelIcon size={18} />
            </button>
          ) : null
        }
      />
    </div>
  );
}

export function Assembly() {
  const { enabled: chestnyZnakEnabled } = useChestnyZnakEnabled();
  const [assemblyOrders, setAssemblyOrders] = useState([]);
  const [collectedOrders, setCollectedOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [marketplaceFilter, setMarketplaceFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [assemblySearch, setAssemblySearch] = useState('');
  const [sortField, setSortField] = useState(() => readStoredAssemblySort().field); // 'name' | 'article' | 'route'
  const [sortDir, setSortDir] = useState(() => readStoredAssemblySort().dir); // 'asc' | 'desc'
  useEffect(() => {
    try {
      localStorage.setItem(ASSEMBLY_SORT_STORAGE_KEY, JSON.stringify({ field: sortField, dir: sortDir }));
    } catch {
      /* ignore */
    }
  }, [sortField, sortDir]);
  const [scanLoading, setScanLoading] = useState(false);
  const [scanError, setScanError] = useState(null);
  const [currentOrderData, setCurrentOrderData] = useState(null); // { order, product, orderItems }
  const [currentOrderKey, setCurrentOrderKey] = useState(''); // marketplace|orderId или marketplace|g:groupId
  const [routeOpen, setRouteOpen] = useState(false);
  const [routeReady, setRouteReady] = useState(false);
  // Счётчики сканов по строкам состава (assemblyLineScanKey) или по productId, если состав пуст
  const [scannedQuantities, setScannedQuantities] = useState(() => ({}));
  /** Снято с полки в текущей сессии: productId → шт (комплект целиком или комплектующие). */
  const [pickedQuantities, setPickedQuantities] = useState(() => ({}));
  const [returnToNewLoadingKey, setReturnToNewLoadingKey] = useState('');
  const [finishScanSubmitting, setFinishScanSubmitting] = useState(false);
  /** URL локального Print Helper для тихой печати (с сервера или из env) — один билд для всех ПК */
  const [printHelperUrl, setPrintHelperUrl] = useState(PRINT_HELPER_URL_DEFAULT);
  const [labelPrintError, setLabelPrintError] = useState(null);
  useToastMessage(error, 'error');
  useToastMessage(scanError, 'error');
  useToastMessage(labelPrintError, 'error');
  /** orderId -> true, если файл этикетки уже загружен на сервер (можно показывать иконку печати) */
  const [labelReadyByOrderId, setLabelReadyByOrderId] = useState(() => ({}));
  /** Почему этикетка/стикер не получены (с сервера) — подсказка на кнопке с часами. */
  const [labelErrorByOrderId, setLabelErrorByOrderId] = useState(() => ({}));
  const [stickerRefreshingId, setStickerRefreshingId] = useState('');
  const [ordersAutoSyncPaused, setOrdersAutoSyncPaused] = useState(false);
  /** Остаток на складе рекомендации (следующий к сборке) */
  const [nextStockEpoch, setNextStockEpoch] = useState(0);
  const stockCacheRef = useRef({ entries: new Map(), generation: 0 });
  const [lastAssembledGroup, setLastAssembledGroup] = useState(null);
  /** Ключ группы, собранной последней на этой странице (скан или кнопка в таблице). */
  const [lastCollectedKey, setLastCollectedKey] = useState('');
  /** На 3 секунды вместо собираемого показывается последний собранный. */
  const [openCollectedKeys, setOpenCollectedKeys] = useState(() => new Set());
  const barcodeInputRef = useRef(null);
  const doSearchRef = useRef(async () => {});
  const orderKeyRef = useRef('');
  const currentOrderDataRef = useRef(null);
  const scannedQuantitiesRef = useRef({});
  const pickedQuantitiesRef = useRef({});
  /** Порядок строк таблицы сборки — при скане берём первый заказ из неё с этим товаром */
  const assemblyListOrderRef = useRef([]);
  /** Группы очереди — для пересборки комплекта из уже отсканированных + нового SKU */
  const assemblyTableGroupsRef = useRef([]);
  /** Группа на левой карточке — приоритет при первом скане общего SKU */
  const assemblyQueueHeadRef = useRef(null);
  const markedCollectedKeyRef = useRef('');
  const autoFinishKeyRef = useRef('');
  /** Пока идёт markCollected + печать — игнорируем сканы (иначе сканер шлёт второй ввод и открывается чужой заказ с тем же товаром → вторая этикетка). */
  const printingFlowRef = useRef(false);
  const scanLoadingRef = useRef(false);
  const collectedFeedRef = useRef(null);
  const collectedFeedStickRef = useRef(true);
  const stickerFetchTriedRef = useRef(new Set());
  const labelCheckedAtRef = useRef(new Map());
  const [labelRecheckTick, setLabelRecheckTick] = useState(0);
  orderKeyRef.current = currentOrderKey;
  currentOrderDataRef.current = currentOrderData;
  scannedQuantitiesRef.current = scannedQuantities;
  pickedQuantitiesRef.current = pickedQuantities;
  scanLoadingRef.current = scanLoading;

  const loadOrders = useCallback(async ({ silent = false } = {}) => {
    try {
      if (!silent) setLoading(true);
      setError(null);
      const [assemblyResponse, collectedResponse] = await Promise.all([
        ordersApi.getAll({ status: 'in_assembly', limit: 500, skipAutoReserve: '1' }),
        ordersApi.getAll({ status: 'assembled', limit: 200, skipAutoReserve: '1' }),
      ]);
      const assemblyList = Array.isArray(assemblyResponse?.data) ? assemblyResponse.data : [];
      const collectedList = Array.isArray(collectedResponse?.data) ? collectedResponse.data : [];
      setAssemblyOrders(assemblyList);
      setCollectedOrders(collectedList);
      // Инициализируем иконки печати сразу из backend-поля hasLabel.
      const initialReady = {};
      for (const o of [...assemblyList, ...collectedList]) {
        const oid = o?.orderId ?? o?.order_id;
        if (oid == null || String(oid).trim() === '') continue;
        if (o?.hasLabel === true || o?.has_label === true) initialReady[String(oid)] = true;
      }
      if (Object.keys(initialReady).length > 0) {
        setLabelReadyByOrderId((prev) => ({ ...(prev || {}), ...initialReady }));
      }
    } catch (err) {
      console.error('Error loading assembly orders:', err);
      setError(err.message || 'Ошибка загрузки заказов');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOrders();
  }, [loadOrders]);

  useEffect(() => {
    if (!scanLoading && barcodeInputRef.current) {
      barcodeInputRef.current.focus();
    }
  }, [scanLoading, currentOrderData]);

  /** Через 3 с без действий пользователя — снова фокус в поле штрихкода (удобно для сканера). */
  useEffect(() => {
    const IDLE_MS = 3000;
    let timerId = null;

    const scheduleIdleFocus = () => {
      if (timerId) clearTimeout(timerId);
      timerId = setTimeout(() => {
        if (printingFlowRef.current || scanLoadingRef.current) return;
        const el = barcodeInputRef.current;
        if (el && !el.disabled) el.focus();
      }, IDLE_MS);
    };

    const onActivity = () => scheduleIdleFocus();
    const opts = { capture: true, passive: true };

    scheduleIdleFocus();

    window.addEventListener('mousedown', onActivity, opts);
    window.addEventListener('keydown', onActivity, opts);
    window.addEventListener('touchstart', onActivity, opts);

    return () => {
      if (timerId) clearTimeout(timerId);
      window.removeEventListener('mousedown', onActivity, opts);
      window.removeEventListener('keydown', onActivity, opts);
      window.removeEventListener('touchstart', onActivity, opts);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    ordersApi
      .getOrdersFbsSyncPause()
      .then((d) => {
        if (!cancelled) setOrdersAutoSyncPaused(Boolean(d?.paused));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Конфиг с сервера может переопределить URL помощника (если сервер вернул пусто — оставляем дефолт 127.0.0.1:9100)
  useEffect(() => {
    let cancelled = false;
    fetch(`${API_BASE.replace(/\/$/, '')}/config`)
      .then((r) => r.json())
      .then((body) => {
        if (cancelled || !body?.ok) return;
        const url = (body.data?.printHelperUrl ?? '').trim();
        setPrintHelperUrl(url || PRINT_HELPER_URL_DEFAULT);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Как только заказ открыт на сборке — прогреваем этикетку в фоне (к завершению скана файл уже в кэше).
  useEffect(() => {
    const orderId = currentOrderData?.order?.orderId;
    if (!orderId) return;
    const id = String(orderId);
    api.get(`/orders/${encodeURIComponent(orderId)}/label/status`, { timeout: 45000 }).catch(() => {});
    api
      .get(`/orders/${encodeURIComponent(orderId)}/label`, {
        responseType: 'blob',
        timeout: PRINT_HELPER_FETCH_MS,
      })
      .then(() => {
        setLabelReadyByOrderId((prev) => ({ ...(prev || {}), [id]: true }));
      })
      .catch(() => {});
  }, [currentOrderData?.order?.orderId]);

  /** Ответ label/status | label/refresh: готовность этикетки, номер стикера, причина неудачи. */
  const applyLabelStatus = useCallback((id, payload) => {
    const exists = payload?.exists === true;
    const stickerNumber =
      payload?.stickerNumber != null && String(payload.stickerNumber).trim() !== ''
        ? String(payload.stickerNumber).trim()
        : null;
    const error = payload?.error ? String(payload.error) : '';
    if (exists) {
      setLabelReadyByOrderId((prev) => ({ ...(prev || {}), [id]: true }));
    }
    setLabelErrorByOrderId((prev) => {
      if ((prev?.[id] || '') === error) return prev;
      const next = { ...(prev || {}) };
      if (error) next[id] = error;
      else delete next[id];
      return next;
    });
    if (!stickerNumber) return;
    const patchSticker = (o) => {
      if (!o) return o;
      if (String(o.orderId ?? o.order_id ?? '') !== id) return o;
      const cur = String(o.assemblyStickerNumber ?? o.assembly_sticker_number ?? '').trim();
      if (cur === stickerNumber) return o;
      return { ...o, assemblyStickerNumber: stickerNumber, assembly_sticker_number: stickerNumber };
    };
    setAssemblyOrders((prev) => (Array.isArray(prev) ? prev.map(patchSticker) : prev));
    setCollectedOrders((prev) => (Array.isArray(prev) ? prev.map(patchSticker) : prev));
    setCurrentOrderData((prev) => {
      if (!prev?.order) return prev;
      const nextOrder = patchSticker(prev.order);
      return nextOrder === prev.order ? prev : { ...prev, order: nextOrder };
    });
  }, []);

  /** Кнопка с часами: принудительно запросить этикетку и стикер (WB — заодно дотолкнуть поставку). */
  const refreshOrderSticker = useCallback(
    async (orderId) => {
      const id = String(orderId ?? '').trim();
      if (!id || stickerRefreshingId) return;
      setStickerRefreshingId(id);
      try {
        const r = await api.post(`/orders/${encodeURIComponent(id)}/label/refresh`, {}, { timeout: 90000 });
        const payload = r?.data?.data ?? r?.data ?? {};
        applyLabelStatus(id, payload);
        labelCheckedAtRef.current.set(id, Date.now());
        if (!payload.stickerNumber && payload.error) {
          setLabelPrintError(`Стикер не получен: ${payload.error}`);
          setTimeout(() => setLabelPrintError(null), 12000);
        }
      } catch (err) {
        const msg = err?.response?.data?.message || err?.message || 'Не удалось обновить стикер';
        setLabelErrorByOrderId((prev) => ({ ...(prev || {}), [id]: msg }));
        setLabelPrintError(`Стикер не получен: ${msg}`);
        setTimeout(() => setLabelPrintError(null), 12000);
      } finally {
        setStickerRefreshingId('');
      }
    },
    [applyLabelStatus, stickerRefreshingId]
  );

  // Фоновая проверка: показываем иконку печати только если файл этикетки уже кэширован на сервере.
  useEffect(() => {
    const ordersById = new Map();
    const addOrder = (o) => {
      const oid = o?.orderId ?? o?.order_id;
      if (oid != null && String(oid).trim() !== '') ordersById.set(String(oid), o);
    };
    for (const o of assemblyOrders || []) addOrder(o);
    for (const o of collectedOrders || []) addOrder(o);
    if (currentOrderData?.order) addOrder(currentOrderData.order);

    // Номер стикера Ozon приходит только из label/status — запрашиваем и при готовой этикетке (один раз).
    // Каждый статус запускает на сервере загрузку у маркетплейса — не чаще раза в LABEL_RECHECK_MS на заказ.
    const now = Date.now();
    const toFetch = [];
    for (const [id, o] of ordersById) {
      const needSticker = ozonStickerMissing(o) && !stickerFetchTriedRef.current.has(id);
      const noSticker =
        isAssemblyLikeStatus(o.status) &&
        !orderHasAssemblySticker(o, { labelReady: labelReadyByOrderId?.[id] === true });
      if (labelReadyByOrderId?.[id] === true && !needSticker && !noSticker) continue;
      if (!needSticker && now - (labelCheckedAtRef.current.get(id) || 0) < LABEL_RECHECK_MS) continue;
      toFetch.push(id);
    }
    if (toFetch.length === 0) return;

    let cancelled = false;
    const ac = new AbortController();

    // Ограничим количество параллельных запросов, чтобы не ловить 429 на WB.
    const limit = 12;
    const runChunk = async (id) => {
      labelCheckedAtRef.current.set(id, Date.now());
      try {
        const r = await api.get(`/orders/${encodeURIComponent(id)}/label/status`, {
          timeout: 15000,
          signal: ac.signal,
        });
        stickerFetchTriedRef.current.add(id);
        if (cancelled) return;
        applyLabelStatus(id, r?.data?.data ?? r?.data ?? {});
      } catch {
        if (ac.signal.aborted) labelCheckedAtRef.current.delete(id);
        else stickerFetchTriedRef.current.add(id);
      }
    };

    const run = async () => {
      for (let i = 0; i < toFetch.length; i += limit) {
        const chunk = toFetch.slice(i, i + limit);
        await Promise.all(chunk.map((id) => runChunk(id)));
        if (cancelled) return;
      }
    };

    run();

    return () => {
      cancelled = true;
      try { ac.abort(); } catch { /* ignore */ }
    };
  }, [assemblyOrders, collectedOrders, currentOrderData?.order, labelReadyByOrderId, labelRecheckTick, applyLabelStatus]);

  useEffect(() => {
    const t = setInterval(() => setLabelRecheckTick((n) => n + 1), LABEL_RECHECK_MS);
    return () => clearInterval(t);
  }, []);

  const waitLabelCachedOnServer = useCallback(async (orderId, { maxMs = LABEL_STATUS_POLL_MS } = {}) => {
    const path = `/orders/${encodeURIComponent(orderId)}/label/status`;
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      try {
        const r = await api.get(path, { timeout: 5000 });
        if (r?.data?.data?.exists === true || r?.data?.exists === true) return true;
      } catch {
        /* ignore */
      }
      await new Promise((resolve) => setTimeout(resolve, LABEL_STATUS_POLL_INTERVAL_MS));
    }
    return false;
  }, []);

  /**
   * Та же логика, что после «заказ собран»: Print Helper (тихая печать) или страница /label/print с window.print().
   * Раньше иконка вела на /label (только файл в вкладке — без диалога печати).
   */
  const requestLabelPrint = useCallback(async (orderId, { labelAlreadyCached = false, skipBrowserWarm = false } = {}) => {
    const id = orderId != null ? String(orderId) : '';
    if (!id) return;
    // Печать через фронтовую страницу: она умеет скачивать этикетку с Authorization: Bearer из localStorage.
    const labelPrintPageUrl = `/print/label/${encodeURIComponent(id)}`;
    const labelFileUrl = `${API_BASE}/orders/${encodeURIComponent(id)}/label`;
    const labelFilePath = `/orders/${encodeURIComponent(id)}/label`;

    // Если печатаем через страницу /label/print (без локального helper),
    // лучше открыть вкладку синхронно по клику — иначе браузер может заблокировать window.print().
    let printWindow = null;

    // Print Helper (127.0.0.1) должен получить абсолютный URL до этикетки на сервере.
    const labelFileUrlAbs = (() => {
      try {
        return new URL(labelFileUrl, window.location.origin).toString();
      } catch {
        return labelFileUrl;
      }
    })();

    const secureContext = typeof window !== 'undefined' ? Boolean(window.isSecureContext) : false;
    const base = (printHelperUrl || PRINT_HELPER_URL_DEFAULT || '').trim().replace(/\/$/, '');
    // HTTPS: fetch на 127.0.0.1. HTTP (IP): fetch режет Private Network Access — зовём helper навигацией.
    const willUseHelperFetch = Boolean(base) && secureContext;
    const willUseHelperNavigate = Boolean(base) && !secureContext;
    const willUseHelper = willUseHelperFetch || willUseHelperNavigate;
    if (!willUseHelper) {
      try {
        printWindow = window.open('about:blank', '_blank', 'noopener,noreferrer');
      } catch {
        printWindow = null;
      }
    }

    let warmedBlob = null;
    // HTTP (navigate): Print Helper сам качает PDF — warm в браузере можно пропустить.
    // HTTPS (fetch): всегда прогреваем через api с Bearer и шлём POST blob — иначе Chrome PNA /
    // labelUrl+access_token часто валятся → ложный fallback с окном печати Windows.
    const canSkipBrowserWarm = willUseHelperNavigate && (labelAlreadyCached || skipBrowserWarm);
    if (!canSkipBrowserWarm) {
      try {
        let status = 0;
        let msg = '';
        await waitLabelCachedOnServer(id);
        const warmAc = new AbortController();
        const warmT = setTimeout(() => warmAc.abort(), PRINT_HELPER_FETCH_MS);
        try {
          try {
            const warmRes = await api.get(labelFilePath, {
              responseType: 'blob',
              timeout: PRINT_HELPER_FETCH_MS,
              headers: { Accept: '*/*' },
              signal: warmAc.signal
            });
            status = 200;
            warmedBlob = warmRes?.data instanceof Blob ? warmRes.data : null;
          } catch (e) {
            status = e?.response?.status || 0;
            const data = e?.response?.data;
            if (typeof Blob !== 'undefined' && data instanceof Blob) {
              try {
                const text = await data.text();
                try {
                  const j = text ? JSON.parse(text) : null;
                  msg = j?.message || j?.error || '';
                } catch {
                  msg = text || '';
                }
                msg = String(msg || '').trim();
              } catch {
                msg = '';
              }
            }
            if (!msg) msg = e?.response?.data?.message || e?.response?.data?.error || e?.message || '';
          }

          if (status !== 200) {
            const baseMsg =
              status === 409
                ? 'Этикетка ещё не готова или недоступна для этого заказа.'
                : status === 429
                  ? 'Слишком много запросов к этикеткам/синхронизации. Подождите и повторите.'
                  : status === 404
                    ? 'Этикетка для заказа не найдена.'
                    : status
                      ? `Не удалось получить этикетку (HTTP ${status}).`
                      : 'Не удалось получить этикетку (сеть/таймаут).';
            const detail = msg ? ` ${String(msg).trim()}` : '';
            setLabelPrintError(`${baseMsg}${detail}`);
            setTimeout(() => setLabelPrintError(null), 12000);
            try {
              if (printWindow && !printWindow.closed) printWindow.close();
            } catch {
              /* ignore */
            }
            return;
          }
        } finally {
          clearTimeout(warmT);
        }
      } catch {
        setLabelPrintError(
          'Таймаут/сбой сети при загрузке этикетки. Подождите и попробуйте ещё раз.'
        );
        setTimeout(() => setLabelPrintError(null), 12000);
        try {
          if (printWindow && !printWindow.closed) printWindow.close();
        } catch {
          /* ignore */
        }
        return;
      }
    }

    if (!willUseHelper) {
      try {
        if (printWindow && !printWindow.closed) {
          printWindow.location.href = labelPrintPageUrl;
          return;
        }
      } catch {
        /* ignore */
      }
      openLabelPrintFallbackPage(labelPrintPageUrl);
      return;
    }

    if (skipBrowserWarm && willUseHelper && !labelAlreadyCached) {
      const ready = await waitLabelCachedOnServer(id);
      if (!ready) {
        setLabelPrintError(
          'Этикетка ещё формируется на маркетплейсе. Повторите печать через несколько секунд.'
        );
        setTimeout(() => setLabelPrintError(null), 12000);
        return;
      }
      setLabelReadyByOrderId((prev) => ({ ...(prev || {}), [id]: true }));
    }

    setLabelPrintError(null);
    const labelSize = getStoredLabelSize();
    let accessToken = '';
    try {
      accessToken = localStorage.getItem('token') || '';
    } catch {
      accessToken = '';
    }
    const labelUrlForHelper = appendAccessTokenToUrl(labelFileUrlAbs, accessToken);

    const health = willUseHelperFetch
      ? await fetchPrintHelperHealth(base)
      : { ok: false, message: 'HTTP-сайт' };

    if (willUseHelperNavigate) {
      const nav = printViaPrintHelperNavigation({
        printHelperUrl: base,
        kind: 'order',
        labelUrl: labelUrlForHelper,
        orderId: id,
        labelSize,
      });
      if (nav.ok) return;
      setLabelPrintError(
        `${nav.message || 'Print Helper недоступен'}. Сайт открыт по HTTP — для тихой печати нужен запущенный erm-print-helper. Открыт диалог браузера.`
      );
      setTimeout(() => setLabelPrintError(null), 12000);
      openLabelPrintFallbackPage(labelPrintPageUrl);
      return;
    }

    let printed = { ok: false, message: '' };
    if (warmedBlob && warmedBlob.size > 0) {
      printed = await printViaPrintHelper({
        printHelperUrl: base,
        kind: 'order',
        pdfBuffer: warmedBlob,
        orderId: id,
        labelSize,
        timeoutMs: 60000,
      });
    }
    if (!printed.ok) {
      printed = await printViaPrintHelper({
        printHelperUrl: base,
        kind: 'order',
        labelUrl: labelUrlForHelper,
        orderId: id,
        labelSize,
        timeoutMs: 60000,
      });
    }
    if (printed.ok) return;

    const msg = printed.message || health.message || 'Print Helper не ответил';
    const helperUp = health.ok === true;
    const helperDown =
      !helperUp &&
      /недоступен|failed to fetch|networkerror|load failed|econnrefused|таймаут print helper|print helper не ответил/i.test(
        String(msg)
      );

    // Helper в трее, но печать не прошла — не открываем window.print() (это и есть «окно печати»).
    if (helperUp) {
      const sumatraHint =
        health.sumatraFound === false
          ? ' SumatraPDF не найден — переустановите Print Helper.'
          : '';
      setLabelPrintError(
        `Тихая печать не удалась: ${msg}.${sumatraHint} Проверьте принтер в «Настройки → Этикетки» (не «Print to PDF»).`
      );
      setTimeout(() => setLabelPrintError(null), 16000);
      return;
    }

    if (String(msg).includes('Этикетка') || String(msg).includes('загружена')) {
      setLabelPrintError('Этикетка для заказа не загружена. Запущена печать со страницы этикетки.');
      setTimeout(() => setLabelPrintError(null), 8000);
    } else if (helperDown) {
      setLabelPrintError(
        'Print Helper не отвечает — открыто окно печати браузера. Запустите erm-print-helper из трея/меню Пуск.'
      );
      setTimeout(() => setLabelPrintError(null), 16000);
    } else {
      setLabelPrintError(`${msg}. Запущена печать со страницы этикетки.`);
      setTimeout(() => setLabelPrintError(null), 10000);
    }
    openLabelPrintFallbackPage(labelPrintPageUrl);
  }, [printHelperUrl, waitLabelCachedOnServer]);

  /** Отметка «Собран» + печать этикетки (общая для скана и таблицы). */
  const runMarkCollectedFlow = useCallback(
    async (
      marketplace,
      orderId,
      stickerRaw = null,
      { afterSuccess, order: orderHint = null, pickedItems = null } = {}
    ) => {
      const trimmed = stickerRaw != null ? String(stickerRaw).trim() : '';
      const oid = orderId != null ? String(orderId) : '';
      const orderForLabel =
        orderHint ||
        assemblyOrders.find((o) => String(o.orderId ?? o.order_id) === oid) ||
        collectedOrders.find((o) => String(o.orderId ?? o.order_id) === oid) ||
        currentOrderData?.order;
      printingFlowRef.current = true;
      try {
        if (orderForLabel && orderRequiresMarketplaceLabel(orderForLabel)) {
          let ready = labelReadyByOrderId?.[oid] === true;
          if (!ready) {
            ready = await waitLabelCachedOnServer(oid, { maxMs: 90000 });
            if (ready) {
              setLabelReadyByOrderId((prev) => ({ ...(prev || {}), [oid]: true }));
            }
          }
          if (!ready) {
            setLabelPrintError(labelNotReadyAssemblyMessage(orderForLabel.marketplace));
            setTimeout(() => setLabelPrintError(null), 15000);
            return false;
          }
        }
        const collected = await assemblyApi.markCollected(marketplace, orderId, trimmed || null, {
          pickedItems,
        });
        afterSuccess?.(trimmed || null);
        if (Array.isArray(pickedItems) && pickedItems.length) {
          const picked = {};
          for (const p of pickedItems) picked[Number(p.productId)] = Number(p.quantity) || 0;
          const orderWh = Number(orderForLabel?.warehouseId ?? orderForLabel?.warehouse_id);
          const cache = stockCacheRef.current;
          cache.generation += 1;
          for (const [key, s] of cache.entries) {
            const [pid, wh] = key.split('|').map(Number);
            if (Number.isFinite(orderWh) && orderWh > 0 && wh !== orderWh) continue;
            cache.entries.set(key, applyPickedToStock(s, pid, picked));
          }
        }
        setNextStockEpoch((n) => n + 1);
        void loadOrders({ silent: true });
        const labelCached =
          labelReadyByOrderId?.[oid] === true || collected?.labelReady === true;
        if (collected?.labelReady === true) {
          setLabelReadyByOrderId((prev) => ({ ...(prev || {}), [oid]: true }));
        }
        void requestLabelPrint(orderId, {
          labelAlreadyCached: labelCached,
          skipBrowserWarm: true
        }).finally(() => {
          setTimeout(() => {
            printingFlowRef.current = false;
            setTimeout(() => barcodeInputRef.current?.focus(), 50);
          }, 300);
        });
        return true;
      } catch (err) {
        printingFlowRef.current = false;
        const msg =
          err?.response?.data?.message ||
          err?.message ||
          'Не удалось отметить заказ собранным — печать не запускалась.';
        setLabelPrintError(msg);
        setTimeout(() => setLabelPrintError(null), 12000);
        return false;
      }
    },
    [loadOrders, requestLabelPrint, labelReadyByOrderId, waitLabelCachedOnServer, assemblyOrders, collectedOrders, currentOrderData?.order]
  );

  useEffect(() => {
    setFinishScanSubmitting(false);
  }, [currentOrderKey]);

  /** Смена фильтра МП сбрасывает текущую сессию скана, если заказ не подходит. */
  useEffect(() => {
    if (!currentOrderData?.order) return;
    if (marketplaceFilter === 'all') return;
    if (normMarketplace(currentOrderData.order) === marketplaceFilter) return;
    setCurrentOrderData(null);
    setCurrentOrderKey('');
    setScannedQuantities({});
    setPickedQuantities({});
    markedCollectedKeyRef.current = '';
    autoFinishKeyRef.current = '';
    // eslint-disable-next-line react-hooks/exhaustive-deps -- реагируем на смену фильтра и ключа заказа
  }, [marketplaceFilter, currentOrderKey]);

  const doSearch = async (barcode) => {
    const trimmed = (barcode || '').trim();
    if (trimmed.length < 2) return;
    if (printingFlowRef.current) return;
    if (scanLoadingRef.current) return;
    scanLoadingRef.current = true;
    setScanError(null);
    setScanLoading(true);
    setOpenCollectedKeys(new Set());
    try {
      const cur = currentOrderDataRef.current;
      const qty = scannedQuantitiesRef.current || {};
      const curItems = cur?.orderItems || [];
      const preferIncomplete =
        !!cur?.order?.orderId &&
        ((curItems.length > 0 && !isAssemblyCompositionComplete(curItems, qty)) ||
          (curItems.length === 0 &&
            String(cur.order?.status ?? '').toLowerCase() !== 'assembled'));

      const queueHead = assemblyQueueHeadRef.current;
      const listOrder = prioritizeAssemblyListOrder(
        assemblyListOrderRef.current,
        !preferIncomplete ? queueHead : null
      );
      const headOrderId = String(
        queueHead?.primary?.orderId ?? queueHead?.primary?.order_id ?? ''
      ).trim();
      const headMarketplace = queueHead?.primary
        ? normMarketplace(queueHead.primary) || undefined
        : undefined;

      const findByBarcode = (prefer) =>
        assemblyApi.findOrderByBarcode(trimmed, {
          marketplace: marketplaceFilter,
          listOrder,
          ...(prefer?.orderId
            ? {
                preferOrderId: String(prefer.orderId),
                preferMarketplace: prefer.marketplace || undefined,
              }
            : {}),
        });

      let data;
      /** productId уже снятых с полки — перенос на другой комплект (A+B → A+C). */
      let rematchSeedPids = null;
      if (preferIncomplete) {
        try {
          data = await findByBarcode({
            orderId: String(cur.order.orderId),
            marketplace: normMarketplace(cur.order) || undefined,
          });
        } catch (preferErr) {
          // Штрихкод не из текущего комплекта — ищем другой заказ / комплект в очереди.
          if (preferErr?.response?.status === 409) {
            data = await findByBarcode(null);
          } else {
            throw preferErr;
          }
        }
      } else if (headOrderId) {
        // Первый скан: сначала карточка «Следующий», чтобы общий SKU не открыл другой комплект.
        // Если товар не из рекомендованного заказа — открываем заказ из очереди с этим товаром.
        try {
          data = await findByBarcode({
            orderId: headOrderId,
            marketplace: headMarketplace,
          });
        } catch (preferErr) {
          if (preferErr?.response?.status === 409) {
            data = await findByBarcode(null);
          } else {
            throw preferErr;
          }
        }
      } else {
        data = await findByBarcode(null);
      }
      if (data?.order && data?.product) {
        if (
          marketplaceFilter !== 'all' &&
          normMarketplace(data.order) !== marketplaceFilter
        ) {
          clearScanField(barcodeInputRef.current);
          setScanError(
            'Заказ относится к другому маркетплейсу. Сбросьте фильтр или выберите нужный МП.'
          );
          playEventSound(SOUND_EVENTS.scan_error);
          return;
        }
        if (
          categoryFilter &&
          rowCategoryId(data.order) &&
          rowCategoryId(data.order) !== categoryFilter
        ) {
          clearScanField(barcodeInputRef.current);
          setScanError('Заказ из другой категории. Сбросьте фильтр или выберите нужную категорию.');
          playEventSound(SOUND_EVENTS.scan_error);
          return;
        }

        let order = data.order;
        let orderItems = data.orderItems || [];
        const apiKey = assemblyOrderSessionKey(order);
        const prevKey = orderKeyRef.current;

        // Незавершённая сессия: нужный SKU — остаёмся; иначе пробуем комплект из уже снятых + новый.
        if (preferIncomplete && curItems.length > 0 && cur?.order) {
          const stillNeeded = scannedProductStillNeededOnOrder(data.product, curItems, qty);
          if (stillNeeded) {
            order = cur.order;
            orderItems = curItems;
          } else {
            const onCurrentOrder =
              isKitSkuScanForOrder(data.product, curItems) ||
              isRootKitSkuScanForOrder(data.product, curItems) ||
              curItems.some((item) => orderItemMatchesScannedProduct(item, data.product));
            if (onCurrentOrder) {
              clearScanField(barcodeInputRef.current);
              setScanError(
                'Этот штрихкод уже отсканирован в текущем заказе. Отсканируйте оставшиеся позиции или сбросьте сессию.'
              );
              playEventSound(SOUND_EVENTS.scan_error);
              return;
            }

            const scannedIds = scannedProductIdsFromQuantities(curItems, qty);
            const required = new Set(scannedIds);
            const newPid = Number(data.product.id);
            if (Number.isInteger(newPid) && newPid > 0) required.add(newPid);
            const match = findAssemblyGroupMatchingProductIds(
              assemblyTableGroupsRef.current,
              required,
              { excludeKey: assemblyOrderSessionKey(cur.order) }
            );
            if (!match?.primary) {
              clearScanField(barcodeInputRef.current);
              setScanError(
                'Этот штрихкод не нужен в текущем заказе, и в очереди нет комплекта из уже отсканированных позиций. Дособерите текущий или сбросьте сессию.'
              );
              playEventSound(SOUND_EVENTS.scan_error);
              return;
            }

            const matchKey = match.key;
            if (assemblyOrderSessionKey(data.order) !== matchKey) {
              const matchOrderId = String(
                match.primary.orderId ?? match.primary.order_id ?? ''
              ).trim();
              data = await findByBarcode({
                orderId: matchOrderId,
                marketplace: normMarketplace(match.primary) || undefined,
              });
              if (!data?.order || !data?.product) {
                clearScanField(barcodeInputRef.current);
                setScanError('Не удалось открыть подобранный комплект по уже отсканированным товарам.');
                playEventSound(SOUND_EVENTS.scan_error);
                return;
              }
            }
            order = data.order;
            orderItems = data.orderItems || [];
            rematchSeedPids = scannedIds;
          }
        } else if (prevKey && apiKey !== prevKey && cur?.order && preferIncomplete) {
          const stillNeeded = shouldPreferCurrentAssemblyOrder(data.product, curItems, qty);
          const currentOpen =
            curItems.length > 0 && !isAssemblyCompositionComplete(curItems, qty);
          if (stillNeeded || currentOpen) {
            order = cur.order;
            orderItems = curItems;
            if (!stillNeeded && currentOpen) {
              clearScanField(barcodeInputRef.current);
              setScanError(
                'Этот штрихкод не нужен в текущем заказе. Дособерите текущий или сбросьте сессию.'
              );
              playEventSound(SOUND_EVENTS.scan_error);
              return;
            }
          }
        }

        playEventSound(SOUND_EVENTS.scan_ok);
        const newKey = assemblyOrderSessionKey(order);
        if (newKey !== prevKey) {
          markedCollectedKeyRef.current = '';
        }
        const isSameOrder = newKey === prevKey;
        setCurrentOrderData({ order, product: data.product, orderItems });
        setCurrentOrderKey(newKey);
        const qtyBase = isSameOrder
          ? qty
          : rematchSeedPids
            ? seedScannedQuantitiesForProductIds(orderItems, rematchSeedPids)
            : {};
        const scannedBefore = qtyBase;
        const scannedPidForKit = Number(data.product?.id);
        const kitUnits =
          Number(order.productId ?? order.product_id) === scannedPidForKit
            ? Number(order.quantity) || 1
            : 1;
        setScannedQuantities(() => applyAssemblyBarcodeScan(qtyBase, data.product, orderItems));
        const pickedBase = isSameOrder
          ? pickedQuantitiesRef.current || {}
          : rematchSeedPids
            ? Object.fromEntries(
                [...rematchSeedPids].map((pid) => {
                  const n = Number(pid);
                  return [n, Math.max(1, Number((pickedQuantitiesRef.current || {})[n]) || 1)];
                })
              )
            : {};
        setPickedQuantities(() =>
          applyAssemblyPickScan(pickedBase, data.product, orderItems, scannedBefore, {
            kitUnits,
          })
        );
        clearScanField(barcodeInputRef.current);
      } else {
        clearScanField(barcodeInputRef.current);
        setScanError('Заказ с таким штрихкодом не найден на сборке');
        playEventSound(SOUND_EVENTS.scan_error);
      }
    } catch (err) {
      const msg = err.response?.data?.message || err.message || 'Ошибка поиска заказа';
      setScanError(msg);
      clearScanField(barcodeInputRef.current);
      playEventSound(SOUND_EVENTS.scan_error);
    } finally {
      scanLoadingRef.current = false;
      setScanLoading(false);
    }
  };

  doSearchRef.current = doSearch;

  const handleAssemblyScan = useCallback((code) => {
    doSearchRef.current(code);
  }, []);

  // Позиции, по которым ещё не добрано: нужное количество минус отсканировано
  const remainingItems = useMemo(() => {
    if (!currentOrderData?.orderItems?.length) return [];
    const items = currentOrderData.orderItems;
    const result = [];
    items.forEach((item, idx) => {
      const need = item.quantity ?? 1;
      const scanned = scannedQtyForAssemblyLine(item, idx, scannedQuantities, items);
      const remaining = Math.max(0, need - scanned);
      if (remaining > 0) {
        result.push({ ...item, need, scanned, remaining });
      }
    });
    return result;
  }, [currentOrderData, scannedQuantities]);

  /** Все позиции состава с полями для отображения */
  const compositionLines = useMemo(() => {
    if (!currentOrderData?.orderItems?.length) return [];
    const items = currentOrderData.orderItems;
    return items.map((item, idx) => {
      const need = item.quantity ?? 1;
      const scanned = scannedQtyForAssemblyLine(item, idx, scannedQuantities, items);
      const remaining = Math.max(0, need - scanned);
      const parts = assemblyCompositionParts({ ...item, quantity: need }, need);
      return {
        key: assemblyLineScanKey(item, idx, items),
        ...parts,
        remaining,
        scanned
      };
    });
  }, [currentOrderData, scannedQuantities]);

  const isKitAssembly = useMemo(() => {
    const items = currentOrderData?.orderItems || [];
    if (items.length > 1) return true;
    if (items.some((i) => i.isKitComponent || i.isSubKitWhole || i.kitProductId || i.subKitProductId))
      return true;
    const needTotal = items.reduce((s, i) => s + (i.quantity ?? 1), 0);
    if (items.length === 1 && needTotal > 1) return true;
    const lineIds = items
      .map((i) => (i.orderLineId != null ? String(i.orderLineId).trim() : ''))
      .filter(Boolean);
    return lineIds.length > 1 && new Set(lineIds).size < lineIds.length;
  }, [currentOrderData]);

  const implicitSingleLineDone = useMemo(() => {
    if (isKitAssembly) return false;
    if (!currentOrderData?.order?.orderId || (currentOrderData.orderItems?.length ?? 0) > 0) return false;
    const need = currentOrderData.order.quantity ?? 1;
    const pid = Number(currentOrderData.product?.id);
    const pk = Number.isNaN(pid) ? currentOrderData.product?.id : pid;
    const scanned = scannedQuantities[pk] ?? 0;
    return scanned >= need;
  }, [currentOrderData, scannedQuantities, isKitAssembly]);

  const isOrderFullyCollected =
    !!currentOrderData?.order &&
    !!currentOrderKey &&
    ((currentOrderData.orderItems?.length ?? 0) > 0
      ? remainingItems.length === 0
      : implicitSingleLineDone);

  const showScanStickerFinish =
    isOrderFullyCollected &&
    String(currentOrderData?.order?.status ?? '').toLowerCase() !== 'assembled';

  const currentOrderLabelReady =
    !currentOrderData?.order ||
    !orderRequiresMarketplaceLabel(currentOrderData.order) ||
    labelReadyByOrderId?.[String(currentOrderData.order.orderId)] === true;

  const waitingForOrderLabel =
    showScanStickerFinish &&
    currentOrderData?.order &&
    orderRequiresMarketplaceLabel(currentOrderData.order) &&
    !currentOrderLabelReady;

  // Пока ждём этикетку — опрашиваем статус чаще, чем фоновый список.
  useEffect(() => {
    if (!waitingForOrderLabel || !currentOrderData?.order?.orderId) return undefined;
    const oid = String(currentOrderData.order.orderId);
    let cancelled = false;
    const tick = async () => {
      try {
        const r = await api.get(`/orders/${encodeURIComponent(oid)}/label/status`, { timeout: 20000 });
        const exists = r?.data?.data?.exists === true || r?.data?.exists === true;
        if (exists && !cancelled) {
          setLabelReadyByOrderId((prev) => ({ ...(prev || {}), [oid]: true }));
        }
      } catch {
        /* ignore */
      }
    };
    tick();
    const id = setInterval(tick, 2000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [waitingForOrderLabel, currentOrderData?.order?.orderId]);

  // Автозавершение скан-сборки: все позиции отсканированы и этикетка на сервере → печать.
  useEffect(() => {
    if (!showScanStickerFinish || !currentOrderLabelReady) return;
    if (!currentOrderData?.order || !currentOrderKey) return;
    if (finishScanSubmitting || printingFlowRef.current) return;
    if (markedCollectedKeyRef.current === currentOrderKey) return;
    if (autoFinishKeyRef.current === currentOrderKey) return;
    autoFinishKeyRef.current = currentOrderKey;
    setTimeout(() => {
      // best effort: если пользователь успел сменить заказ — не запускаем
      if (autoFinishKeyRef.current !== currentOrderKey) return;
      void handleFinishScanAssembly();
    }, 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- намеренно не добавляем handleFinishScanAssembly (не stable)
  }, [showScanStickerFinish, currentOrderLabelReady, currentOrderKey, currentOrderData?.order, finishScanSubmitting]);

  const handleFinishScanAssembly = async () => {
    if (!currentOrderData?.order || !currentOrderKey || finishScanSubmitting) return;
    if (
      marketplaceFilter !== 'all' &&
      normMarketplace(currentOrderData.order) !== marketplaceFilter
    ) {
      setScanError(
        'Заказ относится к другому маркетплейсу. Сбросьте фильтр или выберите нужный МП.'
      );
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    const { marketplace, orderId } = currentOrderData.order;
    setFinishScanSubmitting(true);
    try {
      await runMarkCollectedFlow(marketplace, orderId, currentOrderData?.order?.assemblyStickerNumber ?? null, {
        pickedItems: assemblyPickedItemsList(pickedQuantitiesRef.current),
        afterSuccess: () => {
          markedCollectedKeyRef.current = currentOrderKey;
          setLastCollectedKey(currentOrderKey);
          setCurrentOrderData((prev) =>
            prev
              ? {
                  ...prev,
                  order: {
                    ...prev.order,
                    status: 'assembled',
                  }
                }
              : null
          );
        }
      });
    } finally {
      setFinishScanSubmitting(false);
    }
  };

  const handleClearCurrentOrder = () => {
    printingFlowRef.current = false;
    setCurrentOrderData(null);
    setCurrentOrderKey('');
    setScannedQuantities({});
    setPickedQuantities({});
    markedCollectedKeyRef.current = '';
    autoFinishKeyRef.current = '';
    setScanError(null);
    clearScanField(barcodeInputRef.current);
    if (barcodeInputRef.current) barcodeInputRef.current.focus();
  };

  const handleReturnToNew = async (marketplace, orderId, orderGroupId) => {
    const key = assemblyOrderSessionKey({ marketplace, orderId, orderGroupId });
    try {
      setReturnToNewLoadingKey(key);
      await ordersApi.returnToNew(marketplace, orderId);
      await loadOrders({ silent: true });
      setNextStockEpoch((n) => n + 1);
      if (currentOrderKey === key) handleClearCurrentOrder();
    } catch (e) {
      console.error('Ошибка возврата в «Новый»:', e);
    } finally {
      setReturnToNewLoadingKey('');
    }
  };

  const handleManualAssembleFromTable = (o) => {
    const rowKey = assemblyOrderSessionKey(o);
    const marketplace = o.marketplace;
    const orderId = String(o.orderId ?? o.order_id ?? '').trim();
    if (!marketplace || !orderId) return;
    if (printingFlowRef.current) return;
    if (marketplaceFilter !== 'all' && normMarketplace(o) !== marketplaceFilter) {
      setLabelPrintError(
        'Сейчас выбран фильтр другого маркетплейса — этот заказ собрать нельзя.'
      );
      setTimeout(() => setLabelPrintError(null), 8000);
      return;
    }
    if (orderRequiresMarketplaceLabel(o) && labelReadyByOrderId?.[orderId] !== true) {
      setLabelPrintError(labelNotReadyAssemblyMessage(o.marketplace));
      setTimeout(() => setLabelPrintError(null), 12000);
      return;
    }
    if (!orderHasAssemblySticker(o, { labelReady: labelReadyByOrderId?.[orderId] === true })) {
      setLabelPrintError(NO_STICKER_MESSAGE);
      setTimeout(() => setLabelPrintError(null), 12000);
      return;
    }
    void runMarkCollectedFlow(marketplace, orderId, o.assemblyStickerNumber ?? o.assembly_sticker_number ?? null, {
      order: o,
      afterSuccess: () => {
        setLastCollectedKey(rowKey);
        if (currentOrderKey === rowKey) handleClearCurrentOrder();
      },
    });
  };

  const assembledOrders = useMemo(() => {
    return assemblyOrders;
  }, [assemblyOrders]);

  /** Недавно собранные (ещё можно повторно напечатать стикер) — сверху свежие по времени сборки.
   * Заказы из уже закрытой отгрузки здесь не показываем. */
  const collectedOrdersSorted = useMemo(() => {
    const list = collectedOrders.filter((o) => o.localShipmentClosed !== true);
    const byAssembledThenName = (a, b) => {
      const ta = a.assembledAt ? new Date(a.assembledAt).getTime() : 0;
      const tb = b.assembledAt ? new Date(b.assembledAt).getTime() : 0;
      if (tb !== ta) return tb - ta;
      const na = (a.productName || a.product_name || a.orderId || '').toLowerCase();
      const nb = (b.productName || b.product_name || b.orderId || '').toLowerCase();
      return na.localeCompare(nb);
    };
    return [...list].sort(byAssembledThenName);
  }, [collectedOrders]);

  const mpDisplay = (code) => marketplaceLabels.find((m) => m.code === normMarketplace({ marketplace: code })) || null;

  const lineProductIds = useMemo(
    () => assembledOrders.flatMap(assemblyLinePickProductIds),
    [assembledOrders]
  );
  const lineAddresses = useProductAddresses(lineProductIds);
  const { routeFor: lineRouteFor, primaryFor: linePrimaryFor } = lineAddresses;
  const lineWarehouseId = (o) => o?.warehouseId ?? o?.warehouse_id ?? null;
  // Сохранённая сортировка «по адресу» без включённого адресного хранения — обычная по имени.
  const effectiveSortField = sortField === 'route' && !lineAddresses.enabled ? 'name' : sortField;

  /** Ячейки строки: у товара — его адреса, у комплекта — основная ячейка каждой комплектующей. */
  const lineAddressCodes = (o) => {
    const wid = lineWarehouseId(o);
    const linePid = assemblyLineProductId(o);
    const pids = assemblyLinePickProductIds(o);
    if (pids.length === 1 && pids[0] === linePid) {
      const one = lineAddresses.addressFor(linePid, wid);
      if (!one) return [];
      return String(one)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    const codes = [];
    for (const pid of pids) {
      const code = linePrimaryFor(pid, wid)?.code;
      if (code && !codes.includes(code)) codes.push(code);
    }
    return codes;
  };

  const filtered = useMemo(() => {
    let list = assembledOrders;
    if (marketplaceFilter !== 'all') {
      list = list.filter(o => normMarketplace(o) === marketplaceFilter);
    }
    list = filterAssemblyRowsBySearch(list, assemblySearch);
    const dir = sortDir === 'asc' ? 1 : -1;
    const rowRoute = (o) => {
      const wid = o?.warehouseId ?? o?.warehouse_id ?? null;
      return Math.min(
        Number.POSITIVE_INFINITY,
        ...assemblyLinePickProductIds(o).map((pid) => lineRouteFor(pid, wid))
      );
    };
    // Заказ из нескольких строк встаёт в маршрут по ближайшей ячейке среди всех его товаров.
    const routeByGroup = new Map();
    if (effectiveSortField === 'route') {
      for (const o of list) {
        const k = assemblyOrderSessionKey(o);
        const r = rowRoute(o);
        if (!routeByGroup.has(k) || r < routeByGroup.get(k)) routeByGroup.set(k, r);
      }
    }
    const routeOf = (o) => routeByGroup.get(assemblyOrderSessionKey(o)) ?? Number.POSITIVE_INFINITY;
    const byName = (a, b) => {
      const na = (a.productName || a.product_name || a.orderId || '').toLowerCase();
      const nb = (b.productName || b.product_name || b.orderId || '').toLowerCase();
      return na.localeCompare(nb, 'ru') * dir;
    };
    const byArticle = (a, b) => {
      const ka = assemblyOrderArticleKey(a);
      const kb = assemblyOrderArticleKey(b);
      if (!ka && !kb) return byName(a, b);
      if (!ka) return 1;
      if (!kb) return -1;
      const cmp = ka.localeCompare(kb, 'ru', ARTICLE_SORT_LOCALE_OPTS);
      return cmp !== 0 ? cmp * dir : byName(a, b);
    };
    // Без адреса — всегда в конце, независимо от направления.
    const byRoute = (a, b) => {
      const ra = routeOf(a);
      const rb = routeOf(b);
      const fa = Number.isFinite(ra);
      const fb = Number.isFinite(rb);
      if (fa !== fb) return fa ? -1 : 1;
      if (fa && ra !== rb) return (ra - rb) * dir;
      return byName(a, b);
    };
    const comparator =
      effectiveSortField === 'article' ? byArticle : effectiveSortField === 'route' ? byRoute : byName;
    return [...list].sort(comparator);
  }, [assembledOrders, marketplaceFilter, assemblySearch, effectiveSortField, sortDir, lineRouteFor]);

  /** Одна строка таблицы = один заказ (группа по session key); комплектующие в ячейках */
  const assemblyTableGroups = useMemo(
    () =>
      groupAssemblyRowsBySessionKey(filtered).filter((g) =>
        groupMatchesCategory(g.rows, categoryFilter)
      ),
    [filtered, categoryFilter]
  );
  const marketplaceCounts = useMemo(() => {
    const counts = { all: 0 };
    for (const mp of marketplaceLabels) counts[mp.code] = 0;
    const groups = groupAssemblyRowsBySessionKey(
      filterAssemblyRowsBySearch(assembledOrders, assemblySearch)
    ).filter((g) => groupMatchesCategory(g.rows, categoryFilter));
    for (const g of groups) {
      counts.all += 1;
      const code = normMarketplace(g.primary);
      if (Object.prototype.hasOwnProperty.call(counts, code)) counts[code] += 1;
    }
    return counts;
  }, [assembledOrders, assemblySearch, categoryFilter]);
  assemblyTableGroupsRef.current = assemblyTableGroups;

  /** Смена категории или поиска сбрасывает сессию, если заказ скрыт фильтром. */
  useEffect(() => {
    if (!currentOrderKey) return;
    if (!categoryFilter && !assemblySearch.trim()) return;
    const visible = assemblyTableGroups.some((g) => g.key === currentOrderKey);
    if (visible) return;
    setCurrentOrderData(null);
    setCurrentOrderKey('');
    setScannedQuantities({});
    setPickedQuantities({});
    markedCollectedKeyRef.current = '';
    autoFinishKeyRef.current = '';
  }, [categoryFilter, assemblySearch, currentOrderKey, assemblyTableGroups]);
  assemblyListOrderRef.current = useMemo(
    () =>
      assemblyTableGroups.flatMap(({ rows }) =>
        rows.map((o) => ({ marketplace: o.marketplace, orderId: String(o.orderId ?? o.order_id ?? '') }))
      ),
    [assemblyTableGroups]
  );

  const collectedFiltered = useMemo(() => {
    let list = collectedOrdersSorted;
    if (marketplaceFilter !== 'all') {
      list = list.filter((o) => normMarketplace(o) === marketplaceFilter);
    }
    return filterAssemblyRowsBySearch(list, assemblySearch);
  }, [collectedOrdersSorted, marketplaceFilter, assemblySearch]);

  const collectedTableGroups = useMemo(
    () =>
      groupAssemblyRowsBySessionKey(collectedFiltered).filter((g) =>
        groupMatchesCategory(g.rows, categoryFilter)
      ),
    [collectedFiltered, categoryFilter]
  );

  const categoryOptions = useMemo(() => {
    const map = new Map();
    for (const o of [...assembledOrders, ...collectedOrdersSorted]) {
      const id = rowCategoryId(o);
      if (!id || map.has(id)) continue;
      const name = String(o.productCategoryName || o.product_category_name || '').trim();
      map.set(id, name || `Категория ${id}`);
    }
    return [...map.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  }, [assembledOrders, collectedOrdersSorted]);
  const onCollectedFeedScroll = useCallback(() => {
    const el = collectedFeedRef.current;
    if (!el) return;
    collectedFeedStickRef.current = el.scrollTop < 48;
  }, []);

  useLayoutEffect(() => {
    const el = collectedFeedRef.current;
    if (!el || !collectedFeedStickRef.current) return;
    el.scrollTop = 0;
  }, [collectedTableGroups]);

  useEffect(() => {
    if (!currentOrderKey) return;
    const g = assemblyTableGroups.find((x) => x.key === currentOrderKey);
    if (g) setLastAssembledGroup(g);
  }, [currentOrderKey, assemblyTableGroups]);

  const currentOrderAssembled =
    String(currentOrderData?.order?.status ?? '').toLowerCase() === 'assembled';

  /** Собираемый заказ. Собранные смотрят в списке под карточкой. */
  const stage = useMemo(
    () =>
      pickAssemblyStageGroups({
        assemblyGroups: assemblyTableGroups,
        collectedGroups: collectedTableGroups,
        currentOrderKey,
        lastAssembledGroup,
        currentOrderAssembled,
        lastCollectedKey,
        canAssembleGroup: (g) =>
          orderHasAssemblySticker(g.primary, {
            groupOrders: g.rows,
            labelReady: labelReadyByOrderId?.[String(g.primary?.orderId ?? '')] === true,
          }),
      }),
    [
      assemblyTableGroups,
      collectedTableGroups,
      currentOrderKey,
      lastAssembledGroup,
      currentOrderAssembled,
      lastCollectedKey,
      labelReadyByOrderId,
    ]
  );
  assemblyQueueHeadRef.current = stage.currentGroup;

  const currentRecommendation = useMemo(
    () => buildAssemblyNextRecommendation(stage.currentGroup),
    [stage.currentGroup]
  );
  useEffect(() => {
    setRouteOpen(false);
  }, [currentRecommendation?.groupKey]);
  const { stock: currentHintStock } = useAssemblyHintStock(
    currentRecommendation,
    nextStockEpoch,
    stockCacheRef.current
  );

  const hintProductIds = useMemo(() => {
    const ids = [];
    if (currentRecommendation) {
      const items =
        Array.isArray(currentRecommendation.items) && currentRecommendation.items.length > 0
          ? currentRecommendation.items
          : [currentRecommendation];
      for (const item of items) {
        ids.push(item.productId);
        for (const c of item.components || []) ids.push(c.productId ?? c.product_id);
      }
    }
    for (const c of currentHintStock?.components || []) ids.push(c.productId);
    return ids;
  }, [currentRecommendation, currentHintStock]);
  const hintAddresses = useProductAddresses(hintProductIds);
  const { addressFor: hintAddressFor, primaryFor: hintPrimaryFor, map: hintAddressMap, ready: hintAddressesReady } = hintAddresses;
  const hintWarehouseId =
    currentRecommendation?.order?.warehouseId ?? currentRecommendation?.order?.warehouse_id ?? null;
  const hintPlace = currentRecommendation
    ? hintPrimaryFor(currentRecommendation.productId, hintWarehouseId)
    : null;
  const hintMapWarehouseId = hintPlace?.warehouseId ?? hintWarehouseId;
  const hintMapCodes = useMemo(() => {
    const codes = [];
    for (const pid of hintProductIds) {
      const list = hintAddressMap[Number(pid)] || [];
      const scoped = hintMapWarehouseId
        ? list.filter((x) => Number(x.warehouseId) === Number(hintMapWarehouseId))
        : list;
      for (const row of scoped) if (row.code) codes.push(row.code);
    }
    return [...new Set(codes)];
  }, [hintProductIds, hintAddressMap, hintMapWarehouseId]);
  const canShowRoute = Boolean(routeReady && hintAddressesReady && hintMapCodes.length);
  useEffect(() => {
    if (!hintMapCodes.length) setRouteOpen(false);
  }, [hintMapCodes.length]);

  // Собранный заказ сервер уже вычел из «на полке» — сканы сессии повторно не вычитаем.
  const overlayOrderKey = currentOrderAssembled ? '' : currentOrderKey;
  const currentScanOverlay = useMemo(
    () =>
      nextRecommendationScanOverlay({
        recommendation: currentRecommendation,
        currentOrderKey: overlayOrderKey,
        pickedQuantities,
      }),
    [currentRecommendation, overlayOrderKey, pickedQuantities]
  );

  /** Сколько осталось отсканировать по productId — только у собираемого (не собранного) заказа. */
  const currentRemainingByPid = useMemo(() => {
    if (!overlayOrderKey || currentRecommendation?.groupKey !== overlayOrderKey) return null;
    const map = new Map();
    for (const line of compositionLines) {
      const pid = Number(line.productId);
      if (!Number.isFinite(pid) || pid < 1) continue;
      map.set(pid, (map.get(pid) || 0) + (Number(line.remaining) || 0));
    }
    return map;
  }, [overlayOrderKey, currentRecommendation?.groupKey, compositionLines]);

  if (loading) {
    return (
      <div className="card assembly-page" data-tour="page-assembly">
        <div className="loading">Загрузка заказов...</div>
      </div>
    );
  }

  return (
    <div className="card assembly-page" data-tour="page-assembly">
      {ordersAutoSyncPaused && (
        <p
          className="assembly-sync-paused-banner"
          style={{
            margin: '0 0 14px',
            padding: '10px 12px',
            borderRadius: '8px',
            background: 'var(--warning-bg, #fff8e6)',
            border: '1px solid var(--warning-border, #e6c200)',
          }}
        >
          Автообновление заказов с маркетплейсов на паузе — статусы не меняются по расписанию. Включить снова:{' '}
          <Link to="/organizations">Настройки → Организации</Link>.
        </p>
      )}
      <div className="assembly-page-header">
        <PageHeading iconClass="pe-7s-note2">Сборка заказов</PageHeading>
        <Link to="/shipments" className="btn btn-secondary btn-sm assembly-shipments-link">
          Отгрузки
        </Link>
      </div>

      {assembledOrders.length === 0 && collectedOrdersSorted.length === 0 ? (
        <div className="assembly-idle">
          <Link to="/orders" className="btn btn-primary">
            Новые заказы
          </Link>
        </div>
      ) : (
      <>
      <div className="assembly-work">
      <div className="assembly-work__current">
      <div
        className={`assembly-next${
          !currentRecommendation ? ' assembly-next--empty' : ''
        }`}
        aria-live="polite"
      >
        <div className="assembly-stage__flip">
          <div
            className={`assembly-stage__current${
              stage.currentRole === 'current' ? '' : ' assembly-stage__current--next'
            }`}
          >
            <AssemblyHintCard
              readable
              label={assemblyStageLabel(stage.currentRole)}
              recommendation={currentRecommendation}
              hintStock={currentHintStock}
              overlay={currentScanOverlay}
              mpDisplay={mpDisplay}
              emptyText="Нет заказов на сборке по текущему фильтру"
              headerScan={
                <FastScanInput
                  id="assembly-barcode"
                  inputRef={barcodeInputRef}
                  className="assembly-scan-input"
                  placeholder={
                    chestnyZnakEnabled ? 'Штрихкод или код маркировки' : 'Отсканируйте штрихкод'
                  }
                  onScan={handleAssemblyScan}
                  debounceMs={80}
                  enableGlobalCapture
                  disabled={scanLoading}
                />
              }
              remainingByPid={currentRemainingByPid}
              showPacking
              addressFor={hintAddressFor}
              scan={null}
              headerAction={
                canShowRoute ? (
                  <button
                    type="button"
                    className="assembly-route-toggle"
                    onClick={() => setRouteOpen((open) => !open)}
                  >
                    {routeOpen ? 'Скрыть' : 'Показать маршрут'}
                  </button>
                ) : null
              }
            >
              {currentOrderData &&
              currentRecommendation?.groupKey === currentOrderKey ? (
                <AssemblySessionPanel
                  currentOrderData={currentOrderData}
                  showScanStickerFinish={showScanStickerFinish}
                  waitingForOrderLabel={waitingForOrderLabel}
                  finishScanSubmitting={finishScanSubmitting}
                  onFinish={handleFinishScanAssembly}
                  labelReadyByOrderId={labelReadyByOrderId}
                  onPrintLabel={requestLabelPrint}
                />
              ) : null}
            </AssemblyHintCard>
            <AssemblyWarehouseMap
              warehouseId={hintMapWarehouseId}
              codes={hintMapCodes}
              focusCode={hintPlace?.code || hintMapCodes[0] || ''}
              ready={hintAddressesReady}
              open={routeOpen && canShowRoute}
              onReady={setRouteReady}
            />
          </div>
        </div>
      </div>
      <div className="assembly-collected">
      <h2 className="assembly-section-title">
        {`Собранные заказы (${collectedTableGroups.length}${
          marketplaceFilter !== 'all' || categoryFilter || assemblySearch.trim() ? ', с фильтром' : ''
        })`}
      </h2>
      {collectedTableGroups.length === 0 ? (
        <div className="assembly-empty assembly-empty-muted">
          <p>
            {collectedOrdersSorted.length === 0
              ? 'Пока нет заказов в статусе «Собран».'
              : assemblySearch.trim()
                ? 'Нет собранных заказов по этому поиску.'
                : 'Нет собранных заказов по выбранному маркетплейсу.'}
          </p>
        </div>
      ) : (
        <div
          className="assembly-feed"
          ref={collectedFeedRef}
          onScroll={onCollectedFeedScroll}
          aria-label="Лента собранных заказов"
        >
          {collectedTableGroups.map(({ key: groupKey, rows, primary }) => {
            const mp = primary.marketplace;
            const apiOrderId = marketplaceOrderIdForApi(rows, mp);
            const stickerOrderId = apiOrderId || String(primary.orderId ?? '');
            const who = personShortName(primary.assembledByFullName || primary.assembledByEmail || '');
            const open = openCollectedKeys.has(groupKey);
            return (
              <article
                key={groupKey}
                className={`assembly-feed__item${open ? ' assembly-feed__item--open' : ''}`}
              >
                <div
                  className="assembly-feed__summary"
                  role="button"
                  tabIndex={0}
                  aria-expanded={open}
                  title={open ? 'Свернуть заказ' : 'Раскрыть заказ'}
                  onClick={() =>
                    setOpenCollectedKeys((prev) => {
                      const next = new Set(prev);
                      if (next.has(groupKey)) next.delete(groupKey);
                      else next.add(groupKey);
                      return next;
                    })
                  }
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return;
                    e.preventDefault();
                    setOpenCollectedKeys((prev) => {
                      const next = new Set(prev);
                      if (next.has(groupKey)) next.delete(groupKey);
                      else next.add(groupKey);
                      return next;
                    });
                  }}
                >
                  <time className="assembly-feed__time" dateTime={primary.assembledAt || undefined}>
                    {formatCollectedFeedTime(primary.assembledAt)}
                  </time>
                  <div className="assembly-feed__head">
                    <MarketplaceBadge marketplace={mp} />
                    <Link
                      to={`/orders/${encodeURIComponent(mp)}/${encodeURIComponent(stickerOrderId)}`}
                      className="assembly-order-link"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {stickerOrderId}
                    </Link>
                  </div>
                  <OrderStickerDisplay
                    order={primary}
                    groupOrders={rows}
                    className="assembly-feed__sticker"
                  />
                  {stickerOrderId ? (
                    <button
                      type="button"
                      className="assembly-label-link"
                      title="Печать этикетки заказа"
                      aria-label="Печать этикетки заказа"
                      onClick={(e) => {
                        e.stopPropagation();
                        requestLabelPrint(stickerOrderId);
                      }}
                    >
                      <OrderLabelIcon size={20} />
                    </button>
                  ) : (
                    <span className="assembly-feed__print-spacer" aria-hidden="true" />
                  )}
                </div>
                {open ? (
                  /* Карточка собранного заказа */
                  <CollectedOrderCard
                    group={{ key: groupKey, rows, primary }}
                    mpDisplay={mpDisplay}
                    stockEpoch={nextStockEpoch}
                    stockCache={stockCacheRef.current}
                    onPrint={requestLabelPrint}
                    assembledBy={who}
                  />
                ) : null}
              </article>
            );
          })}
        </div>
      )}
      </div>
      </div>

      <div className="assembly-work__queue">
      <div className="assembly-toolbar">
        <div className="erp-filter-row" role="group" aria-label="Фильтр по маркетплейсу" style={{ marginBottom: 0 }}>
          <button
            type="button"
            className={`erp-filter-btn${marketplaceFilter === 'all' ? ' erp-filter-btn--active' : ''}`}
            onClick={() => setMarketplaceFilter('all')}
            aria-label={`Все, ${marketplaceCounts.all} заказов`}
          >
            Все
            <span className="erp-filter-btn__count">{marketplaceCounts.all}</span>
          </button>
          {marketplaceLabels.map(mp => (
            <button
              key={mp.code}
              type="button"
              className={`erp-filter-btn${marketplaceFilter === mp.code ? ' erp-filter-btn--active' : ''}`}
              onClick={() => setMarketplaceFilter(mp.code)}
              title={mp.name}
              aria-label={`${mp.name}, ${marketplaceCounts[mp.code] ?? 0} заказов`}
            >
              <span className={`mp-badge ${mp.badgeClass}`}>{mp.shortLabel}</span>
              <span className="erp-filter-btn__count">{marketplaceCounts[mp.code] ?? 0}</span>
            </button>
          ))}
        </div>
        <label className="assembly-category-filter">
          <span className="assembly-filter-label">Категория:</span>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            aria-label="Фильтр по категории"
          >
            <option value="">Все</option>
            {categoryOptions.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="assembly-search">
          <input
            type="search"
            value={assemblySearch}
            onChange={(e) => setAssemblySearch(e.target.value)}
            placeholder="Артикул, название, ШК или № заказа"
            size={34}
            aria-label="Поиск по артикулу, названию, штрихкоду или номеру заказа"
          />
        </label>
        <div className="assembly-sort">
          <span className="assembly-filter-label">Сортировка:</span>
          {[
            { field: 'name', label: 'По имени', asc: 'А→Я', desc: 'Я→А' },
            { field: 'article', label: 'По артикулу', asc: 'А→Я', desc: 'Я→А' },
            ...(lineAddresses.enabled
              ? [
                  {
                    field: 'route',
                    label: 'По адресу',
                    asc: '↓',
                    desc: '↑',
                    title: 'В порядке обхода ячеек склада; товары без адреса — в конце',
                  },
                ]
              : []),
          ].map((opt) => {
            const active = effectiveSortField === opt.field;
            return (
              <Button
                key={opt.field}
                variant={active ? 'primary' : 'secondary'}
                size="small"
                title={opt.title}
                onClick={() => {
                  if (active) {
                    setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
                  } else {
                    setSortField(opt.field);
                    setSortDir('asc');
                  }
                }}
              >
                {opt.label} {active ? (sortDir === 'asc' ? opt.asc : opt.desc) : ''}
              </Button>
            );
          })}
          <div className="assembly-queue-count" title="Заказы на сборке по текущим фильтрам">
            <span className="assembly-filter-label">Не собрано</span>
            <strong>{assemblyTableGroups.length}</strong>
          </div>
        </div>
      </div>

      {assemblyTableGroups.length === 0 ? (
        <div className="assembly-empty">
          <p>
            {assembledOrders.length === 0
              ? 'Нет заказов на сборке. Отправьте заказы на сборку со страницы «Заказы».'
              : assemblySearch.trim()
                ? 'Нет заказов по этому поиску.'
                : 'Нет заказов по выбранному фильтру.'}
          </p>
        </div>
      ) : (
        <div className="assembly-table-wrap">
          <table className="assembly-table table">
            <thead>
              <tr>
                <th className="assembly-col-order">Заказ / Этикетка</th>
                <th className="assembly-col-composition">Состав</th>
                <th className="assembly-col-cell">Ячейка</th>
                <th className="assembly-col-article">Артикул</th>
                <th className="assembly-col-product">Товар</th>
                <th className="assembly-col-qty">Кол-во</th>
                <th className="assembly-col-actions">Действия</th>
              </tr>
            </thead>
            <tbody>
              {assemblyTableGroups.map(({ key: groupKey, rows, primary }) => {
                const rowKey = groupKey;
                const isReturnLoading = returnToNewLoadingKey === rowKey;
                const mp = primary.marketplace;
                const apiOrderId = marketplaceOrderIdForApi(rows, mp);
                const qtyCell =
                  rows.length === 1
                    ? primary.quantity ?? '—'
                    : rows.map((r) => r.quantity ?? 1).join(' + ');
                const pidStr = String(primary.orderId);
                const labelMissing =
                  orderRequiresMarketplaceLabel(primary) &&
                  labelReadyByOrderId?.[pidStr] !== true;
                const stickerMissing = !orderHasAssemblySticker(primary, {
                  groupOrders: rows,
                  labelReady: labelReadyByOrderId?.[pidStr] === true,
                });
                const stickerPending = labelMissing || stickerMissing;
                const stickerRefreshing = stickerRefreshingId === pidStr;
                const stickerReason = labelErrorByOrderId?.[pidStr];
                const stickerWaitText = labelMissing
                  ? labelNotReadyAssemblyMessage(primary.marketplace)
                  : NO_STICKER_MESSAGE;
                return (
                  <tr key={groupKey}>
                    <td className="assembly-col-order">
                      <div className="assembly-order-stack">
                        <div className="assembly-order-head">
                          <MarketplaceBadge marketplace={mp} />
                          <Link
                            to={`/orders/${encodeURIComponent(mp)}/${encodeURIComponent(apiOrderId || primary.orderId)}`}
                            className="assembly-order-link"
                          >
                            {apiOrderId || primary.orderId}
                          </Link>
                        </div>
                        <div className="assembly-order-sticker-row">
                          {stickerPending ? (
                            <button
                              type="button"
                              className={`assembly-sticker-refresh${
                                stickerRefreshing ? ' assembly-sticker-refresh--spinning' : ''
                              }`}
                              onClick={() => refreshOrderSticker(pidStr)}
                              disabled={
                                stickerRefreshing || Boolean(stickerRefreshingId) || isReturnLoading
                              }
                              title={`${stickerReason ? `Причина: ${stickerReason}\n\n` : ''}${stickerWaitText}\n\nНажмите, чтобы запросить стикер заново.`}
                              aria-label="Обновить стикер"
                            >
                              <AssemblyWaitIcon size={16} />
                            </button>
                          ) : (
                            <>
                              <OrderLabelIcon size={16} className="assembly-order-sticker-icon" />
                              <OrderStickerDisplay
                                order={primary}
                                groupOrders={rows}
                                className="assembly-order-sticker"
                              />
                            </>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="assembly-col-composition">
                      <AssemblyCompositionCell rows={rows} />
                    </td>
                    <td className="assembly-col-cell">
                      {lineAddresses.enabled ? (
                        <div className="assembly-table-lines">
                          {rows.map((o, i) => {
                            const erpPid = assemblyLineProductId(o);
                            const codes = lineAddressCodes(o);
                            const title = assemblyLinePickProductIds(o).includes(erpPid)
                              ? 'Адрес хранения'
                              : 'Ячейки комплектующих';
                            return (
                              <div
                                key={`${String(o.orderId)}-cell-${i}`}
                                className="assembly-table-line assembly-table-line--cells"
                                title={title}
                              >
                                {codes.length > 0 ? (
                                  codes.map((code) => (
                                    <div key={code} className="assembly-cell-code">
                                      {code}
                                    </div>
                                  ))
                                ) : (
                                  <span className="assembly-cell-empty">—</span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="assembly-cell-empty">—</span>
                      )}
                    </td>
                    <td className="assembly-col-article">
                      <div className="assembly-table-lines">
                        {rows.map((o, i) => {
                          const article = assemblyOrderArticleKey(o) || '—';
                          return (
                            <div key={`${String(o.orderId)}-art-${i}`} className="assembly-table-line">
                              {article}
                            </div>
                          );
                        })}
                      </div>
                    </td>
                    <td className="assembly-col-product">
                      <div className="assembly-table-lines">
                        {rows.map((o, i) => {
                          const erpPid = assemblyLineProductId(o);
                          const name = o.productName || o.product_name || '—';
                          const packing = assemblyLinePacking(o);
                          return (
                            <div key={`${String(o.orderId)}-${i}`} className="assembly-table-line">
                              {erpPid ? (
                                <Link
                                  to={productCardPath(erpPid)}
                                  className="assembly-product-link assembly-product-name"
                                  title={name}
                                >
                                  {name}
                                </Link>
                              ) : (
                                <span className="assembly-product-name" title={name}>
                                  {name}
                                </span>
                              )}
                              {packing ? (
                                <span className="assembly-line-packing" title="Упаковка">
                                  {packing}
                                </span>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </td>
                    <td className="assembly-col-qty">{qtyCell}</td>
                    <td className="assembly-col-actions">
                      <div className="assembly-row-actions">
                        {!stickerPending ? (
                          <Button
                            variant="primary"
                            size="small"
                            className="assembly-action-btn"
                            onClick={() => handleManualAssembleFromTable(primary)}
                            disabled={isReturnLoading || finishScanSubmitting}
                            title="Собрать — отметить заказ собранным без сканирования и напечатать этикетку"
                            aria-label="Собрать"
                          >
                            <AssemblyCheckIcon />
                          </Button>
                        ) : null}
                        <Button
                          variant="secondary"
                          size="small"
                          className="assembly-action-btn"
                          onClick={() =>
                            handleReturnToNew(
                              primary.marketplace,
                              primary.orderId,
                              primary.orderGroupId ?? primary.order_group_id
                            )
                          }
                          disabled={isReturnLoading || finishScanSubmitting}
                          title="Вернуть в новые"
                          aria-label="Вернуть в новые"
                        >
                          {isReturnLoading ? '…' : <AssemblyUndoIcon />}
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      </div>
      </div>

      </>
      )}

    </div>
  );
}

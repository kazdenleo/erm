/**
 * Purchases (Stock incoming)
 * Минимальный UI: список закупок → детали → создать приёмку → сканирование.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LinkBarcodeToProductModal } from '../../components/common/LinkBarcodeToProductModal/LinkBarcodeToProductModal';
import { ProductSearchInput } from '../../components/common/ProductSearchInput/ProductSearchInput';
import {
  filterSupplyItemsByQuery,
  isCompleteScannerCode,
  isLikelyBarcodeScan,
  matchProductsLocal,
  mergeProductLists,
  normalizeProductSearchQuery,
  searchProductsRemote,
} from '../../utils/productSearch';
import { clearScanField, readScanFieldValue } from '../../utils/scanInput';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { purchasesApi } from '../../services/purchases.api';
import { productsApi } from '../../services/products.api';
import api from '../../services/api';
import { printPackagingBarcodeLabel } from '../../hooks/useProductLabelPrint.js';
import { boxPackagingsFromProduct } from '../../utils/productBoxPackagings.js';
import { PurchaseCargoReceive } from './PurchaseCargoReceive.jsx';
import { PackagingLabelScanField } from '../Settings/PackagingLabelScanPrint.jsx';
import { usersApi } from '../../services/users.api.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useChestnyZnakEnabled } from '../../hooks/useChestnyZnakEnabled.js';
import { useProducts } from '../../hooks/useProducts';
import './WarehouseOperations.css';
import { useWarehouses } from '../../hooks/useWarehouses';
import { useSuppliers } from '../../hooks/useSuppliers';
import { useOrganizations } from '../../hooks/useOrganizations';
import { Button } from '../../components/common/Button/Button';
import { InviteUserButton } from '../../components/common/InviteUserButton/InviteUserButton';
import { Modal } from '../../components/common/Modal/Modal';
import { playEventSound, SOUND_EVENTS } from '../../utils/soundSettings';
import { getApiErrorMessage, PURCHASE_TIMEOUT_HINT } from '../../utils/apiErrorMessage.js';
import {
  applySingleOrgWarehouseDefaults,
  stockDestinationWarehouses,
  useStockDestinationDefaults,
  warehouseDisplayLabel,
} from '../../utils/stockDestinationDefaults.js';
import { onNavigationClick } from '../../utils/navigationClick.js';
import { PurchaseExpectedDraftModal } from './PurchaseExpectedDraftModal.jsx';
import { supplierPrefixesFromApiConfig } from '../../utils/supplierArticlePrefixes';
import { useProductAddresses } from '../../hooks/useProductAddresses';
import { ReceiptAssignCell } from '../../components/addressStorage/ReceiptAssignCell';
import {
purchaseDetailPath,
  purchaseReceiptPath,
  purchasesListPath,
} from './purchasePaths.js';
import { useHideStockSectionHeader } from './stockSectionHeaderContext.jsx';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';
import { TransportTripLink } from '../Transport/TransportTripLink.jsx';
import { appConfirm, toastSuccess } from '../../utils/uiFeedback.js';

const RECEIPT_SCANNER_ID_LS = 'erm:purchase-receipt-scanner-id';

function getOrCreateScannerId() {
  try {
    const existing = typeof localStorage !== 'undefined' ? localStorage.getItem(RECEIPT_SCANNER_ID_LS) : null;
    if (existing && String(existing).trim()) return String(existing).trim();
  } catch {
    /* ignore */
  }
  const next = `scn-${Math.random().toString(16).slice(2, 8)}`;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(RECEIPT_SCANNER_ID_LS, next);
  } catch {
    /* ignore */
  }
  return next;
}

function receiptItemRowKey(it) {
  const pid = Number(it?.product_id);
  if (Number.isFinite(pid) && pid > 0) return `p-${pid}`;
  const id = Number(it?.id);
  if (Number.isFinite(id) && id > 0) return `i-${id}`;
  return String(it?.product_sku || 'row');
}

function parseReceiptScanMeta(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/** Сначала недавно отсканированные текущим пользователем/устройством, затем по количеству. */
function sortReceiptItemsByParticipant(items, { userId = null, scannerId = null } = {}) {
  const uid =
    userId != null && userId !== '' && Number.isFinite(Number(userId)) ? String(Number(userId)) : null;
  const sc =
    scannerId != null && String(scannerId).trim() !== '' ? String(scannerId).trim() : '_default';
  return [...(items || [])].sort((a, b) => {
    if (uid) {
      const byUserA = parseReceiptScanMeta(a?.scan_meta).byUser || {};
      const byUserB = parseReceiptScanMeta(b?.scan_meta).byUser || {};
      const ta = Number(byUserA[uid]) || 0;
      const tb = Number(byUserB[uid]) || 0;
      if (tb !== ta) return tb - ta;
    }
    const metaA = parseReceiptScanMeta(a?.scan_meta).byScanner || {};
    const metaB = parseReceiptScanMeta(b?.scan_meta).byScanner || {};
    const taSc = Number(metaA[sc]) || 0;
    const tbSc = Number(metaB[sc]) || 0;
    if (tbSc !== taSc) return tbSc - taSc;
    const scannedA = Number(a?.scanned_quantity) || 0;
    const scannedB = Number(b?.scanned_quantity) || 0;
    if (scannedB !== scannedA) return scannedB - scannedA;
    return String(a?.product_sku || a?.id || '').localeCompare(String(b?.product_sku || b?.id || ''), 'ru', {
      numeric: true,
    });
  });
}

/**
 * Сколько ещё ожидается принять в этой приёмке.
 * Черновик «Ожидается» — явный план строки, его не пересчитываем.
 * Иначе это план закупки минус уже принятое более ранними приёмками.
 * Текущий скан в это число не входит: он в колонке «Принято».
 */
function receiptItemExpectedQty(it, { scanning = false } = {}) {
  const draftExpRaw = it?.draft_expected_quantity;
  const draftExp = draftExpRaw != null && draftExpRaw !== '' ? Number(draftExpRaw) : null;
  if (draftExp != null && Number.isFinite(draftExp)) return draftExp;

  const expPurchase = Number(it?.expected_quantity);
  if (!Number.isFinite(expPurchase)) return null;

  const priorRaw = it?.prior_received_quantity;
  if (priorRaw != null && priorRaw !== '' && Number.isFinite(Number(priorRaw))) {
    return Math.max(0, expPurchase - Math.max(0, Number(priorRaw)));
  }

  const received = Math.max(0, Number(it?.received_quantity) || 0);
  if (!scanning) {
    const scanned = Math.max(0, Number(it?.scanned_quantity) || 0);
    return Math.max(0, expPurchase - Math.max(0, received - scanned));
  }
  return Math.max(0, expPurchase - received);
}

/** Принято в закупке: факт (с пересканом) и подпись, если сверх ожидания. */
function formatPurchaseReceivedCell(expected, received) {
  const exp = Math.max(0, Math.floor(Number(expected) || 0));
  const rec = Math.max(0, Math.floor(Number(received) || 0));
  const over = Math.max(0, rec - exp);
  if (over <= 0) return rec;
  return (
    <>
      {rec}{' '}
      <span
        className="muted"
        title="На склад ушло сверх ожидания по закупке"
        style={{ fontWeight: 600, color: 'var(--danger, #b00020)', whiteSpace: 'nowrap' }}
      >
        (+{over} перескан)
      </span>
    </>
  );
}

/** Есть расхождение: недобор, излишек или скан без ожидания. */
function receiptItemHasDiscrepancy(it, opts) {
  const expected = receiptItemExpectedQty(it, opts);
  const scanned = Number(it?.scanned_quantity) || 0;
  if (expected == null) return scanned > 0;
  return scanned !== expected;
}

/** Строка приёмки не из закупки. В черновике «Ожидается» purchase_item_id пустой у всех строк. */
function receiptItemIsUnplanned(it, { status = '' } = {}) {
  if (String(status || '').toLowerCase() === 'expected') return false;
  const id = it?.purchase_item_id ?? it?.purchaseItemId;
  return id == null || id === '';
}

/**
 * Сколько штук сверх плана закупки.
 * В идущей приёмке received — прошлые приёмки, scanned — текущая.
 * В завершённой received уже включает эту приёмку.
 */
function receiptItemSurplusQty(it, { scanning = false, status = '' } = {}) {
  const scanned = Math.max(0, Math.floor(Number(it?.scanned_quantity) || 0));
  if (receiptItemIsUnplanned(it, { status })) return scanned;
  const plan = Number(it?.expected_quantity);
  if (!Number.isFinite(plan)) return 0;
  const received = Math.max(0, Math.floor(Number(it?.received_quantity) || 0));
  const total = scanning ? received + scanned : Math.max(received, scanned);
  return Math.max(0, total - plan);
}

function receiptItemIsExtra(it, opts) {
  const status = opts?.status ?? '';
  const scanned = Math.max(0, Math.floor(Number(it?.scanned_quantity) || 0));
  if (receiptItemIsUnplanned(it, { status }) && scanned > 0) return true;
  return receiptItemSurplusQty(it, opts) > 0;
}

function receiptStatusLabel(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'expected') return 'Ожидается';
  if (s === 'scanning') return 'сканирование';
  if (s === 'completed') return 'завершена';
  if (s === 'cancelled') return 'отменена';
  return status || '—';
}

function findExpectedReceipt(receipts) {
  return (Array.isArray(receipts) ? receipts : []).find((x) => String(x?.status) === 'expected') || null;
}

function normalizeScanInput(raw) {
  return String(raw || '').replace(/[\r\n]+/g, '').trim();
}

function fmtDt(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const RECEIPT_CALENDAR_TZ = 'Europe/Moscow';

function receiptCalendarDayKey(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('en-CA', { timeZone: RECEIPT_CALENDAR_TZ });
  } catch {
    return '';
  }
}

function isReceiptSameCalendarDay(receiptRow) {
  if (!receiptRow) return false;
  const raw =
    receiptRow.started_at || receiptRow.startedAt || receiptRow.created_at || receiptRow.createdAt;
  return receiptCalendarDayKey(raw) === receiptCalendarDayKey(new Date().toISOString());
}

function findScanningDraftReceipt(receipts) {
  return (Array.isArray(receipts) ? receipts : []).find((x) => String(x?.status) === 'scanning') || null;
}

function qtyCell(raw) {
  if (raw == null || raw === '') return '—';
  const n = Number(raw);
  return Number.isFinite(n) ? n : '—';
}

/** В списке: оформленное «принято»; черновик скана отдельно, чтобы не путать с фактом. */
function formatListReceivedCell(p) {
  const posted = Number(p.received_total ?? p.receivedTotal);
  const postedSafe = Number.isFinite(posted) ? posted : 0;
  const draftScanned = Number(p.scanning_scanned_total ?? p.scanningScannedTotal);
  const draftSafe = Number.isFinite(draftScanned) ? draftScanned : 0;
  const hasDraft =
    p.has_receipt_draft === true ||
    p.hasReceiptDraft === true ||
    (p.scanning_receipt_id != null && Number(p.scanning_receipt_id) > 0) ||
    (p.scanningReceiptId != null && Number(p.scanningReceiptId) > 0);
  if (hasDraft && draftSafe > 0) {
    return (
      <>
        {postedSafe}
        <span
          className="muted"
          title="Отсканировано в приёмке — ещё не оформлено в «принято» по закупке"
          style={{ marginLeft: 4, fontSize: 12, whiteSpace: 'nowrap' }}
        >
          (+{draftSafe})
        </span>
      </>
    );
  }
  return qtyCell(postedSafe);
}

function normalizePurchasePrice(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function purchaseHeaderId(purchase, snakeKey, camelKey) {
  const raw = purchase?.[snakeKey] ?? purchase?.[camelKey];
  if (raw == null || String(raw).trim() === '') return '';
  return String(raw);
}

function formatPurchaseApiError(e, fallback) {
  return getApiErrorMessage(e, fallback, { timeoutHint: PURCHASE_TIMEOUT_HINT });
}

/** Частичное или полное уменьшение «ожидалось» по строке закупки (поле «На … шт.» + «Уменьшить»). */
function PurchaseLineReduceControls({
  purchaseId,
  itemId,
  expected,
  received,
  unreceived,
  onDone,
  setErr,
  busy,
  setBusy,
}) {
  const [qtyStr, setQtyStr] = useState(String(unreceived));

  useEffect(() => {
    setQtyStr(String(unreceived));
  }, [itemId, unreceived]);

  const parsed = parseInt(String(qtyStr).trim(), 10);
  const rbCap = Math.min(Math.max(1, Number.isFinite(parsed) ? parsed : 0), unreceived);
  const valid = Number.isFinite(parsed) && parsed >= 1 && parsed <= unreceived;
  const newExpected = expected - rbCap;
  const newUnreceived = newExpected - received;

  return (
    <div
      className="purchase-line-reduce-controls"
      style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', maxWidth: 320 }}
      onClick={(e) => e.stopPropagation()}
    >
      <span className="muted" style={{ fontSize: 12 }}>
        На
      </span>
      <input
        type="number"
        className="warehouse-ops-qty-input"
        style={{ width: 72 }}
        min={1}
        max={unreceived}
        value={qtyStr}
        onChange={(e) => setQtyStr(e.target.value)}
      />
      <span className="muted" style={{ fontSize: 12 }}>
        шт.
      </span>
      <Button
        variant="secondary"
        size="small"
        disabled={!valid || busy}
        title={
          valid
            ? `После: ожидалось ${newExpected}, непринято ${newUnreceived}`
            : `Укажите от 1 до ${unreceived}`
        }
        onClick={async () => {
          if (busy) return;
          const rb = Math.min(
            Math.max(1, parseInt(String(qtyStr).trim(), 10) || 0),
            unreceived
          );
          const ne = expected - rb;
          const nu = ne - received;
          let msg;
          if (received > 0) {
            msg = `Уменьшить ожидание на ${rb} шт.? Станет «ожидалось» ${ne} (принято ${received}), непринято ${nu}. Часть заказов в привязке сверх ${ne} вернётся в «Новый», если нет другой закупки. Дальше можно снова оформить приёмку на остаток.`;
          } else if (rb >= unreceived) {
            msg = `Снять всё непринятое (${unreceived} шт.) и удалить строку из закупки?`;
          } else {
            msg = `Уменьшить ожидание на ${rb} шт.? Останется ждать ${ne} шт. по этой строке — позже можно принять их этой же закупкой.`;
          }
          if (!await appConfirm(msg)) return;
          try {
            setBusy(itemId);
            setErr(null);
            await purchasesApi.removeDraftLineItem(purchaseId, itemId, { reduceBy: rb });
            await onDone();
          } catch (e) {
            setErr(formatPurchaseApiError(e, 'Не удалось изменить строку'));
          } finally {
            setBusy(null);
          }
        }}
      >
        {busy ? '…' : 'Уменьшить'}
      </Button>
    </div>
  );
}

function formatPurchaseReserve(orders, fbo, sourceOrders) {
  const orderQty = Math.max(0, Math.floor(Number(orders) || 0));
  const fboQty = Math.max(0, Math.floor(Number(fbo) || 0));
  const total = orderQty + fboQty;
  const bits = [];
  if (orderQty > 0) bits.push(`Заказы: ${orderQty}`);
  if (fboQty > 0) bits.push(`Поставки FBO: ${fboQty}`);
  const ids = formatSourceOrders(sourceOrders);
  if (ids !== '—') bits.push(ids);
  const title = bits.length ? bits.join(' · ') : 'Нет резерва под заказы и поставки FBO';
  if (total <= 0) return { text: '—', title };
  return { text: String(total), title };
}

function formatSourceOrders(raw) {
  if (!raw) return '—';
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return '—';
    }
  }
  if (!Array.isArray(list) || list.length === 0) return '—';
  const parts = [];
  for (const o of list) {
    if (!o) continue;
    const mp = String(o.marketplace || '').trim();
    const id = String(o.orderId ?? '').trim();
    if (!id) continue;
    parts.push(mp ? `${mp}:${id}` : id);
  }
  if (parts.length === 0) return '—';
  const shown = parts.slice(0, 4);
  const tail = parts.length > shown.length ? ` +${parts.length - shown.length}` : '';
  return shown.join(', ') + tail;
}

function purchaseLineCost(item, product) {
  if (item && Object.prototype.hasOwnProperty.call(item, 'purchasePrice')) {
    const raw = item.purchasePrice;
    if (raw == null || raw === '') return null;
    return Number.isFinite(Number(raw)) ? Number(raw) : null;
  }
  const cost = product?.cost;
  if (cost != null && cost !== '' && Number.isFinite(Number(cost))) return Number(cost);
  return null;
}

function formatPurchaseMoney(amount) {
  if (amount == null || !Number.isFinite(Number(amount))) return '—';
  return new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(amount));
}

function purchaseQtyNumber(raw) {
  const n = Math.floor(Number(raw) || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function purchaseStoredLinePrice(it) {
  const purchasePrice = normalizePurchasePrice(it?.purchase_price ?? it?.purchasePrice);
  if (purchasePrice != null) return purchasePrice;
  const cost = it?.product_cost ?? it?.productCost;
  if (cost != null && cost !== '' && Number.isFinite(Number(cost))) return Number(cost);
  return null;
}

function sumPurchaseQtyAndAmount(rows, qtyOf, priceOf) {
  let qty = 0;
  let amount = 0;
  for (const it of Array.isArray(rows) ? rows : []) {
    const q = purchaseQtyNumber(qtyOf(it));
    qty += q;
    const price = priceOf(it);
    if (price != null && Number.isFinite(price) && q > 0) amount += price * q;
  }
  return { qty, amount };
}

function formatPurchaseTotalsLine({ expectedQty, receivedQty, expectedAmount, receivedAmount, filtered }) {
  return (
    <>
      Итого по закупке: ожидалось <strong>{expectedQty}</strong> шт на{' '}
      <strong>{formatPurchaseMoney(expectedAmount)}</strong> ₽ · принято{' '}
      <strong>{receivedQty}</strong> шт на <strong>{formatPurchaseMoney(receivedAmount)}</strong> ₽
      {filtered ? <span> (сумма по всем строкам, не только по фильтру)</span> : null}
    </>
  );
}

export function Purchases() {
  const navigate = useNavigate();
  const location = useLocation();
  const { purchaseId: purchaseIdParam, receiptId: receiptIdParam } = useParams();
  const routePurchaseId = useMemo(() => {
    const n = Number(purchaseIdParam);
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [purchaseIdParam]);
  const routeReceiptId = useMemo(() => {
    const n = Number(receiptIdParam);
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [receiptIdParam]);
  const isListView = routePurchaseId == null && routeReceiptId == null;
  const isReceiptView = routeReceiptId != null;
  const isPurchaseView = routePurchaseId != null && !isReceiptView;
  const [createOpen, setCreateOpen] = useState(false);
  useHideStockSectionHeader(createOpen || isPurchaseView);
  const { user, profile } = useAuth();
  const receiptMode =
    String(profile?.purchase_receipt_mode ?? profile?.purchaseReceiptMode ?? 'scanner')
      .trim()
      .toLowerCase() === 'manual'
      ? 'manual'
      : 'scanner';
  const isReceiptScannerMode = receiptMode === 'scanner';
  const { enabled: chestnyZnakEnabled } = useChestnyZnakEnabled();
  const { products } = useProducts({ autoLoad: false });
  const { warehouses } = useWarehouses();
  const { suppliers } = useSuppliers();
  const { organizations } = useOrganizations();
  const { destWarehouses, singleOrganizationId, singleWarehouseId } = useStockDestinationDefaults(
    organizations,
    warehouses
  );
  const [showArchived, setShowArchived] = useState(false);
  const [filterSupplierId, setFilterSupplierId] = useState('');
  const [list, setList] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState(null);
  const [importOk, setImportOk] = useState(null);

  const [createSupplierId, setCreateSupplierId] = useState('');
  const [createOrganizationId, setCreateOrganizationId] = useState('');
  const [createWarehouseId, setCreateWarehouseId] = useState('');
  const [createItems, setCreateItems] = useState([]);
  const [createProductSearch, setCreateProductSearch] = useState('');
  const [createSearchResults, setCreateSearchResults] = useState([]);
  const [createSelectedProducts, setCreateSelectedProducts] = useState([]);
  const [editSupplierId, setEditSupplierId] = useState('');
  const [editOrganizationId, setEditOrganizationId] = useState('');
  const [editWarehouseId, setEditWarehouseId] = useState('');
  const [editItems, setEditItems] = useState([]);
  const [editOriginal, setEditOriginal] = useState(null);
  const [editProductSearch, setEditProductSearch] = useState('');
  const [editSearchResults, setEditSearchResults] = useState([]);
  const [editSelectedProducts, setEditSelectedProducts] = useState([]);
  const [editSearchLoading, setEditSearchLoading] = useState(false);
  const [editSaveBusy, setEditSaveBusy] = useState(false);
  const [excelImportLoading, setExcelImportLoading] = useState(false);
  const excelInputRef = useRef(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [receipt, setReceipt] = useState(null);
  const scanRef = useRef(null);
  const scanDebounceRef = useRef(null);
  const [scannerId] = useState(() => getOrCreateScannerId());
  const [inviteUsers, setInviteUsers] = useState([]);
  const [inviteBusy, setInviteBusy] = useState(false);
  const scanInFlightRef = useRef(false);
  const lastScanRef = useRef({ value: '', at: 0 });
  const receiptRefreshTimerRef = useRef(null);
  const receiptRefreshInFlightRef = useRef(false);
  const [pendingScans, setPendingScans] = useState(0);
  const pendingScansRef = useRef(0);
  const [scanMsg, setScanMsg] = useState(null);
  const [lastScanLine, setLastScanLine] = useState(null);
  const [receiptScanQuery, setReceiptScanQuery] = useState('');
  const lastScannedProductRef = useRef(null);
  const [receiptRemoveMode, setReceiptRemoveMode] = useState(false);
  const [createReceiptBusy, setCreateReceiptBusy] = useState(false);
  const [extrasToResolve, setExtrasToResolve] = useState(null);
  const [receiptWarehouseId, setReceiptWarehouseId] = useState('');
  const [receiptSupplierId, setReceiptSupplierId] = useState('');
  const [receiptOrganizationId, setReceiptOrganizationId] = useState('');
  /** null | 'asc' | 'desc' — сортировка позиций закупки по «Ожидалось» */
  const [detailExpectedQtySort, setDetailExpectedQtySort] = useState(null);
  const [detailItemSearch, setDetailItemSearch] = useState('');
  /** productId, найденный по ШК в поле фильтра позиций (каталог на странице может быть пуст). */
  const [detailItemSearchProductId, setDetailItemSearchProductId] = useState(null);
  const [lineActionBusy, setLineActionBusy] = useState(null);
  const [deletePurchaseBusy, setDeletePurchaseBusy] = useState(false);
  const detailErrRef = useRef(null);
  /** null | 'asc' | 'desc' — сортировка строк приёмки по отсканированному количеству */
  const [receiptScannedQtySort, setReceiptScannedQtySort] = useState(null);
  const [receiptDraftChoice, setReceiptDraftChoice] = useState(null);
  const [manualQtyBusy, setManualQtyBusy] = useState(null);
  const [packagingPrintBusyId, setPackagingPrintBusyId] = useState(null);
  const printHelperUrlRef = useRef('');
  const [excelPreviewInfo, setExcelPreviewInfo] = useState(null);
  const [receiptCompleteInfo, setReceiptCompleteInfo] = useState(null);
  const [receiptLoading, setReceiptLoading] = useState(false);
  /** Вкладки тела приёмки: товары / состав грузомест */
  const [receiptBodyTab, setReceiptBodyTab] = useState('items');
  const [deleteReceiptBusy, setDeleteReceiptBusy] = useState(null);
  const [linkBarcodeOpen, setLinkBarcodeOpen] = useState(false);
  const [linkBarcodeValue, setLinkBarcodeValue] = useState('');
  const purchaseLinkRetryRef = useRef(null);
  const [expectedDraftOpen, setExpectedDraftOpen] = useState(false);

  const currentUserId = useMemo(() => {
    const raw = user?.id ?? user?.userId ?? null;
    return raw != null && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
  }, [user?.id, user?.userId]);

  const receiptOwnerUserId = useMemo(() => {
    const raw =
      receipt?.receipt?.created_by_user_id ??
      receipt?.receipt?.createdByUserId ??
      null;
    return raw != null && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
  }, [receipt?.receipt?.created_by_user_id, receipt?.receipt?.createdByUserId]);

  // Подсказка «приглашённый»; завершать может любой с доступом к закупке (после повторного входа тоже).
  const isReceiptGuest = useMemo(() => {
    if (receiptOwnerUserId == null || currentUserId == null) return false;
    return Number(receiptOwnerUserId) !== Number(currentUserId);
  }, [receiptOwnerUserId, currentUserId]);

  const productsById = useMemo(() => {
    const m = new Map();
    for (const p of products || []) {
      if (p?.id != null) m.set(String(p.id), p);
    }
    return m;
  }, [products]);

  const sortedDetailItems = useMemo(() => {
    const items = detail?.items;
    if (!Array.isArray(items) || items.length === 0) return [];
    const dir = detailExpectedQtySort === 'asc' ? 1 : detailExpectedQtySort === 'desc' ? -1 : 0;
    const qty = (it) => {
      const n = Number(it.expected_quantity);
      return Number.isFinite(n) ? n : 0;
    };
    const stillOpen = (it) => {
      const expected = Math.max(0, Math.floor(qty(it)));
      const received = Math.max(0, Math.floor(Number(it.received_quantity) || 0));
      return received < expected;
    };
    return [...items]
      .map((it, idx) => ({ it, idx }))
      .sort((a, b) => {
        const ao = stillOpen(a.it);
        const bo = stillOpen(b.it);
        if (ao !== bo) return ao ? -1 : 1;
        if (dir) {
          const d = qty(a.it) - qty(b.it);
          if (d !== 0) return d * dir;
        }
        return a.idx - b.idx;
      })
      .map(({ it }) => it);
  }, [detail?.items, detailExpectedQtySort]);

  const detailItemSearchActive = Boolean(normalizeProductSearchQuery(detailItemSearch));

  const purchaseLineMatchesDetailSearch = useCallback(
    (it) => {
      if (!detailItemSearchActive) return true;
      if (
        detailItemSearchProductId != null &&
        String(it.product_id ?? it.productId) === String(detailItemSearchProductId)
      ) {
        return true;
      }
      return (
        filterSupplyItemsByQuery([it], detailItemSearch, { productById: productsById }).length > 0
      );
    },
    [detailItemSearch, detailItemSearchActive, detailItemSearchProductId, productsById]
  );

  const filteredSortedDetailItems = useMemo(
    () =>
      detailItemSearchActive
        ? sortedDetailItems.filter((it) => purchaseLineMatchesDetailSearch(it))
        : sortedDetailItems,
    [sortedDetailItems, detailItemSearchActive, purchaseLineMatchesDetailSearch]
  );

  const filteredEditItemRows = useMemo(() => {
    const rows = (editItems || []).map((it, idx) => ({ it, idx }));
    const visible = detailItemSearchActive
      ? rows.filter(({ it }) => purchaseLineMatchesDetailSearch(it))
      : rows;
    const stillOpen = (it) => {
      const expected = Math.max(0, Math.floor(Number(it.quantity) || 0));
      const received = Math.max(0, Math.floor(Number(it.receivedQuantity) || 0));
      return received < expected;
    };
    return [...visible].sort((a, b) => {
      const ao = stillOpen(a.it);
      const bo = stillOpen(b.it);
      if (ao !== bo) return ao ? -1 : 1;
      return a.idx - b.idx;
    });
  }, [editItems, detailItemSearchActive, purchaseLineMatchesDetailSearch]);

  const receiptAddressProductIds = useMemo(
    () =>
      (Array.isArray(receipt?.items) ? receipt.items : [])
        .map((it) => Number(it.product_id))
        .filter((n) => Number.isFinite(n) && n > 0),
    [receipt?.items]
  );
  const receiptAddresses = useProductAddresses(receiptAddressProductIds, {
    warehouseId: receiptWarehouseId || null,
  });
  const receiptAssignedCode = useCallback(
    (productId) => {
      const p = receiptAddresses.primaryFor(productId, receiptWarehouseId || null);
      return p?.assigned ? p.code : null;
    },
    [receiptAddresses, receiptWarehouseId]
  );

  const sortedReceiptItems = useMemo(() => {
    const items = receipt?.items;
    if (!Array.isArray(items) || items.length === 0) return [];
    if (receiptScannedQtySort != null) {
      const dir = receiptScannedQtySort === 'asc' ? 1 : -1;
      const qty = (it) => {
        const n = Number(it.scanned_quantity);
        return Number.isFinite(n) ? n : 0;
      };
      return [...items].sort((a, b) => {
        const d = qty(a) - qty(b);
        if (d !== 0) return d * dir;
        const sa = String(a.product_sku || a.id || '');
        const sb = String(b.product_sku || b.id || '');
        return sa.localeCompare(sb, 'ru', { numeric: true });
      });
    }
    // Сверху — лишняя приёмка, затем недобор; без расхождений — вниз.
    const byParticipant = sortReceiptItemsByParticipant(items, {
      userId: currentUserId,
      scannerId,
    });
    const status = String(receipt?.receipt?.status || '');
    const expOpts = { scanning: status === 'scanning', status };
    const rank = (it) => {
      if (receiptItemIsExtra(it, expOpts)) return 0;
      if (receiptItemHasDiscrepancy(it, expOpts)) return 1;
      return 2;
    };
    return [...byParticipant].sort((a, b) => rank(a) - rank(b));
  }, [receipt?.items, receipt?.receipt?.status, receiptScannedQtySort, scannerId, currentUserId]);

  useEffect(() => {
    setDetailExpectedQtySort(null);
    setDetailItemSearch('');
    setDetailItemSearchProductId(null);
  }, [detail?.purchase?.id]);

  useEffect(() => {
    const q = normalizeProductSearchQuery(detailItemSearch);
    if (!q || !isLikelyBarcodeScan(q)) {
      setDetailItemSearchProductId(null);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await productsApi.getByBarcode(q);
        const p = res?.data ?? res;
        if (!cancelled) {
          setDetailItemSearchProductId(p?.id != null ? String(p.id) : null);
        }
      } catch {
        if (!cancelled) setDetailItemSearchProductId(null);
      }
    }, 280);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [detailItemSearch]);

  useEffect(() => {
    setReceiptScannedQtySort(null);
  }, [receipt?.receipt?.id]);

  // Старые ссылки ?purchase= / ?purchase_receipt= → канонические пути страниц.
  useEffect(() => {
    const sp = new URLSearchParams(location.search);
    const purchaseRaw = String(sp.get('purchase') || '').trim();
    const ridRaw = String(sp.get('purchase_receipt') || '').trim();
    if (!purchaseRaw && !ridRaw) return undefined;

    let cancelled = false;
    (async () => {
      if (ridRaw && /^\d+$/.test(ridRaw)) {
        const rid = Number(ridRaw);
        if (purchaseRaw && /^\d+$/.test(purchaseRaw)) {
          navigate(purchaseReceiptPath(purchaseRaw, rid), { replace: true });
          return;
        }
        try {
          const data = await purchasesApi.getReceipt(rid);
          const pid = Number(data?.receipt?.purchase_id);
          if (cancelled) return;
          if (Number.isFinite(pid) && pid > 0) {
            navigate(purchaseReceiptPath(pid, rid), { replace: true });
          }
        } catch {
          /* ignore */
        }
        return;
      }
      if (purchaseRaw && /^\d+$/.test(purchaseRaw) && routePurchaseId == null) {
        navigate(purchaseDetailPath(purchaseRaw), { replace: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [location.search, navigate, routePurchaseId]);

  useEffect(() => {
    const openId = location.state?.openPurchaseId;
    if (openId == null || openId === '') return;
    navigate(purchaseDetailPath(openId), { replace: true, state: {} });
  }, [location.state, navigate]);

  useEffect(() => {
    const rid = receipt?.receipt?.id;
    if (!rid || String(receipt?.receipt?.status) !== 'scanning') return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await usersApi.getInviteCandidates();
        const rows = res?.data ?? [];
        if (cancelled) return;
        const meEmail = user?.email ? String(user.email).trim().toLowerCase() : null;
        setInviteUsers(
          (Array.isArray(rows) ? rows : []).filter((u) => {
            if (!u) return false;
            const uidRaw = u.id ?? u.user_id ?? u.userId ?? null;
            const uid =
              uidRaw != null && uidRaw !== '' && Number.isFinite(Number(uidRaw)) ? Number(uidRaw) : null;
            if (currentUserId != null && uid != null && uid === currentUserId) return false;
            const em = u.email ? String(u.email).trim().toLowerCase() : null;
            if (meEmail && em && em === meEmail) return false;
            return true;
          })
        );
      } catch {
        if (!cancelled) setInviteUsers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [receipt?.receipt?.id, receipt?.receipt?.status, currentUserId, user?.email]);

  useEffect(() => {
    const rid = receipt?.receipt?.id;
    if (!rid || String(receipt?.receipt?.status) !== 'scanning') return undefined;
    const t = setInterval(() => {
      purchasesApi.getReceipt(rid).then((data) => setReceipt(data)).catch(() => {});
    }, 1500);
    return () => clearInterval(t);
  }, [receipt?.receipt?.id, receipt?.receipt?.status]);

  const reload = async (opts = {}) => {
    const includeArchived = opts.includeArchived ?? showArchived;
    const supplierId = opts.supplierId ?? filterSupplierId;
    setLoading(true);
    setErr(null);
    try {
      const data = await purchasesApi.list({
        limit: 200,
        ...(includeArchived ? { includeArchived: true } : {}),
        ...(supplierId ? { supplierId } : {}),
      });
      setList(Array.isArray(data) ? data : []);
    } catch (e) {
      setErr(e.response?.data?.message || e.message || 'Не удалось загрузить закупки');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    reload({ includeArchived: showArchived, supplierId: filterSupplierId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showArchived, filterSupplierId]);

  const productOptions = useMemo(() => {
    return (products || []).map((p) => ({
      id: p.id,
      label: `${p.sku || p.id} — ${p.name || 'Без названия'}`,
    }));
  }, [products]);

  const createFilteredProductOptions = useMemo(() => {
    const q = normalizeProductSearchQuery(createProductSearch);
    if (!q) return productOptions;
    const ids = new Set(
      (createSearchResults.length ? createSearchResults : matchProductsLocal(products, q)).map((p) =>
        String(p.id)
      )
    );
    if (ids.size === 0) return productOptions;
    return productOptions.filter((o) => ids.has(String(o.id)));
  }, [productOptions, createProductSearch, createSearchResults, products]);

  const closeCreateModal = useCallback(() => {
    setCreateOpen(false);
    setCreateProductSearch('');
    setCreateSearchResults([]);
    setCreateSelectedProducts([]);
    setExcelImportLoading(false);
    setExcelPreviewInfo(null);
    setCreateItems([]);
  }, []);

  const openCreatePurchase = useCallback(() => {
    applySingleOrgWarehouseDefaults({
      singleOrganizationId,
      singleWarehouseId,
      organizationId: createOrganizationId,
      warehouseId: createWarehouseId,
      setOrganizationId: setCreateOrganizationId,
      setWarehouseId: setCreateWarehouseId,
    });
    setCreateOpen(true);
  }, [
    singleOrganizationId,
    singleWarehouseId,
    createOrganizationId,
    createWarehouseId,
  ]);

  useEffect(() => {
    if (!createOpen) return;
    applySingleOrgWarehouseDefaults({
      singleOrganizationId,
      singleWarehouseId,
      organizationId: createOrganizationId,
      warehouseId: createWarehouseId,
      setOrganizationId: setCreateOrganizationId,
      setWarehouseId: setCreateWarehouseId,
    });
  }, [createOpen, singleOrganizationId, singleWarehouseId, createOrganizationId, createWarehouseId]);

  const closeEditModal = useCallback(() => {
    setEditProductSearch('');
    setEditSearchResults([]);
    setEditSearchLoading(false);
    setEditSaveBusy(false);
  }, []);

  const syncPurchaseDraftFromDetail = useCallback((data) => {
    if (!data?.purchase || String(data.purchase.status || '') === 'archived') {
      setEditOriginal(null);
      setEditItems([]);
      return;
    }
    const p = data.purchase;
    const items = (data.items || []).map((it) => ({
      itemId: it.id,
      productId: String(it.product_id),
      quantity: Math.max(0, Math.floor(Number(it.expected_quantity) || 0)),
      purchasePrice: it.purchase_price ?? it.product_cost ?? '',
      receivedQuantity: Math.max(0, Math.floor(Number(it.received_quantity) || 0)),
      productSku: it.product_sku || '',
      productName: it.product_name || '',
      sourceOrders: it.source_orders,
      reserveOrders: it.reserve_orders,
      reserveFbo: it.reserve_fbo,
    }));
    setEditSupplierId(purchaseHeaderId(p, 'supplier_id', 'supplierId'));
    setEditOrganizationId(purchaseHeaderId(p, 'organization_id', 'organizationId'));
    setEditWarehouseId(purchaseHeaderId(p, 'warehouse_id', 'warehouseId'));
    setEditItems(
      items.length
        ? items
        : [{ itemId: null, productId: '', quantity: 1, purchasePrice: '', receivedQuantity: 0 }]
    );
    setEditOriginal({
      supplierId: purchaseHeaderId(p, 'supplier_id', 'supplierId'),
      organizationId: purchaseHeaderId(p, 'organization_id', 'organizationId'),
      warehouseId: purchaseHeaderId(p, 'warehouse_id', 'warehouseId'),
      items: items.map((it) => ({ ...it })),
    });
    setEditSelectedProducts(
      (data.items || []).map((it) => ({
        id: it.product_id,
        sku: it.product_sku,
        name: it.product_name,
      }))
    );
    setEditProductSearch('');
    setEditSearchResults([]);
  }, []);

  const normalizeDraftItems = useCallback((items) => {
    return (items || [])
      .map((it) => ({
        itemId: it.itemId ?? null,
        productId: it.productId ? String(it.productId) : '',
        quantity: Math.max(0, Math.floor(Number(it.quantity) || 0)),
        purchasePrice: normalizePurchasePrice(it.purchasePrice),
        receivedQuantity: Math.max(0, Math.floor(Number(it.receivedQuantity) || 0)),
      }))
      .filter((it) => it.productId && it.quantity > 0);
  }, []);

  const purchaseDraftDirty = useMemo(() => {
    if (!editOriginal || !detail?.purchase) return false;
    if (editSupplierId !== editOriginal.supplierId) return true;
    if (editOrganizationId !== editOriginal.organizationId) return true;
    if (editWarehouseId !== editOriginal.warehouseId) return true;
    const cur = JSON.stringify(normalizeDraftItems(editItems));
    const orig = JSON.stringify(normalizeDraftItems(editOriginal.items));
    return cur !== orig;
  }, [
    editOriginal,
    detail?.purchase,
    editSupplierId,
    editOrganizationId,
    editWarehouseId,
    editItems,
    normalizeDraftItems,
  ]);

  const isDetailEditable = useMemo(
    () => Boolean(detail?.purchase) && String(detail.purchase.status || '') !== 'archived',
    [detail?.purchase]
  );

  const requestCloseReceipt = useCallback(() => {
    const pid =
      receipt?.receipt?.purchase_id != null
        ? Number(receipt.receipt.purchase_id)
        : routePurchaseId;
    setReceipt(null);
    void reload();
    if (Number.isFinite(pid) && pid > 0) navigate(purchaseDetailPath(pid));
    else navigate(purchasesListPath());
  }, [receipt?.receipt?.purchase_id, routePurchaseId, navigate, reload]);

  const createSupplierPrefixes = useMemo(() => {
    if (!createSupplierId) return [];
    const s = (suppliers || []).find((x) => String(x.id) === String(createSupplierId));
    return supplierPrefixesFromApiConfig(s?.apiConfig || s?.api_config || {});
  }, [suppliers, createSupplierId]);

  const createProductById = useMemo(() => {
    const m = new Map();
    for (const p of mergeProductLists(products, createSelectedProducts, createSearchResults)) {
      if (p?.id != null) m.set(String(p.id), p);
    }
    return m;
  }, [products, createSelectedProducts, createSearchResults]);

  const editProductLabelById = useMemo(() => {
    const m = new Map();
    for (const p of mergeProductLists(products, editSelectedProducts, editSearchResults)) {
      if (p?.id != null) m.set(String(p.id), `${p.sku || '—'} — ${p.name || 'Без названия'}`);
    }
    return m;
  }, [products, editSelectedProducts, editSearchResults]);

  const addProductToCreateItems = useCallback((product, addQty = 1) => {
    const id = product?.id;
    if (id == null || id === '') return;
    setCreateSearchResults((prev) => mergeProductLists(prev, [product]));
    setCreateSelectedProducts((prev) => mergeProductLists(prev, [product]));
    const add = Math.max(1, parseInt(addQty, 10) || 1);
    const idStr = String(id);
    setCreateItems((prev) => {
      const idx = prev.findIndex((x) => String(x.productId) === idStr);
      if (idx >= 0) {
        const cur = Number(prev[idx].quantity) || 0;
        return prev.map((x, i) => (i === idx ? { ...x, productId: idStr, quantity: cur + add } : x));
      }
      const cost = purchaseLineCost({}, product);
      return [...prev, { productId: idStr, quantity: add, purchasePrice: cost != null ? cost : '' }];
    });
  }, []);

  const addProductToEditItems = useCallback((product, addQty = 1) => {
    const id = product?.id;
    if (id == null || id === '') return;
    setEditSearchResults((prev) => mergeProductLists(prev, [product]));
    setEditSelectedProducts((prev) => mergeProductLists(prev, [product]));
    const add = Math.max(1, parseInt(addQty, 10) || 1);
    const idStr = String(id);
    const productSku = product?.sku || '';
    const productName = product?.name || '';
    setEditItems((prev) => {
      const idx = prev.findIndex((x) => String(x.productId) === idStr);
      if (idx >= 0) {
        const cur = Number(prev[idx].quantity) || 0;
        return prev.map((x, i) =>
          i === idx
            ? {
                ...x,
                productId: idStr,
                quantity: cur + add,
                productSku: x.productSku || productSku,
                productName: x.productName || productName,
              }
            : x
        );
      }
      const emptyIdx = prev.findIndex((x) => !x.productId);
      const newRow = {
        itemId: null,
        productId: idStr,
        quantity: add,
        purchasePrice: '',
        receivedQuantity: 0,
        productSku,
        productName,
      };
      if (emptyIdx >= 0) {
        return prev.map((x, i) => (i === emptyIdx ? { ...x, ...newRow } : x));
      }
      return [...prev, newRow];
    });
  }, []);

  useEffect(() => {
    if (!createOpen) return undefined;
    const q = normalizeProductSearchQuery(createProductSearch);
    if (!q) {
      setCreateSearchResults([]);
      return undefined;
    }
    const local = matchProductsLocal(products, q);
    if (local.length) setCreateSearchResults(local);
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const res = await productsApi.getAll({ search: q, limit: 40 });
        const remote = Array.isArray(res?.data) ? res.data : [];
        if (!cancelled) setCreateSearchResults(mergeProductLists(local, remote));
      } catch {
        if (!cancelled) setCreateSearchResults(local);
      }
    }, 320);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [createOpen, createProductSearch, products]);

  const resolveProductForCreate = useCallback(
    async (raw) => {
      const v = normalizeProductSearchQuery(raw);
      if (!v) return null;
      try {
        const res = await productsApi.getByBarcode(v);
        const byBarcode = res?.data ?? res;
        if (byBarcode?.id) return byBarcode;
      } catch {
        /* fallback */
      }
      const local = matchProductsLocal(products, v);
      if (local.length === 1) return local[0];
      const fromResults = createSearchResults.length ? createSearchResults : local;
      if (fromResults.length === 1) return fromResults[0];
      try {
        const res = await productsApi.getAll({ search: v, limit: 5 });
        const list = Array.isArray(res?.data) ? res.data : [];
        if (list.length === 1) return list[0];
      } catch {
        /* ignore */
      }
      return null;
    },
    [products, createSearchResults]
  );

  const handleCreateSearchSubmit = useCallback(
    async (e) => {
      e?.preventDefault?.();
      const q = normalizeProductSearchQuery(createProductSearch);
      if (!q) return;
      setErr(null);
      const matches =
        createSearchResults.length > 0 ? createSearchResults : matchProductsLocal(products, q);
      if (matches.length > 1) return;
      const product = matches.length === 1 ? matches[0] : await resolveProductForCreate(q);
      if (!product?.id) {
        setErr('Товар не найден. Уточните артикул, название или штрихкод.');
        return;
      }
      addProductToCreateItems(product, 1);
      setCreateProductSearch('');
      setCreateSearchResults([]);
    },
    [
      createProductSearch,
      createSearchResults,
      products,
      resolveProductForCreate,
      addProductToCreateItems
    ]
  );

  useEffect(() => {
    if (!isDetailEditable) return undefined;
    const q = normalizeProductSearchQuery(editProductSearch);
    if (!q) {
      setEditSearchResults([]);
      setEditSearchLoading(false);
      return undefined;
    }
    const local = matchProductsLocal(products, q);
    if (local.length) setEditSearchResults(local);
    let cancelled = false;
    const timer = setTimeout(async () => {
      setEditSearchLoading(true);
      try {
        const res = await productsApi.getAll({ search: q, limit: 40 });
        const remote = Array.isArray(res?.data) ? res.data : [];
        if (!cancelled) setEditSearchResults(mergeProductLists(local, remote));
      } catch {
        if (!cancelled) setEditSearchResults(local);
      } finally {
        if (!cancelled) setEditSearchLoading(false);
      }
    }, 320);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isDetailEditable, editProductSearch, products]);

  const saveEditPurchase = async () => {
    const purchaseId = detail?.purchase?.id;
    const orig = editOriginal;
    if (!purchaseId || !orig) return false;

    const normalizedItems = normalizeDraftItems(editItems);

    if (normalizedItems.length === 0) {
      setErr('Добавьте хотя бы одну позицию');
      return false;
    }
    if (!String(editSupplierId || orig?.supplierId || '').trim()) {
      setErr('Выберите поставщика');
      return false;
    }
    if (!String(editOrganizationId || orig?.organizationId || '').trim()) {
      setErr('Выберите организацию');
      return false;
    }
    if (!String(editWarehouseId || orig?.warehouseId || '').trim()) {
      setErr('Выберите склад назначения');
      return false;
    }
    for (const it of normalizedItems) {
      if (it.quantity >= it.receivedQuantity) continue;
      // Приёмка сверх плана уже могла оставить received > expected — это не блокирует
      // добавление других товаров. Ошибка только если ожидание реально уменьшили.
      const origItem =
        it.itemId != null
          ? (orig.items || []).find((o) => Number(o.itemId) === Number(it.itemId))
          : null;
      const origQty = Math.max(0, Math.floor(Number(origItem?.quantity) || 0));
      if (origItem && it.quantity >= origQty) continue;
      const draft = (editItems || []).find((x) => String(x.productId) === String(it.productId));
      const sku =
        String(draft?.productSku || '').trim() ||
        String(
          (editSelectedProducts || []).find((p) => String(p.id) === String(it.productId))?.sku || ''
        ).trim();
      const label = sku || (it.productId ? `#${it.productId}` : '—');
      setErr(
        `По товару ${label} нельзя указать «ожидалось» меньше принятого (${it.receivedQuantity} шт.)`
      );
      return false;
    }

    setEditSaveBusy(true);
    setErr(null);
    try {
      const serverDetail = await purchasesApi.getById(purchaseId);
      const serverItemsById = new Map(
        (serverDetail?.items || [])
          .filter((it) => it.id != null)
          .map((it) => [Number(it.id), it])
      );

      const headerPayload = {};
      const supplierToSave = String(editSupplierId || orig.supplierId || '').trim();
      const organizationToSave = String(editOrganizationId || orig.organizationId || '').trim();
      const warehouseToSave = String(editWarehouseId || orig.warehouseId || '').trim();
      if (supplierToSave && supplierToSave !== orig.supplierId) {
        headerPayload.supplierId = Number(supplierToSave);
      }
      if (organizationToSave && organizationToSave !== orig.organizationId) {
        headerPayload.organizationId = Number(organizationToSave);
      }
      if (warehouseToSave && warehouseToSave !== orig.warehouseId) {
        headerPayload.warehouseId = Number(warehouseToSave);
      }

      const origByItemId = new Map(
        orig.items.filter((i) => i.itemId != null).map((i) => [Number(i.itemId), i])
      );
      const editByItemId = new Map(
        normalizedItems.filter((i) => i.itemId != null).map((i) => [Number(i.itemId), i])
      );

      for (const origItem of orig.items) {
        if (origItem.itemId == null) continue;
        if (editByItemId.has(Number(origItem.itemId))) continue;
        if (origItem.receivedQuantity > 0) {
          const err = new Error('Нельзя удалить строку с уже принятым товаром');
          err.response = { data: { message: err.message } };
          throw err;
        }
        await purchasesApi.removeDraftLineItem(purchaseId, origItem.itemId);
      }

      for (const editItem of normalizedItems) {
        if (editItem.itemId == null) continue;
        const origItem = origByItemId.get(Number(editItem.itemId));
        if (!origItem) continue;

        const origPrice = normalizePurchasePrice(origItem.purchasePrice);
        const newPrice = normalizePurchasePrice(editItem.purchasePrice);
        if (origPrice !== newPrice) {
          await purchasesApi.updatePurchaseItem(purchaseId, editItem.itemId, {
            purchasePrice: newPrice,
          });
        }

        const serverItem = serverItemsById.get(Number(editItem.itemId));
        const serverExpected = Math.max(
          0,
          Math.floor(Number(serverItem?.expected_quantity) || 0)
        );
        const origQty = serverExpected > 0 ? serverExpected : Math.max(0, Math.floor(Number(origItem.quantity) || 0));
        const newQty = editItem.quantity;
        if (newQty > origQty) {
          const payload = {
            productId: Number(editItem.productId),
            quantity: newQty - origQty,
          };
          if (newPrice != null) payload.purchasePrice = newPrice;
          await purchasesApi.appendDraftItems(purchaseId, { items: [payload] });
        } else if (newQty < origQty) {
          await purchasesApi.removeDraftLineItem(purchaseId, editItem.itemId, {
            reduceBy: origQty - newQty,
          });
        }
      }

      const newLines = normalizedItems.filter((i) => i.itemId == null);
      if (newLines.length > 0) {
        await purchasesApi.appendDraftItems(purchaseId, {
          items: newLines.map((it) => {
            const row = {
              productId: Number(it.productId),
              quantity: it.quantity,
            };
            const pp = normalizePurchasePrice(it.purchasePrice);
            if (pp != null) row.purchasePrice = pp;
            return row;
          }),
        });
      }

      if (Object.keys(headerPayload).length > 0) {
        await purchasesApi.updatePurchase(purchaseId, headerPayload);
      }

      closeEditModal();
      await reload();
      const data = await purchasesApi.getById(purchaseId);
      setDetail(data);
      syncPurchaseDraftFromDetail(data);
      toastSuccess('Закупка сохранена');
      return true;
    } catch (e) {
      setErr(formatPurchaseApiError(e, 'Не удалось сохранить изменения закупки'));
      return false;
    } finally {
      setEditSaveBusy(false);
    }
  };

  useEffect(() => {
    if (err && detail && detailErrRef.current) {
      detailErrRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [err, detail]);

  const loadDetail = useCallback(
    async (id) => {
      const pid = Number(id);
      if (!Number.isFinite(pid) || pid < 1) return null;
      setErr(null);
      setDetailLoading(true);
      try {
        const data = await purchasesApi.getById(pid);
        setDetail(data);
        syncPurchaseDraftFromDetail(data);
        return data;
      } catch (e) {
        setErr(e.response?.data?.message || e.message || 'Не удалось загрузить закупку');
        setDetail(null);
        setEditOriginal(null);
        return null;
      } finally {
        setDetailLoading(false);
      }
    },
    [syncPurchaseDraftFromDetail]
  );

  const openDetail = useCallback(
    (id, { replace = false } = {}) => {
      const pid = Number(id);
      if (!Number.isFinite(pid) || pid < 1) return;
      navigate(purchaseDetailPath(pid), replace ? { replace: true } : undefined);
    },
    [navigate]
  );

  const requestCloseDetail = useCallback(async () => {
    // Уход из закупки: несохранённые правки позиций автоматически пишем на сервер.
    if (purchaseDraftDirty && isDetailEditable) {
      const ok = await saveEditPurchase();
      if (!ok) {
        if (
          !await appConfirm(
            'Не удалось сохранить изменения. Выйти без сохранения?'
          )
        ) {
          return;
        }
      }
    }
    setDetail(null);
    setEditOriginal(null);
    setEditItems([]);
    closeEditModal();
    navigate(purchasesListPath());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [purchaseDraftDirty, isDetailEditable, closeEditModal, navigate]);

  const applyReceiptPayload = useCallback(
    (data) => {
      if (!data?.receipt?.id) return;
      setReceipt(data);
      setReceiptRemoveMode(false);
      setScanMsg(null);
      setLastScanLine(null);
      setReceiptScanQuery('');
      const p = data?.purchase || {};
      const dp = detail?.purchase;
      setReceiptWarehouseId(
        p.warehouseId != null
          ? String(p.warehouseId)
          : dp?.warehouse_id != null
            ? String(dp.warehouse_id)
            : singleWarehouseId || ''
      );
      setReceiptSupplierId(
        p.supplierId != null
          ? String(p.supplierId)
          : dp?.supplier_id != null
            ? String(dp.supplier_id)
            : ''
      );
      setReceiptOrganizationId(
        p.organizationId != null
          ? String(p.organizationId)
          : dp?.organization_id != null
            ? String(dp.organization_id)
            : ''
      );
      if (String(data.receipt.status) === 'scanning') {
        setTimeout(() => scanRef.current?.focus(), 80);
      }
    },
    [detail?.purchase, singleWarehouseId]
  );

  const loadReceipt = useCallback(
    async (receiptId) => {
      const rid = Number(receiptId);
      if (!Number.isFinite(rid) || rid < 1) return null;
      setReceiptLoading(true);
      setErr(null);
      try {
        const data = await purchasesApi.getReceipt(rid);
        if (!data?.receipt?.id) {
          setErr('Приёмка не найдена или недоступна');
          return null;
        }
        applyReceiptPayload(data);
        const pid = Number(data.receipt.purchase_id);
        if (Number.isFinite(pid) && pid > 0 && Number(detail?.purchase?.id) !== pid) {
          await loadDetail(pid);
        }
        return data;
      } catch (e) {
        setErr(e.response?.data?.message || e.message || 'Не удалось открыть приёмку');
        return null;
      } finally {
        setReceiptLoading(false);
      }
    },
    [applyReceiptPayload, detail?.purchase?.id, loadDetail]
  );

  const openReceipt = useCallback(
    (receiptId, purchaseId = null) => {
      const rid = Number(receiptId);
      if (!Number.isFinite(rid) || rid < 1) return;
      const pid = Number(purchaseId ?? detail?.purchase?.id ?? routePurchaseId);
      if (Number.isFinite(pid) && pid > 0) {
        navigate(purchaseReceiptPath(pid, rid));
        return;
      }
      void (async () => {
        const data = await loadReceipt(rid);
        const fromApi = Number(data?.receipt?.purchase_id);
        if (Number.isFinite(fromApi) && fromApi > 0) {
          navigate(purchaseReceiptPath(fromApi, rid), { replace: true });
        }
      })();
    },
    [detail?.purchase?.id, routePurchaseId, navigate, loadReceipt]
  );

  const startPurchaseReceipt = useCallback(
    async ({ forceNew = false } = {}) => {
      const purchaseId = detail?.purchase?.id ?? routePurchaseId;
      if (!purchaseId) return null;
      setCreateReceiptBusy(true);
      try {
        setErr(null);
        const r = await purchasesApi.createReceipt(purchaseId, forceNew ? { forceNew: true } : {});
        navigate(purchaseReceiptPath(purchaseId, r.id));
        return r;
      } catch (ex) {
        setErr(ex.response?.data?.message || ex.message || 'Не удалось создать приёмку');
        return null;
      } finally {
        setCreateReceiptBusy(false);
      }
    },
    [detail?.purchase?.id, routePurchaseId, navigate]
  );

  const handleDeletePurchaseReceipt = useCallback(
    async (receiptRow, { closeModal = false } = {}) => {
      const rid = receiptRow?.id;
      if (!rid) return;
      const completed = String(receiptRow.status) === 'completed';
      const msg = completed
        ? `Отменить приёмку №${rid}? Остатки и «в пути» будут откачены; приёмка останется в списке со статусом «отменена».`
        : `Удалить приёмку №${rid}? Отсканированные строки будут сняты, на склад ничего не проведётся.`;
      if (!await appConfirm(msg)) return;
      const pid =
        detail?.purchase?.id ??
        receiptRow?.purchase_id ??
        receipt?.receipt?.purchase_id ??
        routePurchaseId;
      try {
        setDeleteReceiptBusy(rid);
        setErr(null);
        await purchasesApi.deleteReceipt(rid);
        if (closeModal || Number(receipt?.receipt?.id) === Number(rid)) {
          setReceipt(null);
          setScanMsg(null);
          if (Number.isFinite(Number(pid)) && Number(pid) > 0) {
            navigate(purchaseDetailPath(pid));
          } else {
            navigate(purchasesListPath());
          }
        } else if (Number.isFinite(Number(pid)) && Number(pid) > 0) {
          await loadDetail(pid);
        }
        await reload();
      } catch (ex) {
        setErr(ex.response?.data?.message || ex.message || 'Не удалось удалить приёмку');
      } finally {
        setDeleteReceiptBusy(null);
      }
    },
    [
      detail?.purchase?.id,
      receipt?.receipt?.id,
      receipt?.receipt?.purchase_id,
      routePurchaseId,
      reload,
      loadDetail,
      navigate,
    ]
  );

  useEffect(() => {
    if (routePurchaseId == null) {
      if (isListView) {
        setDetail(null);
        setEditOriginal(null);
        setEditItems([]);
        closeEditModal();
      }
      return undefined;
    }
    if (Number(detail?.purchase?.id) === routePurchaseId) return undefined;
    let cancelled = false;
    (async () => {
      await loadDetail(routePurchaseId);
      if (cancelled) return;
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routePurchaseId, isListView]);

  useEffect(() => {
    if (routeReceiptId == null) {
      if (!isReceiptView) {
        setReceipt(null);
        setScanMsg(null);
        setReceiptBodyTab('items');
      }
      return undefined;
    }
    setReceiptBodyTab('items');
    if (Number(receipt?.receipt?.id) === routeReceiptId) return undefined;
    let cancelled = false;
    (async () => {
      await loadReceipt(routeReceiptId);
      if (cancelled) return;
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeReceiptId, isReceiptView]);

  const createPurchase = async () => {
    const items = createItems
      .map((it) => {
        const row = {
          productId: it.productId ? Number(it.productId) : null,
          quantity: Number(it.quantity) || 1,
        };
        if (
          it.purchasePrice != null &&
          it.purchasePrice !== '' &&
          Number.isFinite(Number(it.purchasePrice))
        ) {
          row.purchasePrice = Number(it.purchasePrice);
        }
        return row;
      })
      .filter((it) => it.productId && it.quantity > 0);
    if (items.length === 0) {
      setErr('Добавьте хотя бы одну позицию');
      return;
    }
    if (!String(createSupplierId || '').trim()) {
      setErr('Выберите поставщика');
      return;
    }
    if (!String(createOrganizationId || '').trim()) {
      setErr('Выберите организацию');
      return;
    }
    if (!String(createWarehouseId || '').trim()) {
      setErr('Выберите склад назначения');
      return;
    }
    try {
      const res = await purchasesApi.create({
        supplierId: Number(createSupplierId),
        organizationId: Number(createOrganizationId),
        warehouseId: Number(createWarehouseId),
        items,
      });
      closeCreateModal();
      setCreateSupplierId('');
      setCreateOrganizationId('');
      setCreateWarehouseId('');
      setCreateItems([]);
      setCreateSelectedProducts([]);
      await reload();
      toastSuccess('Закупка создана');
      if (res?.id) openDetail(res.id);
    } catch (e) {
      setErr(e.response?.data?.message || e.message || 'Не удалось создать закупку');
    }
  };

  const loadExcelIntoCreateTable = async (file) => {
    if (!file) return;
    if (!String(createSupplierId || '').trim()) {
      setErr('Выберите поставщика');
      return;
    }
    setExcelImportLoading(true);
    setErr(null);
    setExcelPreviewInfo(null);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('supplierId', String(createSupplierId));
      const res = await purchasesApi.previewExcelImport(formData);
      if (res?.parserVersion && res.parserVersion !== 'v4-article-qty-cost') {
        setErr(
          `На сервере старая версия импорта (${res.parserVersion}). Нужны git pull и pm2 restart erm-api.`
        );
        return;
      }
      const tableItems = Array.isArray(res?.tableItems) ? res.tableItems : [];
      const unresolved = Array.isArray(res?.unresolved) ? res.unresolved : [];
      if (tableItems.length === 0 && unresolved.length === 0) {
        setErr('В файле нет распознанных строк с артикулом и количеством.');
        return;
      }
      const productsFromExcel = tableItems
        .filter((it) => it?.productId != null)
        .map((it) => ({
          id: it.productId,
          sku: it.sku || null,
          name: it.name || null,
          cost: it.cost ?? it.productCost ?? null,
        }));
      if (productsFromExcel.length > 0) {
        setCreateSearchResults((prev) => mergeProductLists(prev, productsFromExcel));
        setCreateSelectedProducts((prev) => mergeProductLists(prev, productsFromExcel));
      }
      setCreateItems(
        tableItems.length > 0
          ? tableItems.map((it) => ({
              productId: String(it.productId),
              quantity: it.quantity,
              purchasePrice: it.purchasePrice ?? it.cost ?? it.productCost ?? null,
            }))
          : []
      );
      const loadedQty = tableItems.reduce((s, it) => s + (Number(it.quantity) || 0), 0);
      let info = `Загружено из Excel: ${res.excelDataRows ?? '—'} строк → ${tableItems.length} поз., ${loadedQty} шт.`;
      if (res.hasImportPrices) info += ' Цены из файла попадут в закупку при сохранении.';
      if (unresolved.length > 0) {
        const extra = unresolved
          .slice(0, 10)
          .map((u) => `${u.cleanSku} (${u.quantity} шт.)`)
          .join(', ');
        const tail = unresolved.length > 10 ? ` … +${unresolved.length - 10}` : '';
        info += ` Не найдены в каталоге (${unresolved.length}): ${extra}${tail}.`;
      }
      setExcelPreviewInfo(info);
    } catch (e) {
      setErr(e.response?.data?.message || e.message || 'Не удалось разобрать Excel');
    } finally {
      setExcelImportLoading(false);
      if (excelInputRef.current) excelInputRef.current.value = '';
    }
  };

  const scheduleReceiptRefresh = useCallback(
    (rid) => {
      const id = rid != null ? Number(rid) : null;
      if (!id || Number.isNaN(id)) return;
      if (receiptRefreshTimerRef.current) {
        clearTimeout(receiptRefreshTimerRef.current);
        receiptRefreshTimerRef.current = null;
      }
      // При активном сканировании не дёргаем getReceipt после каждого скана:
      // один запрос раз в ~1.5с хорошо балансирует актуальность и нагрузку при нескольких сканерах.
      receiptRefreshTimerRef.current = setTimeout(async () => {
        if (receiptRefreshInFlightRef.current) return;
        receiptRefreshInFlightRef.current = true;
        try {
          const data = await purchasesApi.getReceipt(id);
          setReceipt(data);
        } catch {
          /* ignore */
        } finally {
          receiptRefreshInFlightRef.current = false;
        }
      }, 1500);
    },
    [setReceipt]
  );

  const handleManualReceiptQty = useCallback(
    async (it, rawQty) => {
      const rid = receipt?.receipt?.id;
      if (!rid || String(receipt?.receipt?.status) !== 'scanning') return;
      const qty = Math.max(0, Math.floor(Number(rawQty) || 0));
      const prev = Number(it.scanned_quantity) || 0;
      if (qty === prev) return;
      try {
        setManualQtyBusy(it.product_id);
        setErr(null);
        const res = await purchasesApi.setReceiptItemQuantity(rid, {
          productId: it.product_id,
          quantity: qty,
          scannerId: scannerId || null,
        });
        const savedQty = res?.scannedQuantity ?? qty;
        setReceipt((prev) => {
          if (!prev?.items) return prev;
          const pid = Number(it.product_id);
          return {
            ...prev,
            items: prev.items.map((row) =>
              Number(row.product_id) === pid ? { ...row, scanned_quantity: savedQty } : row
            ),
          };
        });
        scheduleReceiptRefresh(rid);
      } catch (ex) {
        setErr(ex.response?.data?.message || ex.message || 'Не удалось сохранить количество');
      } finally {
        setManualQtyBusy(null);
      }
    },
    [receipt?.receipt?.id, receipt?.receipt?.status, scannerId, scheduleReceiptRefresh]
  );

  const ensurePrintHelperUrl = useCallback(async () => {
    if (printHelperUrlRef.current) return printHelperUrlRef.current;
    try {
      const res = await api.get('/config');
      const url = (res?.data?.data?.printHelperUrl ?? res?.data?.printHelperUrl ?? '').trim();
      printHelperUrlRef.current = url || 'http://127.0.0.1:9100';
    } catch {
      printHelperUrlRef.current = 'http://127.0.0.1:9100';
    }
    return printHelperUrlRef.current;
  }, []);

  const printReceiptPackagingLabel = useCallback(
    async (it) => {
      const pid = Number(it?.product_id);
      if (!Number.isFinite(pid) || pid < 1) return;
      setPackagingPrintBusyId(pid);
      setErr(null);
      try {
        const body = await productsApi.getById(pid);
        const product = body?.data ?? body;
        const packs = boxPackagingsFromProduct(product);
        if (!packs.length) {
          setErr('У товара нет ШК упаковки — задайте его в карточке товара');
          return;
        }
        const pack = packs[0];
        const helperUrl = await ensurePrintHelperUrl();
        const out = await printPackagingBarcodeLabel(
          helperUrl,
          pid,
          pack.barcode,
          pack.units_per_box
        );
        if (!out?.ok) {
          setErr(out?.message || 'Не удалось напечатать стикер упаковки');
          return;
        }
        const units = Math.floor(Number(pack.units_per_box) || 0);
        const extra = packs.length > 1 ? `. Упаковок ${packs.length}, напечатана первая` : '';
        toastSuccess(
          `Напечатан ШК упаковки ${pack.barcode}${units > 0 ? ` · ${units} шт` : ''}${extra}`
        );
      } catch (ex) {
        setErr(ex?.response?.data?.message || ex?.message || 'Не удалось напечатать стикер упаковки');
      } finally {
        setPackagingPrintBusyId(null);
      }
    },
    [ensurePrintHelperUrl]
  );

  // Пока приёмка открыта и идёт поток сканов — периодически подтягиваем состояние.
  useEffect(() => {
    const rid = receipt?.receipt?.id;
    if (!rid) return undefined;
    if (pendingScansRef.current <= 0) return undefined;
    let mounted = true;
    const t = setInterval(() => {
      if (!mounted) return;
      if (pendingScansRef.current <= 0) return;
      scheduleReceiptRefresh(rid);
    }, 2000);
    return () => {
      mounted = false;
      clearInterval(t);
    };
  }, [receipt?.receipt?.id, scheduleReceiptRefresh, pendingScans]);

  const scan = async (valueOverride, { productId = null } = {}) => {
    const rid = receipt?.receipt?.id;
    const pidNum = productId != null ? Number(productId) : null;
    const hasProductId = Number.isFinite(pidNum) && pidNum > 0;
    const v = normalizeScanInput(
      valueOverride != null && valueOverride !== ''
        ? valueOverride
        : readScanFieldValue(scanRef.current) ?? receiptScanQuery ?? ''
    );
    if (!rid) return;
    if (!hasProductId && !v) return;
    const effectiveScannerId = scannerId || null;
    const removeMode = isReceiptScannerMode && receiptRemoveMode;
    // Защита от двойного скана: некоторые сканеры шлют и \n, и Enter,
    // из-за чего scan() вызывается два раза почти одновременно.
    const now = Date.now();
    if (scanInFlightRef.current) return;
    const lastKey = `${effectiveScannerId || 'no-scanner'}|${removeMode ? 'rm|' : ''}${hasProductId ? `p:${pidNum}` : v}`;
    if (lastScanRef.current.value === lastKey && now - (lastScanRef.current.at || 0) < 500) return;
    scanInFlightRef.current = true;
    lastScanRef.current = { value: lastKey, at: now };
    try {
      setScanMsg(removeMode ? 'Удаляю…' : 'Сканирую…');
      setLastScanLine(null);
      pendingScansRef.current += 1;
      setPendingScans(pendingScansRef.current);
      const payload = {
        scannerId: effectiveScannerId,
        mode: removeMode ? 'remove' : 'add',
      };
      // ШК обязателен для распознавания упаковки (units_per_box), даже если уже есть productId.
      if (hasProductId) payload.productId = pidNum;
      if (v) payload.barcode = v;
      const scanRes = await purchasesApi.scanReceipt(rid, payload);
      if (scanRes?.ignoredDuplicate) {
        setReceiptScanQuery('');
        clearScanField(scanRef.current);
        setScanMsg(null);
        scanRef.current?.focus();
        return;
      }
      // Оптимистично обновим строку по ответу сервера (productId + scannedQuantity),
      // а полный receipt подтянем с debounce — чтобы несколько сканеров не "забивали" API.
      const updatedProductId = Number(scanRes?.productId);
      const updatedScannedQty = Number(scanRes?.scannedQuantity);
      if (Number.isFinite(updatedProductId) && Number.isFinite(updatedScannedQty) && updatedScannedQty >= 0) {
        lastScannedProductRef.current = updatedProductId;
        setReceipt((prev) => {
          if (!prev?.receipt) return prev;
          const items = Array.isArray(prev.items) ? prev.items : [];
          let hit = false;
          const nextItems = items.map((it) => {
            if (Number(it?.product_id) !== updatedProductId) return it;
            hit = true;
            return { ...it, scanned_quantity: updatedScannedQty };
          });
          // Если товара ещё нет в списке строк (редкий кейс: скан вне позиций закупки) — просто дождёмся refresh.
          return hit ? { ...prev, items: nextItems } : prev;
        });
      }
      scheduleReceiptRefresh(rid);
      // UI списка закупок обновится при следующем reload; не дёргаем его на каждый скан.
      setReceiptScanQuery('');
      clearScanField(scanRef.current);
      setScanMsg(null);
      playEventSound(SOUND_EVENTS.scan_ok);

      // Быстрый статус по последнему скану (без ожидания getReceipt)
      if (Number.isFinite(updatedProductId) && Number.isFinite(updatedScannedQty)) {
        const curItems = Array.isArray(receipt?.items) ? receipt.items : [];
        const hit = curItems.find((it) => Number(it?.product_id) === updatedProductId) || null;
        if (hit) {
          const expected = receiptItemExpectedQty(hit, {
            scanning: String(receipt?.receipt?.status) === 'scanning',
          });
          const over = expected != null && updatedScannedQty > expected;
          setLastScanLine({
            productId: updatedProductId,
            sku: hit.product_sku || '—',
            name: hit.product_name || '—',
            expected,
            scanned: updatedScannedQty,
            over,
            cis: Boolean(scanRes?.cis),
            isBox: Boolean(scanRes?.isBox),
            quantityDelta: Number(scanRes?.quantityDelta) || null,
          });
        }
      }
      scanRef.current?.focus();
    } catch (e) {
      const msg = e.response?.data?.message || e.message || 'Ошибка сканирования';
      const st = e.response?.status;
      if (st === 404 && /не найден/i.test(String(msg)) && v) {
        purchaseLinkRetryRef.current = { rid, barcode: v };
        setLinkBarcodeValue(v);
        setLinkBarcodeOpen(true);
        setScanMsg(null);
      } else {
        setScanMsg(msg);
      }
      playEventSound(SOUND_EVENTS.scan_error);
      setReceiptScanQuery('');
      clearScanField(scanRef.current);
      scanRef.current?.focus();
    } finally {
      pendingScansRef.current = Math.max(0, pendingScansRef.current - 1);
      setPendingScans(pendingScansRef.current);
      scanInFlightRef.current = false;
    }
  };

  const handlePurchaseBarcodeLinked = useCallback(
    async () => {
      setLinkBarcodeOpen(false);
      setLinkBarcodeValue('');
      const pending = purchaseLinkRetryRef.current;
      purchaseLinkRetryRef.current = null;
      if (pending?.rid && pending?.barcode) {
        try {
          setScanMsg('Сканирую…');
          await purchasesApi.scanReceipt(pending.rid, {
            barcode: normalizeScanInput(pending.barcode),
            scannerId: scannerId || null
          });
          scheduleReceiptRefresh(pending.rid);
          setScanMsg('Ок');
          playEventSound(SOUND_EVENTS.scan_ok);
        } catch (e2) {
          setScanMsg(e2.response?.data?.message || e2.message || 'Ошибка сканирования');
          playEventSound(SOUND_EVENTS.scan_error);
        }
      }
      setTimeout(() => scanRef.current?.focus(), 50);
    },
    [scannerId, scheduleReceiptRefresh]
  );

  const acceptPrintedPackagingIntoPurchase = async ({ product, quantity }) => {
    const rid = receipt?.receipt?.id;
    const qty = Math.max(0, Math.floor(Number(quantity) || 0));
    if (!rid) throw new Error('Нет открытой приёмки');
    if (!product?.id || qty <= 0) throw new Error('У упаковки не задано количество штук');
    const scanRes = await purchasesApi.addReceiptQuantity(rid, {
      productId: product.id,
      quantity: qty,
      scannerId: scannerId || null,
    });
    const updatedProductId = Number(scanRes?.productId) || Number(product.id);
    const updatedScannedQty = Number(scanRes?.scannedQuantity);
    if (Number.isFinite(updatedProductId) && Number.isFinite(updatedScannedQty) && updatedScannedQty >= 0) {
      setReceipt((prev) => {
        if (!prev?.receipt) return prev;
        const items = Array.isArray(prev.items) ? prev.items : [];
        let hit = false;
        const nextItems = items.map((it) => {
          if (Number(it?.product_id) !== updatedProductId) return it;
          hit = true;
          return { ...it, scanned_quantity: updatedScannedQty };
        });
        return hit ? { ...prev, items: nextItems } : prev;
      });
    }
    scheduleReceiptRefresh(rid);
    playEventSound(SOUND_EVENTS.scan_ok);
    return { added: qty };
  };

  return (
    <>
      {importOk && (
        <p className="muted" style={{ color: 'var(--success, #198754)', marginBottom: 12 }}>
          {importOk}
        </p>
      )}
      {receiptCompleteInfo && (
        <p className="muted" style={{ color: 'var(--success, #198754)', marginBottom: 12 }}>
          {receiptCompleteInfo}
        </p>
      )}
      {isListView && !createOpen ? (
        <>
      {err && <p className="error">{err}</p>}
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 12, alignItems: 'center' }}>
        <Button onClick={openCreatePurchase}>Новая закупка</Button>
        <Button variant="secondary" onClick={() => navigate('/stock-levels/purchases/forecast')}>
          Прогноз закупки
        </Button>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <span className="muted">Поставщик</span>
          <select
            className="warehouse-ops-select"
            value={filterSupplierId}
            onChange={(e) => setFilterSupplierId(e.target.value)}
          >
            <option value="">Все</option>
            {(suppliers || []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name || `Поставщик #${s.id}`}
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', margin: 0 }}>
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
          />
          Показать архив
        </label>
      </div>

      {loading ? (
        <div className="loading">Загрузка…</div>
      ) : list.length === 0 ? (
        <p className="muted">Закупок пока нет.</p>
      ) : (
        <div className="warehouse-ops-receipts-list-wrap">
          <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--documents table">
            <thead>
              <tr>
                <th>Дата</th>
                <th>№</th>
                <th>Статус</th>
                <th>Поставщик</th>
                <th>Получатель</th>
                <th>Склад</th>
                <th>Заказано, шт.</th>
                <th>Принято, шт.</th>
                <th>Сумма, ₽</th>
              </tr>
            </thead>
            <tbody>
              {list.map((p) => {
                const draftRid =
                  p.scanning_receipt_id != null
                    ? Number(p.scanning_receipt_id)
                    : p.scanningReceiptId != null
                      ? Number(p.scanningReceiptId)
                      : null;
                const hasDraft =
                  Boolean(p.has_receipt_draft ?? p.hasReceiptDraft) ||
                  (Number.isFinite(draftRid) && draftRid > 0);
                const isArchived = String(p.status || '') === 'archived';
                return (
                <tr
                  key={p.id}
                  className="stock-levels-row-clickable"
                  onClick={onNavigationClick(() => {
                    if (hasDraft && Number.isFinite(draftRid) && draftRid > 0) {
                      openReceipt(draftRid, p.id);
                    } else {
                      openDetail(p.id);
                    }
                  })}
                >
                  <td>{fmtDt(p.created_at)}</td>
                  <td>№{p.id}</td>
                  <td>
                    {hasDraft ? (
                      <span
                        title={
                          p.scanning_scanned_total != null || p.scanningScannedTotal != null
                            ? `Приёмка №${draftRid}, отсканировано ${p.scanning_scanned_total ?? p.scanningScannedTotal ?? 0} шт (ещё не в «принято»)`
                            : `Приёмка №${draftRid}`
                        }
                        style={{
                          display: 'inline-block',
                          padding: '2px 8px',
                          borderRadius: 4,
                          fontSize: 12,
                          fontWeight: 600,
                          background: 'var(--warning-bg, #fff3cd)',
                          color: 'var(--warning-fg, #856404)',
                        }}
                      >
                        Приёмка
                      </span>
                    ) : isArchived ? (
                      <span className="muted" style={{ fontSize: 12 }}>
                        Архив
                      </span>
                    ) : (
                      <span className="muted" style={{ fontSize: 12 }}>
                        Открыта
                      </span>
                    )}
                  </td>
                  <td>{p.supplier_name || '—'}</td>
                  <td>{p.organization_name || '—'}</td>
                  <td>{p.warehouse_name || warehouseDisplayLabel(null, p.warehouse_id) || '—'}</td>
                  <td>{qtyCell(p.expected_total ?? p.expectedTotal)}</td>
                  <td>{formatListReceivedCell(p)}</td>
                  <td className="purchase-create-sum-cell">
                    {formatPurchaseMoney(p.expected_amount ?? p.expectedAmount)}
                  </td>
                </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={6}>Итого</td>
                <td>
                  {list.reduce((s, p) => s + purchaseQtyNumber(p.expected_total ?? p.expectedTotal), 0)}
                </td>
                <td>
                  {list.reduce((s, p) => s + purchaseQtyNumber(p.received_total ?? p.receivedTotal), 0)}
                </td>
                <td className="purchase-create-sum-cell">
                  {formatPurchaseMoney(
                    list.reduce((s, p) => {
                      const n = Number(p.expected_amount ?? p.expectedAmount);
                      return s + (Number.isFinite(n) ? n : 0);
                    }, 0)
                  )}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}

        </>
      ) : null}

      {isListView && createOpen ? (
      <div className="purchase-page">
        <div className="warehouse-ops-document-page-head">
          <Button type="button" variant="secondary" size="small" onClick={closeCreateModal}>
            ← К списку
          </Button>
          <PageHeading as="h2" className="warehouse-ops-document-page-title" iconClass="pe-7s-cart">
            Новая закупка
          </PageHeading>
          <div className="warehouse-ops-document-page-actions">
            <Button onClick={createPurchase}>Сохранить</Button>
          </div>
        </div>
        {err && <p className="error">{err}</p>}
        <input
          ref={excelInputRef}
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) loadExcelIntoCreateTable(f);
          }}
        />
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
          <span className="muted" style={{ fontSize: 13 }}>
            Поставщик <span className="warehouse-ops-required-star">*</span>
          </span>
          <select
            className="warehouse-ops-select"
            value={createSupplierId}
            required
            onChange={(e) => setCreateSupplierId(e.target.value)}
          >
            <option value="">— Выберите поставщика —</option>
            {(suppliers || []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name || `Поставщик #${s.id}`}
              </option>
            ))}
          </select>

          <span className="muted" style={{ fontSize: 13 }}>Получатель</span>
          <select
            className="warehouse-ops-select"
            value={createOrganizationId}
            onChange={(e) => setCreateOrganizationId(e.target.value)}
          >
            <option value="">— Выберите организацию —</option>
            {(organizations || []).map((o) => (
              <option key={o.id} value={o.id}>
                {o.name || `Организация #${o.id}`}
              </option>
            ))}
          </select>

          <span className="muted" style={{ fontSize: 13 }}>
            Склад <span className="warehouse-ops-required-star">*</span>
          </span>
          <select
            className="warehouse-ops-select"
            value={createWarehouseId}
            required
            onChange={(e) => setCreateWarehouseId(e.target.value)}
          >
            <option value="">— Выберите склад —</option>
            {(destWarehouses || [])
              .map((w) => (
                <option key={w.id} value={w.id}>
                  {warehouseDisplayLabel(w)}
                </option>
              ))}
          </select>
        </div>
        {createSupplierPrefixes.length > 0 ? (
          <p className="muted" style={{ fontSize: 13, marginBottom: 12 }}>
            Префиксы поставщика для Excel:{' '}
            <strong>{createSupplierPrefixes.map((p) => `"${p}"`).join(', ')}</strong> — будут сняты с начала артикула в файле.
          </p>
        ) : null}
        <div
          className="warehouse-ops-list-form"
          style={{ marginBottom: 14, borderTop: '1px solid var(--border, #e8e8e8)', paddingTop: 12 }}
        >
          <div style={{ marginBottom: 8 }}>
            <label htmlFor="purchase-create-product-search">Поиск (сканер или ввод)</label>
            <div className="purchase-create-search-row">
              <ProductSearchInput
                id="purchase-create-product-search"
                value={createProductSearch}
                onChange={setCreateProductSearch}
                products={products}
                organizationId={createOrganizationId}
                placeholder="Штрихкод, артикул, название"
                onSelect={(p) => {
                  addProductToCreateItems(p, 1);
                  setCreateProductSearch('');
                  setCreateSearchResults([]);
                  setErr(null);
                }}
              />
              <Button
                type="button"
                variant="secondary"
                disabled={excelImportLoading}
                onClick={() => excelInputRef.current?.click()}
              >
                {excelImportLoading ? 'Загрузка…' : 'Загрузить из Excel в таблицу'}
              </Button>
            </div>
          </div>
          {excelPreviewInfo ? (
            <p className="muted" style={{ fontSize: 13, marginBottom: 12, color: 'var(--success, #198754)' }}>
              {excelPreviewInfo}
            </p>
          ) : null}
        </div>
        {createItems.some((it) => it.productId) ? (
          <div className="warehouse-ops-receipt-list-wrap">
            <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table purchase-create-items-table">
              <thead>
                <tr>
                  <th>Артикул</th>
                  <th>Товар</th>
                  <th>Себестоимость</th>
                  <th>Количество</th>
                  <th>Сумма</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {createItems.map((it, idx) => {
                  if (!it.productId) return null;
                  const product = createProductById.get(String(it.productId));
                  const sku = it.productSku || product?.sku || '—';
                  const name = it.productName || product?.name || `Товар #${it.productId}`;
                  const cost = purchaseLineCost(it, product);
                  const qty = Number(it.quantity);
                  const lineSum =
                    cost != null && Number.isFinite(qty) && qty > 0 ? cost * qty : null;
                  return (
                    <tr key={`${it.productId}-${idx}`}>
                      <td className="sku-cell">{sku}</td>
                      <td className="name-cell">{name}</td>
                      <td>
                        <input
                          className="warehouse-ops-qty-input purchase-create-cost-input"
                          type="number"
                          min={0}
                          step="0.01"
                          value={it.purchasePrice ?? (cost != null ? cost : '')}
                          onChange={(e) => {
                            const v = e.target.value;
                            setCreateItems((prev) => prev.map((x, i) => (i === idx ? { ...x, purchasePrice: v } : x)));
                          }}
                        />
                      </td>
                      <td>
                        <input
                          className="warehouse-ops-qty-input"
                          type="number"
                          min={1}
                          value={it.quantity}
                          onChange={(e) => {
                            const v = e.target.value;
                            setCreateItems((prev) => prev.map((x, i) => (i === idx ? { ...x, quantity: v } : x)));
                          }}
                        />
                      </td>
                      <td className="purchase-create-sum-cell">{formatPurchaseMoney(lineSum)}</td>
                      <td>
                        <Button
                          variant="secondary"
                          size="small"
                          onClick={() => setCreateItems((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          Удалить
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="purchase-create-totals">
                  <td colSpan={3}>Итого</td>
                  <td>
                    {createItems.reduce((sum, it) => {
                      if (!it.productId) return sum;
                      const qty = Number(it.quantity);
                      return sum + (Number.isFinite(qty) && qty > 0 ? qty : 0);
                    }, 0)}
                  </td>
                  <td className="purchase-create-sum-cell">
                    {formatPurchaseMoney(
                      createItems.reduce((sum, it) => {
                        if (!it.productId) return sum;
                        const product = createProductById.get(String(it.productId));
                        const cost = purchaseLineCost(it, product);
                        const qty = Number(it.quantity);
                        if (cost == null || !Number.isFinite(qty) || qty <= 0) return sum;
                        return sum + cost * qty;
                      }, 0)
                    )}
                  </td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
        ) : null}
      </div>
      ) : null}

      {isPurchaseView ? (
      <div className="purchase-page">
        <div className="warehouse-ops-document-page-head">
          <Button type="button" variant="secondary" size="small" onClick={requestCloseDetail}>
            ← К списку
          </Button>
          <PageHeading as="h2" className="warehouse-ops-document-page-title" iconClass="pe-7s-cart">
            {detail?.purchase?.id ? `Закупка №${detail.purchase.id}` : 'Закупка'}
          </PageHeading>
          {detail?.purchase?.id ? (
            <div className="warehouse-ops-document-page-actions">
                <TransportTripLink sourceType="purchase" sourceId={detail.purchase.id} />
                <Button
                  variant="secondary"
                  disabled={deletePurchaseBusy}
                  onClick={async (e) => {
                    e.stopPropagation();
                    if (deletePurchaseBusy) return;
                    if (
                      !await appConfirm(
                        `Удалить закупку №${detail.purchase.id}? Снимется только непринятое «в пути». Уже проведённые приёмки и товар на складе останутся, закупка с такими приёмками не удаляется. Если приёмок не было, закупка удалится, а заказы из «В закупке» вернутся в «Новые».`
                      )
                    ) {
                      return;
                    }
                    try {
                      setDeletePurchaseBusy(true);
                      setErr(null);
                      const deleted = await purchasesApi.deletePurchase(detail.purchase.id);
                      setDetail(null);
                      navigate(purchasesListPath());
                      await reload();
                      toastSuccess(
                        deleted?.keptReceipts
                          ? 'Непринятое ожидание снято. Приёмки и товар на складе оставлены.'
                          : 'Закупка удалена'
                      );
                    } catch (ex) {
                      setErr(formatPurchaseApiError(ex, 'Не удалось удалить закупку'));
                    } finally {
                      setDeletePurchaseBusy(false);
                    }
                  }}
                >
                  {deletePurchaseBusy ? 'Удаляю…' : 'Удалить закупку'}
                </Button>
                <Button
                  onClick={async () => {
                    if (createReceiptBusy) return;
                    if (String(detail?.purchase?.status || '') === 'archived') {
                      if (
                        !await appConfirm(
                          'Закупка в архиве (план уже принят). Создать приёмку сверх плана? Лишнее количество уйдёт на склад как перескан.'
                        )
                      ) {
                        return;
                      }
                    }
                    const scanningDraft = findScanningDraftReceipt(detail?.receipts);
                    // Любой незакрытый черновик (в т.ч. со вчера после dailyLogout) — предложить продолжить.
                    if (scanningDraft?.id) {
                      setReceiptDraftChoice({
                        purchaseId: detail.purchase.id,
                        existingReceiptId: scanningDraft.id,
                        draftDate: scanningDraft.started_at || scanningDraft.created_at,
                        sameDay: isReceiptSameCalendarDay(scanningDraft),
                      });
                      return;
                    }
                    await startPurchaseReceipt({ forceNew: false });
                  }}
                  disabled={createReceiptBusy}
                >
                  {createReceiptBusy
                    ? 'Создаю приёмку…'
                    : String(detail?.purchase?.status || '') === 'archived'
                      ? 'Допринять сверх плана'
                      : 'Создать приёмку'}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => setExpectedDraftOpen(true)}
                  disabled={!isDetailEditable}
                >
                  Ожидание
                </Button>
                {purchaseDraftDirty || editSaveBusy ? (
                <Button
                  className="purchase-detail-modal-title__save"
                  disabled={!isDetailEditable || !purchaseDraftDirty || editSaveBusy}
                  onClick={saveEditPurchase}
                  title={
                    !isDetailEditable
                      ? 'Архивная закупка — редактирование недоступно'
                      : 'Сохранить изменения позиций и шапки'
                  }
                >
                  {editSaveBusy ? 'Сохраняю…' : 'Сохранить изменения'}
                </Button>
                ) : null}
            </div>
          ) : null}
        </div>
        <div className="purchase-page__body">
        {detailLoading ? (
          <div className="loading">Загрузка…</div>
        ) : detail?.purchase ? (
          <>
            {err && (
              <p
                ref={detailErrRef}
                className="error"
                role="alert"
                style={{ marginBottom: 12 }}
              >
                {err}
              </p>
            )}
            {String(detail.purchase.status || '') === 'archived' || detail.purchase.supplier_submitted_at ? (
            <p className="warehouse-ops-hint" style={{ marginBottom: 12 }}>
              {String(detail.purchase.status || '') === 'archived' && (
                <>
                  <strong>В архиве</strong> (план принят
                  {detail.purchase.completed_at ? ` · ${fmtDt(detail.purchase.completed_at)}` : ''}
                  ). Можно допринять сверх плана кнопкой ниже.
                </>
              )}
              {detail.purchase.supplier_submitted_at ? (
                <>
                  {String(detail.purchase.status || '') === 'archived' ? ' ' : null}
                  <strong>Отправлено поставщику</strong>
                  {detail.purchase.supplier_order_ref
                    ? ` (№${detail.purchase.supplier_order_ref})`
                    : ''}{' '}
                  · {fmtDt(detail.purchase.supplier_submitted_at)}.
                </>
              ) : null}
            </p>
            ) : null}
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
              <span className="muted" style={{ fontSize: 13 }}>Поставщик</span>
              <select
                className="warehouse-ops-select"
                value={isDetailEditable ? editSupplierId : purchaseHeaderId(detail.purchase, 'supplier_id', 'supplierId')}
                disabled={!isDetailEditable || editSaveBusy}
                onChange={(e) => setEditSupplierId(e.target.value)}
              >
                <option value="">— Выберите поставщика —</option>
                {(suppliers || []).map((s) => (
                  <option key={s.id} value={String(s.id)}>
                    {s.name || `Поставщик #${s.id}`}
                  </option>
                ))}
              </select>
              <span className="muted" style={{ fontSize: 13 }}>Получатель</span>
              <select
                className="warehouse-ops-select"
                value={
                  isDetailEditable
                    ? editOrganizationId
                    : purchaseHeaderId(detail.purchase, 'organization_id', 'organizationId')
                }
                disabled={!isDetailEditable || editSaveBusy}
                onChange={(e) => setEditOrganizationId(e.target.value)}
              >
                <option value="">— Выберите организацию —</option>
                {(organizations || []).map((o) => (
                  <option key={o.id} value={String(o.id)}>
                    {o.name || `Организация #${o.id}`}
                  </option>
                ))}
              </select>
              <span className="muted" style={{ fontSize: 13 }}>Склад (назначение)</span>
              <select
                className="warehouse-ops-select"
                value={
                  isDetailEditable
                    ? editWarehouseId
                    : purchaseHeaderId(detail.purchase, 'warehouse_id', 'warehouseId')
                }
                disabled={!isDetailEditable || editSaveBusy}
                onChange={(e) => setEditWarehouseId(e.target.value)}
              >
                <option value="">— Выберите склад —</option>
                {(destWarehouses || []).map((w) => (
                  <option key={w.id} value={String(w.id)}>
                    {warehouseDisplayLabel(w)}
                  </option>
                ))}
              </select>
            </div>

            <h4>Позиции</h4>
            <div className="warehouse-ops-list-form" style={{ marginBottom: 12 }}>
              <label htmlFor="purchase-detail-item-filter">Поиск в позициях</label>
              <input
                id="purchase-detail-item-filter"
                className="warehouse-ops-scan-input"
                type="search"
                value={detailItemSearch}
                onChange={(e) => setDetailItemSearch(e.target.value)}
                placeholder="Артикул, штрихкод или название"
                autoComplete="off"
                spellCheck={false}
              />
              {detailItemSearchActive ? (
                <p className="muted" style={{ fontSize: 12, margin: '6px 0 0' }}>
                  Найдено:{' '}
                  <strong>
                    {isDetailEditable ? filteredEditItemRows.length : filteredSortedDetailItems.length}
                  </strong>{' '}
                  из <strong>{isDetailEditable ? editItems.length : sortedDetailItems.length}</strong>
                </p>
              ) : null}
            </div>
            {isDetailEditable ? (
              <>
                <div className="warehouse-ops-list-form" style={{ marginBottom: 12 }}>
                  <label htmlFor="purchase-detail-product-search">Добавить товар (сканер или ввод)</label>
                  <ProductSearchInput
                    id="purchase-detail-product-search"
                    value={editProductSearch}
                    onChange={setEditProductSearch}
                    products={products}
                    organizationId={editOrganizationId}
                    placeholder="Штрихкод, артикул, название"
                    disabled={editSaveBusy}
                    onSelect={(p) => {
                      addProductToEditItems(p, 1);
                      setEditProductSearch('');
                      setEditSearchResults([]);
                      setErr(null);
                    }}
                  />
                  {editSearchLoading && (
                    <p className="muted" style={{ fontSize: 12, margin: '8px 0 0' }}>
                      Поиск…
                    </p>
                  )}
                </div>
                {editItems.length > 0 && filteredEditItemRows.length > 0 ? (
                  <div className="warehouse-ops-receipt-list-wrap">
                    <table className="warehouse-ops-receipt-list-table table">
                      <thead>
                        <tr>
                          <th>Артикул</th>
                          <th>Товар</th>
                          <th title="Количество в резерве под заказы и поставки FBO">Резерв</th>
                          <th>Закуп. цена</th>
                          <th>Ожидалось</th>
                          <th>Принято</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {filteredEditItemRows.map(({ it, idx }) => {
                          const received = Math.max(0, Math.floor(Number(it.receivedQuantity) || 0));
                          const minQty = received > 0 ? received : 1;
                          const canRemove = received <= 0;
                          const label =
                            it.productId &&
                            (editProductLabelById.get(String(it.productId)) ||
                              `${it.productSku || '—'} — ${it.productName || 'Без названия'}`);
                          return (
                            <tr key={it.itemId != null ? `line-${it.itemId}` : `new-${idx}-${it.productId || 'empty'}`}>
                              <td className="sku-cell">
                                {it.productSku || (it.productId ? '—' : '—')}
                              </td>
                              <td className="name-cell">
                                {label || '— добавьте через поиск —'}
                              </td>
                              <td className="purchase-line-received" style={{ width: 88 }}>
                                {(() => {
                                  const reserve = formatPurchaseReserve(
                                    it.reserveOrders,
                                    it.reserveFbo,
                                    it.sourceOrders
                                  );
                                  return (
                                    <span className="purchase-line-received__value" title={reserve.title}>
                                      {reserve.text}
                                    </span>
                                  );
                                })()}
                              </td>
                              <td style={{ width: 120 }}>
                                <input
                                  className="warehouse-ops-qty-input"
                                  type="number"
                                  min={0}
                                  step="0.01"
                                  value={it.purchasePrice ?? ''}
                                  disabled={editSaveBusy || !it.productId}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    setEditItems((prev) =>
                                      prev.map((x, i) => (i === idx ? { ...x, purchasePrice: v } : x))
                                    );
                                  }}
                                />
                              </td>
                              <td style={{ width: 100 }}>
                                <input
                                  className="warehouse-ops-qty-input"
                                  type="number"
                                  min={minQty}
                                  value={it.quantity}
                                  disabled={editSaveBusy || !it.productId}
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    setEditItems((prev) =>
                                      prev.map((x, i) => (i === idx ? { ...x, quantity: v } : x))
                                    );
                                  }}
                                />
                              </td>
                              <td className="purchase-line-received">
                                <span className="purchase-line-received__value">
                                  {formatPurchaseReceivedCell(it.quantity, received)}
                                </span>
                              </td>
                              <td>
                                <Button
                                  variant="secondary"
                                  size="small"
                                  disabled={editSaveBusy || !canRemove || !it.productId}
                                  title={
                                    canRemove
                                      ? 'Удалить строку'
                                      : 'Нельзя удалить — уже есть принятое количество'
                                  }
                                  onClick={() => setEditItems((prev) => prev.filter((_, i) => i !== idx))}
                                >
                                  Удалить
                                </Button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {(() => {
                      const expected = sumPurchaseQtyAndAmount(
                        editItems,
                        (it) => (it.productId ? it.quantity : 0),
                        (it) => normalizePurchasePrice(it.purchasePrice)
                      );
                      const received = sumPurchaseQtyAndAmount(
                        editItems,
                        (it) => it.receivedQuantity,
                        (it) => normalizePurchasePrice(it.purchasePrice)
                      );
                      return (
                        <p className="muted purchase-totals-line">
                          {formatPurchaseTotalsLine({
                            expectedQty: expected.qty,
                            receivedQty: received.qty,
                            expectedAmount: expected.amount,
                            receivedAmount: received.amount,
                            filtered: detailItemSearchActive,
                          })}
                        </p>
                      );
                    })()}
                  </div>
                ) : editItems.length > 0 && detailItemSearchActive ? (
                  <p className="muted">Ничего не найдено по запросу.</p>
                ) : (
                  <p className="muted">Нет строк — добавьте товар через поиск.</p>
                )}
              </>
            ) : (
              <>
            <p className="muted" style={{ marginBottom: 10, fontSize: 13 }}>
              Если «ожидалось» больше «принято», укажите в штуках, на сколько уменьшить ожидание (не обязательно на всё непринятое):
              остаток по строке можно принять позже той же закупкой. Incoming уменьшится на выбранное число; уже принятое на склад не
              затрагивается. Заказы в привязке сверх нового «ожидалось» вернутся в «Новый», если нет другой закупки.
            </p>
            {Array.isArray(detail.items) && detail.items.length > 0 ? (
              filteredSortedDetailItems.length > 0 ? (
              <div className="warehouse-ops-receipt-list-wrap">
                <table className="warehouse-ops-receipt-list-table table">
                  <thead>
                    <tr>
                      <th>Артикул</th>
                      <th>Товар</th>
                      <th title="Количество в резерве под заказы и поставки FBO">Резерв</th>
                      <th>Закуп. цена</th>
                      <th>
                        <button
                          type="button"
                          onClick={() =>
                            setDetailExpectedQtySort((prev) =>
                              prev == null ? 'asc' : prev === 'asc' ? 'desc' : null
                            )
                          }
                          title={
                            detailExpectedQtySort == null
                              ? 'Сортировать по ожидаемому количеству'
                              : detailExpectedQtySort === 'asc'
                                ? 'Сейчас по возрастанию — по убыванию'
                                : 'Сбросить сортировку'
                          }
                          style={{
                            background: 'none',
                            border: 'none',
                            cursor: 'pointer',
                            font: 'inherit',
                            padding: 0,
                            textAlign: 'left',
                            textDecoration: detailExpectedQtySort ? 'underline' : 'underline dotted',
                            fontWeight: detailExpectedQtySort ? 600 : 400,
                            color: 'inherit',
                          }}
                        >
                          Ожидалось
                          {detailExpectedQtySort === 'asc' ? ' ↑' : ''}
                          {detailExpectedQtySort === 'desc' ? ' ↓' : ''}
                        </button>
                      </th>
                      <th>Принято</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSortedDetailItems.map((it) => {
                      const reserve = formatPurchaseReserve(
                        it.reserve_orders,
                        it.reserve_fbo,
                        it.source_orders
                      );
                      return (
                      <tr key={it.id}>
                        <td className="sku-cell">{it.product_sku || '—'}</td>
                        <td className="name-cell">{it.product_name || '—'}</td>
                        <td title={reserve.title}>{reserve.text}</td>
                        <td style={{ width: 140 }}>
                          {it.purchase_price ?? it.product_cost ?? '—'}
                        </td>
                        <td>{it.expected_quantity}</td>
                        <td>{formatPurchaseReceivedCell(it.expected_quantity, it.received_quantity)}</td>
                        <td onClick={(e) => e.stopPropagation()}>
                          {(() => {
                            const exp = Number(it.expected_quantity);
                            const rec = Number(it.received_quantity);
                            const expected = Math.max(
                              0,
                              Math.floor(Number.isFinite(exp) ? exp : 0)
                            );
                            const received = Math.max(
                              0,
                              Math.floor(Number.isFinite(rec) ? rec : 0)
                            );
                            const unreceived = Math.max(0, expected - received);
                            if (unreceived <= 0) {
                              return <span className="muted">—</span>;
                            }
                            return (
                              <PurchaseLineReduceControls
                                purchaseId={detail.purchase.id}
                                itemId={it.id}
                                expected={expected}
                                received={received}
                                unreceived={unreceived}
                                setErr={setErr}
                                busy={lineActionBusy === it.id}
                                setBusy={setLineActionBusy}
                                onDone={async () => {
                                  await loadDetail(detail.purchase.id);
                                  await reload();
                                }}
                              />
                            );
                          })()}
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
                {(() => {
                  const rows = Array.isArray(detail?.items) ? detail.items : [];
                  const expected = sumPurchaseQtyAndAmount(
                    rows,
                    (it) => it.expected_quantity,
                    purchaseStoredLinePrice
                  );
                  const received = sumPurchaseQtyAndAmount(
                    rows,
                    (it) => it.received_quantity,
                    purchaseStoredLinePrice
                  );
                  return (
                    <p className="muted purchase-totals-line">
                      {formatPurchaseTotalsLine({
                        expectedQty: expected.qty,
                        receivedQty: received.qty,
                        expectedAmount: expected.amount,
                        receivedAmount: received.amount,
                        filtered: detailItemSearchActive,
                      })}
                    </p>
                  );
                })()}
              </div>
              ) : (
                <p className="muted">Ничего не найдено по запросу.</p>
              )
            ) : (
              <p className="muted">Нет строк.</p>
            )}
              </>
            )}

            <h4 style={{ marginTop: 14 }}>Приёмки</h4>
            {Array.isArray(detail.receipts) && detail.receipts.length > 0 ? (
              <div className="warehouse-ops-receipt-list-wrap">
                <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--documents table">
                  <thead>
                    <tr>
                      <th>Дата</th>
                      <th>№</th>
                      <th>Склад</th>
                      <th>Статус</th>
                      <th>Позиций</th>
                      <th title="Сумма сканов в этой приёмке">Шт.</th>
                      <th>Сумма, ₽</th>
                      <th>Действия</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.receipts.map((r) => {
                      const isScanning = String(r.status) === 'scanning';
                      const isExpected = String(r.status) === 'expected';
                      const isCancelled = String(r.status) === 'cancelled';
                      const receiptNote = r.note != null && String(r.note).trim() !== '' ? String(r.note).trim() : '';
                      return (
                        <tr key={r.id}>
                          <td>{fmtDt(r.cancelled_at || r.started_at || r.created_at)}</td>
                          <td>
                            №{r.id}
                            {receiptNote ? (
                              <div className="muted" style={{ fontSize: 12, marginTop: 2 }}>
                                {receiptNote}
                              </div>
                            ) : null}
                          </td>
                          <td>{r.warehouse_name || warehouseDisplayLabel(null, r.warehouse_id) || '—'}</td>
                          <td>{receiptStatusLabel(r.status)}</td>
                          <td>{r.items_count ?? '—'}</td>
                          <td>
                            {qtyCell(
                              isExpected
                                ? (r.expected_total ?? r.expectedTotal)
                                : (r.scanned_total ?? r.scannedTotal)
                            )}
                          </td>
                          <td className="purchase-create-sum-cell">
                            {formatPurchaseMoney(r.scanned_amount ?? r.scannedAmount)}
                          </td>
                          <td>
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                              <Button
                                variant="secondary"
                                size="small"
                                disabled={receiptLoading}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (isExpected) setExpectedDraftOpen(true);
                                  else openReceipt(r.id);
                                }}
                              >
                                {receiptLoading
                                  ? 'Открываю…'
                                  : isExpected
                                    ? 'Редактировать'
                                    : isScanning
                                      ? 'Редактировать'
                                      : 'Открыть'}
                              </Button>
                              {!isCancelled ? (
                                <Button
                                  variant="secondary"
                                  size="small"
                                  disabled={deleteReceiptBusy === r.id}
                                  onClick={() => handleDeletePurchaseReceipt(r)}
                                >
                                  {deleteReceiptBusy === r.id
                                    ? '…'
                                    : String(r.status) === 'completed'
                                      ? 'Отменить'
                                      : 'Удалить'}
                                </Button>
                              ) : null}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="muted">Пока нет приёмок.</p>
            )}
          </>
        ) : null}
        </div>
      </div>
      ) : null}

      {isReceiptView ? (
      <div className="purchase-page">
        <div className="purchase-page__header">
          <Button variant="secondary" onClick={requestCloseReceipt}>
            ← К закупке
          </Button>
          <div className="purchase-detail-modal-title">
            <PageHeading
              as="h2"
              className="purchase-detail-modal-title__heading"
              iconClass="pe-7s-download"
              style={{ margin: 0, fontSize: 20 }}
            >
              {receiptLoading && !receipt?.receipt?.id
                ? 'Загрузка приёмки…'
                : receipt?.receipt?.id
                  ? `Приёмка №${receipt.receipt.id}`
                  : 'Приёмка'}
            </PageHeading>
            {receipt?.receipt?.id
              ? (() => {
                  const isReceiptScanning = String(receipt.receipt.status) === 'scanning';
                  return (
                    <div className="purchase-detail-modal-title__actions">
                      {isReceiptScanning && !isReceiptGuest ? (
                        <InviteUserButton
                          users={inviteUsers}
                          busy={inviteBusy}
                          excludeUserId={currentUserId}
                          onInvite={async (uid) => {
                            const rid = receipt?.receipt?.id;
                            if (!rid || inviteBusy) return;
                            try {
                              setInviteBusy(true);
                              setErr(null);
                              await purchasesApi.inviteToReceipt(rid, { userId: uid });
                              setReceiptCompleteInfo('Приглашение отправлено в уведомления.');
                            } catch (ex) {
                              setErr(
                                ex.response?.data?.message ||
                                  ex.message ||
                                  'Не удалось отправить приглашение'
                              );
                            } finally {
                              setInviteBusy(false);
                            }
                          }}
                        />
                      ) : null}
                      {isReceiptScanning ? (
                        <Button
                          onClick={async () => {
                            const completedReceiptId = receipt.receipt.id;
                            const completedPurchaseId =
                              detail?.purchase?.id ?? receipt.receipt.purchase_id ?? routePurchaseId;
                            let res;
                            try {
                              setErr(null);
                              res = await purchasesApi.completeReceipt(completedReceiptId, {
                                warehouseId: receiptWarehouseId || null,
                              });
                            } catch (ex) {
                              setErr(
                                ex.response?.data?.message ||
                                  ex.message ||
                                  'Не удалось завершить приёмку'
                              );
                              return;
                            }
                            setReceipt(null);
                            setScanMsg(null);
                            await reload();
                            if (completedPurchaseId) openDetail(completedPurchaseId);
                            else navigate(purchasesListPath());
                            if (Array.isArray(res?.extras) && res.extras.length > 0) {
                              const totalExtra = res.extras.reduce(
                                (s, x) => s + (Number(x.quantity) || 0),
                                0
                              );
                              setReceiptCompleteInfo(
                                `Приёмка завершена. Излишек: ${res.extras.length} поз., ${totalExtra} шт. — товар уже принят на склад.`
                              );
                            }
                            if (res?.stockProblems?.length) {
                              setErr(`Проблемы с покрытием резерва: ${res.stockProblems.length} SKU`);
                            }
                            if (res?.warehouseReceiptId) {
                              navigate('/stock-levels/warehouse?op=receipts_list', {
                                state: { openReceiptId: res.warehouseReceiptId },
                              });
                            }
                          }}
                        >
                          Завершить
                        </Button>
                      ) : null}
                      {!isReceiptGuest ? (
                        <Button
                          variant="secondary"
                          disabled={deleteReceiptBusy === receipt.receipt.id}
                          onClick={() =>
                            handleDeletePurchaseReceipt(receipt.receipt, { closeModal: true })
                          }
                        >
                          {deleteReceiptBusy === receipt.receipt.id ? 'Удаляю…' : 'Удалить'}
                        </Button>
                      ) : null}
                    </div>
                  );
                })()
              : null}
          </div>
        </div>
        <div className="purchase-page__body">
        {receiptLoading && !receipt?.receipt?.id ? (
          <div className="loading">Загрузка приёмки…</div>
        ) : null}
        {receipt?.receipt ? (
          <>
            {err ? (
              <p className="error" role="alert" style={{ marginBottom: 12 }}>
                {err}
              </p>
            ) : null}
            {(() => {
              const isReceiptScanning = String(receipt.receipt.status) === 'scanning';
              const isReceiptCancelled = String(receipt.receipt.status) === 'cancelled';
              return (
                <>
            <p className="warehouse-ops-hint" style={{ marginBottom: 12 }}>
              статус: {receiptStatusLabel(receipt.receipt.status)} · закупка №{receipt.receipt.purchase_id}
              {receipt.receipt.completed_at ? ` · завершена ${fmtDt(receipt.receipt.completed_at)}` : ''}
              {receipt.receipt.cancelled_at ? ` · отменена ${fmtDt(receipt.receipt.cancelled_at)}` : ''}
              {receipt.hasExpectedDraft ? (
                <>
                  {' '}
                  · сравнение с <strong>«Ожидается»</strong>
                </>
              ) : null}
            </p>
            {!isReceiptScanning ? (
              <p className="warehouse-ops-hint" style={{ marginBottom: 12 }}>
                {isReceiptCancelled
                  ? 'Приёмка отменена: остатки откачены. Просмотр только для истории.'
                  : 'Завершённую приёмку можно просмотреть или отменить (с откатом остатков). Редактирование количеств недоступно.'}
              </p>
            ) : null}
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
              <span className="muted" style={{ fontSize: 13 }}>Поставщик</span>
              <select
                className="warehouse-ops-select"
                value={receiptSupplierId}
                disabled={!isReceiptScanning}
                onChange={async (e) => {
                  const v = e.target.value;
                  setReceiptSupplierId(v);
                  if (!v) {
                    setErr('Выберите поставщика');
                    return;
                  }
                  try {
                    setErr(null);
                    await purchasesApi.updatePurchase(receipt.receipt.purchase_id, {
                      supplierId: Number(v),
                    });
                    if (detail?.purchase?.id) await loadDetail(detail.purchase.id);
                    await loadReceipt(receipt.receipt.id);
                  } catch (ex) {
                    setErr(ex.response?.data?.message || ex.message || 'Не удалось обновить поставщика');
                  }
                }}
              >
                <option value="">— Выберите поставщика —</option>
                {(suppliers || []).map((s) => (
                  <option key={s.id} value={String(s.id)}>
                    {s.name || `Поставщик #${s.id}`}
                  </option>
                ))}
              </select>
              <span className="muted" style={{ fontSize: 13 }}>Получатель</span>
              <select
                className="warehouse-ops-select"
                value={receiptOrganizationId}
                disabled={!isReceiptScanning}
                onChange={async (e) => {
                  const v = e.target.value;
                  setReceiptOrganizationId(v);
                  try {
                    setErr(null);
                    await purchasesApi.updatePurchase(receipt.receipt.purchase_id, {
                      organizationId: v === '' ? null : Number(v),
                    });
                    if (detail?.purchase?.id) await loadDetail(detail.purchase.id);
                    await loadReceipt(receipt.receipt.id);
                  } catch (ex) {
                    setErr(ex.response?.data?.message || ex.message || 'Не удалось обновить организацию');
                  }
                }}
              >
                <option value="">— Не указан —</option>
                {(organizations || []).map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name || `Организация #${o.id}`}
                  </option>
                ))}
              </select>
              <span className="muted" style={{ fontSize: 13 }}>Склад приёмки</span>
              <select
                className="warehouse-ops-select"
                value={receiptWarehouseId}
                onChange={(e) => setReceiptWarehouseId(e.target.value)}
              >
                <option value="">— По умолчанию —</option>
                {(destWarehouses || []).map((w) => (
                    <option key={w.id} value={w.id}>
                      {warehouseDisplayLabel(w)}
                    </option>
                  ))}
              </select>
            </div>
            {isReceiptGuest ? (
              <p className="warehouse-ops-hint" style={{ marginBottom: 10 }}>
                Вы приглашены в совместную приёмку: сканируйте товары — они попадут в общий список. Завершить может любой сотрудник с доступом к закупке.
              </p>
            ) : null}
            <div className="purchase-receipt-tabs" role="tablist" aria-label="Разделы приёмки">
              <button
                type="button"
                role="tab"
                aria-selected={receiptBodyTab === 'items'}
                className={`purchase-receipt-tab${receiptBodyTab === 'items' ? ' active' : ''}`}
                onClick={() => setReceiptBodyTab('items')}
              >
                Приёмка
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={receiptBodyTab === 'cargo'}
                className={`purchase-receipt-tab${receiptBodyTab === 'cargo' ? ' active' : ''}`}
                onClick={() => setReceiptBodyTab('cargo')}
              >
                Состав грузомест
              </button>
            </div>
            {receipt?.receipt?.purchase_id ? (
              <PurchaseCargoReceive
                purchaseId={receipt.receipt.purchase_id}
                editable={isReceiptScanning}
                currentUserId={currentUserId}
                embeddedInReceipt
                showScan={receiptBodyTab === 'items'}
                showList={receiptBodyTab === 'cargo'}
                onChanged={() => {
                  if (receipt?.receipt?.id) scheduleReceiptRefresh(receipt.receipt.id);
                }}
                onPlaceAccepted={() => {
                  scanRef.current?.focus();
                }}
              />
            ) : receiptBodyTab === 'cargo' ? (
              <p className="muted">Нет привязки к закупке — грузоместа недоступны.</p>
            ) : null}
            {receiptBodyTab === 'items' ? (
              <>
            {isReceiptScanning && isReceiptScannerMode ? (
            <div className="receipt-scan-split">
            <div className="receipt-scan-split__product">
              <p className="receipt-scan-split__label">Скан товара</p>
              <div className="receipt-scan-split__product-row">
                <ProductSearchInput
                  id="purchase-receipt-product-search"
                  inputRef={scanRef}
                  value={receiptScanQuery}
                  onChange={setReceiptScanQuery}
                  products={products}
                  organizationId={receiptOrganizationId || null}
                  autoSelectSingleScan
                  placeholder={
                    receiptRemoveMode
                      ? 'Сканируйте товар или ШК коробки для удаления'
                      : chestnyZnakEnabled
                        ? 'Штрихкод / ШК коробки / КИ / артикул'
                        : 'Штрихкод / ШК коробки / артикул'
                  }
                  onSelect={(p) => {
                    const code = normalizeScanInput(receiptScanQuery);
                    void scan(code, { productId: p?.id });
                  }}
                  onNoMatch={(q) => {
                    const code = normalizeScanInput(q);
                    if (!code) return;
                    if (!isCompleteScannerCode(code) && !isLikelyBarcodeScan(code) && code.length < 8) return;
                    void scan(code);
                  }}
                />
              <Button
                type="button"
                variant={receiptRemoveMode ? 'primary' : 'secondary'}
                onClick={() => {
                  setReceiptRemoveMode((v) => !v);
                  scanRef.current?.focus();
                }}
                title="Включите режим и отсканируйте товар или ШК коробки — количество уменьшится"
              >
                {receiptRemoveMode ? 'Отмена удаления' : 'Удалить товар'}
              </Button>
              </div>
            </div>
              <PackagingLabelScanField
                side
                idPrefix="purchase-receipt-packaging-label"
                onAccepted={acceptPrintedPackagingIntoPurchase}
              />
            </div>
            ) : isReceiptScanning ? (
              <PackagingLabelScanField
                idPrefix="purchase-receipt-packaging-label"
                onAccepted={acceptPrintedPackagingIntoPurchase}
              />
            ) : null}
            {isReceiptScanning && isReceiptScannerMode && receiptRemoveMode ? (
              <p className="warehouse-ops-hint" style={{ marginBottom: 8 }}>
                Режим удаления: следующий скан уменьшит принятое количество (ШК штуки −1, ШК коробки −шт. в упаковке).
              </p>
            ) : null}
            {isReceiptScanning && !isReceiptScannerMode ? (
              <p className="warehouse-ops-hint" style={{ marginBottom: 8 }}>
                Ручная приёмка: укажите количество в колонке «Принято». Режим можно сменить в настройках аккаунта.
              </p>
            ) : null}
            {isReceiptScanning && pendingScans > 0 ? (
              <p className="muted" style={{ marginTop: 8 }} role="status">
                В очереди сканов: <strong>{pendingScans}</strong> · список обновляется автоматически
              </p>
            ) : isReceiptScanning && scanMsg ? (
              <p className="muted" style={{ marginTop: 8 }}>{scanMsg}</p>
            ) : null}
            {isReceiptScanning && lastScanLine && (() => {
              const lastCell =
                receiptAddresses.enabled ? receiptAssignedCode(lastScanLine.productId) : null;
              return (
              <div
                role="status"
                style={{
                  marginTop: 10,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: `1px solid ${lastScanLine.over ? '#d33' : 'rgba(0,0,0,0.12)'}`,
                  background: lastScanLine.over ? 'rgba(211,51,51,0.08)' : 'rgba(0,0,0,0.03)',
                }}
              >
                <div style={{ fontWeight: 600, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <span>
                    {lastScanLine.sku} — {lastScanLine.name}
                  </span>
                  {receiptAddresses.enabled ? (
                    <ReceiptAssignCell
                      warehouseId={receiptWarehouseId}
                      productId={lastScanLine.productId}
                      address={lastCell}
                      large
                      onAssigned={receiptAddresses.reload}
                    />
                  ) : null}
                </div>
                <div className="muted" style={{ marginTop: 4 }}>
                  Принято {lastScanLine.scanned}/{lastScanLine.expected ?? '—'}
                  {lastScanLine.isBox && lastScanLine.quantityDelta
                    ? ` · упаковка +${Math.abs(Number(lastScanLine.quantityDelta))} шт`
                    : ''}
                  {lastScanLine.over
                    ? ` · Перескан +${Math.max(
                        0,
                        (Number(lastScanLine.scanned) || 0) -
                          (Number(lastScanLine.expected) || 0)
                      )} шт`
                    : ''}
                  {chestnyZnakEnabled && lastScanLine.cis ? ' · КИ записан' : ''}
                </div>
              </div>
              );
            })()}

            <h4 style={{ marginTop: 14 }}>{isReceiptScanning ? 'Отсканировано' : 'Принято по приёмке'}</h4>
            {receiptAddresses.enabled ? (
              <p className="muted" style={{ marginTop: 4, marginBottom: 8, fontSize: 13 }}>
                В колонке «Ячейка» — куда класть. Если не закреплена — можно закрепить прямо здесь (скан или адрес).
                При завершении приёмки (если включён учёт по ячейкам) товар попадёт в закреплённую ячейку сам.
              </p>
            ) : null}
            {Array.isArray(receipt.items) && receipt.items.length > 0 ? (
              (() => {
                const extraOpts = { scanning: isReceiptScanning, status: String(receipt?.receipt?.status || '') };
                return (
              <div className="warehouse-ops-receipt-list-wrap">
                <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--purchase-scan table">
                  <thead>
                    <tr>
                      <th>Артикул</th>
                      <th>Товар</th>
                      {receiptAddresses.enabled ? <th>Ячейка</th> : null}
                      <th className="warehouse-ops-receipt-num warehouse-ops-receipt-num--price">Закуп. цена</th>
                      <th
                        className="warehouse-ops-receipt-num"
                        title="Сколько ещё нужно принять с учётом прошлых приёмок по этой закупке"
                      >
                        Ожидается
                      </th>
                      <th className="warehouse-ops-receipt-num">Принято</th>
                      <th className="warehouse-ops-receipt-num" title="Сколько ещё нужно / сколько сверх плана">
                        Осталось / перескан
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedReceiptItems.map((it) => {
                      const cellCode = receiptAddresses.enabled
                        ? receiptAssignedCode(it.product_id)
                        : null;
                      const expected = receiptItemExpectedQty(it, { scanning: isReceiptScanning });
                      const scanned = Number(it.scanned_quantity) || 0;
                      const remain = expected != null ? Math.max(0, expected - scanned) : null;
                      const overQty =
                        expected == null
                          ? scanned > 0
                            ? scanned
                            : 0
                          : Math.max(0, scanned - expected);
                      const diff = expected != null ? scanned - expected : scanned > 0 ? scanned : null;
                      const surplus = receiptItemSurplusQty(it, extraOpts);
                      const unplanned = receiptItemIsUnplanned(it, extraOpts) && scanned > 0;
                      const isExtra = unplanned || surplus > 0;
                      const extraQty = unplanned ? Math.max(scanned, surplus) : surplus;
                      const isOver = isExtra || overQty > 0;
                      const isExact = !isExtra && diff != null && diff === 0 && expected !== 0;
                      const isUnder = !isExtra && remain != null && remain > 0 && scanned > 0;
                      const cellStyle = isOver
                        ? { color: '#b00020', fontWeight: 700 }
                        : isExact
                          ? { color: '#1b5e20', fontWeight: 700 }
                          : isUnder
                            ? { color: '#8a6d00', fontWeight: 700 }
                            : {};
                      const isScanning = String(receipt?.receipt?.status) === 'scanning';
                      return (
                      <tr
                        key={receiptItemRowKey(it)}
                        className={isExtra ? 'warehouse-ops-receipt-row--extra' : undefined}
                      >
                        <td className="sku-cell">{it.product_sku || '—'}</td>
                        <td className="name-cell">
                          <div className="warehouse-ops-receipt-product">
                            <span className="warehouse-ops-receipt-product__name">
                              {it.product_name || '—'}
                            </span>
                            {it.product_id ? (
                              <Button
                                type="button"
                                variant="secondary"
                                size="small"
                                className="btn-icon btn-icon-only warehouse-ops-receipt-pack-print"
                                title="Печать стикера упаковки"
                                aria-label="Печать стикера упаковки"
                                disabled={packagingPrintBusyId === it.product_id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void printReceiptPackagingLabel(it);
                                }}
                              >
                                {packagingPrintBusyId === it.product_id ? '…' : '🏷️'}
                              </Button>
                            ) : null}
                          </div>
                        </td>
                        {receiptAddresses.enabled ? (
                          <td>
                            <ReceiptAssignCell
                              warehouseId={receiptWarehouseId}
                              productId={it.product_id}
                              address={cellCode}
                              onAssigned={receiptAddresses.reload}
                            />
                          </td>
                        ) : null}
                        <td className="warehouse-ops-receipt-num warehouse-ops-receipt-num--price">
                          {isReceiptScanning ? (
                            <input
                              className="warehouse-ops-qty-input warehouse-ops-qty-input--price"
                              type="number"
                              min={0}
                              step="0.01"
                              value={it.purchase_price ?? it.product_cost ?? ''}
                              onChange={async (e) => {
                                const v = e.target.value;
                                const purchaseItemId = it.purchase_item_id;
                                if (!purchaseItemId) return;
                                try {
                                  setErr(null);
                                  await purchasesApi.updatePurchaseItem(receipt.receipt.purchase_id, purchaseItemId, {
                                    purchasePrice: v === '' ? null : Number(v),
                                  });
                                  await loadReceipt(receipt.receipt.id);
                                  if (detail?.purchase?.id) await loadDetail(detail.purchase.id);
                                } catch (ex) {
                                  setErr(ex.response?.data?.message || ex.message || 'Не удалось сохранить цену');
                                }
                              }}
                            />
                          ) : (
                            it.purchase_price ?? it.product_cost ?? '—'
                          )}
                        </td>
                              <td className="warehouse-ops-receipt-num">
                                {expected != null ? expected : '—'}
                              </td>
                              <td className="warehouse-ops-receipt-num" style={cellStyle}>
                                {isScanning && !isReceiptScannerMode ? (
                                  <input
                                    key={`${it.product_id}-${scanned}`}
                                    type="number"
                                    min={0}
                                    step={1}
                                    className="warehouse-ops-qty-input"
                                    defaultValue={scanned}
                                    disabled={manualQtyBusy === it.product_id}
                                    onBlur={(e) => handleManualReceiptQty(it, e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') e.preventDefault();
                                    }}
                                  />
                                ) : (
                                  scanned
                                )}
                              </td>
                              <td
                                className="warehouse-ops-receipt-num"
                                style={isOver ? { color: '#b00020', fontWeight: 700 } : undefined}
                              >
                                {isExtra
                                  ? `+${extraQty}`
                                  : isOver
                                    ? `+${overQty}`
                                    : remain != null
                                      ? remain
                                      : '—'}
                              </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
                {(() => {
                  const rows = Array.isArray(receipt.items) ? receipt.items : [];
                  const expected = sumPurchaseQtyAndAmount(
                    rows,
                    (it) => receiptItemExpectedQty(it, { scanning: isReceiptScanning }),
                    purchaseStoredLinePrice
                  );
                  const received = sumPurchaseQtyAndAmount(
                    rows,
                    (it) => it.scanned_quantity,
                    purchaseStoredLinePrice
                  );
                  return (
                    <p className="muted purchase-totals-line">
                      Итого по приёмке: ожидается <strong>{expected.qty}</strong> шт · принято{' '}
                      <strong>{received.qty}</strong> шт на{' '}
                      <strong>{formatPurchaseMoney(received.amount)}</strong> ₽
                    </p>
                  );
                })()}
              </div>
                );
              })()
            ) : (
              <p className="muted">Пока ничего не отсканировано.</p>
            )}
              </>
            ) : null}
                </>
              );
            })()}
          </>
        ) : null}
        </div>
      </div>
      ) : null}

      <Modal
        isOpen={!!receiptDraftChoice}
        onClose={() => setReceiptDraftChoice(null)}
        title="Незавершённая приёмка"
        size="md"
      >
        {receiptDraftChoice ? (
          <>
            <p className="warehouse-ops-hint">
              У закупки №{receiptDraftChoice.purchaseId} есть незавершённая приёмка №
              {receiptDraftChoice.existingReceiptId}
              {receiptDraftChoice.draftDate ? ` (от ${fmtDt(receiptDraftChoice.draftDate)})` : ''}.
              {receiptDraftChoice.sameDay === false
                ? ' Приёмка с прошлого дня — после повторного входа её можно продолжить и завершить.'
                : ' Продолжить её или начать новую?'}
            </p>
            <p className="muted" style={{ fontSize: 13, marginTop: 8 }}>
              «Начать новую» удалит эту приёмку вместе с уже отсканированным товаром.
            </p>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12 }}>
              <Button
                onClick={() => {
                  const rid = receiptDraftChoice.existingReceiptId;
                  const pid = receiptDraftChoice.purchaseId;
                  setReceiptDraftChoice(null);
                  openReceipt(rid, pid);
                }}
              >
                Продолжить приёмку
              </Button>
              <Button
                variant="secondary"
                disabled={createReceiptBusy}
                onClick={async () => {
                  if (
                    !await appConfirm(
                      'Удалить незавершённую приёмку со всеми отсканированными позициями и начать новую?'
                    )
                  ) {
                    return;
                  }
                  setReceiptDraftChoice(null);
                  await startPurchaseReceipt({ forceNew: true });
                }}
              >
                {createReceiptBusy ? 'Создаю…' : 'Начать новую'}
              </Button>
              <Button variant="secondary" onClick={() => setReceiptDraftChoice(null)}>
                Отмена
              </Button>
            </div>
          </>
        ) : null}
      </Modal>

      <Modal
        isOpen={!!extrasToResolve}
        onClose={() => setExtrasToResolve(null)}
        title="Излишки по приёмке"
        size="xl"
      >
        {extrasToResolve ? (
          <>
            <p className="warehouse-ops-hint">
              Найдены излишки по закупке №{extrasToResolve.purchaseId}. Выберите действие: допринять на склад или оформить возврат поставщику.
            </p>
            <div className="warehouse-ops-receipt-list-wrap" style={{ marginTop: 10 }}>
              <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table">
                <thead>
                  <tr>
                    <th>Артикул</th>
                    <th>Товар</th>
                    <th>Кол-во</th>
                  </tr>
                </thead>
                <tbody>
                  {extrasToResolve.extras.map((x) => (
                    <tr key={x.productId}>
                      <td className="sku-cell">{x.sku || '—'}</td>
                      <td className="name-cell">{x.name || '—'}</td>
                      <td>{x.quantity}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 12 }}>
              <Button
                onClick={async () => {
                  await purchasesApi.resolveExtras(extrasToResolve.receiptId, {
                    action: 'accept',
                    warehouseId: extrasToResolve.warehouseId ?? null,
                  });
                  setExtrasToResolve(null);
                  await reload();
                }}
              >
                Допринять на склад
              </Button>
              <Button
                variant="secondary"
                onClick={async () => {
                  await purchasesApi.resolveExtras(extrasToResolve.receiptId, {
                    action: 'return',
                    warehouseId: extrasToResolve.warehouseId ?? null,
                  });
                  setExtrasToResolve(null);
                  await reload();
                  setErr('Создан возврат поставщику.');
                }}
              >
                Создать возврат поставщику
              </Button>
            </div>
          </>
        ) : null}
      </Modal>

      <PurchaseExpectedDraftModal
        isOpen={expectedDraftOpen && Boolean(detail?.purchase?.id)}
        onClose={() => setExpectedDraftOpen(false)}
        purchaseId={detail?.purchase?.id}
        supplierId={detail?.purchase?.supplier_id}
        organizationId={detail?.purchase?.organization_id}
        suppliers={suppliers}
        products={products}
        setErr={setErr}
        onSaved={async () => {
          if (detail?.purchase?.id) await loadDetail(detail.purchase.id);
        }}
        onApplied={async () => {
          if (detail?.purchase?.id) {
            await loadDetail(detail.purchase.id);
            await reload();
          }
        }}
      />

      <LinkBarcodeToProductModal
        isOpen={linkBarcodeOpen}
        onClose={() => {
          setLinkBarcodeOpen(false);
          setLinkBarcodeValue('');
          purchaseLinkRetryRef.current = null;
        }}
        barcode={linkBarcodeValue}
        products={products}
        onLinked={handlePurchaseBarcodeLinked}
      />
    </>
  );
}


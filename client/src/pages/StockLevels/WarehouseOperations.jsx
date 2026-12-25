/**
 * Операции склада: поступление (по скану), списание, инвентаризация
 */

import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { LinkBarcodeToProductModal } from '../../components/common/LinkBarcodeToProductModal/LinkBarcodeToProductModal';
import { productsApi } from '../../services/products.api';
import { stockMovementsApi } from '../../services/stockMovements.api';
import { receiptsApi } from '../../services/receipts.api';
import { inventorySessionsApi } from '../../services/inventorySessions.api';
import { fetchProductByScanCode } from '../../utils/productSearch.js';
import { looksLikeCis, normalizeCis } from '../../utils/chestnyZnakCis.js';
import { useChestnyZnakEnabled } from '../../hooks/useChestnyZnakEnabled.js';
import { clearScanField, readScanFieldValue } from '../../utils/scanInput.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useSuppliers } from '../../hooks/useSuppliers';
import { useOrganizations } from '../../hooks/useOrganizations';
import { useWarehouses } from '../../hooks/useWarehouses';
import { useCategories } from '../../hooks/useCategories';
import { Button } from '../../components/common/Button/Button';
import { InviteUserButton } from '../../components/common/InviteUserButton/InviteUserButton';
import { FastScanInput } from '../../components/common/FastScanInput/FastScanInput';
import { Modal } from '../../components/common/Modal/Modal';
import { playEventSound, SOUND_EVENTS } from '../../utils/soundSettings';
import { appConfirm } from '../../utils/uiFeedback.js';
import { onNavigationClick } from '../../utils/navigationClick.js';
import { useHideStockSectionHeader, useStockSectionHeaderAction } from './stockSectionHeaderContext.jsx';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';
import { TransportTripLink } from '../Transport/TransportTripLink.jsx';
import { shortUserName } from '../../utils/userName.js';
import {
  applySingleOrgWarehouseDefaults,
  useStockDestinationDefaults,
  warehouseDisplayLabel,
} from '../../utils/stockDestinationDefaults.js';
import { usersApi } from '../../services/users.api.js';
import {
  isLikelyBarcodeScan,
  matchProductsLocal,
  mergeProductLists,
  normalizeProductSearchQuery,
  searchProductsRemote,
  formatProductOptionLabel,
  searchProductsCombined,
  scoreProductSearchMatch,
} from '../../utils/productSearch';
import { barcodeStringsFromProduct } from '../../utils/productBarcodes.js';
import { MarketplaceReturnsPanel } from '../../components/returns/MarketplaceReturnsPanel';
import { MarketplaceReturnClaimsPanel } from '../../components/returns/MarketplaceReturnClaimsPanel';
import { marketplaceReturnClaimsApi } from '../../services/marketplaceReturnClaims.api';
import { orderRowCatalogSku } from '../../utils/orderActions.js';
import { useProductAddresses } from '../../hooks/useProductAddresses';
import { PackagingLabelScanField } from '../Settings/PackagingLabelScanPrint.jsx';
import { ReceiptAssignCell } from '../../components/addressStorage/ReceiptAssignCell';
import { addressStorageApi } from '../../services/addressStorage.api';
import './WarehouseOperations.css';
import '../../pages/Returns/Returns.css';

const MODE_TABLE = 'table';
const MODE_RECEIPT = 'receipt';
const MODE_WRITEOFF = 'writeoff';
const MODE_INVENTORY = 'inventory';
const MODE_RECEIPTS_LIST = 'receipts_list';
const MODE_RETURN_SUPPLIER = 'return_supplier';

function formatWarehouseReceiptNumber(r) {
  const prId = r?.purchase_receipt_id ?? r?.purchaseReceiptId;
  const docNo = r?.receipt_number || (r?.id != null ? `#${r.id}` : '—');
  if (prId != null && String(prId).trim() !== '') {
    return `закуп. приёмка №${prId} · ${docNo}`;
  }
  return docNo;
}

/** @deprecated используйте formatWarehouseReceiptNumber */
const formatPurchaseReceiptNumber = formatWarehouseReceiptNumber;
const MODE_RETURN_CUSTOMER = 'return_customer';
const MODE_TRANSFER = 'transfer';

const INVENTORY_LIVE_DRAFT_LS = 'warehouse_ops_inventory_live_draft';
const WAREHOUSE_SCAN_DEDUP_MS = 500;

function resolveCustomerReturnLineSku(line, fromCatalog) {
  const fromLine = orderRowCatalogSku(line);
  if (fromLine) return fromLine;
  const raw = String(line?.sku ?? '').trim();
  if (raw && raw !== '—') return raw;
  const fromProduct = String(fromCatalog?.sku ?? '').trim();
  return fromProduct || '—';
}

function clearWarehouseScanDebounce(debounceRef) {
  if (debounceRef?.current) {
    clearTimeout(debounceRef.current);
    debounceRef.current = null;
  }
}

/** Один физический скан не должен обрабатываться дважды (debounce + Enter). */
function shouldIgnoreDuplicateWarehouseScan(dedupRef, value) {
  const k = String(value || '').trim().toLowerCase();
  if (!k) return true;
  const now = Date.now();
  if (dedupRef.current.key === k && now - dedupRef.current.at < WAREHOUSE_SCAN_DEDUP_MS) {
    return true;
  }
  dedupRef.current = { key: k, at: now };
  return false;
}

function normalizeScanInput(raw) {
  return String(raw || '')
    .replace(/[\r\n]+/g, '')
    .trim();
}

/** Сначала недавно отсканированные текущим пользователем, затем по артикулу. */
function sortInventoryNewRows(rows) {
  return [...(rows || [])].sort((a, b) => {
    const ta = Number(a?.scannedAt) || 0;
    const tb = Number(b?.scannedAt) || 0;
    if (tb !== ta) return tb - ta;
    return String(a?.product?.sku || '').localeCompare(String(b?.product?.sku || ''), 'ru', {
      numeric: true,
    });
  });
}

function productUserCategoryId(product) {
  const raw =
    product?.user_category_id ??
    product?.userCategoryId ??
    product?.categoryId ??
    product?.category_id ??
    null;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Выбранные категории + все потомки по parent_id / parentId. */
function expandCategoryIdsClient(categories, selectedIds) {
  const roots = (selectedIds || [])
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!roots.length) return [];
  const byParent = new Map();
  for (const cat of categories || []) {
    const id = Number(cat?.id);
    if (!Number.isFinite(id) || id < 1) continue;
    const parentRaw = cat.parent_id ?? cat.parentId ?? null;
    const parentId =
      parentRaw != null && parentRaw !== '' && Number.isFinite(Number(parentRaw))
        ? Number(parentRaw)
        : null;
    if (parentId == null) continue;
    if (!byParent.has(parentId)) byParent.set(parentId, []);
    byParent.get(parentId).push(id);
  }
  const out = new Set(roots);
  const queue = [...roots];
  while (queue.length) {
    const id = queue.pop();
    for (const child of byParent.get(id) || []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return [...out];
}

function normalizeInventoryCategoryIds(raw) {
  if (raw == null || raw === '') return [];
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? (() => {
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return String(raw).split(',');
          }
        })()
      : [];
  const out = [];
  const seen = new Set();
  for (const x of list) {
    const n = Number(x);
    if (!Number.isFinite(n) || n < 1 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

/** Точное совпадение артикула / штрихкода (для автодобавления комплекта без клика по списку). */
function findExactInventoryScanMatch(products, query) {
  const q = normalizeProductSearchQuery(query).toLowerCase();
  if (!q || !Array.isArray(products) || !products.length) return null;
  const exact = products.filter((p) => {
    if (!p?.id) return false;
    const sku = String(p.sku || '').trim().toLowerCase();
    if (sku && sku === q) return true;
    return barcodeStringsFromProduct(p.barcodes).some(
      (b) => String(b || '').trim().toLowerCase() === q
    );
  });
  if (exact.length === 1) return exact[0];
  // Комплект в приоритете при нескольких точных совпадениях (SKU комплекта = SKU МП и т.п.)
  if (exact.length > 1) {
    const kit = exact.find(
      (p) => String(p.product_type || p.productType || '').toLowerCase() === 'kit' || p.is_kit_catalog
    );
    if (kit) return kit;
  }
  if (exact.length === 0 && products.length === 1 && scoreProductSearchMatch(products[0], query) >= 90) {
    return products[0];
  }
  return null;
}

function warehouseScanErrorMessage(e, fallback = 'Товар не найден') {
  const m = e?.response?.data?.message ?? e?.response?.data?.error ?? e?.message;
  const s = String(m || fallback).trim();
  return s || fallback;
}

/** Служебный ШК ячейки (EAN 28… или L{id}) — не предлагать «привязать к товару». */
function isCellLocationScanCode(raw) {
  let s = String(raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\r\n\t]+/g, '')
    .trim();
  if (!s) return false;
  s = s.replace(/^\][A-Za-z][0-9]/, '').trim();
  if (/^L\d+$/i.test(s)) return true;
  const digits = s.replace(/\D/g, '');
  if (!digits.startsWith('28') || (digits.length !== 12 && digits.length !== 13)) return false;
  const id = Number(digits.slice(2, 12));
  return Number.isInteger(id) && id > 0;
}

function readInventoryLiveDraft() {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(INVENTORY_LIVE_DRAFT_LS) : null;
    if (!raw) return null;
    const d = JSON.parse(raw);
    const sid = String(d?.liveSessionId || '').trim();
    if (!sid) return null;
    if (d?.savedAt && Date.now() - Number(d.savedAt) > 24 * 60 * 60 * 1000) {
      localStorage.removeItem(INVENTORY_LIVE_DRAFT_LS);
      return null;
    }
    return d;
  } catch {
    return null;
  }
}

function writeInventoryLiveDraft(draft) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (!draft?.liveSessionId) {
      localStorage.removeItem(INVENTORY_LIVE_DRAFT_LS);
      return;
    }
    localStorage.setItem(INVENTORY_LIVE_DRAFT_LS, JSON.stringify({ ...draft, savedAt: Date.now() }));
  } catch {
    /* ignore */
  }
}

function clearInventoryLiveDraft() {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(INVENTORY_LIVE_DRAFT_LS);
  } catch {
    /* ignore */
  }
}

function syncInventoryLiveSessionInUrl(sessionId) {
  try {
    const url = new URL(window.location.href);
    const sid = String(sessionId || '').trim();
    if (sid) {
      url.searchParams.set('op', 'inventory');
      url.searchParams.set('inv_session', sid);
    } else {
      url.searchParams.delete('inv_session');
    }
    window.history.replaceState({}, '', url.toString());
  } catch {
    /* ignore */
  }
}

const KNOWN_MODES = new Set([
  MODE_TABLE,
  MODE_RECEIPTS_LIST,
  MODE_TRANSFER,
  MODE_WRITEOFF,
  MODE_RETURN_SUPPLIER,
  MODE_RETURN_CUSTOMER,
  MODE_INVENTORY,
  MODE_RECEIPT
]);

/** Тип документа warehouse_receipts для каждого раздела склада. */
const RECEIPT_DOCUMENT_TYPE_BY_MODE = {
  [MODE_RECEIPTS_LIST]: 'receipt',
  [MODE_RETURN_SUPPLIER]: 'return',
  [MODE_RETURN_CUSTOMER]: 'customer_return',
  [MODE_WRITEOFF]: 'writeoff',
  [MODE_TRANSFER]: 'transfer',
};

function receiptDocumentTypeLabel(documentType) {
  if (documentType === 'return') return 'Возврат поставщику';
  if (documentType === 'customer_return') return 'Возврат от клиента';
  if (documentType === 'writeoff') return 'Списание';
  if (documentType === 'transfer') return 'Перемещение';
  return 'Приёмка';
}

function receiptDocumentIconClass(documentType) {
  if (documentType === 'return') return 'pe-7s-back';
  if (documentType === 'customer_return') return 'pe-7s-back-2';
  if (documentType === 'writeoff') return 'pe-7s-trash';
  if (documentType === 'transfer') return 'pe-7s-shuffle';
  return 'pe-7s-download';
}

function receiptDocumentTypeLabelGenitive(documentType) {
  if (documentType === 'return') return 'возврата поставщику';
  if (documentType === 'customer_return') return 'возврата от клиента';
  if (documentType === 'writeoff') return 'списания';
  if (documentType === 'transfer') return 'перемещения';
  return 'приёмки';
}

function receiptDocumentTypeDeleteLabel(documentType) {
  if (documentType === 'return') return 'возврат';
  if (documentType === 'customer_return') return 'возврат от клиента';
  if (documentType === 'writeoff') return 'списание';
  if (documentType === 'transfer') return 'перемещение';
  return 'приёмку';
}

function receiptDocumentTypeNeedsSupplier(documentType) {
  const dt = String(documentType || 'receipt').toLowerCase();
  return dt !== 'customer_return' && dt !== 'writeoff' && dt !== 'transfer';
}

function receiptDocumentTypeShowsCost(documentType) {
  const dt = String(documentType || 'receipt').toLowerCase();
  return dt !== 'writeoff' && dt !== 'transfer';
}

function readUnitCost(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function sumTransferCost(lines) {
  let units = 0;
  let sum = 0;
  let hasCost = false;
  for (const line of Array.isArray(lines) ? lines : []) {
    const qty = Number(line?.quantity) || 0;
    units += qty;
    const cost = readUnitCost(line?.cost);
    if (cost != null) {
      hasCost = true;
      sum += cost * qty;
    }
  }
  return { units, sum, hasCost };
}

function formatDocumentWarehouseCell(r) {
  if (resolveReceiptDocumentType(r) === 'transfer') {
    const from = r.warehouse_name || '—';
    const to = r.to_warehouse_name || '—';
    return `${from} → ${to}`;
  }
  return r.warehouse_name || '—';
}

function resolveReceiptDocumentType(receipt) {
  const raw = String(receipt?.document_type || receipt?.documentType || '').trim().toLowerCase();
  if (raw && raw !== 'receipt') return raw;
  const num = String(receipt?.receipt_number || receipt?.receiptNumber || '').trim().toUpperCase();
  if (num.startsWith('ПМ-')) return 'transfer';
  if (num.startsWith('СП-')) return 'writeoff';
  if (num.startsWith('ВН-')) return 'return';
  if (num.startsWith('ВК-')) return 'customer_return';
  return raw || 'receipt';
}

function warehousesForOrganization(ownWarehouses, organizationId) {
  const orgId = String(organizationId || '').trim();
  if (!orgId) return [];
  return (ownWarehouses || []).filter((w) => {
    const wOrg = w.organizationId ?? w.organization_id;
    return wOrg != null && String(wOrg) === orgId;
  });
}

export function WarehouseOperations({
  products,
  mainWarehouseName,
  /** Организация с вкладки «Остатки» — подставляется в перемещение */
  defaultOrganizationId = '',
  /** Выбранный склад на вкладке «Остатки» (подсказка для полей склада) */
  inventoryWarehouseId,
  /** Перезагрузить товары с фильтром по складу (для пересчёта «в системе» при инвентаризации) */
  reloadProductsWithWarehouse,
  onRefresh,
  loading,
  activeTab,
  onTabChange,
  openReceiptId,
  /** Предзаполнение приёмки возврата из списка МП: { scanCode, marketplace, orderId } */
  prefillCustomerReturn = null,
  /** Спрятать внутреннюю полосу вкладок (вкладки вынесены в StockLevelsLayout) */
  hideTabs = false
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, selectedOrganizationId, profile } = useAuth();
  const receiptMode =
    String(profile?.purchase_receipt_mode ?? profile?.purchaseReceiptMode ?? 'scanner')
      .trim()
      .toLowerCase() === 'manual'
      ? 'manual'
      : 'scanner';
  const isReceiptScannerMode = receiptMode === 'scanner';
  const inventoryManualQtyAllowed = profile?.allow_manual_warehouse_stock_edit === true;
  const { enabled: chestnyZnakEnabled } = useChestnyZnakEnabled();
  const { suppliers } = useSuppliers();
  const { organizations } = useOrganizations();
  const { warehouses } = useWarehouses();
  const { categories: inventoryCategories } = useCategories();
  const organizationOptions = useMemo(() => {
    const list = Array.isArray(organizations) ? [...organizations] : [];
    const fallbackId =
      String(defaultOrganizationId || '').trim() ||
      String(selectedOrganizationId || '').trim();
    if (fallbackId && !list.some((o) => o && String(o.id) === fallbackId)) {
      list.unshift({ id: fallbackId, name: `Организация #${fallbackId}` });
    }
    return list;
  }, [organizations, defaultOrganizationId, selectedOrganizationId]);
  const { singleOrganizationId, singleWarehouseId } = useStockDestinationDefaults(
    organizations,
    warehouses,
    { ownOnly: true }
  );
  const ownWarehouses = useMemo(
    () =>
      (warehouses || []).filter(
        (w) => w && String(w.type || '').toLowerCase() !== 'supplier' && !w.supplierId
      ),
    [warehouses]
  );
  const [internalMode, setInternalMode] = useState(MODE_TABLE);
  const mode =
    typeof activeTab === 'string' && KNOWN_MODES.has(activeTab) ? activeTab : internalMode;
  const setMode = onTabChange || setInternalMode;
  const [foundProduct, setFoundProduct] = useState(null);
  const [lookupError, setLookupError] = useState(null);
  const [qtyInput, setQtyInput] = useState(1);
  const [opLoading, setOpLoading] = useState(false);
  const [opMessage, setOpMessage] = useState(null);
  // Перемещение между складами: список строк { productId, sku, name, quantity, cost }
  const [transferOrganizationId, setTransferOrganizationId] = useState('');
  const [transferFromWarehouseId, setTransferFromWarehouseId] = useState('');
  const [transferToWarehouseId, setTransferToWarehouseId] = useState('');
  /** Ячейка назначения на складе-получателе (скан ШК ячейки FBS при FBO→FBS). */
  const [transferToLocationId, setTransferToLocationId] = useState(null);
  const [transferToLocationCode, setTransferToLocationCode] = useState('');
  /** Текущая ячейка-источник: скан ячейки → товар(+1)/выбор → следующая ячейка. */
  const [transferActiveCell, setTransferActiveCell] = useState(null); // { location, items }
  const transferScanInputRef = useRef(null);
  const transferScanDebounceRef = useRef(null);
  /** Маршрут только из селектов — скан не имеет права его менять. */
  const transferRouteLockRef = useRef({ from: '', to: '' });
  const [transferList, setTransferList] = useState([]);
  const [addTransferModalOpen, setAddTransferModalOpen] = useState(false);
  const [transferFilterOrgId, setTransferFilterOrgId] = useState('');
  const [transferFilterWhId, setTransferFilterWhId] = useState('');
  const transferWarehouses = useMemo(() => {
    const orgId = String(transferOrganizationId || '').trim();
    if (!orgId) return [];
    return ownWarehouses.filter((w) => {
      const wOrg = w.organizationId ?? w.organization_id;
      return wOrg != null && String(wOrg) === orgId;
    });
  }, [ownWarehouses, transferOrganizationId]);
  const transferWarehouseLabel = (w) => {
    if (!w) return '';
    return warehouseDisplayLabel(w);
  };
  const transferFromWarehouse = useMemo(
    () => transferWarehouses.find((w) => String(w.id) === String(transferFromWarehouseId)),
    [transferWarehouses, transferFromWarehouseId]
  );
  const transferToWarehouse = useMemo(
    () => transferWarehouses.find((w) => String(w.id) === String(transferToWarehouseId)),
    [transferWarehouses, transferToWarehouseId]
  );
  const [inventorySessionsList, setInventorySessionsList] = useState([]);
  const [inventorySessionsLoading, setInventorySessionsLoading] = useState(false);
  const [inventoryDetailView, setInventoryDetailView] = useState(null);
  const scanInputRef = useRef(null);
  const receiptScanDedupRef = useRef({ key: '', at: 0 });
  const receiptSuppressScanRef = useRef(false);
  const [receiptSupplierId, setReceiptSupplierId] = useState('');
  const [receiptOrganizationId, setReceiptOrganizationId] = useState('');
  /** Обязательный склад приёмки (поступление / возвраты) */
  const [receiptWarehouseId, setReceiptWarehouseId] = useState('');
  const [returnWarehouseId, setReturnWarehouseId] = useState('');
  const [writeoffOrganizationId, setWriteoffOrganizationId] = useState('');
  const [writeoffWarehouseId, setWriteoffWarehouseId] = useState('');
  const [writeoffReason, setWriteoffReason] = useState('Брак');
  const [writeoffFilterOrgId, setWriteoffFilterOrgId] = useState('');
  const [writeoffFilterWhId, setWriteoffFilterWhId] = useState('');
  const [writeoffList, setWriteoffList] = useState([]);
  const writeoffScanDebounceRef = useRef(null);
  const writeoffScanInputRef = useRef(null);
  const writeoffScanDedupRef = useRef({ key: '', at: 0 });
  const writeoffSuppressScanRef = useRef(false);
  const [customerReturnWarehouseId, setCustomerReturnWarehouseId] = useState('');
  // Список для поступления: { productId, sku, name, quantity, cost }
  const [receiptList, setReceiptList] = useState([]);
  const receiptAddressProductIds = useMemo(
    () => (receiptList || []).map((item) => Number(item.productId)).filter((n) => Number.isFinite(n) && n > 0),
    [receiptList]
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
  const scanDebounceRef = useRef(null);
  const manualSearchDebounceRef = useRef(null);
  const [receiptsList, setReceiptsList] = useState([]);
  const [receiptsLoading, setReceiptsLoading] = useState(false);
  const [receiptDetail, setReceiptDetail] = useState(null);
  const [receiptEditOpen, setReceiptEditOpen] = useState(false);
  const [receiptEditSaving, setReceiptEditSaving] = useState(false);
  const [receiptEditForm, setReceiptEditForm] = useState(null);
  const [receiptEditError, setReceiptEditError] = useState(null);
  const [addReceiptModalOpen, setAddReceiptModalOpen] = useState(false);
  const [receiptSessionEnabled, setReceiptSessionEnabled] = useState(false);
  const [receiptSessionId, setReceiptSessionId] = useState('');
  const [receiptSessionOwnerUserId, setReceiptSessionOwnerUserId] = useState(null);
  const lastReceiptScannedProductRef = useRef(null);
  const [receiptRemoveMode, setReceiptRemoveMode] = useState(false);
  const [inviteUsers, setInviteUsers] = useState([]);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inventoryLiveDraft, setInventoryLiveDraft] = useState(null);
  const [receiptDeleteLoading, setReceiptDeleteLoading] = useState(false);
  const [inventoryDeleteLoading, setInventoryDeleteLoading] = useState(false);

  const leaveReceiptSession = useCallback(() => {
    setReceiptSessionEnabled(false);
    setReceiptSessionId('');
    setReceiptSessionOwnerUserId(null);
    setLookupError(null);
    setOpMessage(null);
    setReceiptList([]);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('session');
      window.history.replaceState({}, '', url.toString());
    } catch {
      /* ignore */
    }
  }, []);
  // Возврат поставщику: организация, поставщик и список { productId, sku, name, quantity, cost }
  const [returnOrganizationId, setReturnOrganizationId] = useState('');
  const [returnSupplierId, setReturnSupplierId] = useState('');
  const [returnList, setReturnList] = useState([]);
  const [addReturnModalOpen, setAddReturnModalOpen] = useState(false);
  const returnScanDebounceRef = useRef(null);
  const returnScanInputRef = useRef(null);
  const returnScanDedupRef = useRef({ key: '', at: 0 });
  const returnSuppressScanRef = useRef(false);
  const [customerReturnOrganizationId, setCustomerReturnOrganizationId] = useState('');
  const returnWarehouses = useMemo(
    () => warehousesForOrganization(ownWarehouses, returnOrganizationId),
    [ownWarehouses, returnOrganizationId]
  );
  const customerReturnWarehouses = useMemo(
    () => warehousesForOrganization(ownWarehouses, customerReturnOrganizationId),
    [ownWarehouses, customerReturnOrganizationId]
  );
  const writeoffWarehouses = useMemo(
    () => warehousesForOrganization(ownWarehouses, writeoffOrganizationId),
    [ownWarehouses, writeoffOrganizationId]
  );
  const writeoffFilterWarehouses = useMemo(
    () =>
      writeoffFilterOrgId
        ? warehousesForOrganization(ownWarehouses, writeoffFilterOrgId)
        : ownWarehouses,
    [ownWarehouses, writeoffFilterOrgId]
  );
  const transferFilterWarehouses = useMemo(
    () =>
      transferFilterOrgId
        ? warehousesForOrganization(ownWarehouses, transferFilterOrgId)
        : ownWarehouses,
    [ownWarehouses, transferFilterOrgId]
  );
  const receiptEditWarehouses = useMemo(
    () =>
      receiptEditForm?.organizationId
        ? warehousesForOrganization(ownWarehouses, receiptEditForm.organizationId)
        : ownWarehouses,
    [ownWarehouses, receiptEditForm?.organizationId]
  );
  const [customerReturnList, setCustomerReturnList] = useState([]);
  const customerReturnAddressProductIds = useMemo(
    () =>
      (customerReturnList || [])
        .map((item) => Number(item.productId))
        .filter((n) => Number.isFinite(n) && n > 0),
    [customerReturnList]
  );
  const customerReturnAddresses = useProductAddresses(customerReturnAddressProductIds, {
    warehouseId: customerReturnWarehouseId || null,
  });
  const customerReturnAssignedCode = useCallback(
    (productId) => {
      const p = customerReturnAddresses.primaryFor(productId, customerReturnWarehouseId || null);
      return p?.assigned ? p.code : null;
    },
    [customerReturnAddresses, customerReturnWarehouseId]
  );
  const [customerReturnsInnerTab, setCustomerReturnsInnerTab] = useState('claims'); // 'claims' | 'pickup'
  const [customerReturnModalOpen, setCustomerReturnModalOpen] = useState(false);
  const [claimsPendingCount, setClaimsPendingCount] = useState(0);
  const customerReturnScanDebounceRef = useRef(null);
  const customerReturnScanInputRef = useRef(null);
  const customerReturnScanDedupRef = useRef({ key: '', at: 0 });
  const customerReturnSuppressScanRef = useRef(false);
  /** Пересчёт выборочно: скан / поиск + только отмеченные позиции */
  const [inventoryNewSession, setInventoryNewSession] = useState(false);
  useHideStockSectionHeader(
    Boolean(receiptDetail) ||
      (mode === MODE_INVENTORY && (inventoryNewSession || Boolean(inventoryDetailView?.session)))
  );
  const inventoryListVisible =
    mode === MODE_INVENTORY &&
    !receiptDetail &&
    !inventoryNewSession &&
    !inventoryDetailView?.session;
  const inventoryManualAllowed = profile?.allow_manual_warehouse_stock_edit === true;
  const inventoryListHeaderAction = useMemo(() => {
    if (!inventoryListVisible) return null;
    return (
      <Button
        type="button"
        onClick={() => {
          setInventoryNewSession(true);
          setInventoryNewRows([]);
          setInventoryEditingSessionId(null);
          setInventoryCategoryIds([]);
          setInventoryZeroUnlisted(true);
          setOpMessage(null);
          setLookupError(null);
          clearScanField(inventoryNewScanInputRef.current);
          const initWh = inventoryWarehouseId || '';
          setInventorySessionWarehouseId(initWh);
          if (initWh && typeof reloadProductsWithWarehouse === 'function') {
            reloadProductsWithWarehouse(initWh);
          }
        }}
        disabled={opLoading || !inventoryManualAllowed}
        title={
          inventoryManualAllowed
            ? undefined
            : 'Включите «Ручное изменение наличия на складе» в настройках аккаунта'
        }
      >
        Новая инвентаризация
      </Button>
    );
  }, [
    inventoryListVisible,
    inventoryManualAllowed,
    inventoryWarehouseId,
    opLoading,
    reloadProductsWithWarehouse,
  ]);
  const [inventoryNewRows, setInventoryNewRows] = useState([]);
  const [linkBarcodeModalOpen, setLinkBarcodeModalOpen] = useState(false);
  const [linkBarcodeScanned, setLinkBarcodeScanned] = useState('');
  const linkBarcodeContinueRef = useRef(null);
  const [productPickOpen, setProductPickOpen] = useState(false);
  const [productPickTitle, setProductPickTitle] = useState('');
  const [productPickList, setProductPickList] = useState([]);
  const productPickOnPickRef = useRef(null);
  // Dropdown suggestions (по буквам) — для полей ввода/поиска
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestTitle, setSuggestTitle] = useState('');
  const [suggestList, setSuggestList] = useState([]);
  const [suggestContext, setSuggestContext] = useState('');
  const suggestOnPickRef = useRef(null);

  const closeLinkBarcodeModal = useCallback(() => {
    const fn = linkBarcodeContinueRef.current;
    linkBarcodeContinueRef.current = null;
    setLinkBarcodeModalOpen(false);
    setLinkBarcodeScanned('');
    // Отмена без выбора — иначе Promise в lookupProductByAny зависает.
    if (typeof fn === 'function') {
      window.setTimeout(() => fn(null), 0);
    }
  }, []);

  const closeProductPick = useCallback(() => {
    setProductPickOpen(false);
    setProductPickTitle('');
    setProductPickList([]);
    productPickOnPickRef.current = null;
  }, []);

  const openProductPick = useCallback((title, list, onPick) => {
    setProductPickTitle(String(title || 'Выберите товар'));
    setProductPickList(Array.isArray(list) ? list : []);
    productPickOnPickRef.current = typeof onPick === 'function' ? onPick : null;
    setProductPickOpen(true);
  }, []);

  const openLinkBarcode = useCallback((code, continueFn) => {
    setLinkBarcodeScanned(String(code || '').trim());
    linkBarcodeContinueRef.current = typeof continueFn === 'function' ? continueFn : null;
    setLinkBarcodeModalOpen(true);
  }, []);

  const normalizeQuery = normalizeProductSearchQuery;
  const closeSuggest = useCallback(() => {
    setSuggestOpen(false);
    setSuggestTitle('');
    setSuggestList([]);
    setSuggestContext('');
    suggestOnPickRef.current = null;
  }, []);
  const openSuggest = useCallback((context, title, list, onPick) => {
    setSuggestContext(String(context || ''));
    setSuggestTitle(String(title || 'Выберите товар'));
    setSuggestList(Array.isArray(list) ? list : []);
    suggestOnPickRef.current = typeof onPick === 'function' ? onPick : null;
    setSuggestOpen(true);
  }, []);
  const findLocalMatches = useCallback(
    (query) => matchProductsLocal(products, query, { limit: 30 }),
    [products]
  );

  const formatWarehouseLookupError = (e) =>
    e?.response?.data?.message || e?.message || 'поиск не удался';

  const lookupProductByAny = useCallback(
    async (
      value,
      { title = 'Выберите товар', allowLinkBarcode = false, organizationId = null } = {}
    ) => {
      const v = normalizeQuery(value);
      if (!v) {
        throw new Error('Введите штрихкод / артикул / название');
      }

      const waitLinkBarcode = () =>
        new Promise((resolve, reject) => {
          openLinkBarcode(v, (p) => {
            if (!p) reject(new Error('Товар не выбран'));
            else resolve(p);
          });
        });

      // Новый ШК при приёмке: только точный barcode, без fuzzy по SKU/названию —
      // иначе подставляется «похожий» товар и окно привязки/габаритов не открывается.
      if (allowLinkBarcode && isLikelyBarcodeScan(v)) {
        try {
          return await fetchProductByScanCode(v);
        } catch (e) {
          const msg = String(e?.message || '');
          if (/битый штрихкод/i.test(msg)) throw e;
          return await waitLinkBarcode();
        }
      }

      const matches = await searchProductsCombined(v, {
        products,
        organizationId,
        limit: 40,
      });

      if (matches.length === 1) return matches[0];
      if (matches.length > 1) {
        return await new Promise((resolve, reject) => {
          openProductPick(title, matches, (p) => {
            closeProductPick();
            if (!p) reject(new Error('Товар не выбран'));
            else resolve(p);
          });
        });
      }

      if (allowLinkBarcode) {
        return await waitLinkBarcode();
      }

      throw new Error('Товар не найден');
    },
    [products, normalizeQuery, openProductPick, closeProductPick, openLinkBarcode]
  );

  const handleLinkBarcodeLinked = useCallback(
    async (product) => {
      const fn = linkBarcodeContinueRef.current;
      linkBarcodeContinueRef.current = null;
      setLinkBarcodeModalOpen(false);
      setLinkBarcodeScanned('');
      try {
        if (typeof onRefresh === 'function') await Promise.resolve(onRefresh());
      } catch (_) {
        /* ignore */
      }
      if (fn && product) {
        window.setTimeout(() => fn(product), 0);
      }
    },
    [onRefresh]
  );
  const inventoryNewScanInputRef = useRef(null);
  const inventoryScanBusyRef = useRef(false);
  const inventorySuppressScanRef = useRef(false);
  const focusInventoryScanInput = useCallback((delayMs = 50) => {
    window.setTimeout(() => {
      const el = inventoryNewScanInputRef.current;
      if (!el || el.disabled) return;
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
    }, delayMs);
  }, []);
  /** Склад, по которому ведётся новая инвентаризация (обязателен до сохранения) */
  const [inventorySessionWarehouseId, setInventorySessionWarehouseId] = useState('');
  /** Обнулить остаток по позициям на складе, не попавшим в список пересчёта */
  const [inventoryZeroUnlisted, setInventoryZeroUnlisted] = useState(true);
  /** Категории области инвентаризации (пусто = весь склад) */
  const [inventoryCategoryIds, setInventoryCategoryIds] = useState([]);
  const [inventoryCategoryQuery, setInventoryCategoryQuery] = useState('');
  /** Режим удаления сканом (как в приёмке при purchase_receipt_mode=scanner) */
  const [inventoryRemoveMode, setInventoryRemoveMode] = useState(false);
  /** Превью позиций, которые будут обнулены (не в пересчёте) при zeroUnlisted */
  const [inventoryWillZeroRows, setInventoryWillZeroRows] = useState([]);
  const inventoryExpandedCategoryIds = useMemo(
    () => expandCategoryIdsClient(inventoryCategories, inventoryCategoryIds),
    [inventoryCategories, inventoryCategoryIds]
  );
  const inventoryAddressProductIds = useMemo(() => {
    const ids = new Set();
    for (const r of inventoryNewRows || []) {
      const n = Number(r?.product?.id);
      if (Number.isFinite(n) && n > 0) ids.add(n);
    }
    for (const r of inventoryWillZeroRows || []) {
      const n = Number(r?.product?.id);
      if (Number.isFinite(n) && n > 0) ids.add(n);
    }
    return [...ids];
  }, [inventoryNewRows, inventoryWillZeroRows]);
  const inventoryAddresses = useProductAddresses(inventoryAddressProductIds, {
    warehouseId: inventorySessionWarehouseId || null,
  });
  const inventoryAssignedCode = useCallback(
    (productId) => {
      const p = inventoryAddresses.primaryFor(productId, inventorySessionWarehouseId || null);
      return p?.assigned ? p.code : null;
    },
    [inventoryAddresses, inventorySessionWarehouseId]
  );
  const inventoryCategoryScopeActive = inventoryExpandedCategoryIds.length > 0;
  const assertProductInInventoryCategories = useCallback(
    (product) => {
      if (!inventoryCategoryScopeActive) return;
      const catId = productUserCategoryId(product);
      if (catId == null || !inventoryExpandedCategoryIds.includes(catId)) {
        const err = new Error('Товар не из выбранных категорий инвентаризации');
        throw err;
      }
    },
    [inventoryCategoryScopeActive, inventoryExpandedCategoryIds]
  );
  const toggleInventoryCategoryId = useCallback((catId) => {
    const id = Number(catId);
    if (!Number.isFinite(id) || id < 1) return;
    setInventoryCategoryIds((prev) => {
      const has = prev.some((x) => Number(x) === id);
      if (has) return prev.filter((x) => Number(x) !== id);
      return [...prev, id];
    });
  }, []);

  /** Превью «будут обнулены» при включённом zeroUnlisted */
  useEffect(() => {
    if (!inventoryNewSession || !inventoryZeroUnlisted || !inventorySessionWarehouseId) {
      setInventoryWillZeroRows([]);
      return undefined;
    }
    let cancelled = false;
    const t = window.setTimeout(() => {
      const excludeProductIds = (inventoryNewRows || [])
        .map((r) => Number(r?.product?.id))
        .filter((n) => Number.isFinite(n) && n > 0);
      inventorySessionsApi
        .previewUnlisted({
          warehouseId: Number(inventorySessionWarehouseId),
          categoryIds: inventoryCategoryIds.length ? inventoryCategoryIds : [],
          excludeProductIds,
        })
        .then((list) => {
          if (cancelled) return;
          const rows = (Array.isArray(list) ? list : []).map((item) => ({
            willZero: true,
            fact: 0,
            current: Math.max(0, Number(item.quantity) || 0),
            scannedAt: 0,
            product: {
              id: item.productId,
              sku: item.sku,
              name: item.name,
              cost: item.cost,
              user_category_id: item.userCategoryId ?? item.user_category_id,
              category_name: item.categoryName ?? item.category_name,
            },
          }));
          setInventoryWillZeroRows(rows);
        })
        .catch(() => {
          if (!cancelled) setInventoryWillZeroRows([]);
        });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [
    inventoryNewSession,
    inventoryZeroUnlisted,
    inventorySessionWarehouseId,
    inventoryCategoryIds,
    inventoryNewRows,
  ]);

  /** Редактирование существующего документа (id) */
  const [inventoryEditingSessionId, setInventoryEditingSessionId] = useState(null);
  const [inventoryLiveEnabled, setInventoryLiveEnabled] = useState(false);
  const [inventoryLiveSessionId, setInventoryLiveSessionId] = useState('');
  const [inventoryLiveOwnerUserId, setInventoryLiveOwnerUserId] = useState(null);
  const inventorySetFactDebounceRef = useRef({});

  const loadReceiptsList = useCallback(
    (forMode = mode) => {
      const documentType = RECEIPT_DOCUMENT_TYPE_BY_MODE[forMode];
      if (!documentType) return;
      setReceiptsLoading(true);
      const params = { limit: 100, documentType };
      if (forMode === MODE_WRITEOFF) {
        if (writeoffFilterOrgId) params.organizationId = writeoffFilterOrgId;
        if (writeoffFilterWhId) params.warehouseId = writeoffFilterWhId;
      }
      if (forMode === MODE_TRANSFER) {
        if (transferFilterOrgId) params.organizationId = transferFilterOrgId;
        if (transferFilterWhId) params.warehouseId = transferFilterWhId;
      }
      receiptsApi
        .getList(params)
        .then(({ list }) => {
          setReceiptsList(Array.isArray(list) ? list : []);
        })
        .catch((err) => {
          console.warn('[WarehouseOperations] loadReceiptsList failed:', err?.message || err);
          setReceiptsList([]);
        })
        .finally(() => setReceiptsLoading(false));
    },
    [mode, writeoffFilterOrgId, writeoffFilterWhId, transferFilterOrgId, transferFilterWhId]
  );

  const receiptRowTotalUnits = (r) => {
    const q = r?.total_quantity ?? r?.totalQuantity;
    if (q == null || q === '') return '—';
    const n = Number(q);
    return Number.isFinite(n) ? n : '—';
  };

  useEffect(() => {
    if (mode === MODE_RECEIPT && setMode) {
      setMode(MODE_RECEIPTS_LIST);
    }
  }, [mode, setMode]);

  useEffect(() => {
    if (mode === MODE_WRITEOFF) writeoffScanInputRef.current?.focus();
    if (mode === MODE_RETURN_SUPPLIER && addReturnModalOpen) returnScanInputRef.current?.focus();
    if (mode === MODE_RETURN_CUSTOMER && customerReturnModalOpen) {
      customerReturnScanInputRef.current?.focus();
    }
    if (mode === MODE_TRANSFER && addTransferModalOpen) transferScanInputRef.current?.focus();
  }, [mode, customerReturnModalOpen, addReturnModalOpen, addTransferModalOpen]);

  useEffect(() => {
    if (mode !== MODE_RETURN_CUSTOMER) return undefined;
    let cancelled = false;
    const loadClaimsBadge = async () => {
      try {
        const s = await marketplaceReturnClaimsApi.getStats();
        if (!cancelled) {
          setClaimsPendingCount(typeof s.pendingCount === 'number' ? s.pendingCount : 0);
        }
      } catch {
        if (!cancelled) setClaimsPendingCount(0);
      }
    };
    loadClaimsBadge();
    const onRefresh = () => loadClaimsBadge();
    window.addEventListener('marketplace-return-claims-stats-refresh', onRefresh);
    return () => {
      cancelled = true;
      window.removeEventListener('marketplace-return-claims-stats-refresh', onRefresh);
    };
  }, [mode]);

  useEffect(() => {
    if (mode !== MODE_TRANSFER) return;
    if (!transferOrganizationId && defaultOrganizationId) {
      setTransferOrganizationId(String(defaultOrganizationId));
    } else if (!transferOrganizationId && singleOrganizationId) {
      setTransferOrganizationId(singleOrganizationId);
    }
  }, [mode, transferOrganizationId, defaultOrganizationId, singleOrganizationId]);

  useEffect(() => {
    const allowed = new Set(returnWarehouses.map((w) => String(w.id)));
    if (returnWarehouseId && !allowed.has(String(returnWarehouseId))) {
      setReturnWarehouseId('');
    }
  }, [returnWarehouses, returnWarehouseId]);

  useEffect(() => {
    const allowed = new Set(customerReturnWarehouses.map((w) => String(w.id)));
    if (customerReturnWarehouseId && !allowed.has(String(customerReturnWarehouseId))) {
      setCustomerReturnWarehouseId('');
    }
  }, [customerReturnWarehouses, customerReturnWarehouseId]);

  useEffect(() => {
    if (mode !== MODE_TRANSFER) return;
    // Только первичная подсказка. Если маршрут уже задан (есть «На склад») — не трогаем «Со склада».
    if (transferToWarehouseId) return;
    if (!transferFromWarehouseId && inventoryWarehouseId) {
      const wh = ownWarehouses.find((w) => String(w.id) === String(inventoryWarehouseId));
      const whOrg = wh?.organizationId ?? wh?.organization_id;
      if (whOrg != null && String(whOrg) === String(transferOrganizationId || defaultOrganizationId)) {
        const v = String(inventoryWarehouseId);
        transferRouteLockRef.current = { ...transferRouteLockRef.current, from: v };
        setTransferFromWarehouseId(v);
      }
    }
  }, [
    mode,
    transferFromWarehouseId,
    transferToWarehouseId,
    inventoryWarehouseId,
    transferOrganizationId,
    defaultOrganizationId,
    ownWarehouses
  ]);

  useEffect(() => {
    if (mode !== MODE_WRITEOFF) return;
    if (!writeoffOrganizationId) {
      if (defaultOrganizationId) setWriteoffOrganizationId(String(defaultOrganizationId));
      else if (singleOrganizationId) setWriteoffOrganizationId(singleOrganizationId);
    }
  }, [mode, writeoffOrganizationId, defaultOrganizationId, singleOrganizationId]);

  useEffect(() => {
    if (mode !== MODE_WRITEOFF) return;
    if (!writeoffWarehouseId) {
      if (inventoryWarehouseId) setWriteoffWarehouseId(String(inventoryWarehouseId));
      else if (singleWarehouseId) setWriteoffWarehouseId(singleWarehouseId);
    }
  }, [mode, writeoffWarehouseId, inventoryWarehouseId, singleWarehouseId]);

  useEffect(() => {
    if (mode !== MODE_RETURN_CUSTOMER) return;
    if (!customerReturnOrganizationId) {
      if (defaultOrganizationId) setCustomerReturnOrganizationId(String(defaultOrganizationId));
      else if (selectedOrganizationId) setCustomerReturnOrganizationId(String(selectedOrganizationId));
      else if (singleOrganizationId) setCustomerReturnOrganizationId(singleOrganizationId);
    }
  }, [
    mode,
    customerReturnOrganizationId,
    defaultOrganizationId,
    selectedOrganizationId,
    singleOrganizationId,
  ]);

  useEffect(() => {
    if (mode !== MODE_RETURN_CUSTOMER) return;
    applySingleOrgWarehouseDefaults({
      singleOrganizationId,
      organizationId: customerReturnOrganizationId,
      setOrganizationId: setCustomerReturnOrganizationId,
    });
  }, [mode, singleOrganizationId, customerReturnOrganizationId, organizationOptions.length]);

  useEffect(() => {
    if (mode !== MODE_RETURN_CUSTOMER) return;
    if (customerReturnWarehouseId || !customerReturnOrganizationId) return;
    const whList = customerReturnWarehouses;
    if (whList.length === 1) {
      setCustomerReturnWarehouseId(String(whList[0].id));
      return;
    }
    const inv = String(inventoryWarehouseId || '').trim();
    if (inv && whList.some((w) => String(w.id) === inv)) {
      setCustomerReturnWarehouseId(inv);
      return;
    }
    if (singleWarehouseId && whList.some((w) => String(w.id) === String(singleWarehouseId))) {
      setCustomerReturnWarehouseId(singleWarehouseId);
    }
  }, [
    mode,
    customerReturnOrganizationId,
    customerReturnWarehouseId,
    customerReturnWarehouses,
    inventoryWarehouseId,
    singleWarehouseId,
  ]);

  useEffect(() => {
    if (mode !== MODE_RETURN_SUPPLIER) return;
    if (!returnOrganizationId) {
      if (defaultOrganizationId) setReturnOrganizationId(String(defaultOrganizationId));
      else if (selectedOrganizationId) setReturnOrganizationId(String(selectedOrganizationId));
      else if (singleOrganizationId) setReturnOrganizationId(singleOrganizationId);
    }
  }, [
    mode,
    returnOrganizationId,
    defaultOrganizationId,
    selectedOrganizationId,
    singleOrganizationId,
  ]);

  useEffect(() => {
    if (mode !== MODE_RETURN_SUPPLIER) return;
    applySingleOrgWarehouseDefaults({
      singleOrganizationId,
      organizationId: returnOrganizationId,
      setOrganizationId: setReturnOrganizationId,
    });
  }, [mode, singleOrganizationId, returnOrganizationId, organizationOptions.length]);

  useEffect(() => {
    if (mode !== MODE_RETURN_SUPPLIER) return;
    if (returnWarehouseId || !returnOrganizationId) return;
    const whList = returnWarehouses;
    if (whList.length === 1) {
      setReturnWarehouseId(String(whList[0].id));
      return;
    }
    const inv = String(inventoryWarehouseId || '').trim();
    if (inv && whList.some((w) => String(w.id) === inv)) {
      setReturnWarehouseId(inv);
    }
  }, [
    mode,
    returnOrganizationId,
    returnWarehouseId,
    returnWarehouses,
    inventoryWarehouseId,
  ]);

  useEffect(() => {
    const allowed = new Set(writeoffWarehouses.map((w) => String(w.id)));
    if (writeoffWarehouseId && !allowed.has(String(writeoffWarehouseId))) {
      setWriteoffWarehouseId('');
    }
  }, [writeoffWarehouses, writeoffWarehouseId]);

  useEffect(() => {
    const allowed = new Set(writeoffFilterWarehouses.map((w) => String(w.id)));
    if (writeoffFilterWhId && !allowed.has(String(writeoffFilterWhId))) {
      setWriteoffFilterWhId('');
    }
  }, [writeoffFilterWarehouses, writeoffFilterWhId]);

  useEffect(() => {
    const allowed = new Set(transferFilterWarehouses.map((w) => String(w.id)));
    if (transferFilterWhId && !allowed.has(String(transferFilterWhId))) {
      setTransferFilterWhId('');
    }
  }, [transferFilterWarehouses, transferFilterWhId]);

  useEffect(() => {
    if (mode !== MODE_TRANSFER) return;
    const allowed = new Set(transferWarehouses.map((w) => String(w.id)));
    if (transferFromWarehouseId && !allowed.has(String(transferFromWarehouseId))) {
      transferRouteLockRef.current = { ...transferRouteLockRef.current, from: '' };
      setTransferFromWarehouseId('');
    }
    if (transferToWarehouseId && !allowed.has(String(transferToWarehouseId))) {
      transferRouteLockRef.current = { ...transferRouteLockRef.current, to: '' };
      setTransferToWarehouseId('');
    }
  }, [mode, transferWarehouses, transferFromWarehouseId, transferToWarehouseId]);

  const resolveTransferMatches = useCallback(
    async (qq) => {
      const local = findLocalMatches(qq);
      if (local.length > 0) return local;
      if (!transferOrganizationId) return [];
      return searchProductsRemote(qq, {
        organizationId: transferOrganizationId,
        limit: 40,
      });
    },
    [findLocalMatches, searchProductsRemote, transferOrganizationId]
  );

  const warehouseQtyForProduct = async (product, warehouseId) => {
    if (!product?.id) return 0;
    const wid = warehouseId != null && String(warehouseId).trim() !== '' ? String(warehouseId) : '';
    if (!wid) return 0;
    const fromList =
      product?.quantity != null &&
      String(product.quantity_warehouse_id ?? product.quantityWarehouseId ?? '') === wid
        ? Math.max(0, Number(product.quantity) || 0)
        : 0;
    try {
      const data = await stockMovementsApi.getWarehouseStock(product.id, wid);
      const apiQty = Math.max(0, Number(data?.quantity) || 0);
      return Math.max(apiQty, fromList);
    } catch {
      return fromList;
    }
  };

  const applyTransferDestinationCell = useCallback((loc, { warehouseName = '' } = {}) => {
    if (!loc?.id) return;
    const id = Number(loc.id);
    const code = String(loc.code || '').trim();
    setTransferToLocationId(id);
    setTransferToLocationCode(code);
    setTransferList((prev) =>
      (Array.isArray(prev) ? prev : []).map((row) => ({
        ...row,
        toLocationId: id,
        toLocationCode: code,
      }))
    );
    setOpMessage(
      `Ячейка назначения: ${code}${warehouseName ? ` (${warehouseName})` : ''}. Сканируйте товар со склада-источника.`
    );
  }, []);

  const addTransferItemFromProduct = useCallback(
    async (product, opts = {}) => {
      if (!product?.id) return 0;
      const fromId = String(opts.fromWarehouseId || transferFromWarehouseId || '').trim();
      if (!fromId) {
        setOpMessage('Сначала выберите склад-источник');
        return 0;
      }
      let fromLocationId =
        opts.fromLocationId != null && String(opts.fromLocationId).trim() !== ''
          ? Number(opts.fromLocationId)
          : null;
      let fromLocationCode =
        opts.fromLocationCode != null ? String(opts.fromLocationCode).trim() : '';
      let cellMax =
        opts.cellMaxQty != null && Number.isFinite(Number(opts.cellMaxQty))
          ? Math.max(0, Number(opts.cellMaxQty))
          : null;
      const toLocationId =
        opts.toLocationId != null && String(opts.toLocationId).trim() !== ''
          ? Number(opts.toLocationId)
          : transferToLocationId != null
            ? Number(transferToLocationId)
            : null;
      const toLocationCode =
        opts.toLocationCode != null
          ? String(opts.toLocationCode).trim()
          : transferToLocationCode || '';

      // Ячейка назначения никогда не должна попасть в «Откуда».
      if (
        toLocationId != null &&
        fromLocationId != null &&
        Number(toLocationId) === Number(fromLocationId)
      ) {
        fromLocationId = null;
        fromLocationCode = '';
        cellMax = null;
      }

      if (fromLocationId == null || !fromLocationCode || cellMax == null) {
        try {
          const info = await addressStorageApi.productLocations(product.id);
          const wh =
            (info?.warehouses || []).find((w) => String(w.warehouseId) === String(fromId)) || null;
          const stocks = Array.isArray(wh?.stocks) ? wh.stocks : [];
          const assigned = wh?.assigned || null;
          // Только ячейки с реальным остатком — закрепление без product_location_stock не источник.
          const stockWithQty = stocks.find(
            (s) => Number(s.quantity) > 0 && s.location?.id != null
          );
          const assignedWithQty =
            assigned?.id != null
              ? stocks.find(
                  (s) =>
                    Number(s.location?.id) === Number(assigned.id) && Number(s.quantity) > 0
                )
              : null;
          if (fromLocationId == null) {
            const loc = assignedWithQty?.location || stockWithQty?.location || null;
            if (loc?.id != null) {
              fromLocationId = Number(loc.id);
              fromLocationCode = String(loc.code || '').trim();
            }
          }
          if (cellMax == null && fromLocationId != null) {
            const match = stocks.find(
              (s) => Number(s.location?.id) === Number(fromLocationId)
            );
            if (match) cellMax = Math.max(0, Number(match.quantity) || 0);
          }
        } catch {
          /* ячейка необязательна, если учёт по ячейкам выключен */
        }
      }

      // Ячейка указана, но в ней 0 — не подменяем лимит складским «доступно», иначе сервер падает.
      if (fromLocationId != null && (cellMax == null || cellMax <= 0)) {
        fromLocationId = null;
        fromLocationCode = '';
        cellMax = null;
      }

      const warehouseMax = await warehouseQtyForProduct(product, fromId);
      const maxQty =
        cellMax != null && cellMax > 0 ? Math.min(warehouseMax || cellMax, cellMax) : warehouseMax;
      if (maxQty < 1) {
        setOpMessage(
          fromLocationCode
            ? `В ячейке ${fromLocationCode} нет остатка этого товара`
            : 'Нет свободного остатка на складе-источнике'
        );
        return 0;
      }
      const toWhId = String(transferToWarehouseId || '').trim();
      const toWarehouseQty = toWhId ? await warehouseQtyForProduct(product, toWhId) : 0;
      const pid = String(product.id);
      const sku = String(product.sku || product.article || product.vendorCode || '').trim();
      const name = String(product.name || product.title || '—').trim();
      const catalogProduct = (products || []).find((p) => String(p.id) === pid);
      let unitCost = readUnitCost(product.cost) ?? readUnitCost(catalogProduct?.cost);
      if (unitCost == null) {
        try {
          const fetched = await productsApi.getById(product.id);
          const row = fetched?.data ?? fetched?.product ?? fetched;
          unitCost = readUnitCost(row?.cost);
        } catch {
          unitCost = null;
        }
      }
      const wantQty = Math.max(
        1,
        Math.min(
          maxQty,
          opts.quantity != null && Number.isFinite(Number(opts.quantity))
            ? Math.floor(Number(opts.quantity))
            : 1
        )
      );
      const replaceQuantity = opts.replaceQuantity === true;
      let added = 0;
      setTransferList((prev) => {
        const out = Array.isArray(prev) ? [...prev] : [];
        const idx = out.findIndex((x) => {
          if (String(x.productId) !== pid) return false;
          const a = x.fromLocationId != null ? String(x.fromLocationId) : '';
          const b = fromLocationId != null ? String(fromLocationId) : '';
          const ta = x.toLocationId != null ? String(x.toLocationId) : '';
          const tb = toLocationId != null ? String(toLocationId) : '';
          return a === b && ta === tb;
        });
        if (idx >= 0) {
          const prevQty = Number(out[idx].quantity || 0);
          const nextQty = replaceQuantity
            ? wantQty
            : Math.min(prevQty + wantQty, maxQty);
          if (nextQty === prevQty) return prev;
          added = nextQty - prevQty;
          out[idx] = {
            ...out[idx],
            quantity: nextQty,
            warehouseMaxQty: maxQty,
            toWarehouseQty,
            cost: out[idx].cost ?? unitCost,
            fromLocationId: fromLocationId || out[idx].fromLocationId || null,
            fromLocationCode: fromLocationCode || out[idx].fromLocationCode || '',
            toLocationId: toLocationId || out[idx].toLocationId || null,
            toLocationCode: toLocationCode || out[idx].toLocationCode || '',
          };
        } else {
          added = wantQty;
          out.push({
            productId: pid,
            sku,
            name,
            quantity: wantQty,
            warehouseMaxQty: maxQty,
            toWarehouseQty,
            cost: unitCost,
            fromLocationId: fromLocationId || null,
            fromLocationCode: fromLocationCode || '',
            toLocationId: toLocationId || null,
            toLocationCode: toLocationCode || '',
          });
        }
        return out;
      });
      return added;
    },
    [transferFromWarehouseId, transferToWarehouseId, transferToLocationId, transferToLocationCode, products]
  );

  const updateTransferQuantity = (index, value) => {
    const num = parseInt(value, 10);
    const item = transferList[index];
    if (!item) return;
    const maxQty = Math.max(1, Number(item.warehouseMaxQty) || 0);
    const qty = Math.min(isNaN(num) || num < 1 ? 1 : num, maxQty || 1);
    setTransferList((prev) => prev.map((it, i) => (i === index ? { ...it, quantity: qty } : it)));
  };

  const removeTransferItem = (pid, fromLocationId = null) => {
    const id = String(pid);
    const loc = fromLocationId != null && String(fromLocationId).trim() !== '' ? String(fromLocationId) : '';
    setTransferList((prev) =>
      Array.isArray(prev)
        ? prev.filter((x) => {
            if (String(x.productId) !== id) return true;
            if (!loc) return false;
            return String(x.fromLocationId || '') !== loc;
          })
        : []
    );
  };

  const submitTransfer = async () => {
    if (opLoading) return;
    if (!transferOrganizationId) {
      setOpMessage('Выберите организацию');
      return;
    }
    const fromId = String(transferFromWarehouseId || '').trim();
    const toId = String(transferToWarehouseId || '').trim();
    if (!fromId || !toId) {
      setOpMessage('Выберите склад-источник и склад-получатель');
      return;
    }
    if (fromId === toId) {
      setOpMessage('Склады должны отличаться');
      return;
    }
    const items = Array.isArray(transferList)
      ? transferList.filter((x) => x && x.productId && Number(x.quantity) > 0)
      : [];
    if (items.length === 0) {
      setOpMessage('Добавьте хотя бы один товар');
      return;
    }
    setOpLoading(true);
    setOpMessage(null);
    try {
      const res = await receiptsApi.create({
        documentType: 'transfer',
        organizationId: Number(transferOrganizationId),
        warehouseId: Number(fromId),
        toWarehouseId: Number(toId),
        lines: items.map((it) => ({
          productId: it.productId,
          quantity: Number(it.quantity),
          ...(it.fromLocationId
            ? { fromLocationId: Number(it.fromLocationId) }
            : {}),
          ...(it.toLocationId || transferToLocationId
            ? { toLocationId: Number(it.toLocationId || transferToLocationId) }
            : {}),
        })),
      });
      const receiptNo =
        res?.data?.receipt?.receipt_number ||
        res?.receipt?.receipt_number ||
        null;
      const placements = res?.data?.placements || res?.placements || [];
      const destCodeSnap = String(transferToLocationCode || '').trim();
      setTransferList([]);
      setTransferToLocationId(null);
      setTransferToLocationCode('');
      setTransferActiveCell(null);
      const fromLbl = transferWarehouseLabel(transferFromWarehouse);
      const toLbl = transferWarehouseLabel(transferToWarehouse);
      const route =
        fromLbl && toLbl ? `${fromLbl} → ${toLbl}` : '';
      const cellNote =
        placements.length > 0
          ? ` → ячейка ${placements.map((p) => p.code || p.toLocationId).filter(Boolean).join(', ')}`
          : destCodeSnap
            ? ` → ячейка ${destCodeSnap}`
            : '';
      setOpMessage(
        receiptNo
          ? `Перемещение ${receiptNo} оформлено (${items.length} поз.)${route ? `: ${route}` : ''}${cellNote}`
          : route
          ? `Перемещение выполнено (${items.length} поз.): ${route}${cellNote}`
          : `Перемещение выполнено (${items.length} поз.)${cellNote}`
      );
      loadReceiptsList(MODE_TRANSFER);
      onRefresh?.();
      setAddTransferModalOpen(false);
    } catch (e) {
      const msg = e?.response?.data?.message || e?.message || 'Не удалось выполнить перемещение';
      setOpMessage('Ошибка: ' + String(msg));
    } finally {
      setOpLoading(false);
    }
  };

  const putTransferFromActiveCell = useCallback(
    async (it, quantity, { replaceQuantity = true, cell = null } = {}) => {
      const loc = (cell || transferActiveCell)?.location;
      if (!loc?.id || !it?.productId) return 0;
      return addTransferItemFromProduct(
        { id: it.productId, sku: it.sku, name: it.name },
        {
          fromWarehouseId: transferFromWarehouseId,
          fromLocationId: loc.id,
          fromLocationCode: loc.code,
          cellMaxQty: it.quantity,
          quantity,
          replaceQuantity,
        }
      );
    },
    [transferActiveCell, transferFromWarehouseId, addTransferItemFromProduct]
  );

  const restoreTransferRouteLock = useCallback(() => {
    const lock = transferRouteLockRef.current || {};
    const from = String(lock.from || '').trim();
    const to = String(lock.to || '').trim();
    if (from && String(transferFromWarehouseId || '') !== from) {
      setTransferFromWarehouseId(from);
    }
    if (to && String(transferToWarehouseId || '') !== to) {
      setTransferToWarehouseId(to);
    }
  }, [transferFromWarehouseId, transferToWarehouseId]);

  /**
   * Скан ячейки не меняет маршрут (Со склада / На склад) — он задаётся в настройках.
   * Склад ячейки берём из location.warehouseId (не из «текущего» селекта).
   */
  const applyTransferSourceCell = useCallback(
    async (scanned, { warehouseId = null, warehouseName = '' } = {}) => {
      const loc = scanned?.location;
      if (!loc?.id) return false;
      try {
        const items = (Array.isArray(scanned.items) ? scanned.items : []).filter(
          (it) => it?.productId && Number(it.quantity) > 0
        );
        const lock = transferRouteLockRef.current || {};
        const fromId = String(lock.from || transferFromWarehouseId || '').trim();
        const toId = String(lock.to || transferToWarehouseId || '').trim();
        // Истина — склад самой ячейки; переданный warehouseId только запасной.
        const cellWh = String(
          loc.warehouseId ?? loc.warehouse_id ?? warehouseId ?? ''
        ).trim();
        clearScanField(transferScanInputRef.current);

        // Ячейка склада-получателя: только товар/назначение, путь не трогаем.
        if (cellWh && toId && cellWh === toId) {
          applyTransferDestinationCell(loc, { warehouseName });
          if (items.length === 1) {
            const it = items[0];
            const n = await addTransferItemFromProduct(
              { id: it.productId, sku: it.sku, name: it.name },
              {
                fromWarehouseId: fromId,
                toLocationId: loc.id,
                toLocationCode: loc.code,
                quantity: 1,
              }
            );
            setOpMessage(
              n > 0
                ? `Товар ${it.sku || it.name} → ячейка ${loc.code} (+${n} шт со склада-источника).`
                : `Товар ${it.sku || it.name} по ячейке ${loc.code}, но нет остатка на складе-источнике.`
            );
            return true;
          }
          if (items.length > 1) {
            setTransferActiveCell({ location: loc, items, pickMode: 'destination' });
            setOpMessage(
              `Ячейка ${loc.code}: ${items.length} товаров — выберите один`
            );
            return true;
          }
          return true;
        }

        // Ячейка не на источнике и не на получателе — только определить товар.
        if (cellWh && fromId && cellWh !== fromId) {
          if (!items.length) {
            setOpMessage(
              `Ячейка ${loc.code}${warehouseName ? ` (${warehouseName})` : ''} не на складе-источнике и не на складе-получателе.`
            );
            return true;
          }
          if (items.length === 1) {
            const it = items[0];
            const n = await addTransferItemFromProduct(
              { id: it.productId, sku: it.sku, name: it.name },
              { fromWarehouseId: fromId, quantity: 1 }
            );
            setOpMessage(
              n > 0
                ? `Товар ${it.sku || it.name} — +${n} шт со склада-источника.`
                : `Товар ${it.sku || it.name} определён, но нет остатка на складе-источнике.`
            );
            return true;
          }
          setTransferActiveCell({ location: loc, items, pickMode: 'identify' });
          setOpMessage(
            `Ячейка ${loc.code}: ${items.length} товаров — выберите один`
          );
          return true;
        }

        setTransferActiveCell({ location: loc, items });

        if (!items.length) {
          setOpMessage(
            `Ячейка ${loc.code}${warehouseName ? ` (${warehouseName})` : ''} пуста — в ней нет остатка по ячейкам`
          );
          return true;
        }

        if (items.length === 1) {
          const n = await addTransferItemFromProduct(
            { id: items[0].productId, sku: items[0].sku, name: items[0].name },
            {
              fromWarehouseId: fromId,
              fromLocationId: loc.id,
              fromLocationCode: loc.code,
              cellMaxQty: items[0].quantity,
              quantity: items[0].quantity,
              replaceQuantity: true,
            }
          );
          setOpMessage(
            n !== 0
              ? `Ячейка ${loc.code}: ${items[0].sku} — ${items[0].quantity} шт. Скан товара (+1) или следующая ячейка.`
              : `Ячейка ${loc.code}: ${items[0].sku} уже в списке.`
          );
          return true;
        }

        setOpMessage(`Ячейка ${loc.code}: несколько товаров — выберите нужный`);
        return true;
      } finally {
        restoreTransferRouteLock();
      }
    },
    [
      transferFromWarehouseId,
      transferToWarehouseId,
      addTransferItemFromProduct,
      applyTransferDestinationCell,
      restoreTransferRouteLock,
    ]
  );

  const submitTransferScan = useCallback(
    async (e, codeOverride = null) => {
      e?.preventDefault?.();
      if (opLoading) return;
      const raw = String(codeOverride ?? readScanFieldValue(transferScanInputRef.current)).trim();
      if (!raw) return;
      try {
        if (!transferOrganizationId) {
          setOpMessage('Сначала выберите организацию');
          return;
        }
        if (!transferFromWarehouseId || !transferToWarehouseId) {
          setOpMessage('Укажите склад-источник и склад-получатель');
          return;
        }

        const fromId = String(transferFromWarehouseId);
        const toId = String(transferToWarehouseId);

        // 1) Ячейка на складе-источнике → товары для перемещения.
        try {
          const scanned = await addressStorageApi.resolveScan(fromId, raw);
          if (scanned?.type === 'location' || scanned?.location) {
            await applyTransferSourceCell(scanned, {
              warehouseId: fromId,
              warehouseName: transferWarehouseLabel(transferFromWarehouse),
            });
            window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
            return;
          }
          if ((scanned?.type === 'product' || scanned?.product) && scanned.product?.id) {
            clearScanField(transferScanInputRef.current);
            if (transferActiveCell?.location?.id) {
              const item = (transferActiveCell.items || []).find(
                (it) => Number(it.productId) === Number(scanned.product.id)
              );
              if (!item) {
                setOpMessage('Этого товара нет в текущей ячейке');
                window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
                return;
              }
              const added = await addTransferItemFromProduct(
                {
                  id: scanned.product.id,
                  sku: scanned.product.sku,
                  name: scanned.product.name,
                },
                {
                  fromLocationId: transferActiveCell.location.id,
                  fromLocationCode: transferActiveCell.location.code,
                  cellMaxQty: item.quantity,
                  quantity: 1,
                }
              );
              setOpMessage(
                added > 0
                  ? `${scanned.product.sku || scanned.product.name}: +${added} шт из ${transferActiveCell.location.code}`
                  : `Достигнут остаток в ячейке ${transferActiveCell.location.code}`
              );
              window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
              return;
            }
            const wh = scanned.warehouse || null;
            const stocks = Array.isArray(wh?.stocks) ? wh.stocks : [];
            const assigned = wh?.assigned || null;
            const stockWithQty = stocks.find(
              (s) => Number(s.quantity) > 0 && s.location?.id != null
            );
            const assignedWithQty =
              assigned?.id != null
                ? stocks.find(
                    (s) =>
                      Number(s.location?.id) === Number(assigned.id) && Number(s.quantity) > 0
                  )
                : null;
            const stockRow = assignedWithQty || stockWithQty || null;
            const loc = stockRow?.location || null;
            const cellQty = stockRow != null ? Number(stockRow.quantity) || 0 : null;
            const added = await addTransferItemFromProduct(
              {
                id: scanned.product.id,
                sku: scanned.product.sku,
                name: scanned.product.name,
              },
              loc && cellQty > 0
                ? {
                    fromLocationId: loc.id,
                    fromLocationCode: loc.code,
                    cellMaxQty: cellQty,
                    quantity: 1,
                  }
                : { quantity: 1 }
            );
            if (added > 0) {
              setOpMessage(
                loc?.code
                  ? `В список: ${scanned.product.sku || scanned.product.name} из ${loc.code} — +${added} шт`
                  : `В список перемещения: ${scanned.product.name || scanned.product.sku} — +${added} шт`
              );
            }
            window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
            return;
          }
        } catch (scanErr) {
          const apiMsg = warehouseScanErrorMessage(scanErr, '');
          const details = scanErr?.response?.data?.details;

          // Ячейка на другом складе: маршрут (Со склада / На склад) не меняем.
          const otherWhId =
            details?.code === 'LOCATION_OTHER_WAREHOUSE' && details.warehouseId != null
              ? String(details.warehouseId)
              : null;

          // Если ячейка на складе-получателе — сразу назначение/товар, без «источника».
          if (
            details?.code === 'LOCATION_OTHER_WAREHOUSE' &&
            details.location?.id &&
            otherWhId &&
            toId &&
            otherWhId === toId
          ) {
            const itemsFromDetails = (Array.isArray(details.items) ? details.items : []).filter(
              (it) => it?.productId && Number(it.quantity) > 0
            );
            const whName =
              details.warehouseName ||
              transferWarehouseLabel(transferWarehouses.find((w) => String(w.id) === otherWhId));
            clearScanField(transferScanInputRef.current);
            await applyTransferSourceCell(
              {
                type: 'location',
                location: details.location,
                items: details.items || itemsFromDetails,
                assigned: details.assigned || [],
              },
              { warehouseId: otherWhId, warehouseName: whName }
            );
            window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
            return;
          }

          if (otherWhId || isCellLocationScanCode(raw)) {
            const tryWhIds = [
              ...new Set(
                [otherWhId, toId, ...transferWarehouses.map((w) => String(w.id))].filter(
                  (id) => id && id !== fromId
                )
              ),
            ];
            for (const whId of tryWhIds) {
              try {
                const cellScan = await addressStorageApi.resolveScan(whId, raw);
                if (!(cellScan?.type === 'location' || cellScan?.location)) continue;
                const whName =
                  details?.warehouseName ||
                  transferWarehouseLabel(transferWarehouses.find((w) => String(w.id) === whId));
                clearScanField(transferScanInputRef.current);
                // Любая найденная ячейка — через applyTransferSourceCell (маршрут не трогает).
                await applyTransferSourceCell(cellScan, {
                  warehouseId: whId,
                  warehouseName: whName,
                });
                window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
                return;
              } catch {
                /* следующая попытка */
              }
            }
          }

          if (
            details?.code === 'LOCATION_OTHER_WAREHOUSE' ||
            isCellLocationScanCode(raw) ||
            /ячейк/i.test(apiMsg)
          ) {
            clearScanField(transferScanInputRef.current);
            setOpMessage(apiMsg || `Ячейка «${raw}» не найдена среди складов организации`);
            window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
            return;
          }
        }

        const p = await lookupProductByAny(raw, {
          title: 'Выберите товар для перемещения',
          allowLinkBarcode: !isCellLocationScanCode(raw),
          organizationId: transferOrganizationId,
          useServerSearch: true,
        });
        if (transferActiveCell?.location?.id) {
          const item = (transferActiveCell.items || []).find(
            (it) => Number(it.productId) === Number(p.id)
          );
          if (!item) {
            setOpMessage('Этого товара нет в текущей ячейке');
            return;
          }
          const added = await addTransferItemFromProduct(p, {
            fromLocationId: transferActiveCell.location.id,
            fromLocationCode: transferActiveCell.location.code,
            cellMaxQty: item.quantity,
            quantity: 1,
          });
          clearScanField(transferScanInputRef.current);
          if (added > 0) {
            setOpMessage(
              `${p.sku || p.name}: +${added} шт из ${transferActiveCell.location.code}`
            );
          }
          window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
          return;
        }
        const added = await addTransferItemFromProduct(p);
        clearScanField(transferScanInputRef.current);
        if (added > 0) {
          setOpMessage(`В список перемещения: ${p.name || p.sku} — +${added} шт`);
        }
        window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
      } catch (err) {
        const msg = err?.message || 'Товар не найден';
        setOpMessage(String(msg));
        window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
      }
    },
    [
      opLoading,
      transferOrganizationId,
      transferFromWarehouseId,
      transferToWarehouseId,
      transferFromWarehouse,
      transferWarehouses,
      transferActiveCell,
      lookupProductByAny,
      addTransferItemFromProduct,
      applyTransferDestinationCell,
      applyTransferSourceCell,
    ]
  );

  useEffect(() => {
    return () => {
      if (returnScanDebounceRef.current) clearTimeout(returnScanDebounceRef.current);
      if (customerReturnScanDebounceRef.current) clearTimeout(customerReturnScanDebounceRef.current);
      if (scanDebounceRef.current) clearTimeout(scanDebounceRef.current);
      if (manualSearchDebounceRef.current) clearTimeout(manualSearchDebounceRef.current);
      if (transferScanDebounceRef.current) clearTimeout(transferScanDebounceRef.current);
    };
  }, []);

  useEffect(() => {
    if (addReceiptModalOpen && receiptWarehouseId) {
      const t = setTimeout(() => scanInputRef.current?.focus(), 150);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [addReceiptModalOpen, receiptWarehouseId]);

  useEffect(() => {
    return () => {
      if (scanDebounceRef.current) clearTimeout(scanDebounceRef.current);
    };
  }, []);

  const loadInventorySessions = useCallback(() => {
    setInventorySessionsLoading(true);
    inventorySessionsApi
      .list({ limit: 200 })
      .then((data) => setInventorySessionsList(Array.isArray(data) ? data : []))
      .catch(() => setInventorySessionsList([]))
      .finally(() => setInventorySessionsLoading(false));
  }, []);

  useEffect(() => {
    if (mode === MODE_INVENTORY && !inventoryNewSession) {
      loadInventorySessions();
    }
  }, [mode, inventoryNewSession, loadInventorySessions]);

  useEffect(() => {
    if (mode !== MODE_INVENTORY) {
      setInventoryNewSession(false);
      setInventoryNewRows([]);
      clearScanField(inventoryNewScanInputRef.current);
      setInventoryDetailView(null);
    }
  }, [mode]);

  useEffect(() => {
    if (mode !== MODE_INVENTORY || !inventoryNewSession) return;
    const t = setTimeout(() => inventoryNewScanInputRef.current?.focus(), 120);
    return () => clearTimeout(t);
  }, [mode, inventoryNewSession]);

  const pickListProduct = useCallback((product, { setProduct, setSearch, setId }) => {
    if (!product?.id) return;
    setProduct(product);
    setId(String(product.id));
    setSearch(formatProductOptionLabel(product));
  }, []);

  useEffect(() => {
    if (!addReceiptModalOpen) {
      clearScanField(scanInputRef.current);
      lastReceiptScannedProductRef.current = null;
      setReceiptRemoveMode(false);
    }
  }, [addReceiptModalOpen]);

  const applySessionStateToList = useCallback((sessionData) => {
    const d = sessionData?.data ?? sessionData;
    const items = Array.isArray(d?.items) ? d.items : [];
    const ownerIdRaw = d?.ownerUserId ?? d?.owner_user_id ?? null;
    const ownerId =
      ownerIdRaw != null && ownerIdRaw !== '' && Number.isFinite(Number(ownerIdRaw)) ? Number(ownerIdRaw) : null;
    const widRaw = d?.warehouseId ?? d?.warehouse_id ?? null;
    if (widRaw != null && widRaw !== '') {
      setReceiptWarehouseId(String(widRaw));
    }
    setReceiptSessionOwnerUserId(ownerId);
    setReceiptList((prev) => {
      return items.map((it) => ({
        productId: it.productId,
        sku: it.sku || '—',
        name: it.name || 'Без названия',
        quantity: Number(it.quantity) || 0,
        cost: it.cost ?? '',
      }));
    });
  }, []);

  const currentUserId = useMemo(() => {
    const raw = user?.id ?? user?.userId ?? null;
    if (raw == null || raw === '' || !Number.isFinite(Number(raw))) return null;
    return Number(raw);
  }, [user?.id, user?.userId]);

  const isReceiptSessionGuest = useMemo(() => {
    if (!receiptSessionEnabled || !String(receiptSessionId || '').trim()) return false;
    if (receiptSessionOwnerUserId == null || currentUserId == null) return false;
    return Number(receiptSessionOwnerUserId) !== Number(currentUserId);
  }, [receiptSessionEnabled, receiptSessionId, receiptSessionOwnerUserId, currentUserId]);

  const isInventoryLiveGuest = useMemo(() => {
    if (!inventoryLiveEnabled || !String(inventoryLiveSessionId || '').trim()) return false;
    if (inventoryLiveOwnerUserId == null || currentUserId == null) return false;
    return Number(inventoryLiveOwnerUserId) !== Number(currentUserId);
  }, [inventoryLiveEnabled, inventoryLiveSessionId, inventoryLiveOwnerUserId, currentUserId]);

  const applyInventoryLiveStateToRows = useCallback((sessionData) => {
    const d = sessionData?.data ?? sessionData;
    const items = Array.isArray(d?.items) ? d.items : [];
    const ownerIdRaw = d?.ownerUserId ?? d?.owner_user_id ?? null;
    const ownerId =
      ownerIdRaw != null && ownerIdRaw !== '' && Number.isFinite(Number(ownerIdRaw)) ? Number(ownerIdRaw) : null;
    const widRaw = d?.warehouseId ?? d?.warehouse_id ?? null;
    if (widRaw != null && widRaw !== '') {
      setInventorySessionWarehouseId(String(widRaw));
    }
    if (d?.zeroUnlisted === false) {
      setInventoryZeroUnlisted(false);
    } else if (d?.zeroUnlisted === true) {
      setInventoryZeroUnlisted(true);
    }
    if (d?.categoryIds != null || d?.category_ids != null) {
      setInventoryCategoryIds(normalizeInventoryCategoryIds(d.categoryIds ?? d.category_ids));
    }
    setInventoryLiveOwnerUserId(ownerId);
    const editSidRaw = d?.editingSessionId ?? d?.editing_session_id ?? null;
    const meRaw = user?.id ?? user?.userId ?? null;
    const me =
      meRaw != null && meRaw !== '' && Number.isFinite(Number(meRaw)) ? Number(meRaw) : null;
    const isGuest =
      ownerId != null && me != null && Number(ownerId) !== Number(me);
    if (
      !isGuest &&
      editSidRaw != null &&
      editSidRaw !== '' &&
      Number.isFinite(Number(editSidRaw))
    ) {
      setInventoryEditingSessionId(Number(editSidRaw));
    }
    setInventoryNewRows(
      sortInventoryNewRows(
        items.map((it) => {
          const scanAt =
            me != null && it.scanAtByUser && it.scanAtByUser[String(me)] != null
              ? Number(it.scanAtByUser[String(me)])
              : null;
          return {
            product: {
              id: it.productId,
              sku: it.sku || '—',
              name: it.name || 'Без названия',
              cost: it.cost,
            },
            current: Math.max(0, Number(it.current) || 0),
            fact: Math.max(0, Number(it.fact) || 0),
            scannedAt: Number.isFinite(scanAt) && scanAt > 0 ? scanAt : null,
          };
        })
      )
    );
  }, [user?.id, user?.userId]);

  const leaveInventoryLiveSession = useCallback((clearDraft = true) => {
    setInventoryLiveEnabled(false);
    setInventoryLiveSessionId('');
    setInventoryLiveOwnerUserId(null);
    syncInventoryLiveSessionInUrl('');
    if (clearDraft) {
      clearInventoryLiveDraft();
      setInventoryLiveDraft(null);
    }
  }, []);

  const startInventoryLiveSession = useCallback(async () => {
    if (!inventorySessionWarehouseId) {
      setLookupError('Сначала выберите склад инвентаризации');
      return false;
    }
    setLookupError(null);
    setOpMessage(null);
    try {
      const items = inventoryNewRows.map((r) => ({
        productId: r.product?.id,
        sku: r.product?.sku,
        name: r.product?.name,
        fact: r.fact,
        current: r.current,
        cost: r.product?.cost,
      }));
      const created = await inventorySessionsApi.createSession({
        warehouseId: Number(inventorySessionWarehouseId),
        zeroUnlisted: inventoryZeroUnlisted,
        categoryIds: inventoryCategoryIds.length ? inventoryCategoryIds : undefined,
        items,
        editingSessionId: inventoryEditingSessionId || undefined,
      });
      const d = created?.data ?? created;
      const sid = String(d?.sessionId || '').trim();
      if (!sid) {
        setLookupError('Сервер не вернул код сессии');
        return false;
      }
      setInventoryLiveEnabled(true);
      setInventoryLiveSessionId(sid);
      applyInventoryLiveStateToRows(created);
      syncInventoryLiveSessionInUrl(sid);
      const draft = {
        liveSessionId: sid,
        editingSessionId: inventoryEditingSessionId || d?.editingSessionId || null,
        warehouseId: inventorySessionWarehouseId,
      };
      writeInventoryLiveDraft(draft);
      setInventoryLiveDraft(draft);
      return true;
    } catch (ex) {
      setLookupError(
        ex.response?.data?.message || ex.message || 'Не удалось создать общую инвентаризацию'
      );
      return false;
    }
  }, [
    inventorySessionWarehouseId,
    inventoryZeroUnlisted,
    inventoryCategoryIds,
    inventoryNewRows,
    inventoryEditingSessionId,
    applyInventoryLiveStateToRows,
  ]);

  const joinInventoryLiveSessionFromUrl = useCallback(
    async (sid) => {
      const sessionId = String(sid || '').trim();
      if (!sessionId) return;
      setInventoryNewSession(true);
      setInventoryLiveEnabled(true);
      setInventoryLiveSessionId(sessionId);
      setLookupError(null);
      setMode(MODE_INVENTORY);
      try {
        const res = await inventorySessionsApi.getSession(sessionId);
        applyInventoryLiveStateToRows(res);
      } catch (ex) {
        setLookupError(
          ex?.response?.data?.message || ex?.message || 'Сессия инвентаризации не найдена или истекла'
        );
        leaveInventoryLiveSession();
      }
    },
    [applyInventoryLiveStateToRows, leaveInventoryLiveSession]
  );

  const receiptWarehouseLabel = useMemo(() => {
    if (!receiptWarehouseId) return '';
    const w = ownWarehouses.find((x) => String(x.id) === String(receiptWarehouseId));
    return warehouseDisplayLabel(w, receiptWarehouseId);
  }, [receiptWarehouseId, ownWarehouses]);

  const startReceiptSession = useCallback(async () => {
    if (receiptSessionEnabled && String(receiptSessionId || '').trim()) return;
    setLookupError(null);
    setOpMessage(null);
    if (!receiptWarehouseId) {
      setLookupError('Сначала выберите склад приёмки');
      return;
    }
    try {
      setReceiptSessionEnabled(true);
      const created = await receiptsApi.createSession({ warehouseId: Number(receiptWarehouseId) });
      const d = created?.data ?? created;
      const sid = String(d?.sessionId || '').trim();
      if (sid) {
        setReceiptSessionId(sid);
        applySessionStateToList(created);
      }
    } catch (ex) {
      setLookupError(ex.response?.data?.message || ex.message || 'Не удалось создать общую приёмку');
      setReceiptSessionEnabled(false);
      setReceiptSessionId('');
    }
  }, [applySessionStateToList, receiptSessionEnabled, receiptSessionId, receiptWarehouseId]);

  const exitReceiptSessionAndModal = useCallback(() => {
    leaveReceiptSession();
    setAddReceiptModalOpen(false);
  }, [leaveReceiptSession]);

  const openAddReceiptModal = useCallback(() => {
    setReceiptList([]);
    setOpMessage(null);
    setLookupError(null);
    lastReceiptScannedProductRef.current = null;
    if (!receiptWarehouseId) {
      const preferred = inventoryWarehouseId ? String(inventoryWarehouseId) : singleWarehouseId;
      if (preferred) setReceiptWarehouseId(preferred);
    }
    applySingleOrgWarehouseDefaults({
      singleOrganizationId,
      organizationId: receiptOrganizationId,
      setOrganizationId: setReceiptOrganizationId,
    });
    setAddReceiptModalOpen(true);
  }, [
    receiptWarehouseId,
    inventoryWarehouseId,
    singleWarehouseId,
    singleOrganizationId,
    receiptOrganizationId,
  ]);

  const receiptsListVisible = mode === MODE_RECEIPTS_LIST && !receiptDetail;
  const receiptsListHeaderAction = useMemo(() => {
    if (!receiptsListVisible) return null;
    return (
      <Button type="button" onClick={openAddReceiptModal}>
        Добавить поступление
      </Button>
    );
  }, [receiptsListVisible, openAddReceiptModal]);
  const transferListVisible = mode === MODE_TRANSFER && !receiptDetail;
  const openAddTransferModal = useCallback(() => {
    setOpMessage(null);
    setLookupError(null);
    setAddTransferModalOpen(true);
    window.setTimeout(() => transferScanInputRef.current?.focus(), 50);
  }, []);
  const closeAddTransferModal = useCallback(() => {
    if (opLoading) return;
    setAddTransferModalOpen(false);
  }, [opLoading]);
  const transferListHeaderAction = useMemo(() => {
    if (!transferListVisible) return null;
    return (
      <Button type="button" onClick={openAddTransferModal}>
        Создать перемещение
      </Button>
    );
  }, [transferListVisible, openAddTransferModal]);
  useStockSectionHeaderAction(
    receiptsListHeaderAction || inventoryListHeaderAction || transferListHeaderAction
  );

  const joinReceiptSessionFromUrl = useCallback(
    async (sid) => {
      const sessionId = String(sid || '').trim();
      if (!sessionId) return;
      setAddReceiptModalOpen(true);
      setReceiptSessionEnabled(true);
      setReceiptSessionId(sessionId);
      setLookupError(null);
      applySingleOrgWarehouseDefaults({
        singleOrganizationId,
        organizationId: receiptOrganizationId,
        setOrganizationId: setReceiptOrganizationId,
      });
      try {
        const res = await receiptsApi.getSession(sessionId);
        applySessionStateToList(res);
      } catch (ex) {
        setLookupError(
          ex?.response?.data?.message || ex?.message || 'Сессия приёмки не найдена или истекла'
        );
        setReceiptSessionEnabled(false);
        setReceiptSessionId('');
      }
    },
    [applySessionStateToList, singleOrganizationId, receiptOrganizationId]
  );

  // Если пришли по ссылке сессии (?session=) — подхватываем при каждом изменении URL (в т.ч. из уведомления).
  useEffect(() => {
    const sp = new URLSearchParams(location.search || '');
    const sid = String(sp.get('session') || '').trim();
    if (!sid) return;
    joinReceiptSessionFromUrl(sid);
  }, [location.search, joinReceiptSessionFromUrl]);

  useEffect(() => {
    const sp = new URLSearchParams(location.search || '');
    const invSid = String(sp.get('inv_session') || '').trim();
    if (!invSid) return;
    joinInventoryLiveSessionFromUrl(invSid);
  }, [location.search, joinInventoryLiveSessionFromUrl]);

  useEffect(() => {
    if (!inventoryNewSession || !inventoryLiveEnabled) return undefined;
    const sid = String(inventoryLiveSessionId || '').trim();
    if (!sid) return undefined;
    let mounted = true;
    const t = setInterval(() => {
      if (!mounted || inventoryScanBusyRef.current) return;
      inventorySessionsApi.getSession(sid).then(applyInventoryLiveStateToRows).catch(() => {});
    }, 1200);
    return () => {
      mounted = false;
      clearInterval(t);
    };
  }, [inventoryNewSession, inventoryLiveEnabled, inventoryLiveSessionId, applyInventoryLiveStateToRows]);

  useEffect(() => {
    if (mode !== MODE_INVENTORY || inventoryNewSession) return;
    setInventoryLiveDraft(readInventoryLiveDraft());
  }, [mode, inventoryNewSession]);

  useEffect(() => {
    if (!inventoryNewSession || isInventoryLiveGuest) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await usersApi.getInviteCandidates();
        const rows = res?.data ?? [];
        const meIdRaw = user?.id ?? user?.userId ?? null;
        const meId =
          meIdRaw != null && meIdRaw !== '' && Number.isFinite(Number(meIdRaw)) ? Number(meIdRaw) : null;
        const meEmail = user?.email ? String(user.email).trim().toLowerCase() : null;
        if (cancelled) return;
        const filtered = (Array.isArray(rows) ? rows : []).filter((u) => {
          if (!u) return false;
          const uidRaw = u.id ?? u.user_id ?? u.userId ?? null;
          const uid = uidRaw != null && uidRaw !== '' && Number.isFinite(Number(uidRaw)) ? Number(uidRaw) : null;
          if (meId != null && uid != null && uid === meId) return false;
          const em = u.email ? String(u.email).trim().toLowerCase() : null;
          if (meEmail && em && em === meEmail) return false;
          return true;
        });
        setInviteUsers(filtered);
      } catch {
        if (!cancelled) setInviteUsers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inventoryNewSession, isInventoryLiveGuest, user?.id, user?.userId, user?.email]);

  // Подтягиваем состояние сессии периодически (чтобы видеть сканы с других устройств).
  useEffect(() => {
    if (!addReceiptModalOpen) return undefined;
    if (!receiptSessionEnabled) return undefined;
    const sid = String(receiptSessionId || '').trim();
    if (!sid) return undefined;
    let mounted = true;
    const t = setInterval(() => {
      if (!mounted) return;
      receiptsApi.getSession(sid).then(applySessionStateToList).catch(() => {});
    }, 1200);
    return () => {
      mounted = false;
      clearInterval(t);
    };
  }, [addReceiptModalOpen, receiptSessionEnabled, receiptSessionId, applySessionStateToList]);

  // Пользователи для приглашения (в рамках профиля): загружаем, когда открыта модалка и включена общая приёмка.
  useEffect(() => {
    if (!addReceiptModalOpen) return;
    if (!receiptSessionEnabled) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await usersApi.getInviteCandidates();
        const rows = res?.data ?? [];
        const meIdRaw = user?.id ?? user?.userId ?? null;
        const meId =
          meIdRaw != null && meIdRaw !== '' && Number.isFinite(Number(meIdRaw)) ? Number(meIdRaw) : null;
        const meEmail = user?.email ? String(user.email).trim().toLowerCase() : null;
        if (cancelled) return;
        const filtered = (Array.isArray(rows) ? rows : []).filter((u) => {
          if (!u) return false;
          const uidRaw = u.id ?? u.user_id ?? u.userId ?? null;
          const uid = uidRaw != null && uidRaw !== '' && Number.isFinite(Number(uidRaw)) ? Number(uidRaw) : null;
          if (meId != null && uid != null && uid === meId) return false;
          const em = u.email ? String(u.email).trim().toLowerCase() : null;
          if (meEmail && em && em === meEmail) return false;
          return true;
        });
        setInviteUsers(filtered);
      } catch {
        if (!cancelled) setInviteUsers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [addReceiptModalOpen, receiptSessionEnabled, user?.id, user?.userId, user?.email]);

  useEffect(() => {
    if (!RECEIPT_DOCUMENT_TYPE_BY_MODE[mode]) return;
    loadReceiptsList(mode);
  }, [mode, loadReceiptsList]);

  useEffect(() => {
    if (openReceiptId == null || !openReceiptId) return;
    receiptsApi.getById(openReceiptId)
      .then(res => {
        const data = res?.data ?? res;
        if (data) setReceiptDetail(data);
      })
      .catch(() => {});
  }, [openReceiptId]);

  const receiptDetailModeRef = useRef(mode);
  useEffect(() => {
    if (receiptDetailModeRef.current === mode) return;
    receiptDetailModeRef.current = mode;
    setReceiptDetail(null);
    setReceiptEditOpen(false);
    setReceiptEditForm(null);
    setReceiptEditError(null);
  }, [mode]);

  const lookupByBarcodeOrSku = async (value) => {
    setLookupError(null);
    setFoundProduct(null);
    try {
      const product = await lookupProductByAny(value, { title: 'Выберите товар для операции' });
      if (product && (product.id || product.sku)) {
        setFoundProduct(product);
        setQtyInput(1);
      } else {
        setLookupError('Товар не найден');
      }
    } catch (e) {
      setLookupError(e?.message || 'Ошибка поиска');
    }
  };

  const handleScanSubmit = (e) => {
    e.preventDefault();
    if (mode === MODE_WRITEOFF) {
      if (writeoffSuppressScanRef.current) return;
      lookupByBarcodeOrSkuThenWriteoffOne(readScanFieldValue(writeoffScanInputRef.current));
      return;
    }
    lookupByBarcodeOrSku(readScanFieldValue(scanInputRef.current));
  };

  /** Добавить товар в список для поступления (объединяем по productId) */
  const addToReceiptList = (product, qty) => {
    const add = Math.max(1, parseInt(qty, 10) || 1);
    const id = product.id;
    setReceiptList(prev => {
      const existing = prev.find(item => String(item.productId) === String(id));
      if (existing) {
        return prev.map(item =>
          String(item.productId) === String(id)
            ? { ...item, quantity: item.quantity + add }
            : item
        );
      }
      const pc = product?.cost;
      const defaultCost =
        pc != null && pc !== '' && Number.isFinite(Number(pc)) ? Number(pc) : '';
      return [...prev, {
        productId: id,
        sku: product.sku || '—',
        name: product.name || 'Без названия',
        quantity: add,
        cost: defaultCost
      }];
    });
  };

  const addToReceiptSession = async (product, qty) => {
    const sid = String(receiptSessionId || '').trim();
    if (!sid) return;
    const add = Math.max(1, parseInt(qty, 10) || 1);
    const pc = product?.cost;
    const defaultCost =
      pc != null && pc !== '' && Number.isFinite(Number(pc)) ? Number(pc) : null;
    const res = await receiptsApi.addSessionQuantity(sid, {
      code: String(product?.id || ''),
      quantity: add,
      cost: defaultCost
    });
    applySessionStateToList(res);
  };

  const acceptPrintedPackagingIntoReceipt = async ({ product, quantity }) => {
    const qty = Math.max(0, Math.floor(Number(quantity) || 0));
    if (!product?.id || qty <= 0) {
      throw new Error('У упаковки не задано количество штук');
    }
    if (!receiptWarehouseId) {
      throw new Error('Сначала выберите склад приёмки');
    }
    if (receiptSessionEnabled && String(receiptSessionId || '').trim()) {
      await addToReceiptSession(product, qty);
    } else {
      addToReceiptList(product, qty);
    }
    setOpMessage(`В список: +${qty} шт (упаковка) — ${product.name || product.sku || 'товар'}`);
    playEventSound(SOUND_EVENTS.scan_ok);
    return { added: qty };
  };

  /** Поступление по скану: ШК штуки = +1, ШК упаковки = +units_per_box */
  const receiptQtyForProductScan = (product, scannedCode) => {
    const code = normalizeScanInput(scannedCode || '');
    if (!code) return { qty: 1, isBox: false };
    const packs = Array.isArray(product?.box_packagings)
      ? product.box_packagings
      : Array.isArray(product?.boxPackagings)
        ? product.boxPackagings
        : null;
    const list =
      packs && packs.length
        ? packs
        : [
            {
              barcode: product?.box_barcode ?? product?.boxBarcode,
              units_per_box: product?.units_per_box ?? product?.unitsPerBox,
            },
          ];
    const lower = code.toLowerCase();
    const digits = code.replace(/\D+/g, '');
    for (const row of list) {
      const box = String(row?.barcode ?? row?.box_barcode ?? '').trim();
      if (!box) continue;
      const hit =
        box.toLowerCase() === lower ||
        (digits && box.replace(/\D+/g, '') === digits);
      if (!hit) continue;
      const units = Math.floor(Number(row?.units_per_box ?? row?.unitsPerBox) || 0);
      if (!Number.isFinite(units) || units <= 0) {
        throw new Error('У товара указан ШК упаковки, но не задано количество штук');
      }
      return { qty: units, isBox: true };
    }
    return { qty: 1, isBox: false };
  };

  const lookupByBarcodeOrSkuThenReceiptOne = async (value, { remove = false } = {}) => {
    const v = normalizeScanInput(value);
    if (!v) {
      setLookupError('Введите штрихкод / артикул / название');
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    if (!receiptWarehouseId) {
      setLookupError('Сначала выберите склад приёмки');
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    if (shouldIgnoreDuplicateWarehouseScan(receiptScanDedupRef, `${remove ? 'rm:' : ''}${v}`)) return;
    setLookupError(null);
    try {
      if (isCellLocationScanCode(v)) {
        setLookupError(
          `Код «${v}» — штрихкод ячейки, не товара. Сканируйте ШК товара или откройте адресное хранение.`
        );
        playEventSound(SOUND_EVENTS.scan_error);
        return;
      }
      const product = await lookupProductByAny(v, {
        title: remove ? 'Выберите товар для удаления' : 'Выберите товар для поступления',
        allowLinkBarcode: !remove,
      });
      const { qty, isBox } = receiptQtyForProductScan(product, v);
      const signedQty = remove ? -qty : qty;
      lastReceiptScannedProductRef.current = product;
      if (receiptSessionEnabled && String(receiptSessionId || '').trim()) {
        if (remove) {
          await receiptsApi.addSessionQuantity(String(receiptSessionId).trim(), {
            code: String(product?.id || ''),
            quantity: signedQty,
          }).then(applySessionStateToList);
        } else {
          await addToReceiptSession(product, qty);
        }
      } else if (remove) {
        setReceiptList((prev) =>
          prev
            .map((item) =>
              String(item.productId) === String(product.id)
                ? { ...item, quantity: Math.max(0, (Number(item.quantity) || 0) - qty) }
                : item
            )
            .filter((item) => (Number(item.quantity) || 0) > 0)
        );
      } else {
        addToReceiptList(product, qty);
      }
      let cellHint = '';
      try {
        const map = await addressStorageApi.lookup([product.id]);
        const list = map?.[Number(product.id)] || [];
        const wid = Number(receiptWarehouseId);
        const own = list.find((x) => x.assigned && Number(x.warehouseId) === wid);
        if (own?.code) cellHint = ` → 📍 ${own.code}`;
      } catch {
        /* адрес необязателен для приёмки */
      }
      const sign = remove ? '−' : '+';
      setOpMessage(
        `${remove ? 'Удалено' : 'В список'}: ${sign}${qty} шт${isBox ? ' (коробка)' : ''} — ${product.name || product.sku}${cellHint}`
      );
      playEventSound(SOUND_EVENTS.scan_ok);
      clearScanField(scanInputRef.current);
      scanInputRef.current?.focus();
    } catch (e) {
      const msg = e?.message || 'поиск не удался';
      setLookupError(msg);
      setOpMessage('Ошибка: ' + msg);
      playEventSound(SOUND_EVENTS.scan_error);
    }
  };

  /** Удалить позицию из списка поступления */
  const removeFromReceiptList = (index) => {
    setReceiptList(prev => prev.filter((_, i) => i !== index));
  };

  const updateReceiptQuantity = (index, value) => {
    const num = parseInt(value, 10);
    const qty = isNaN(num) || num < 1 ? 1 : num;
    setReceiptList(prev =>
      prev.map((item, i) => (i === index ? { ...item, quantity: qty } : item))
    );
  };

  const updateReceiptCost = (index, value) => {
    setReceiptList(prev =>
      prev.map((item, i) => (i === index ? { ...item, cost: value } : item))
    );
  };

  /** Оформить поступление: создать приёмку (организация, поставщик, строки), движения остатков, обновить себестоимость товаров */
  const applyReceiptList = async () => {
    if (receiptList.length === 0) {
      setOpMessage('Список пуст');
      return;
    }
    if (!receiptWarehouseId) {
      setOpMessage('Выберите склад приёмки');
      return;
    }
    if (!String(receiptOrganizationId || '').trim()) {
      setOpMessage('Выберите организацию');
      return;
    }
    const sessionMode = receiptSessionEnabled && String(receiptSessionId || '').trim();
    // В общей сессии поставщик необязателен (как на телефоне); в обычной приёмке — обязателен.
    if (!sessionMode && !String(receiptSupplierId || '').trim()) {
      setOpMessage('Выберите поставщика');
      return;
    }
    setOpLoading(true);
    setOpMessage(null);
    try {
      const organizationId = receiptOrganizationId ? Number(receiptOrganizationId) : null;
      const supplierId = receiptSupplierId ? Number(receiptSupplierId) : null;
      if (sessionMode) {
        const meIdRaw = user?.id ?? user?.userId ?? null;
        const meId =
          meIdRaw != null && meIdRaw !== '' && Number.isFinite(Number(meIdRaw)) ? Number(meIdRaw) : null;
        if (receiptSessionOwnerUserId != null && meId != null && Number(receiptSessionOwnerUserId) !== Number(meId)) {
          setOpLoading(false);
          setLookupError('Оформить общую приёмку может только пользователь, который её создал.');
          return;
        }
        const r = await receiptsApi.completeSession(String(receiptSessionId || '').trim(), {
          organizationId,
          supplierId
        });
        const receiptNumber = r?.data?.receipt?.receipt_number || '';
        setOpMessage(receiptNumber ? `Приёмка ${receiptNumber} оформлена` : 'Поступление оформлено');
        setReceiptList([]);
        setReceiptSessionEnabled(false);
        setReceiptSessionId('');
        setReceiptSessionOwnerUserId(null);
        onRefresh?.();
        if (addReceiptModalOpen) {
          setAddReceiptModalOpen(false);
          setOpMessage(null);
          loadReceiptsList();
        } else {
          setMode(MODE_RECEIPTS_LIST);
        }
        return;
      }
      const lines = receiptList.map(item => ({
        productId: item.productId,
        quantity: item.quantity,
        cost: item.cost !== '' && item.cost != null ? parseFloat(String(item.cost).replace(',', '.')) : null
      }));
      const res = await receiptsApi.create({
        organizationId,
        supplierId,
        warehouseId: Number(receiptWarehouseId),
        lines
      });
      const receiptNumber = res?.data?.receipt?.receipt_number || '';
      setOpMessage(receiptNumber ? `Приёмка ${receiptNumber} оформлена` : 'Поступление оформлено');
      setReceiptList([]);
      onRefresh?.();
      if (addReceiptModalOpen) {
        setAddReceiptModalOpen(false);
        setOpMessage(null);
        loadReceiptsList();
      } else {
        setMode(MODE_RECEIPTS_LIST);
      }
    } catch (e) {
      setOpMessage('Ошибка: ' + (e.response?.data?.message || e.message || 'не удалось оформить'));
    } finally {
      setOpLoading(false);
    }
  };

  const clearReceiptList = () => {
    setReceiptList([]);
    setOpMessage('Список очищен');
  };

  const openReceiptEdit = () => {
    if (!receiptDetail?.id) return;
    if (
      receiptDetail.purchase_receipt_id &&
      String(receiptDetail.purchase_receipt_status) === 'scanning'
    ) {
      setOpMessage('Приёмка в процессе сканирования — редактируйте в разделе «Закупки»');
      return;
    }
    setReceiptEditForm({
      id: receiptDetail.id,
      purchaseReceiptId: receiptDetail.purchase_receipt_id ?? null,
      receiptNumber: receiptDetail.receipt_number || '',
      documentType: resolveReceiptDocumentType(receiptDetail),
      organizationId: receiptDetail.organization_id != null ? String(receiptDetail.organization_id) : '',
      supplierId: receiptDetail.supplier_id != null ? String(receiptDetail.supplier_id) : '',
      warehouseId:
        receiptDetail.warehouse_id != null
          ? String(receiptDetail.warehouse_id)
          : String(receiptWarehouseId || singleWarehouseId || ''),
      toWarehouseId:
        receiptDetail.to_warehouse_id != null ? String(receiptDetail.to_warehouse_id) : '',
      lines: (receiptDetail.lines || []).map((line) => ({
        lineId: line.id,
        productId: line.product_id,
        sku: line.product_sku,
        name: line.product_name,
        quantity: Math.max(1, parseInt(line.quantity, 10) || 1),
        cost: line.cost != null ? String(line.cost) : '',
      })),
    });
    setReceiptEditError(null);
    setReceiptEditOpen(true);
  };

  const updateReceiptEditLine = (index, field, value) => {
    setReceiptEditForm((prev) => {
      if (!prev?.lines) return prev;
      const lines = prev.lines.map((line, i) => {
        if (i !== index) return line;
        if (field === 'quantity') {
          const n = parseInt(value, 10);
          return { ...line, quantity: Number.isNaN(n) || n < 1 ? 1 : n };
        }
        return { ...line, [field]: value };
      });
      return { ...prev, lines };
    });
  };

  const removeReceiptEditLine = (index) => {
    setReceiptEditForm((prev) => {
      if (!prev?.lines) return prev;
      return { ...prev, lines: prev.lines.filter((_, i) => i !== index) };
    });
  };

  const saveReceiptEdit = async () => {
    const form = receiptEditForm;
    if (!form?.id) return;
    const docType = resolveReceiptDocumentType(form);
    if (!String(form.warehouseId || '').trim()) {
      setReceiptEditError(docType === 'transfer' ? 'Выберите склад-источник' : 'Выберите склад');
      return;
    }
    if (docType === 'transfer') {
      if (!String(form.toWarehouseId || '').trim()) {
        setReceiptEditError('Выберите склад-получатель');
        return;
      }
      if (String(form.warehouseId) === String(form.toWarehouseId)) {
        setReceiptEditError('Склады должны отличаться');
        return;
      }
    }
    if (!String(form.organizationId || '').trim()) {
      setReceiptEditError('Выберите организацию');
      return;
    }
    if (receiptDocumentTypeNeedsSupplier(docType) && !String(form.supplierId || '').trim()) {
      setReceiptEditError('Выберите поставщика');
      return;
    }
    if (!form.lines?.length) {
      setReceiptEditError('Добавьте хотя бы одну позицию');
      return;
    }
    setReceiptEditSaving(true);
    setReceiptEditError(null);
    setOpMessage(null);
    try {
      const payload = {
        organizationId: Number(form.organizationId),
        warehouseId: Number(form.warehouseId),
        lines: form.lines.map((line) => ({
          productId: line.productId,
          quantity: line.quantity,
          ...(receiptDocumentTypeShowsCost(docType) && line.cost !== ''
            ? { cost: parseFloat(String(line.cost).replace(',', '.')) }
            : {}),
        })),
      };
      if (docType === 'transfer') {
        payload.toWarehouseId = Number(form.toWarehouseId);
      }
      if (form.purchaseReceiptId != null && String(form.purchaseReceiptId).trim() !== '') {
        payload.purchaseReceiptId = Number(form.purchaseReceiptId);
      }
      if (receiptDocumentTypeNeedsSupplier(docType)) {
        payload.supplierId = Number(form.supplierId);
      }
      const res = await receiptsApi.update(form.id, payload);
      const updated = res?.data ?? res;
      setReceiptEditOpen(false);
      setReceiptEditForm(null);
      setReceiptEditError(null);
      setReceiptDetail(updated);
      setOpMessage('Документ сохранён');
      loadReceiptsList();
      onRefresh?.();
    } catch (e) {
      const msg = e.response?.data?.message || e.message || 'не удалось сохранить';
      setReceiptEditError(msg);
      setOpMessage('Ошибка: ' + msg);
    } finally {
      setReceiptEditSaving(false);
    }
  };

  const handleInventorySessionWarehouseChange = (e) => {
    const v = e.target.value;
    if (inventoryNewRows.length > 0 && v !== inventorySessionWarehouseId) {
      setInventoryNewRows([]);
      setOpMessage('Список пересчёта очищен: изменён склад.');
    }
    setInventorySessionWarehouseId(v);
    if (v && typeof reloadProductsWithWarehouse === 'function') {
      reloadProductsWithWarehouse(v);
    }
  };

  /** Скан поступления: только по завершённому вводу, без re-render на каждый символ */
  const handleReceiptScan = useCallback(
    (code) => {
      if (receiptSuppressScanRef.current) return;
      setLookupError(null);
      lookupByBarcodeOrSkuThenReceiptOne(code, {
        remove: isReceiptScannerMode && receiptRemoveMode,
      });
      scanInputRef.current?.focus();
    },
    [lookupByBarcodeOrSkuThenReceiptOne, isReceiptScannerMode, receiptRemoveMode]
  );

  const handleReceiptManualQuery = useCallback(
    async (qq) => {
      if (qq.length < 2) {
        if (suggestContext === 'receipt_modal_scan') closeSuggest();
        return;
      }
      let matches = findLocalMatches(qq);
      const remote = await searchProductsRemote(qq, { limit: 40 });
      matches = mergeProductLists(matches, remote);
      if (matches.length === 0) {
        if (suggestContext === 'receipt_modal_scan') closeSuggest();
        return;
      }
      openSuggest('receipt_modal_scan', 'Выберите товар', matches, async (p) => {
        if (!p) return;
        receiptSuppressScanRef.current = true;
      clearScanField(scanInputRef.current);
        try {
          if (!receiptWarehouseId) {
            setLookupError('Сначала выберите склад приёмки');
            playEventSound(SOUND_EVENTS.scan_error);
            return;
          }
          const remove = isReceiptScannerMode && receiptRemoveMode;
          const { qty, isBox } = receiptQtyForProductScan(p, qq);
          lastReceiptScannedProductRef.current = p;
          if (receiptSessionEnabled && String(receiptSessionId || '').trim()) {
            if (remove) {
              await receiptsApi
                .addSessionQuantity(String(receiptSessionId).trim(), {
                  code: String(p?.id || ''),
                  quantity: -qty,
                })
                .then(applySessionStateToList);
            } else {
              await addToReceiptSession(p, qty);
            }
          } else if (remove) {
            setReceiptList((prev) =>
              prev
                .map((item) =>
                  String(item.productId) === String(p.id)
                    ? { ...item, quantity: Math.max(0, (Number(item.quantity) || 0) - qty) }
                    : item
                )
                .filter((item) => (Number(item.quantity) || 0) > 0)
            );
          } else {
            addToReceiptList(p, qty);
          }
          setLookupError(null);
          let cellHint = '';
          try {
            const map = await addressStorageApi.lookup([p.id]);
            const list = map?.[Number(p.id)] || [];
            const wid = Number(receiptWarehouseId);
            const own = list.find((x) => x.assigned && Number(x.warehouseId) === wid);
            if (own?.code) cellHint = ` → 📍 ${own.code}`;
          } catch {
            /* адрес необязателен */
          }
          const sign = remove ? '−' : '+';
          setOpMessage(
            `${remove ? 'Удалено' : 'В список'}: ${sign}${qty} шт${isBox ? ' (коробка)' : ''} — ${p.name || p.sku}${cellHint}`
          );
          playEventSound(SOUND_EVENTS.scan_ok);
        } catch (ex) {
          setOpMessage(null);
          setLookupError(ex?.message || 'Не удалось добавить');
          playEventSound(SOUND_EVENTS.scan_error);
        }
        window.setTimeout(() => {
          receiptSuppressScanRef.current = false;
          scanInputRef.current?.focus();
        }, 500);
      });
    },
    [
      findLocalMatches,
      suggestContext,
      closeSuggest,
      openSuggest,
      receiptWarehouseId,
      receiptSessionEnabled,
      receiptSessionId,
      addToReceiptSession,
      addToReceiptList,
      applySessionStateToList,
      isReceiptScannerMode,
      receiptRemoveMode,
      receiptQtyForProductScan,
    ]
  );

  const handleWriteoffManualQuery = useCallback(
    async (qq) => {
      if (qq.length < 2) {
        if (suggestContext === 'writeoff_scan') closeSuggest();
        return;
      }
      let matches = findLocalMatches(qq);
      const remote = await searchProductsRemote(qq, { limit: 40 });
      matches = mergeProductLists(matches, remote);
      if (matches.length === 0) {
        if (suggestContext === 'writeoff_scan') closeSuggest();
        return;
      }
      openSuggest('writeoff_scan', 'Выберите товар', matches, async (p) => {
        if (!p) return;
        writeoffSuppressScanRef.current = true;
        clearScanField(writeoffScanInputRef.current);
        const added = await addToWriteoffList(p, 1);
        if (added > 0) {
          setLookupError(null);
          setOpMessage(`В список списания: ${p.name || p.sku} — 1 шт`);
          playEventSound(SOUND_EVENTS.scan_ok);
        } else {
          setOpMessage(null);
          setLookupError('Нет остатка на выбранном складе');
        }
        window.setTimeout(() => {
          writeoffSuppressScanRef.current = false;
          writeoffScanInputRef.current?.focus();
        }, 500);
      });
    },
    [findLocalMatches, suggestContext, closeSuggest, openSuggest]
  );

  const lookupByBarcodeOrSkuThenWriteoffOne = async (value) => {
    const v = String(value || '').trim();
    if (!v) {
      setLookupError('Введите штрихкод / артикул / название');
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    if (shouldIgnoreDuplicateWarehouseScan(writeoffScanDedupRef, v)) return;
    if (!writeoffWarehouseId) {
      setLookupError('Сначала выберите склад списания');
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    setLookupError(null);
    try {
      const cis = chestnyZnakEnabled && looksLikeCis(v) ? normalizeCis(v) : null;
      if (cis) {
        const already = writeoffList.some((item) => (item.cises || []).includes(cis));
        if (already) {
          setLookupError('Этот код маркировки уже в списке списания');
          playEventSound(SOUND_EVENTS.scan_error);
          clearScanField(writeoffScanInputRef.current);
          writeoffScanInputRef.current?.focus();
          return;
        }
      }
      const product = await lookupProductByAny(v, { title: 'Выберите товар для списания' });
      const added = await addToWriteoffList(product, 1, { cis });
      if (added < 1) {
        setOpMessage(null);
        setLookupError('Нет остатка на выбранном складе');
        playEventSound(SOUND_EVENTS.scan_error);
        return;
      }
      setLookupError(null);
      setOpMessage(`В список списания: +1 шт — ${product.name || product.sku}`);
      playEventSound(SOUND_EVENTS.scan_ok);
      clearScanField(writeoffScanInputRef.current);
      writeoffScanInputRef.current?.focus();
    } catch (e) {
      setOpMessage(null);
      setLookupError(e.message || 'поиск не удался');
      playEventSound(SOUND_EVENTS.scan_error);
    }
  };

  const handleWriteoffScan = useCallback(
    (code) => {
      if (writeoffSuppressScanRef.current) return;
      setLookupError(null);
      lookupByBarcodeOrSkuThenWriteoffOne(code);
      writeoffScanInputRef.current?.focus();
    },
    [lookupByBarcodeOrSkuThenWriteoffOne]
  );


  const receiptModalHeaderExtra = useMemo(() => {
    const listEmpty = !Array.isArray(receiptList) || receiptList.length === 0;
    const submitBtn = (
      <Button
        type="button"
        size="small"
        onClick={applyReceiptList}
        disabled={opLoading || isReceiptSessionGuest || listEmpty}
        title={
          isReceiptSessionGuest
            ? 'Оформить может только создатель общей приёмки'
            : listEmpty
              ? 'Сначала добавьте товары в список'
              : undefined
        }
      >
        {opLoading ? 'Оформление…' : 'Оформить поступление'}
      </Button>
    );
    const clearBtn = (
      <Button
        type="button"
        variant="secondary"
        size="small"
        onClick={clearReceiptList}
        disabled={opLoading || listEmpty}
      >
        Очистить список
      </Button>
    );

    if (isReceiptSessionGuest) {
      return (
        <div className="warehouse-ops-receipt-modal-header-actions">
          {submitBtn}
          <Button type="button" variant="secondary" size="small" onClick={exitReceiptSessionAndModal}>
            Выйти
          </Button>
        </div>
      );
    }
    if (receiptSessionEnabled && receiptSessionId) {
      return (
        <div className="warehouse-ops-receipt-modal-header-actions">
          <span className="warehouse-ops-session-badge">Общая приёмка</span>
          <InviteUserButton
            users={inviteUsers}
            busy={inviteBusy}
            size="small"
            excludeUserId={user?.id ?? user?.userId}
            onInvite={async (uid) => {
              const sid = String(receiptSessionId || '').trim();
              if (!sid || inviteBusy) return;
              try {
                setInviteBusy(true);
                setLookupError(null);
                await receiptsApi.inviteToSession(sid, { userId: uid });
                setOpMessage('Приглашение отправлено в уведомления.');
              } catch (ex) {
                setLookupError(ex.response?.data?.message || ex.message || 'Не удалось отправить приглашение');
              } finally {
                setInviteBusy(false);
              }
            }}
          />
          {submitBtn}
          {clearBtn}
          <Button type="button" variant="secondary" size="small" onClick={exitReceiptSessionAndModal}>
            Выйти
          </Button>
        </div>
      );
    }
    return (
      <div className="warehouse-ops-receipt-modal-header-actions">
        <Button
          type="button"
          variant="secondary"
          size="small"
          onClick={startReceiptSession}
          disabled={!receiptWarehouseId}
          title={!receiptWarehouseId ? 'Сначала выберите склад приёмки' : undefined}
        >
          Общая приёмка
        </Button>
        {submitBtn}
        {clearBtn}
      </div>
    );
  }, [
    applyReceiptList,
    clearReceiptList,
    exitReceiptSessionAndModal,
    inviteBusy,
    inviteUsers,
    isReceiptSessionGuest,
    opLoading,
    receiptList,
    receiptSessionEnabled,
    receiptSessionId,
    receiptWarehouseId,
    startReceiptSession,
    user?.id,
    user?.userId,
  ]);

  /** Добавить товар в список списания (qty ограничено остатком на выбранном складе). Возвращает добавленное кол-во или 0. */
  const addToWriteoffList = async (product, add, { cis = null } = {}) => {
    if (!writeoffWarehouseId) return 0;
    const maxQty = await warehouseQtyForProduct(product, writeoffWarehouseId);
    if (maxQty < 1) return 0;
    const qty = Math.min(Math.max(1, parseInt(add, 10) || 1), maxQty);
    if (qty < 1) return 0;
    const id = product.id;
    const pc = product?.cost;
    const defaultCost =
      pc != null && pc !== '' && Number.isFinite(Number(pc)) ? Number(pc) : null;
    const cisCode = cis ? normalizeCis(cis) : null;
    let applied = qty;
    setWriteoffList((prev) => {
      const existing = prev.find((item) => String(item.productId) === String(id));
      if (existing) {
        if (cisCode && (existing.cises || []).includes(cisCode)) {
          applied = 0;
          return prev;
        }
        const newQty = Math.min(existing.quantity + qty, maxQty);
        if (newQty <= 0) {
          applied = 0;
          return prev;
        }
        applied = newQty - existing.quantity;
        const nextCises = cisCode
          ? [...(existing.cises || []), cisCode]
          : existing.cises || [];
        return prev.map((item) =>
          String(item.productId) === String(id)
            ? { ...item, quantity: newQty, warehouseMaxQty: maxQty, cises: nextCises }
            : item
        );
      }
      return [
        ...prev,
        {
          productId: id,
          sku: product.sku || '—',
          name: product.name || 'Без названия',
          quantity: qty,
          warehouseMaxQty: maxQty,
          cost: defaultCost,
          cises: cisCode ? [cisCode] : [],
        },
      ];
    });
    return applied;
  };

  const removeFromWriteoffList = (index) => {
    setWriteoffList((prev) => prev.filter((_, i) => i !== index));
  };

  const updateWriteoffQuantity = (index, value) => {
    const num = parseInt(value, 10);
    const item = writeoffList[index];
    if (!item) return;
    const maxQty = Math.max(0, Number(item.warehouseMaxQty) || 0);
    const qty = Math.min(isNaN(num) || num < 1 ? 1 : num, maxQty || 1);
    setWriteoffList((prev) =>
      prev.map((it, i) =>
        i === index
          ? {
              ...it,
              quantity: qty,
              cises: Array.isArray(it.cises) ? it.cises.slice(0, qty) : it.cises,
            }
          : it
      )
    );
  };

  const writeoffListTotals = useMemo(() => {
    let units = 0;
    let sumRub = 0;
    for (const item of writeoffList) {
      const q = Math.max(0, Number(item.quantity) || 0);
      units += q;
      const cost = item.cost != null && item.cost !== '' ? Number(item.cost) : null;
      if (cost != null && Number.isFinite(cost)) sumRub += q * cost;
    }
    return { units, sumRub };
  }, [writeoffList]);

  const applyWriteoffDocument = async () => {
    if (writeoffList.length === 0) {
      setOpMessage('Список пуст');
      return;
    }
    if (!writeoffOrganizationId) {
      setOpMessage('Выберите организацию');
      return;
    }
    if (!writeoffWarehouseId) {
      setOpMessage('Выберите склад списания');
      return;
    }
    if (!writeoffReason) {
      setOpMessage('Выберите причину списания');
      return;
    }
    setOpLoading(true);
    setOpMessage(null);
    try {
      const lines = [];
      for (const l of writeoffList) {
        const pid = Number(l.productId);
        if (!Number.isFinite(pid) || pid < 1) continue;
        const product =
          products.find((p) => Number(p.id) === pid) || {
            id: pid,
            sku: l.sku,
            name: l.name,
          };
        const maxQty = await warehouseQtyForProduct(product, writeoffWarehouseId);
        if (maxQty < 1) continue;
        const qty = Math.min(Math.max(1, parseInt(l.quantity, 10) || 1), maxQty);
        lines.push({
          productId: pid,
          quantity: qty,
          ...((Array.isArray(l.cises) && l.cises.length) ? { cises: l.cises } : {}),
        });
      }
      if (lines.length === 0) {
        setOpMessage(
          'Нет позиций с остатком на выбранном складе — добавьте товары по скану или из списка'
        );
        setOpLoading(false);
        return;
      }
      const res = await receiptsApi.create({
        documentType: 'writeoff',
        organizationId: Number(writeoffOrganizationId),
        warehouseId: Number(writeoffWarehouseId),
        writeoffReason,
        lines,
      });
      const receiptNumber = res?.data?.receipt?.receipt_number || '';
      setOpMessage(receiptNumber ? `Документ списания ${receiptNumber} оформлен` : 'Списание оформлено');
      playEventSound(SOUND_EVENTS.success);
      setWriteoffList([]);
      onRefresh?.();
      loadReceiptsList(MODE_WRITEOFF);
    } catch (e) {
      setOpMessage('Ошибка: ' + (e.response?.data?.message || e.message || 'не удалось оформить'));
    } finally {
      setOpLoading(false);
    }
  };

  const clearWriteoffList = () => {
    setWriteoffList([]);
    setOpMessage('Список очищен');
  };

  /** Добавить товар в список возврата поставщику (qty ограничено остатком на выбранном складе) */
  const addToReturnList = async (product, add) => {
    if (!returnWarehouseId) {
      setOpMessage('Выберите склад списания');
      return;
    }
    const maxQty = await warehouseQtyForProduct(product, returnWarehouseId);
    if (maxQty < 1) {
      setOpMessage('Нет остатка на выбранном складе');
      return;
    }
    const qty = Math.min(Math.max(1, parseInt(add, 10) || 1), maxQty);
    if (qty < 1) return;
    const id = product.id;
    const pc = product?.cost;
    const defaultCost =
      pc != null && pc !== '' && Number.isFinite(Number(pc)) ? Number(pc) : '';
    setReturnList((prev) => {
      const existing = prev.find((item) => String(item.productId) === String(id));
      if (existing) {
        const newQty = Math.min(existing.quantity + qty, maxQty);
        if (newQty <= 0) return prev;
        return prev.map((item) =>
          String(item.productId) === String(id)
            ? { ...item, quantity: newQty, warehouseMaxQty: maxQty }
            : item
        );
      }
      return [
        ...prev,
        {
          productId: id,
          sku: product.sku || '—',
          name: product.name || 'Без названия',
          quantity: qty,
          warehouseMaxQty: maxQty,
          cost: defaultCost,
        },
      ];
    });
  };

  /** По скану: 1 скан = +1 в список возврата */
  const lookupByBarcodeOrSkuThenReturnOne = async (value) => {
    const v = String(value || '').trim();
    if (!v) {
      setLookupError('Введите штрихкод / артикул / название');
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    if (shouldIgnoreDuplicateWarehouseScan(returnScanDedupRef, v)) return;
    if (!returnWarehouseId) {
      setLookupError('Сначала выберите склад списания');
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    setLookupError(null);
    try {
      const product = await lookupProductByAny(v, { title: 'Выберите товар для возврата поставщику' });
      const available = await warehouseQtyForProduct(product, returnWarehouseId);
      if (available < 1) {
        setLookupError('Нет остатка на выбранном складе');
        playEventSound(SOUND_EVENTS.scan_error);
        return;
      }
      await addToReturnList(product, 1);
      setOpMessage(`В список возврата: +1 шт — ${product.name || product.sku}`);
      playEventSound(SOUND_EVENTS.scan_ok);
      clearScanField(returnScanInputRef.current);
      returnScanInputRef.current?.focus();
    } catch (e) {
      setOpMessage(null);
      setLookupError(formatWarehouseLookupError(e));
      playEventSound(SOUND_EVENTS.scan_error);
    }
  };

  const handleReturnScan = useCallback(
    (code) => {
      if (returnSuppressScanRef.current) return;
      setLookupError(null);
      lookupByBarcodeOrSkuThenReturnOne(code);
      returnScanInputRef.current?.focus();
    },
    [lookupByBarcodeOrSkuThenReturnOne]
  );

  const handleReturnManualQuery = useCallback(
    async (qq) => {
      if (qq.length < 2) {
        if (suggestContext === 'return_scan') closeSuggest();
        return;
      }
      let matches = [];
      try {
        matches = await searchProductsCombined(qq, { products, limit: 40 });
      } catch (e) {
        setOpMessage(null);
        setLookupError(formatWarehouseLookupError(e));
        playEventSound(SOUND_EVENTS.scan_error);
        return;
      }
      if (matches.length === 0) {
        if (suggestContext === 'return_scan') closeSuggest();
        return;
      }
      openSuggest('return_scan', 'Выберите товар', matches, async (p) => {
        if (!p) return;
        returnSuppressScanRef.current = true;
        clearScanField(returnScanInputRef.current);
        try {
    if (!returnWarehouseId) {
            setLookupError('Сначала выберите склад списания');
            playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
          const available = await warehouseQtyForProduct(p, returnWarehouseId);
          if (available < 1) {
            setLookupError('Нет остатка на выбранном складе');
            playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
          await addToReturnList(p, 1);
          setLookupError(null);
          setOpMessage(`В список возврата: +1 шт — ${p.name || p.sku}`);
          playEventSound(SOUND_EVENTS.scan_ok);
        } catch (e) {
          setOpMessage(null);
          setLookupError(formatWarehouseLookupError(e));
          playEventSound(SOUND_EVENTS.scan_error);
        } finally {
          window.setTimeout(() => {
            returnSuppressScanRef.current = false;
            returnScanInputRef.current?.focus();
          }, 500);
        }
      });
    },
    [products, suggestContext, closeSuggest, openSuggest, returnWarehouseId]
  );

  const handleTransferScan = useCallback(
    (code) => {
      submitTransferScan({ preventDefault: () => {} }, code);
    },
    [submitTransferScan]
  );

  const handleTransferManualQuery = useCallback(
    async (qq) => {
      if (qq.length < 2) return;
      const matches = await resolveTransferMatches(qq);
      if (matches.length === 0) {
        if (suggestContext === 'transfer_scan') closeSuggest();
        return;
      }
      openSuggest('transfer_scan', 'Выберите товар', matches, async (p) => {
        if (!p) return;
        const added = await addTransferItemFromProduct(p);
        clearScanField(transferScanInputRef.current);
        if (added > 0) {
          setOpMessage(`В список перемещения: ${p.name || p.sku} — +${added} шт`);
        }
        window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
      });
    },
    [
      resolveTransferMatches,
      suggestContext,
      closeSuggest,
      openSuggest,
      addTransferItemFromProduct,
    ]
  );


  const removeFromReturnList = (index) => {
    setReturnList(prev => prev.filter((_, i) => i !== index));
  };

  const updateReturnQuantity = (index, value) => {
    const num = parseInt(value, 10);
    const item = returnList[index];
    if (!item) return;
    const maxQty = Math.max(0, Number(item.warehouseMaxQty) || 0);
    const qty = Math.min(isNaN(num) || num < 1 ? 1 : num, maxQty || 1);
    setReturnList((prev) =>
      prev.map((it, i) => (i === index ? { ...it, quantity: qty } : it))
    );
  };

  const updateReturnCost = (index, value) => {
    setReturnList((prev) =>
      prev.map((item, i) => (i === index ? { ...item, cost: value } : item))
    );
  };

  const returnListTotals = useMemo(() => {
    let units = 0;
    let sumRub = 0;
    for (const item of returnList) {
      const q = Math.max(0, Number(item.quantity) || 0);
      units += q;
      const cost = item.cost != null && item.cost !== '' ? Number(item.cost) : null;
      if (cost != null && Number.isFinite(cost)) sumRub += q * cost;
    }
    return { units, sumRub };
  }, [returnList]);

  const openAddReturnModal = useCallback(() => {
    setLookupError(null);
    setOpMessage(null);
    setAddReturnModalOpen(true);
    window.setTimeout(() => returnScanInputRef.current?.focus(), 50);
  }, []);

  const closeAddReturnModal = useCallback(() => {
    if (opLoading) return;
    setAddReturnModalOpen(false);
  }, [opLoading]);

  const applyReturnToSupplier = async () => {
    if (returnList.length === 0) {
      setOpMessage('Список пуст');
      return;
    }
    if (!returnSupplierId) {
      setOpMessage('Выберите поставщика');
      return;
    }
    if (!returnOrganizationId) {
      setOpMessage('Выберите организацию');
      return;
    }
    if (!returnWarehouseId) {
      setOpMessage('Выберите склад списания');
      return;
    }
    setOpLoading(true);
    setOpMessage(null);
    try {
      const lines = [];
      for (const l of returnList) {
        const pid = Number(l.productId);
        if (!Number.isFinite(pid) || pid < 1) continue;
        const product =
          products.find((p) => Number(p.id) === pid) || {
            id: pid,
            sku: l.sku,
            name: l.name,
          };
        const maxQty = await warehouseQtyForProduct(product, returnWarehouseId);
        if (maxQty < 1) continue;
        const qty = Math.min(Math.max(1, parseInt(l.quantity, 10) || 1), maxQty);
        const costParsed =
          l.cost !== '' && l.cost != null
            ? parseFloat(String(l.cost).replace(',', '.'))
            : null;
        lines.push({
          productId: pid,
          quantity: qty,
          ...(costParsed != null && Number.isFinite(costParsed) && costParsed >= 0
            ? { cost: costParsed }
            : {}),
        });
      }
      if (lines.length === 0) {
        setOpMessage(
          'Нет позиций с остатком на выбранном складе — добавьте товары по скану или из списка'
        );
        setOpLoading(false);
        return;
      }
      const res = await receiptsApi.create({
        documentType: 'return',
        organizationId: Number(returnOrganizationId),
        supplierId: Number(returnSupplierId),
        warehouseId: Number(returnWarehouseId),
        lines
      });
      const receiptNumber = res?.data?.receipt?.receipt_number || '';
      setOpMessage(receiptNumber ? `Возвратная накладная ${receiptNumber} оформлена` : 'Возврат оформлен');
      playEventSound(SOUND_EVENTS.success);
      setReturnList([]);
      setAddReturnModalOpen(false);
      onRefresh?.();
      loadReceiptsList(MODE_RETURN_SUPPLIER);
    } catch (e) {
      setOpMessage('Ошибка: ' + (e.response?.data?.message || e.message || 'не удалось оформить'));
    } finally {
      setOpLoading(false);
    }
  };

  const clearReturnList = () => {
    setReturnList([]);
    setOpMessage('Список очищен');
  };

  const addToCustomerReturnList = (product, add) => {
    const qty = Math.max(1, parseInt(add, 10) || 1);
    const id = product.id;
    const pc = product?.cost;
    const defaultCost =
      pc != null && pc !== '' && Number.isFinite(Number(pc)) ? Number(pc) : '';
    setCustomerReturnList(prev => {
      const existing = prev.find(item => String(item.productId) === String(id));
      if (existing) {
        return prev.map(item =>
          String(item.productId) === String(id) ? { ...item, quantity: existing.quantity + qty } : item
        );
      }
      return [...prev, {
        productId: id,
        sku: product.sku || '—',
        name: product.name || 'Без названия',
        quantity: qty,
        cost: defaultCost
      }];
    });
  };

  const lookupByBarcodeOrSkuThenCustomerReturnOne = async (value) => {
    const v = String(value || '').trim();
    if (!v) {
      setLookupError('Введите штрихкод / артикул / название');
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    if (shouldIgnoreDuplicateWarehouseScan(customerReturnScanDedupRef, v)) return;
    if (!customerReturnWarehouseId) {
      setLookupError('Сначала выберите склад приёмки возврата');
      playEventSound(SOUND_EVENTS.scan_error);
      return;
    }
    setLookupError(null);
    try {
      const product = await lookupProductByAny(v, { title: 'Выберите товар для возврата от клиента' });
      addToCustomerReturnList(product, 1);
      let cellHint = '';
      try {
        const map = await addressStorageApi.lookup([product.id]);
        const list = map?.[Number(product.id)] || [];
        const wid = Number(customerReturnWarehouseId);
        const own = list.find((x) => x.assigned && Number(x.warehouseId) === wid);
        if (own?.code) cellHint = ` → 📍 ${own.code}`;
      } catch {
        /* адрес необязателен для приёмки возврата */
      }
      setOpMessage(
        `В список возврата от клиента: +1 шт — ${product.name || product.sku}${cellHint}`
      );
      playEventSound(SOUND_EVENTS.scan_ok);
      clearScanField(customerReturnScanInputRef.current);
      customerReturnScanInputRef.current?.focus();
    } catch (e) {
      setOpMessage(null);
      setLookupError(formatWarehouseLookupError(e));
      playEventSound(SOUND_EVENTS.scan_error);
    }
  };

  const handleCustomerReturnScan = useCallback(
    (code) => {
      if (customerReturnSuppressScanRef.current) return;
      setLookupError(null);
      lookupByBarcodeOrSkuThenCustomerReturnOne(code);
      customerReturnScanInputRef.current?.focus();
    },
    [lookupByBarcodeOrSkuThenCustomerReturnOne]
  );

  const handleCustomerReturnManualQuery = useCallback(
    async (qq) => {
      if (qq.length < 2) {
        if (suggestContext === 'customer_return_scan') closeSuggest();
        return;
      }
      let matches = [];
      try {
        matches = await searchProductsCombined(qq, { products, limit: 40 });
      } catch (e) {
        setOpMessage(null);
        setLookupError(formatWarehouseLookupError(e));
        playEventSound(SOUND_EVENTS.scan_error);
        return;
      }
      if (matches.length === 0) {
        if (suggestContext === 'customer_return_scan') closeSuggest();
        return;
      }
      openSuggest('customer_return_scan', 'Выберите товар', matches, (p) => {
        if (!p) return;
        customerReturnSuppressScanRef.current = true;
        clearScanField(customerReturnScanInputRef.current);
    if (!customerReturnWarehouseId) {
          setLookupError('Сначала выберите склад приёмки возврата');
          window.setTimeout(() => {
            customerReturnSuppressScanRef.current = false;
            customerReturnScanInputRef.current?.focus();
          }, 500);
      return;
    }
        addToCustomerReturnList(p, 1);
        setLookupError(null);
        setOpMessage(`В список возврата от клиента: +1 шт — ${p.name || p.sku}`);
        playEventSound(SOUND_EVENTS.scan_ok);
        window.setTimeout(() => {
          customerReturnSuppressScanRef.current = false;
          customerReturnScanInputRef.current?.focus();
        }, 500);
      });
    },
    [products, suggestContext, closeSuggest, openSuggest, customerReturnWarehouseId]
  );

  const openCustomerReturnModal = useCallback(() => {
    setLookupError(null);
    setCustomerReturnModalOpen(true);
    window.setTimeout(() => customerReturnScanInputRef.current?.focus(), 50);
  }, []);

  const closeCustomerReturnModal = useCallback(() => {
    if (opLoading) return;
    setCustomerReturnModalOpen(false);
  }, [opLoading]);

  const handleAcceptMarketplaceReturn = useCallback(
    (row) => {
      setCustomerReturnsInnerTab('pickup');
      openCustomerReturnModal();
      const scanCode = String(row?.barcode || row?.sku || '').trim();
      if (!scanCode) {
        setOpMessage('У возврата нет штрихкода или SKU для поиска товара');
      return;
    }
      if (!customerReturnWarehouseId) {
        setOpMessage('Сначала выберите склад приёмки возврата');
        return;
      }
      lookupByBarcodeOrSkuThenCustomerReturnOne(scanCode);
    },
    [openCustomerReturnModal, customerReturnWarehouseId, lookupByBarcodeOrSkuThenCustomerReturnOne]
  );

  const customerReturnPrefillRef = useRef('');

  useEffect(() => {
    if (mode !== MODE_RETURN_CUSTOMER) return undefined;
    const prefill = prefillCustomerReturn;
    if (!prefill || typeof prefill !== 'object') return undefined;

    const linesKey = Array.isArray(prefill.lines)
      ? prefill.lines.map((l) => `${l.productId}:${l.quantity}`).join('|')
      : '';
    const key = `${prefill.source || ''}|${prefill.orderId || ''}|${prefill.marketplace || ''}|${linesKey}|${prefill.scanCode || ''}`;
    if (customerReturnPrefillRef.current === key) return undefined;
    customerReturnPrefillRef.current = key;

    if (prefill.organizationId != null && String(prefill.organizationId).trim() !== '') {
      setCustomerReturnOrganizationId(String(prefill.organizationId));
    }
    if (prefill.warehouseId != null && String(prefill.warehouseId).trim() !== '') {
      setCustomerReturnWarehouseId(String(prefill.warehouseId));
    }

    if (Array.isArray(prefill.lines) && prefill.lines.length > 0) {
      const enriched = prefill.lines.map((line) => {
        const productId = line.productId;
        const fromCatalog = (products || []).find((p) => String(p.id) === String(productId));
        const costRaw = line.cost ?? fromCatalog?.cost;
        const cost =
          costRaw != null && costRaw !== '' && Number.isFinite(Number(costRaw)) ? Number(costRaw) : '';
        return {
          productId,
          sku: resolveCustomerReturnLineSku(line, fromCatalog),
          name: line.name || fromCatalog?.name || `Товар #${productId}`,
          quantity: Math.max(1, Number(line.quantity) || 1),
          cost,
        };
      });
      setCustomerReturnList(enriched);
      const orderLabel = prefill.orderId ? `ручному заказу ${prefill.orderId}` : 'заказу';
      setOpMessage(`Список заполнен по ${orderLabel}. Проверьте количество и оформите возврат.`);
      setCustomerReturnsInnerTab('pickup');
      openCustomerReturnModal();
      return undefined;
    }

    const scanCode = String(prefill.scanCode || '').trim();
    if (!scanCode) return undefined;
    setCustomerReturnsInnerTab('pickup');
    openCustomerReturnModal();
    const timer = setTimeout(() => {
      lookupByBarcodeOrSkuThenCustomerReturnOne(scanCode);
    }, 200);
    return () => clearTimeout(timer);
  }, [
    mode,
    prefillCustomerReturn,
    products,
    openCustomerReturnModal,
    lookupByBarcodeOrSkuThenCustomerReturnOne,
  ]);

  // Если список заполнили до загрузки products — дотянуть артикулы из каталога.
  useEffect(() => {
    if (mode !== MODE_RETURN_CUSTOMER || !Array.isArray(products) || products.length === 0) return undefined;
    setCustomerReturnList((prev) => {
      if (!prev.length) return prev;
      let changed = false;
      const next = prev.map((item) => {
        const sku = String(item.sku ?? '').trim();
        if (sku && sku !== '—') return item;
        const fromCatalog = products.find((p) => String(p.id) === String(item.productId));
        const resolved = resolveCustomerReturnLineSku(item, fromCatalog);
        if (resolved === item.sku) return item;
        changed = true;
        return { ...item, sku: resolved };
      });
      return changed ? next : prev;
    });
    return undefined;
  }, [mode, products]);


  const removeFromCustomerReturnList = (index) => {
    setCustomerReturnList(prev => prev.filter((_, i) => i !== index));
  };

  const updateCustomerReturnQuantity = (index, value) => {
    const num = parseInt(value, 10);
    const item = customerReturnList[index];
    if (!item) return;
    const qty = isNaN(num) || num < 1 ? 1 : num;
    setCustomerReturnList(prev =>
      prev.map((it, i) => (i === index ? { ...it, quantity: qty } : it))
    );
  };

  const applyCustomerReturnToWarehouse = async () => {
    if (customerReturnList.length === 0) {
      setOpMessage('Список пуст');
      return;
    }
    if (!customerReturnWarehouseId) {
      setOpMessage('Выберите склад приёмки возврата');
      return;
    }
    if (!String(customerReturnOrganizationId || '').trim()) {
      setOpMessage('Выберите организацию');
      return;
    }
    setOpLoading(true);
    setOpMessage(null);
    try {
      const lines = customerReturnList.map((l) => ({
        productId: l.productId,
        quantity: Math.max(1, l.quantity),
        cost:
          l.cost !== '' && l.cost != null
            ? parseFloat(String(l.cost).replace(',', '.'))
            : null
      }));
      const res = await receiptsApi.create({
        documentType: 'customer_return',
        organizationId: customerReturnOrganizationId ? Number(customerReturnOrganizationId) : null,
        warehouseId: Number(customerReturnWarehouseId),
        lines
      });
      const receiptNumber = res?.data?.receipt?.receipt_number || '';
      setOpMessage(receiptNumber ? `Возврат от клиента ${receiptNumber} оформлен` : 'Возврат на склад оформлен');
      playEventSound(SOUND_EVENTS.success);
      setCustomerReturnList([]);
      setCustomerReturnModalOpen(false);
      onRefresh?.();
      loadReceiptsList(MODE_RETURN_CUSTOMER);
    } catch (e) {
      setOpMessage('Ошибка: ' + (e.response?.data?.message || e.message || 'не удалось оформить'));
    } finally {
      setOpLoading(false);
    }
  };

  const clearCustomerReturnList = () => {
    setCustomerReturnList([]);
    setOpMessage('Список очищен');
  };

  /** Остаток «в системе» для строки пересчёта: как в таблице склада (выбранный склад), не raw products.quantity из GET по штрихкоду. */
  const resolveProductForInventory = (product) => {
    if (!product?.id) return product;
    const fromList = products.find((p) => String(p.id) === String(product.id));
    if (!fromList) return product;
    return {
      ...product,
      quantity: fromList.quantity != null ? fromList.quantity : product.quantity ?? 0,
      cost: fromList.cost != null ? fromList.cost : product.cost
    };
  };

  const appendInventoryRowDelta = async (product, factDelta = 1) => {
    if (!product?.id) {
      throw new Error('Товар не найден в каталоге (нет ID)');
    }
    const resolved = resolveProductForInventory(product);
    const current = await warehouseQtyForProduct(resolved, inventorySessionWarehouseId);
    const now = Date.now();
    const delta = Math.trunc(Number(factDelta) || 0);
    if (delta === 0) return { fact: null, removed: false };
    let result = { fact: null, removed: false };
    setInventoryNewRows((prev) => {
      const idx = prev.findIndex((r) => String(r.product.id) === String(resolved.id));
      if (delta < 0) {
        if (idx === -1) {
          result = { fact: null, removed: false, missing: true };
          return prev;
        }
        const nextFact = Math.max(0, (Number(prev[idx].fact) || 0) + delta);
        if (nextFact <= 0) {
          result = { fact: 0, removed: true };
          return prev.filter((_, i) => i !== idx);
        }
        result = { fact: nextFact, removed: false };
        const row = { ...prev[idx], fact: nextFact, current, scannedAt: now };
        return sortInventoryNewRows([row, ...prev.filter((_, i) => i !== idx)]);
      }
      const add = Math.max(1, delta);
      if (idx === -1) {
        result = { fact: add, removed: false };
        return sortInventoryNewRows([{ product: resolved, current, fact: add, scannedAt: now }, ...prev]);
      }
      const nextFact = (Number(prev[idx].fact) || 0) + add;
      result = { fact: nextFact, removed: false };
      const row = { ...prev[idx], fact: nextFact, current, scannedAt: now };
      return sortInventoryNewRows([row, ...prev.filter((_, i) => i !== idx)]);
    });
    return result;
  };

  const getInventoryUnitCostRub = (product) => {
    const c = product?.cost;
    if (c === null || c === undefined || c === '') return null;
    const n = Number(c);
    return Number.isFinite(n) ? n : null;
  };

  const formatRub = (amount) => {
    if (amount == null || Number.isNaN(amount)) return '—';
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency',
      currency: 'RUB',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(amount);
  };

  /** Себестоимость единицы в ячейке таблицы (₽ в заголовке): «198,90». */
  const formatUnitCost = (raw) => {
    if (raw == null || raw === '') return '—';
    const n = Number(raw);
    if (!Number.isFinite(n)) return '—';
    return new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  };

  /** Итог в списке инвентаризаций: чистая Σ(Δкол-во × себестоимость), строки без cost не входят; NULL → «—». */
  const formatInventorySessionNetRubList = (raw) => {
    if (raw == null || raw === '') return '—';
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n)) return '—';
    if (n === 0) return formatRub(0);
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency',
      currency: 'RUB',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
      signDisplay: 'always'
    }).format(n);
  };

  /** Сумма в списке приёмок: Σ(кол-во × цена в строке); строки без себестоимости не входят в сумму. */
  const formatReceiptListAmountRub = (raw) => {
    if (raw == null || raw === '') return '—';
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n)) return '—';
    return formatRub(n);
  };

  const openReceiptDocument = (id) => {
    receiptsApi
      .getById(id)
      .then((res) => {
        const data = res?.data ?? res;
        if (data) setReceiptDetail(data);
        loadReceiptsList(mode);
      })
      .catch(() => {});
  };

  const renderWarehouseDocumentsList = ({
    title,
    emptyText,
    showSupplier = true,
    showTypeColumn = false,
    showReasonColumn = false,
    showTotals = true,
    filterControls = null,
  }) => (
    <div className="warehouse-ops-documents-section">
      {title ? <h4 className="warehouse-ops-receipt-list-title">{title}</h4> : null}
      {filterControls}
      {receiptsLoading ? (
        <div className="loading">Загрузка документов…</div>
      ) : receiptsList.length === 0 ? (
        <p className="warehouse-ops-receipt-list-empty">{emptyText}</p>
      ) : (
        <div className="warehouse-ops-receipts-list-wrap">
          <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--documents table">
            <thead>
              <tr>
                <th>Дата</th>
                <th>Номер</th>
                {showTypeColumn ? <th>Тип</th> : null}
                {showReasonColumn ? <th>Причина</th> : null}
                <th>Организация</th>
                {showSupplier ? <th>Поставщик</th> : null}
                <th>Склад</th>
                <th>Кол-во, шт</th>
                <th>Сумма, ₽</th>
              </tr>
            </thead>
            <tbody>
              {receiptsList.map((r) => (
                <tr
                  key={r.id}
                  className="stock-levels-row-clickable"
                  onClick={onNavigationClick(() => openReceiptDocument(r.id))}
                >
                  <td>
                    {r.created_at
                      ? new Date(r.created_at).toLocaleString('ru-RU', {
                          day: '2-digit',
                          month: '2-digit',
                          year: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit'
                        })
                      : '—'}
                  </td>
                  <td>{formatWarehouseReceiptNumber(r)}</td>
                  {showTypeColumn ? (
                    <td>{receiptDocumentTypeLabel(r.document_type)}</td>
                  ) : null}
                  {showReasonColumn ? <td>{r.writeoff_reason || '—'}</td> : null}
                  <td>{r.organization_name || '—'}</td>
                  {showSupplier ? <td>{r.supplier_name || r.supplier_code || '—'}</td> : null}
                  <td>{formatDocumentWarehouseCell(r)}</td>
                  <td>{receiptRowTotalUnits(r)}</td>
                  <td>{formatReceiptListAmountRub(r.total_amount_rub ?? r.totalAmountRub)}</td>
                </tr>
              ))}
            </tbody>
            {showTotals ? (
            <tfoot>
              <tr>
                <td
                  colSpan={
                    4 +
                    (showTypeColumn ? 1 : 0) +
                    (showReasonColumn ? 1 : 0) +
                    (showSupplier ? 1 : 0)
                  }
                >
                  Итого
                </td>
                <td>
                  {receiptsList.reduce((s, r) => {
                    const n = Number(r?.total_quantity ?? r?.totalQuantity);
                    return s + (Number.isFinite(n) ? n : 0);
                  }, 0)}
                </td>
                <td>
                  {formatReceiptListAmountRub(
                    receiptsList.reduce((s, r) => {
                      const n = Number(r?.total_amount_rub ?? r?.totalAmountRub);
                      return s + (Number.isFinite(n) ? n : 0);
                    }, 0)
                  )}
                </td>
              </tr>
            </tfoot>
            ) : null}
          </table>
        </div>
      )}
    </div>
  );

  const inventoryNewRowsSorted = useMemo(() => {
    const scannedIds = new Set(
      (inventoryNewRows || []).map((r) => String(r?.product?.id)).filter(Boolean)
    );
    const willZero = (inventoryWillZeroRows || []).filter(
      (r) => r?.product?.id != null && !scannedIds.has(String(r.product.id))
    );
    return [
      ...sortInventoryNewRows(inventoryNewRows),
      ...willZero.sort((a, b) =>
        String(a?.product?.sku || '').localeCompare(String(b?.product?.sku || ''), 'ru', {
          numeric: true,
        })
      ),
    ];
  }, [inventoryNewRows, inventoryWillZeroRows]);

  const inventoryNewMoneyTotals = useMemo(() => {
    let plus = 0;
    let minus = 0;
    for (const row of inventoryNewRowsSorted) {
      const unit = getInventoryUnitCostRub(row.product);
      if (unit == null) continue;
      const d = (row.fact ?? 0) - (row.current ?? 0);
      if (d > 0) plus += d * unit;
      else if (d < 0) minus += -d * unit;
    }
    return { plus, minus, net: plus - minus };
  }, [inventoryNewRowsSorted]);

  const inventoryWillZeroCount = useMemo(
    () => inventoryNewRowsSorted.filter((r) => r?.willZero).length,
    [inventoryNewRowsSorted]
  );

  const inventorySavedMoneyTotals = useMemo(() => {
    const lines = inventoryDetailView?.lines;
    if (!Array.isArray(lines) || lines.length === 0) {
      return { plus: 0, minus: 0, net: 0, unlistedMinus: 0, unlistedCount: 0 };
    }
    let plus = 0;
    let minus = 0;
    let unlistedMinus = 0;
    let unlistedCount = 0;
    for (const line of lines) {
      const unit = getInventoryUnitCostRub({ cost: line.product_cost ?? line.productCost });
      if (unit == null) continue;
      const before = Number(line.quantity_before ?? 0);
      const after = Number(line.quantity_after ?? 0);
      const d = after - before;
      if (d > 0) plus += d * unit;
      else if (d < 0) minus += -d * unit;
      if (line.is_unlisted_zero || line.isUnlistedZero) {
        unlistedCount += 1;
        if (d < 0) unlistedMinus += -d * unit;
      }
    }
    return { plus, minus, net: plus - minus, unlistedMinus, unlistedCount };
  }, [inventoryDetailView]);

  const scanInventoryLive = async (code) => {
    const sid = String(inventoryLiveSessionId || '').trim();
    if (!sid) return null;
    const res = await inventorySessionsApi.scanSession(sid, { code: String(code || '').trim() });
    applyInventoryLiveStateToRows(res);
    return res?.data ?? res;
  };

  const applyInventoryScanProduct = async (product, { remove = false, code = '' } = {}) => {
    if (!product?.id) throw new Error('Товар не найден в каталоге (нет ID)');
    assertProductInInventoryCategories(product);
    const resolved = resolveProductForInventory(product);
    const live = inventoryLiveEnabled && String(inventoryLiveSessionId || '').trim();
    const scanCode = String(code || resolved.id || '').trim();
    const { qty, isBox } = receiptQtyForProductScan(resolved, scanCode);
    if (remove) {
      if (live) {
        const sid = String(inventoryLiveSessionId).trim();
        const existing = inventoryNewRows.find((r) => String(r.product?.id) === String(resolved.id));
        if (!existing) {
          throw new Error('Товара нет в списке пересчёта');
        }
        const nextFact = Math.max(0, (Number(existing.fact) || 0) - qty);
        if (nextFact <= 0) {
          await inventorySessionsApi.removeSessionItem(sid, { productId: Number(resolved.id) });
          applyInventoryLiveStateToRows(await inventorySessionsApi.getSession(sid));
        } else {
          applyInventoryLiveStateToRows(
            await inventorySessionsApi.setSessionFact(sid, {
              productId: Number(resolved.id),
              fact: nextFact,
            })
          );
        }
        return {
          fact: nextFact,
          removed: nextFact <= 0,
          product: resolved,
          quantityDelta: -qty,
          isBox,
        };
      }
      const res = await appendInventoryRowDelta(resolved, -qty);
      if (res?.missing) {
        throw new Error('Товара нет в списке пересчёта');
      }
      return { ...res, product: resolved, quantityDelta: -qty, isBox };
    }
    if (live) {
      const data = await scanInventoryLive(scanCode);
      const last = data?.lastScan;
      return {
        fact: null,
        removed: false,
        product: resolved,
        quantityDelta: Number(last?.quantityDelta) || qty,
        isBox: Boolean(last?.isBox ?? isBox),
      };
    }
    const res = await appendInventoryRowDelta(resolved, qty);
    return { ...res, product: resolved, quantityDelta: qty, isBox };
  };

  const lookupByBarcodeOrSkuThenInventoryNewOne = async (value) => {
    if (inventoryScanBusyRef.current) return;
    const v = normalizeScanInput(value);
    if (!v) {
      setLookupError('Введите штрихкод / артикул / название');
      setOpMessage(null);
      playEventSound(SOUND_EVENTS.scan_error);
      focusInventoryScanInput();
      return;
    }
    if (!inventorySessionWarehouseId) {
      setLookupError('Сначала выберите склад инвентаризации');
      setOpMessage(null);
      playEventSound(SOUND_EVENTS.scan_error);
      focusInventoryScanInput();
      return;
    }
    const remove = isReceiptScannerMode && inventoryRemoveMode;
    inventoryScanBusyRef.current = true;
    if (suggestContext === 'inventory_scan') closeSuggest();
    setLookupError(null);
    setOpMessage('Поиск товара…');
    try {
      if (!remove && inventoryLiveEnabled && String(inventoryLiveSessionId || '').trim()) {
        const data = await scanInventoryLive(v);
        const delta = Math.abs(Number(data?.lastScan?.quantityDelta) || 1);
        const boxHint = data?.lastScan?.isBox ? ' (коробка)' : '';
        setLookupError(null);
        setOpMessage(`Пересчёт: +${delta} шт${boxHint}`);
        playEventSound(SOUND_EVENTS.scan_ok);
        return;
      }
      const product = await fetchProductByScanCode(v);
      const res = await applyInventoryScanProduct(product, { remove, code: v });
      const label = res?.product?.name || res?.product?.sku || product.name || product.sku;
      const delta = Math.abs(Number(res?.quantityDelta) || 1);
      const boxHint = res?.isBox ? ' (коробка)' : '';
      setLookupError(null);
      if (remove) {
        setOpMessage(
          res?.removed
            ? `Удалено из пересчёта — ${label}`
            : `Пересчёт: −${delta} шт${boxHint} — ${label}${res?.fact != null ? ` (факт ${res.fact})` : ''}`
        );
      } else {
        setOpMessage(
          `Пересчёт: +${delta} шт${boxHint} — ${label}${res?.fact != null ? ` (факт ${res.fact})` : ''}`
        );
      }
      playEventSound(SOUND_EVENTS.scan_ok);
    } catch (e) {
      const msg = warehouseScanErrorMessage(
        e,
        remove
          ? 'Не удалось удалить позицию сканом'
          : 'Штрихкод не найден. Проверьте штрихкод в карточке товара или привяжите его к товару.'
      );
      setLookupError(msg);
      setOpMessage(null);
      playEventSound(SOUND_EVENTS.scan_error);
    } finally {
      inventoryScanBusyRef.current = false;
      clearScanField(inventoryNewScanInputRef.current);
      focusInventoryScanInput(50);
      focusInventoryScanInput(200);
    }
  };

  const handleInventoryScan = useCallback(
    (code) => {
      if (inventorySuppressScanRef.current) return;
      if (!inventorySessionWarehouseId) {
        setLookupError('Сначала выберите склад инвентаризации');
        setOpMessage(null);
        playEventSound(SOUND_EVENTS.scan_error);
        focusInventoryScanInput();
        return;
      }
      setLookupError(null);
      if (suggestContext === 'inventory_scan') closeSuggest();
      lookupByBarcodeOrSkuThenInventoryNewOne(code);
    },
    [
      inventorySessionWarehouseId,
      lookupByBarcodeOrSkuThenInventoryNewOne,
      suggestContext,
      closeSuggest,
      focusInventoryScanInput,
    ]
  );

  const addInventoryProductFromPick = async (product, { remove = false } = {}) => {
    if (!inventorySessionWarehouseId) {
      setOpMessage('Выберите склад инвентаризации');
      return false;
    }
    if (!product?.id) {
      setOpMessage('Выберите товар из списка или введите точный артикул / штрихкод');
      return false;
    }
    try {
      const res = await applyInventoryScanProduct(product, {
        remove: remove || (isReceiptScannerMode && inventoryRemoveMode),
        code: String(product.id),
      });
      const label = res?.product?.name || product.name || product.sku;
      const wasRemove = remove || (isReceiptScannerMode && inventoryRemoveMode);
      const delta = Math.abs(Number(res?.quantityDelta) || 1);
      const boxHint = res?.isBox ? ' (коробка)' : '';
      if (wasRemove) {
        setOpMessage(
          res?.removed
            ? `Удалено из пересчёта — ${label}`
            : `Пересчёт: −${delta} шт${boxHint} — ${label}${res?.fact != null ? ` (факт ${res.fact})` : ''}`
        );
      } else {
        setOpMessage(
          `Пересчёт: +${delta} шт${boxHint} — ${label}${res?.fact != null ? ` (факт ${res.fact})` : ''}`
        );
      }
      setLookupError(null);
      focusInventoryScanInput(50);
      return true;
    } catch (e) {
      const msg = warehouseScanErrorMessage(e, 'Не удалось добавить');
      setLookupError(msg);
      setOpMessage(null);
      playEventSound(SOUND_EVENTS.scan_error);
      focusInventoryScanInput(50);
      return false;
    }
  };

  const handleInventoryManualQuery = useCallback(
    async (qq) => {
      if (inventoryScanBusyRef.current || inventorySuppressScanRef.current) return;
      if (qq.length < 2) {
        if (suggestContext === 'inventory_scan') closeSuggest();
        return;
      }
      // ШК комплекта часто ≠ SKU (DT-353 → DTSN2200-01LR). Сначала точный getByBarcode.
      try {
        const byCode = await fetchProductByScanCode(qq);
        if (byCode?.id) {
          if (inventoryScanBusyRef.current) return;
          inventoryScanBusyRef.current = true;
          inventorySuppressScanRef.current = true;
          clearScanField(inventoryNewScanInputRef.current);
          closeSuggest();
          try {
            await addInventoryProductFromPick(byCode);
            playEventSound(SOUND_EVENTS.scan_ok);
          } finally {
            inventoryScanBusyRef.current = false;
            window.setTimeout(() => {
              inventorySuppressScanRef.current = false;
              focusInventoryScanInput(50);
            }, 200);
          }
          return;
        }
      } catch {
        /* не найден по ШК — обычный поиск по списку */
      }
      let matches = findLocalMatches(qq);
      const remote = await searchProductsRemote(qq, { limit: 40 });
      matches = mergeProductLists(matches, remote);
      if (matches.length === 0) {
        if (suggestContext === 'inventory_scan') closeSuggest();
        return;
      }
      const exact = findExactInventoryScanMatch(matches, qq);
      if (exact?.id) {
        if (inventoryScanBusyRef.current) return;
        inventoryScanBusyRef.current = true;
        inventorySuppressScanRef.current = true;
        clearScanField(inventoryNewScanInputRef.current);
        closeSuggest();
        try {
          await addInventoryProductFromPick(exact);
          playEventSound(SOUND_EVENTS.scan_ok);
        } finally {
          inventoryScanBusyRef.current = false;
          window.setTimeout(() => {
            inventorySuppressScanRef.current = false;
            focusInventoryScanInput(50);
          }, 200);
        }
        return;
      }
      openSuggest('inventory_scan', 'Выберите товар', matches, async (p) => {
        if (!p?.id) return;
        inventorySuppressScanRef.current = true;
        clearScanField(inventoryNewScanInputRef.current);
        try {
          await addInventoryProductFromPick(p);
        } finally {
          window.setTimeout(() => {
            inventorySuppressScanRef.current = false;
            focusInventoryScanInput(50);
          }, 200);
        }
      });
    },
    [
      findLocalMatches,
      suggestContext,
      closeSuggest,
      openSuggest,
      inventorySessionWarehouseId,
      inventoryLiveEnabled,
      inventoryLiveSessionId,
      addInventoryProductFromPick,
      focusInventoryScanInput,
    ]
  );

  const setInventoryNewFact = (productId, value) => {
    const num = parseInt(value, 10);
    const fact = isNaN(num) || num < 0 ? 0 : num;
    setInventoryNewRows((prev) =>
      prev.map((r) => (r.product.id === productId ? { ...r, fact } : r))
    );
    if (inventoryLiveEnabled && String(inventoryLiveSessionId || '').trim()) {
      const sid = String(inventoryLiveSessionId || '').trim();
      const pid = Number(productId);
      if (inventorySetFactDebounceRef.current[pid]) {
        clearTimeout(inventorySetFactDebounceRef.current[pid]);
      }
      inventorySetFactDebounceRef.current[pid] = setTimeout(() => {
        delete inventorySetFactDebounceRef.current[pid];
        inventorySessionsApi
          .setSessionFact(sid, { productId: pid, fact })
          .then(applyInventoryLiveStateToRows)
          .catch(() => {});
      }, 400);
    }
  };

  const removeInventoryNewRow = (productId) => {
    if (inventoryLiveEnabled && String(inventoryLiveSessionId || '').trim()) {
      const sid = String(inventoryLiveSessionId || '').trim();
      inventorySessionsApi
        .removeSessionItem(sid, { productId: Number(productId) })
        .then(applyInventoryLiveStateToRows)
        .catch(() => {});
      return;
    }
    setInventoryNewRows((prev) => prev.filter((r) => r.product.id !== productId));
  };

  const resetInventoryNewForm = () => {
    leaveInventoryLiveSession();
    setInventoryNewSession(false);
    setInventoryNewRows([]);
    setInventorySessionWarehouseId('');
    setInventoryEditingSessionId(null);
    setInventoryZeroUnlisted(true);
    setInventoryCategoryIds([]);
    setInventoryRemoveMode(false);
    setInventoryWillZeroRows([]);
    setLookupError(null);
    setInventoryLiveDraft(readInventoryLiveDraft());
  };

  const enableInventoryLiveSession = useCallback(async () => {
    if (!inventorySessionWarehouseId) {
      setLookupError('Сначала выберите склад инвентаризации');
      return false;
    }
    setLookupError(null);
    setOpMessage(null);
    setInventoryLiveEnabled(true);
    const ok = await startInventoryLiveSession();
    if (!ok) {
      setInventoryLiveEnabled(false);
      setInventoryLiveSessionId('');
    }
    return ok;
  }, [inventorySessionWarehouseId, startInventoryLiveSession]);

  const handleCloseInventoryWorkspace = useCallback(() => {
    if (inventoryNewRows.length > 0) {
      void appConfirm(
        'Закрыть пересчёт? Несохранённые изменения в списке будут потеряны (кроме общей сессии, если она включена).'
      ).then((ok) => {
        if (ok) resetInventoryNewForm();
      });
      return;
    }
    resetInventoryNewForm();
  }, [inventoryNewRows.length]);

  const beginInventoryEditFromData = useCallback(
    async (detail) => {
      const session = detail?.session ?? detail;
      const lines = detail?.lines ?? [];
    if (!session?.id || !session?.warehouse_id) {
      setOpMessage('Не удалось открыть редактирование: у документа не указан склад');
        return false;
    }
    const whId = String(session.warehouse_id);
      leaveInventoryLiveSession();
      const rowTasks = (lines || []).map(async (line) => {
        const product = {
          id: line.product_id,
          sku: line.product_sku,
          name: line.product_name,
          cost: line.product_cost ?? line.productCost,
        };
        if (!product.id) return null;
        let current = await warehouseQtyForProduct(product, whId);
        if (!current && line.quantity_before != null) {
          current = Math.max(0, Number(line.quantity_before) || 0);
        }
        return {
          product,
          current,
          fact: Math.max(0, Number(line.quantity_after ?? 0)),
        };
        });
      const rows = (await Promise.all(rowTasks)).filter(Boolean);
      setInventoryEditingSessionId(session.id);
      setInventorySessionWarehouseId(whId);
      setInventoryZeroUnlisted(true);
      setInventoryCategoryIds(normalizeInventoryCategoryIds(session.category_ids ?? session.categoryIds));
      setInventoryNewRows(rows);
      setInventoryNewSession(true);
      setInventoryDetailView(null);
      setLookupError(null);
      setOpMessage(
        `Редактирование инвентаризации №${session.id}. Можно включить общую сессию и пригласить участников.`
      );
      if (typeof reloadProductsWithWarehouse === 'function') {
        await reloadProductsWithWarehouse(whId);
      }
      return true;
    },
    [leaveInventoryLiveSession, warehouseQtyForProduct, reloadProductsWithWarehouse]
  );

  const resumeInventoryLiveDraft = async () => {
    const draft = inventoryLiveDraft || readInventoryLiveDraft();
    const sid = String(draft?.liveSessionId || '').trim();
    if (!sid) return;
    setOpLoading(true);
    try {
      if (draft?.editingSessionId != null && Number.isFinite(Number(draft.editingSessionId))) {
        setInventoryEditingSessionId(Number(draft.editingSessionId));
      }
      await joinInventoryLiveSessionFromUrl(sid);
    } catch (e) {
      setLookupError(e?.response?.data?.message || e?.message || 'Сессия не найдена');
      clearInventoryLiveDraft();
      setInventoryLiveDraft(null);
    } finally {
      setOpLoading(false);
    }
  };

  const startInventoryEdit = async () => {
    setOpLoading(true);
    try {
      await beginInventoryEditFromData(inventoryDetailView);
    } catch (e) {
      setOpMessage('Ошибка: ' + (e.response?.data?.message || e.message || 'не удалось открыть'));
    } finally {
      setOpLoading(false);
    }
  };

  const applyInventoryNew = async () => {
    if (!inventorySessionWarehouseId) {
      setOpMessage('Выберите склад инвентаризации');
      return;
    }
    if (inventoryNewRows.length === 0) {
      setOpMessage('Список пересчёта пуст');
      return;
    }
    setOpLoading(true);
    setOpMessage(null);
    const lines = [];
    for (const row of inventoryNewRows) {
      const productId = Number(row?.product?.id ?? row?.product?.productId);
      if (!productId || Number.isNaN(productId)) {
        setOpMessage('Ошибка: в списке есть строка без ID товара — удалите её и добавьте заново');
        setOpLoading(false);
        return;
      }
      lines.push({
        productId,
        quantityAfter: Math.max(0, Number(row.fact) || 0),
      });
    }
    const payload = {
      lines,
      zeroUnlisted: inventoryZeroUnlisted,
      categoryIds: inventoryCategoryIds.length ? inventoryCategoryIds : [],
    };
    try {
      if (inventoryLiveEnabled && String(inventoryLiveSessionId || '').trim()) {
        if (isInventoryLiveGuest) {
          setOpMessage('Применить инвентаризацию может только создатель общей сессии');
          setOpLoading(false);
          return;
        }
        const r = await inventorySessionsApi.completeSession(String(inventoryLiveSessionId || '').trim(), {
          zeroUnlisted: inventoryZeroUnlisted,
          updateSessionId: inventoryEditingSessionId || undefined,
          categoryIds: inventoryCategoryIds.length ? inventoryCategoryIds : [],
        });
        const res = r?.data ?? r;
        const sid = res?.sessionId ?? inventoryEditingSessionId;
        setOpMessage(
          sid
            ? inventoryEditingSessionId
              ? `Инвентаризация №${sid} обновлена. Позиций: ${res.linesApplied ?? 0}`
              : `Инвентаризация №${sid} сохранена. Обновлено позиций: ${res.linesApplied ?? 0}`
            : res?.message || 'Изменений не зафиксировано'
        );
        clearInventoryLiveDraft();
        onRefresh?.();
        loadInventorySessions();
        resetInventoryNewForm();
        setOpLoading(false);
        return;
      }
      const res = inventoryEditingSessionId
        ? await inventorySessionsApi.update(inventoryEditingSessionId, payload)
        : await inventorySessionsApi.apply({
            ...payload,
            warehouseId: Number(inventorySessionWarehouseId),
          });
      if (!inventoryEditingSessionId && res?.sessionId == null) {
        setOpMessage(res?.message || 'Изменений не зафиксировано');
      } else if (res?.linesApplied === 0 && res?.message) {
        setOpMessage(res.message);
        onRefresh?.();
        loadInventorySessions();
        resetInventoryNewForm();
      } else {
        const sid = res?.sessionId ?? inventoryEditingSessionId;
        setOpMessage(
          inventoryEditingSessionId
            ? `Инвентаризация №${sid} обновлена. Позиций в документе: ${res.linesApplied ?? 0}`
            : `Инвентаризация №${sid} сохранена. Обновлено позиций: ${res.linesApplied ?? 0}`
        );
        onRefresh?.();
        loadInventorySessions();
        resetInventoryNewForm();
      }
    } catch (e) {
      setOpMessage('Ошибка: ' + (e.response?.data?.message || e.message || 'не удалось сохранить'));
    } finally {
      setOpLoading(false);
    }
  };

  const clearInventoryNewRows = () => {
    if (inventoryLiveEnabled && String(inventoryLiveSessionId || '').trim()) {
      setOpMessage('В общей инвентаризации удаляйте строки по одной — общий список на сервере.');
      return;
    }
    setInventoryNewRows([]);
    setOpMessage('Список пересчёта очищен');
  };

  return (
    <div className={`warehouse-operations${hideTabs ? ' warehouse-operations--embedded' : ''}`}>
      {!hideTabs ? (
        <div className="warehouse-ops-tabs">
          <button
            type="button"
            className={`warehouse-ops-tab ${mode === MODE_TABLE ? 'active' : ''}`}
            onClick={() => setMode(MODE_TABLE)}
          >
            Таблица остатков
          </button>
          <button
            type="button"
            className={`warehouse-ops-tab ${mode === MODE_RECEIPTS_LIST ? 'active' : ''}`}
            onClick={() => setMode(MODE_RECEIPTS_LIST)}
          >
            📑 Приёмки
          </button>
          <button
            type="button"
            className={`warehouse-ops-tab ${mode === MODE_TRANSFER ? 'active' : ''}`}
            onClick={() => setMode(MODE_TRANSFER)}
          >
            ↔️ Перемещение
          </button>
          <button
            type="button"
            className={`warehouse-ops-tab ${mode === MODE_WRITEOFF ? 'active' : ''}`}
            onClick={() => setMode(MODE_WRITEOFF)}
          >
            📤 Списание
          </button>
          <button
            type="button"
            className={`warehouse-ops-tab ${mode === MODE_RETURN_SUPPLIER ? 'active' : ''}`}
            onClick={() => setMode(MODE_RETURN_SUPPLIER)}
          >
            ↩️ Возврат поставщику
          </button>
          <button
            type="button"
            className={`warehouse-ops-tab ${mode === MODE_RETURN_CUSTOMER ? 'active' : ''}`}
            onClick={() => setMode(MODE_RETURN_CUSTOMER)}
          >
            📥 Возвраты от клиентов
          </button>
          <button
            type="button"
            className={`warehouse-ops-tab ${mode === MODE_INVENTORY ? 'active' : ''}`}
            onClick={() => setMode(MODE_INVENTORY)}
          >
            📋 Инвентаризация
          </button>
        </div>
      ) : null}

      {mode === MODE_WRITEOFF && !receiptDetail && (
        <div className="warehouse-ops-panel writeoff-panel">
          <p className="warehouse-ops-hint">
            Укажите организацию, склад и причину списания; добавьте товары сканером или поиском в одной строке.
            Остаток проверяется по выбранному складу. Документ оформляется одной операцией по всем позициям.
          </p>
          <div className="warehouse-ops-return-org-supplier">
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Организация <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                value={writeoffOrganizationId}
                onChange={(e) => {
                  setWriteoffOrganizationId(e.target.value);
                  setWriteoffWarehouseId('');
                  setWriteoffList([]);
                  setOpMessage(null);
                }}
                className="warehouse-ops-select"
              >
                <option value="">— Выберите организацию —</option>
                {(organizationOptions || []).map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
            Склад списания <span className="warehouse-ops-required-star">*</span>
              </label>
            <select
              className="warehouse-ops-select"
              value={writeoffWarehouseId}
              onChange={(e) => {
                setWriteoffWarehouseId(e.target.value);
                  setWriteoffList([]);
                setOpMessage(null);
              }}
                disabled={!writeoffOrganizationId}
              >
                <option value="">
                  {writeoffOrganizationId ? '— Выберите склад —' : '— Сначала выберите организацию —'}
                </option>
                {writeoffWarehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {warehouseDisplayLabel(w)}
                </option>
              ))}
            </select>
            </div>
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Причина списания <span className="warehouse-ops-required-star">*</span>
          </label>
              <select
                className="warehouse-ops-select"
                value={writeoffReason}
                onChange={(e) => setWriteoffReason(e.target.value)}
              >
                <option value="Брак">Брак</option>
                <option value="Утеря">Утеря</option>
              </select>
            </div>
          </div>

          <p className="warehouse-ops-hint">
            {chestnyZnakEnabled
              ? 'Сканируйте штрихкод или код маркировки (1 скан = 1 шт) или введите артикул / название для выбора из списка. Количество укажите в таблице ниже.'
              : 'Сканируйте штрихкод (1 скан = 1 шт) или введите артикул / название для выбора из списка. Количество укажите в таблице ниже.'}
          </p>
          <form onSubmit={(e) => e.preventDefault()} className="warehouse-ops-scan-form warehouse-ops-scan-form--no-btn">
            <div className="warehouse-ops-scan-form-input-wrap">
              <FastScanInput
                inputRef={writeoffScanInputRef}
                onScan={handleWriteoffScan}
                onManualQuery={handleWriteoffManualQuery}
                debounceMs={200}
                manualDebounceMs={400}
                placeholder={
                  chestnyZnakEnabled
                    ? 'Штрихкод, КИ, артикул или название'
                    : 'Штрихкод, артикул или название'
                }
                disabled={!writeoffWarehouseId}
                onBlur={() => {
                  setTimeout(() => {
                    if (suggestContext === 'writeoff_scan') closeSuggest();
                  }, 150);
                }}
              />
              {suggestOpen && suggestContext === 'writeoff_scan' && (
                <div className="warehouse-ops-suggest warehouse-ops-suggest--anchored">
                  <div className="warehouse-ops-suggest-title">{suggestTitle || 'Выберите товар'}</div>
                  <div className="warehouse-ops-suggest-list">
                  {(suggestList || []).map((p) => (
                    <button
                      key={p.id ?? `${p.sku || ''}-${p.name || ''}`}
                      type="button"
                        className="warehouse-ops-suggest-item"
                        onMouseDown={(ev) => {
                          ev.preventDefault();
                          writeoffSuppressScanRef.current = true;
                          clearScanField(writeoffScanInputRef.current);
                          window.setTimeout(() => {
                            writeoffSuppressScanRef.current = false;
                          }, 500);
                        const fn = suggestOnPickRef.current;
                        closeSuggest();
                        if (typeof fn === 'function') fn(p);
                      }}
                      >
                        <div className="warehouse-ops-suggest-sku">{p.sku || '—'}</div>
                        <div className="warehouse-ops-suggest-name">{p.name || '—'}</div>
                    </button>
                  ))}
              </div>
            </div>
          )}
        </div>
            <div className="warehouse-ops-scan-form-notice" aria-live="polite">
              {lookupError ? (
                <div className="warehouse-ops-scan-form-notice-text warehouse-ops-scan-form-notice-text--error">
                  {lookupError}
            </div>
              ) : opMessage ? (
                <div className="warehouse-ops-scan-form-notice-text warehouse-ops-scan-form-notice-text--success">
                  {opMessage}
            </div>
              ) : null}
            </div>
              </form>

          <div className="warehouse-ops-receipt-list-section">
            <h4 className="warehouse-ops-receipt-list-title">Список товаров для списания</h4>
            {writeoffList.length === 0 ? (
              <p className="warehouse-ops-receipt-list-empty">Список пуст. Сканируйте товары или найдите по артикулу / названию.</p>
            ) : (
              <>
                <div className="warehouse-ops-receipt-list-wrap">
                  <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table">
                    <thead>
                      <tr>
                        <th>Артикул</th>
                        <th>Товар</th>
                        <th>Кол-во</th>
                        <th>Сумма, ₽</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {writeoffList.map((item, index) => {
                        const maxQty = Math.max(1, Number(item.warehouseMaxQty) || 1);
                        const unitCost =
                          item.cost != null && item.cost !== '' ? Number(item.cost) : null;
                        const lineSum =
                          unitCost != null && Number.isFinite(unitCost)
                            ? unitCost * (Number(item.quantity) || 0)
                            : null;
                        return (
                          <tr key={`${item.productId}-${index}`}>
                            <td className="sku-cell">{item.sku}</td>
                            <td className="name-cell">{item.name}</td>
                            <td>
                              <input
                                type="number"
                                min={1}
                                max={maxQty}
                                value={item.quantity}
                                onChange={(e) => updateWriteoffQuantity(index, e.target.value)}
                                className="warehouse-ops-qty-input small"
                              />
                              <div className="muted-hint">на складе {maxQty} шт</div>
                            </td>
                            <td className="num-cell">
                              {lineSum != null ? formatRub(lineSum) : '—'}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="warehouse-ops-remove-btn"
                                onClick={() => removeFromWriteoffList(index)}
                                title="Удалить из списка"
                              >
                                ✕
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="warehouse-ops-hint" style={{ marginTop: 8 }}>
                  Итого: {writeoffListTotals.units} шт
                  {writeoffListTotals.sumRub > 0 ? ` · ${formatRub(writeoffListTotals.sumRub)}` : ''}
                </p>
                <div className="warehouse-ops-receipt-list-actions">
                  <Button
                    onClick={applyWriteoffDocument}
                    disabled={
                      opLoading ||
                      !writeoffOrganizationId ||
                      !writeoffWarehouseId ||
                      !writeoffReason
                    }
                  >
                    {opLoading ? 'Оформление…' : 'Оформить списание'}
                  </Button>
                  <Button variant="secondary" onClick={clearWriteoffList} disabled={opLoading}>
                    Очистить список
                  </Button>
                </div>
              </>
            )}
          </div>

          {renderWarehouseDocumentsList({
            title: 'Оформленные списания',
            emptyText: 'Списаний пока нет',
            showSupplier: false,
            showReasonColumn: true,
            filterControls: (
              <div className="warehouse-ops-return-org-supplier" style={{ marginBottom: 12 }}>
            <div className="warehouse-ops-receipt-supplier-row">
                  <label>Фильтр: организация</label>
              <select
                    value={writeoffFilterOrgId}
                    onChange={(e) => {
                      setWriteoffFilterOrgId(e.target.value);
                      setWriteoffFilterWhId('');
                    }}
                className="warehouse-ops-select"
              >
                    <option value="">— Все организации —</option>
                    {(organizationOptions || []).map((org) => (
                      <option key={org.id} value={org.id}>
                        {org.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="warehouse-ops-receipt-supplier-row">
                  <label>Фильтр: склад</label>
                  <select
                    value={writeoffFilterWhId}
                    onChange={(e) => setWriteoffFilterWhId(e.target.value)}
                    className="warehouse-ops-select"
                  >
                    <option value="">— Все склады —</option>
                    {writeoffFilterWarehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {warehouseDisplayLabel(w)}
                  </option>
                ))}
              </select>
            </div>
              </div>
            ),
          })}
        </div>
      )}

      {mode === MODE_RETURN_SUPPLIER && !receiptDetail && (
        <div className="warehouse-ops-panel return-supplier-panel">
          <div className="warehouse-ops-receipts-list-header" style={{ justifyContent: 'flex-end' }}>
            <Button onClick={openAddReturnModal}>Оформить возврат</Button>
          </div>
          {opMessage && !addReturnModalOpen ? (
            <div className="warehouse-ops-msg success" style={{ marginBottom: 12 }}>
              {opMessage}
            </div>
          ) : null}
          {renderWarehouseDocumentsList({
            title: '',
            emptyText: 'Нет возвратных накладных.',
            showSupplier: true
          })}
        </div>
      )}

      {mode === MODE_RETURN_CUSTOMER && !receiptDetail && (
        <>
          <div className="mp-returns-inner-tabs" role="tablist" aria-label="Разделы возвратов от клиентов">
            <button
              type="button"
              role="tab"
              aria-selected={customerReturnsInnerTab === 'claims'}
              className={`mp-returns-inner-tab${customerReturnsInnerTab === 'claims' ? ' is-active' : ''}`}
              onClick={() => setCustomerReturnsInnerTab('claims')}
            >
              Заявки
              {claimsPendingCount > 0 ? (
                <span className="mp-returns-inner-tab__count">
                  {claimsPendingCount > 99 ? '99+' : claimsPendingCount}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={customerReturnsInnerTab === 'pickup'}
              className={`mp-returns-inner-tab${customerReturnsInnerTab === 'pickup' ? ' is-active' : ''}`}
              onClick={() => setCustomerReturnsInnerTab('pickup')}
            >
              Ждут забора
            </button>
          </div>

          {customerReturnsInnerTab === 'claims' ? (
            <MarketplaceReturnClaimsPanel embedded />
          ) : (
            <>
              <div className="warehouse-ops-receipts-list-header" style={{ justifyContent: 'flex-end' }}>
                <Button onClick={openCustomerReturnModal}>Принять возврат на склад</Button>
              </div>
              {opMessage && !customerReturnModalOpen ? (
                <div className="warehouse-ops-msg success" style={{ marginBottom: 12 }}>
                  {opMessage}
                </div>
              ) : null}
              <MarketplaceReturnsPanel embedded onAcceptReturn={handleAcceptMarketplaceReturn} />
              {renderWarehouseDocumentsList({
                title: 'Оформленные возвраты от клиентов',
                emptyText: 'Нет документов возврата от клиентов.',
                showSupplier: false
              })}
            </>
          )}
        </>
      )}

      {mode === MODE_INVENTORY && !receiptDetail && !inventoryNewSession && !inventoryDetailView?.session && (
        <div className="warehouse-ops-panel inventory-panel">
          <>
              {inventoryLiveDraft?.liveSessionId && (
                <div className="warehouse-ops-msg" style={{ marginBottom: 12 }}>
                  <strong>Незавершённая общая инвентаризация</strong>
                  {inventoryLiveDraft.editingSessionId
                    ? ` (редактирование документа №${inventoryLiveDraft.editingSessionId})`
                    : ''}
                  {' — '}
                  код <code>{inventoryLiveDraft.liveSessionId}</code>
                  <div style={{ marginTop: 10, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <Button
                      type="button"
                      onClick={resumeInventoryLiveDraft}
                      disabled={opLoading || profile?.allow_manual_warehouse_stock_edit !== true}
                    >
                      Продолжить пересчёт
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() => {
                        clearInventoryLiveDraft();
                        setInventoryLiveDraft(null);
                      }}
                    >
                      Забыть черновик
                    </Button>
                  </div>
                </div>
              )}
              {inventorySessionsLoading ? (
                <div className="loading">Загрузка списка…</div>
              ) : inventorySessionsList.length === 0 ? (
                <p className="warehouse-ops-receipt-list-empty">Пока нет сохранённых инвентаризаций.</p>
              ) : (
                <div className="warehouse-ops-receipts-list-wrap">
                  <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--documents table">
                    <thead>
                      <tr>
                        <th>Дата</th>
                        <th>Номер</th>
                        <th>Склад</th>
                        <th>Позиций</th>
                        <th>Итог, ₽</th>
                        <th>Кем создано</th>
                      </tr>
                    </thead>
                    <tbody>
                      {inventorySessionsList.map((s) => {
                        const who =
                          shortUserName({
                            last_name: s.created_by_last_name,
                            first_name: s.created_by_first_name,
                            middle_name: s.created_by_middle_name,
                            full_name: s.created_by_full_name,
                          }) || '—';
                        const wh =
                          s.warehouse_label ||
                          (s.warehouse_id != null ? `Склад №${s.warehouse_id}` : '—');
                        return (
                          <tr
                            key={s.id}
                            className="stock-levels-row-clickable"
                            onClick={onNavigationClick(() => {
                              inventorySessionsApi
                                .getById(s.id)
                                .then((data) => {
                                  setInventoryDetailView(data);
                                  setOpMessage(null);
                                })
                                .catch((e) =>
                                  setOpMessage(
                                    'Не удалось загрузить документ: ' +
                                      (e.response?.data?.message || e.message || 'ошибка')
                                  )
                                );
                            })}
                          >
                            <td>
                              {s.created_at
                                ? new Date(s.created_at).toLocaleString('ru-RU', {
                                    day: '2-digit',
                                    month: '2-digit',
                                    year: 'numeric',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })
                                : '—'}
                            </td>
                            <td>№{s.id}</td>
                            <td className="name-cell">{wh}</td>
                            <td>{s.lines_count ?? '—'}</td>
                            <td>{formatInventorySessionNetRubList(s.net_amount_rub)}</td>
                            <td>{who}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {opMessage && mode === MODE_INVENTORY && !inventoryNewSession && (
                <div className="warehouse-ops-msg success" style={{ marginTop: 12 }}>
                  {opMessage}
                </div>
              )}
          </>
        </div>
      )}

      {mode === MODE_INVENTORY && !receiptDetail && inventoryNewSession && (
        <div className="warehouse-ops-panel inventory-panel">
        <div className="warehouse-ops-inventory-workspace">
          <div className="warehouse-ops-document-page-head">
            <Button type="button" variant="secondary" size="small" onClick={handleCloseInventoryWorkspace}>
              ← К списку
            </Button>
            <PageHeading as="h2" className="warehouse-ops-document-page-title" iconClass="pe-7s-check">
              {inventoryEditingSessionId
                ? `Редактирование инвентаризации №${inventoryEditingSessionId}`
                : 'Новая инвентаризация'}
            </PageHeading>
          </div>

              <div className="warehouse-ops-receipt-supplier-row warehouse-ops-inventory-warehouse-row" style={{ marginTop: 12 }}>
                <label>
                  Склад инвентаризации <span className="warehouse-ops-required-star">*</span>
                </label>
                {inventoryLiveEnabled && inventoryLiveSessionId ? (
                  <div className="warehouse-ops-select" style={{ padding: '8px 0', fontSize: 14 }}>
                    {inventorySessionWarehouseId
                      ? warehouseDisplayLabel(
                          ownWarehouses.find((w) => String(w.id) === String(inventorySessionWarehouseId)),
                          inventorySessionWarehouseId
                        )
                      : 'Загрузка…'}
                    {isInventoryLiveGuest ? (
                      <span className="muted" style={{ display: 'block', fontSize: 12, marginTop: 4 }}>
                        Склад задан создателем общей инвентаризации
                      </span>
                    ) : null}
                  </div>
                ) : (
                <select
                  value={inventorySessionWarehouseId}
                  onChange={handleInventorySessionWarehouseChange}
                  className="warehouse-ops-select"
                  disabled={!!inventoryEditingSessionId}
                >
                  <option value="">— Выберите склад —</option>
                  {ownWarehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {warehouseDisplayLabel(w)}
                    </option>
                  ))}
                </select>
                )}
                {!isInventoryLiveGuest ? (
                  <div className="warehouse-ops-document-page-actions">
                    {!inventoryLiveEnabled || !inventoryLiveSessionId ? (
                      <Button
                        type="button"
                        onClick={enableInventoryLiveSession}
                        disabled={
                          !inventorySessionWarehouseId ||
                          opLoading ||
                          profile?.allow_manual_warehouse_stock_edit !== true
                        }
                      >
                        Включить совместный пересчёт
                      </Button>
                    ) : (
                      <>
                        <InviteUserButton
                          users={inviteUsers}
                          busy={inviteBusy}
                          excludeUserId={user?.id ?? user?.userId}
                          onInvite={async (uid) => {
                            const sid = String(inventoryLiveSessionId || '').trim();
                            if (!sid || inviteBusy) return;
                            try {
                              setInviteBusy(true);
                              await inventorySessionsApi.inviteToSession(sid, { userId: uid });
                              setOpMessage('Приглашение отправлено в уведомления.');
                            } catch (ex) {
                              setLookupError(
                                ex.response?.data?.message || ex.message || 'Не удалось отправить приглашение'
                              );
                            } finally {
                              setInviteBusy(false);
                            }
                          }}
                        />
                        <Button
                          type="button"
                          variant="secondary"
                          onClick={() => {
                            leaveInventoryLiveSession(true);
                            if (!inventoryEditingSessionId) {
                              setInventoryNewRows([]);
                            }
                          }}
                        >
                          Выйти из совместного пересчёта
                        </Button>
                      </>
                    )}
                  </div>
                ) : null}
              </div>

              <div className="warehouse-ops-inventory-categories-block">
                <div className="warehouse-ops-inventory-categories-head">
                  <label>Категории</label>
                  <span className="warehouse-ops-inventory-categories-meta">
                    {inventoryCategoryIds.length
                      ? `Выбрано: ${inventoryCategoryIds.length}`
                      : 'Весь склад'}
                  </span>
                  {(inventoryCategories || []).length > 0 && !isInventoryLiveGuest ? (
                    <span className="warehouse-ops-inventory-categories-actions">
                      <button
                        type="button"
                        className="warehouse-ops-link-btn"
                        onClick={() =>
                          setInventoryCategoryIds(
                            (inventoryCategories || [])
                              .map((c) => Number(c.id))
                              .filter((n) => Number.isFinite(n) && n > 0)
                          )
                        }
                      >
                        Выбрать все
                      </button>
                      <button
                        type="button"
                        className="warehouse-ops-link-btn"
                        onClick={() => setInventoryCategoryIds([])}
                        disabled={inventoryCategoryIds.length === 0}
                      >
                        Снять все
                      </button>
                    </span>
                  ) : null}
                </div>
                {(inventoryCategories || []).length > 8 ? (
                  <input
                    type="search"
                    className="warehouse-ops-inventory-category-search"
                    placeholder="Найти категорию"
                    value={inventoryCategoryQuery}
                    onChange={(e) => setInventoryCategoryQuery(e.target.value)}
                    disabled={isInventoryLiveGuest}
                  />
                ) : null}
                <div className="warehouse-ops-inventory-categories" role="group" aria-label="Категории инвентаризации">
                  {(inventoryCategories || []).length === 0 ? (
                    <span className="muted" style={{ fontSize: 13 }}>
                      Нет категорий
                    </span>
                  ) : (
                    (() => {
                      const q = inventoryCategoryQuery.trim().toLowerCase();
                      const visible = (inventoryCategories || []).filter((cat) => {
                        if (!q) return true;
                        return String(cat.name || '').toLowerCase().includes(q);
                      });
                      if (!visible.length) {
                        return (
                          <span className="muted" style={{ fontSize: 13 }}>
                            Ничего не найдено
                          </span>
                        );
                      }
                      return visible.map((cat) => {
                        const id = Number(cat.id);
                        const checked = inventoryCategoryIds.some((x) => Number(x) === id);
                        const locked = isInventoryLiveGuest;
                        const parentRaw = cat.parent_id ?? cat.parentId;
                        const isChild =
                          parentRaw != null && parentRaw !== '' && Number.isFinite(Number(parentRaw));
                        return (
                          <label
                            key={cat.id}
                            className={`warehouse-ops-inventory-category${isChild ? ' is-child' : ''}${
                              checked ? ' is-checked' : ''
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={locked}
                              onChange={() => toggleInventoryCategoryId(id)}
                            />
                            <span>{cat.name || `Категория #${cat.id}`}</span>
                          </label>
                        );
                      });
                    })()
                  )}
                </div>
                {inventoryCategoryIds.length > 0 ? (
                  <div className="warehouse-ops-inventory-category-chips">
                    {inventoryCategoryIds.map((cid) => {
                      const cat = (inventoryCategories || []).find((c) => Number(c.id) === Number(cid));
                      return (
                        <button
                          key={cid}
                          type="button"
                          className="warehouse-ops-inventory-category-chip"
                          disabled={isInventoryLiveGuest}
                          onClick={() => toggleInventoryCategoryId(cid)}
                          title="Снять категорию"
                        >
                          {cat?.name || `#${cid}`}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="warehouse-ops-inventory-categories-note">
                    Ничего не отмечено — пересчёт по всему складу.
                  </p>
                )}
              </div>

              {isInventoryLiveGuest && (
                <p className="warehouse-ops-hint" style={{ marginTop: 8 }}>
                  Вы приглашены в общую инвентаризацию: сканируйте товары — они попадут в общий список пересчёта.
                  Применить документ может только создатель.
                </p>
              )}

              <label className="warehouse-ops-checkbox-row" style={{ marginTop: 12, display: 'flex', gap: 8, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={inventoryZeroUnlisted}
                  onChange={(e) => setInventoryZeroUnlisted(e.target.checked)}
                  disabled={isInventoryLiveGuest}
                />
                <span>
                  {inventoryCategoryIds.length
                    ? 'Обнулить остаток по товарам выбранных категорий, не попавшим в список пересчёта (остальные на складе не трогать)'
                    : 'Обнулить остаток по товарам на складе, не попавшим в список пересчёта (списание непересчитанных)'}
                </span>
              </label>
              <form onSubmit={(e) => e.preventDefault()} className="warehouse-ops-scan-form warehouse-ops-scan-form--no-btn">
                <div className="warehouse-ops-scan-form-input-wrap warehouse-ops-inventory-scan-row">
                  <div className="warehouse-ops-inventory-scan-field">
                    <FastScanInput
                      inputRef={inventoryNewScanInputRef}
                      onScan={handleInventoryScan}
                      onManualQuery={handleInventoryManualQuery}
                      debounceMs={160}
                      manualDebounceMs={400}
                      placeholder={
                        inventoryRemoveMode
                          ? 'Сканируйте товар для удаления (−1)'
                          : 'Штрихкод, артикул или название'
                      }
                      disabled={!inventorySessionWarehouseId}
                      onBlur={() => {
                        setTimeout(() => {
                          if (suggestContext === 'inventory_scan') closeSuggest();
                        }, 150);
                      }}
                    />
                  {suggestOpen && suggestContext === 'inventory_scan' && (
                    <div className="warehouse-ops-suggest warehouse-ops-suggest--anchored">
                      <div className="warehouse-ops-suggest-title">{suggestTitle || 'Выберите товар'}</div>
                      <div className="warehouse-ops-suggest-list">
                        {(suggestList || []).map((p) => (
                          <button
                            key={p.id ?? `${p.sku || ''}-${p.name || ''}`}
                            type="button"
                            className="warehouse-ops-suggest-item"
                            onMouseDown={(ev) => {
                              ev.preventDefault();
                              inventorySuppressScanRef.current = true;
                              clearScanField(inventoryNewScanInputRef.current);
                              window.setTimeout(() => {
                                inventorySuppressScanRef.current = false;
                              }, 500);
                              const fn = suggestOnPickRef.current;
                              closeSuggest();
                              if (typeof fn === 'function') fn(p);
                            }}
                          >
                            <div className="warehouse-ops-suggest-sku">{p.sku || '—'}</div>
                            <div className="warehouse-ops-suggest-name">{p.name || '—'}</div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  </div>
                  {isReceiptScannerMode ? (
                    <Button
                      type="button"
                      variant={inventoryRemoveMode ? 'primary' : 'secondary'}
                      disabled={!inventorySessionWarehouseId}
                      onClick={() => {
                        setInventoryRemoveMode((v) => !v);
                        focusInventoryScanInput(50);
                      }}
                    >
                      {inventoryRemoveMode ? 'Отмена удаления' : 'Удалить товар'}
                    </Button>
                  ) : null}
                  <h4 className="warehouse-ops-receipt-list-title warehouse-ops-inventory-scan-title">
                    Список пересчёта
                    {inventoryWillZeroCount > 0
                      ? ` · будет обнулено: ${inventoryWillZeroCount}`
                      : ''}
                  </h4>
                </div>
              </form>
              {!inventorySessionWarehouseId ? (
                <p className="warehouse-ops-hint" style={{ color: 'var(--danger, #ef4444)', marginTop: 8 }}>
                  Выберите склад выше — без склада сканирование недоступно.
                </p>
              ) : null}
              {lookupError ? (
                <div className="warehouse-ops-error" role="alert" style={{ marginTop: 10 }}>
                  {lookupError}
                </div>
              ) : null}
              {opMessage ? <div className="warehouse-ops-msg success" style={{ marginTop: 8 }}>{opMessage}</div> : null}

              {inventoryNewRowsSorted.length === 0 ? (
                <p className="warehouse-ops-receipt-list-empty">Пока нет позиций. Сканируйте или выберите из подсказок поиска.</p>
              ) : (
                <>
                  <div className="warehouse-ops-receipt-list-wrap">
                    <table className="warehouse-ops-receipt-list-table table warehouse-ops-inventory-table">
                      <thead>
                        <tr>
                          <th>Артикул</th>
                          <th>Товар</th>
                          {inventoryAddresses.enabled ? <th>Ячейка</th> : null}
                          <th>В системе</th>
                          <th>Факт</th>
                          <th className="num-cell">Себестоимость</th>
                          <th className="num-cell">Излишек</th>
                          <th className="num-cell">Недостача</th>
                          {!isReceiptScannerMode ? <th /> : null}
                        </tr>
                      </thead>
                      <tbody>
                        {inventoryNewRowsSorted.map((row) => {
                          const unit = getInventoryUnitCostRub(row.product);
                          const delta = (row.fact ?? 0) - (row.current ?? 0);
                          let plusRub = null;
                          let minusRub = null;
                          if (unit != null) {
                            if (delta > 0) plusRub = delta * unit;
                            if (delta < 0) minusRub = -delta * unit;
                          }
                          const cellCode = inventoryAddresses.enabled
                            ? inventoryAssignedCode(row.product.id)
                            : null;
                          const willZero = Boolean(row.willZero);
                          return (
                            <tr
                              key={willZero ? `zero-${row.product.id}` : row.product.id}
                              className={willZero ? 'warehouse-ops-inventory-row--will-zero' : undefined}
                            >
                              <td className="sku-cell">{row.product.sku || '—'}</td>
                              <td className="name-cell">
                                {row.product.name || '—'}
                                {willZero ? (
                                  <span className="warehouse-ops-inventory-will-zero-badge">
                                    будет обнулён
                                    {row.product.category_name
                                      ? ` · ${row.product.category_name}`
                                      : ''}
                                  </span>
                                ) : null}
                              </td>
                              {inventoryAddresses.enabled ? (
                                <td>
                                  <ReceiptAssignCell
                                    warehouseId={inventorySessionWarehouseId}
                                    productId={row.product.id}
                                    address={cellCode}
                                    onAssigned={inventoryAddresses.reload}
                                  />
                                </td>
                              ) : null}
                              <td>{row.current} шт</td>
                              <td>
                                {willZero || (isReceiptScannerMode && !inventoryManualQtyAllowed) ? (
                                  <>{row.fact} шт</>
                                ) : (
                                  <span className="warehouse-ops-inventory-qty">
                                    <input
                                      type="number"
                                      min={0}
                                      value={row.fact}
                                      onChange={(e) => setInventoryNewFact(row.product.id, e.target.value)}
                                      className="warehouse-ops-qty-input small"
                                    />
                                    <span>шт</span>
                                  </span>
                                )}
                              </td>
                              <td className="num-cell">{unit != null ? formatRub(unit) : '—'}</td>
                              <td className="num-cell warehouse-ops-inventory-plus">
                                {plusRub != null ? formatRub(plusRub) : '—'}
                              </td>
                              <td className="num-cell warehouse-ops-inventory-minus">
                                {minusRub != null ? formatRub(minusRub) : '—'}
                              </td>
                              {!isReceiptScannerMode ? (
                                <td>
                                  {willZero ? null : (
                                    <button
                                      type="button"
                                      className="warehouse-ops-remove-btn"
                                      onClick={() => removeInventoryNewRow(row.product.id)}
                                      title="Убрать из пересчёта"
                                    >
                                      ✕
                                    </button>
                                  )}
                                </td>
                              ) : null}
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr className="warehouse-ops-inventory-totals">
                          <td
                            colSpan={5 + (inventoryAddresses.enabled ? 1 : 0)}
                            className="warehouse-ops-inventory-totals-label"
                          >
                            Итого по пересчёту (только позиции с указанной себестоимостью):
                          </td>
                          <td className="num-cell warehouse-ops-inventory-plus">
                            {formatRub(inventoryNewMoneyTotals.plus)}
                          </td>
                          <td className="num-cell warehouse-ops-inventory-minus">
                            {formatRub(inventoryNewMoneyTotals.minus)}
                          </td>
                          {!isReceiptScannerMode ? <td /> : null}
                        </tr>
                        <tr className="warehouse-ops-inventory-totals warehouse-ops-inventory-totals-net">
                          <td
                            colSpan={5 + (inventoryAddresses.enabled ? 1 : 0)}
                            className="warehouse-ops-inventory-totals-label"
                          >
                            Чистая разница (излишек − недостача):
                          </td>
                          <td colSpan={2} className="num-cell warehouse-ops-inventory-net">
                            {formatRub(inventoryNewMoneyTotals.net)}
                          </td>
                          {!isReceiptScannerMode ? <td /> : null}
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                  <div className="warehouse-ops-receipt-list-actions">
                    <Button
                      onClick={applyInventoryNew}
                      disabled={
                        opLoading ||
                        isInventoryLiveGuest ||
                        profile?.allow_manual_warehouse_stock_edit !== true
                      }
                      title={
                        profile?.allow_manual_warehouse_stock_edit !== true
                          ? 'Включите «Ручное изменение наличия на складе» в настройках аккаунта'
                          : isInventoryLiveGuest
                            ? 'Применить может только создатель общей инвентаризации'
                            : undefined
                      }
                    >
                      {opLoading
                        ? 'Сохранение…'
                        : inventoryEditingSessionId
                          ? 'Сохранить изменения'
                          : 'Применить инвентаризацию'}
                    </Button>
                    <Button type="button" variant="secondary" onClick={clearInventoryNewRows} disabled={opLoading}>
                      Очистить список
                    </Button>
                  </div>
            </>
          )}
        </div>
        </div>
      )}

      {mode === MODE_TRANSFER && !receiptDetail && (
        <div className="warehouse-ops-panel transfer-panel">
          {opMessage && !addTransferModalOpen ? (
            <div
              className={`warehouse-ops-msg ${
                String(opMessage).startsWith('Ошибка') ? 'error' : 'success'
              }`}
              style={{ marginBottom: 12 }}
            >
              {opMessage}
            </div>
          ) : null}
          {renderWarehouseDocumentsList({
            title: 'Оформленные перемещения',
            emptyText: 'Перемещений пока нет',
            showSupplier: false,
            showTotals: false,
            filterControls: (
              <div className="warehouse-ops-return-org-supplier" style={{ marginBottom: 12 }}>
                <div className="warehouse-ops-receipt-supplier-row">
                  <label>Фильтр: организация</label>
                  <select
                    value={transferFilterOrgId}
                    onChange={(e) => {
                      setTransferFilterOrgId(e.target.value);
                      setTransferFilterWhId('');
                    }}
                    className="warehouse-ops-select"
                  >
                    <option value="">— Все организации —</option>
                    {(organizationOptions || []).map((org) => (
                      <option key={org.id} value={org.id}>
                        {org.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="warehouse-ops-receipt-supplier-row">
                  <label>Фильтр: склад-источник</label>
                  <select
                    value={transferFilterWhId}
                    onChange={(e) => setTransferFilterWhId(e.target.value)}
                    className="warehouse-ops-select"
                  >
                    <option value="">— Все склады —</option>
                    {transferFilterWarehouses.map((w) => (
                      <option key={w.id} value={w.id}>
                        {warehouseDisplayLabel(w)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ),
          })}
        </div>
      )}

      <Modal
        isOpen={addTransferModalOpen}
        onClose={closeAddTransferModal}
        title="Создать перемещение"
        size="xl"
        closeOnBackdropClick={false}
        closeOnEscape={!opLoading}
        headerExtra={(
          <Button
            onClick={submitTransfer}
            disabled={
              opLoading ||
              !transferOrganizationId ||
              !transferFromWarehouseId ||
              !transferToWarehouseId ||
              transferFromWarehouseId === transferToWarehouseId
            }
          >
            {opLoading ? 'Перемещение…' : 'Выполнить перемещение'}
          </Button>
        )}
      >
        <div
          className={`warehouse-ops-panel transfer-panel${
            suggestOpen && suggestContext === 'transfer_scan' ? ' transfer-panel--suggest' : ''
          }`}
          style={{ marginBottom: 0 }}
        >
          <div className="warehouse-ops-receipt-supplier-row transfer-route-fields">
            <div className="warehouse-ops-receipt-supplier-col transfer-route-fields-org">
              <label>
                Организация <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                className="form-select"
                value={transferOrganizationId}
                onChange={(e) => {
                  setTransferOrganizationId(e.target.value);
                  transferRouteLockRef.current = { from: '', to: '' };
                  setTransferFromWarehouseId('');
                  setTransferToWarehouseId('');
                  setTransferToLocationId(null);
                  setTransferToLocationCode('');
                  setTransferActiveCell(null);
                }}
              >
                <option value="">— выберите организацию —</option>
                {(organizationOptions || []).map((org) => (
                  <option key={org.id} value={String(org.id)}>
                    {org.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="warehouse-ops-receipt-supplier-col">
              <label>
                Со склада <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                className="form-select"
                value={transferFromWarehouseId}
                onChange={(e) => {
                  const v = e.target.value;
                  transferRouteLockRef.current = {
                    ...transferRouteLockRef.current,
                    from: v,
                  };
                  setTransferFromWarehouseId(v);
                  setTransferActiveCell(null);
                }}
                disabled={!transferOrganizationId}
              >
                <option value="">— выберите —</option>
                {transferWarehouses.map((w) => (
                  <option key={w.id} value={String(w.id)}>
                    {transferWarehouseLabel(w)}
                  </option>
                ))}
              </select>
            </div>
            <div className="warehouse-ops-receipt-supplier-col">
              <label>
                На склад <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                className="form-select"
                value={transferToWarehouseId}
                onChange={(e) => {
                  const v = e.target.value;
                  transferRouteLockRef.current = {
                    ...transferRouteLockRef.current,
                    to: v,
                  };
                  setTransferToWarehouseId(v);
                  setTransferToLocationId(null);
                  setTransferToLocationCode('');
                }}
                disabled={!transferOrganizationId}
              >
                <option value="">— выберите —</option>
                {transferWarehouses.map((w) => (
                  <option key={w.id} value={String(w.id)}>
                    {transferWarehouseLabel(w)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {transferOrganizationId && transferWarehouses.length < 2 && (
            <p className="warehouse-ops-hint" style={{ marginTop: 8 }}>
              Для перемещения нужны минимум два склада, привязанные к выбранной организации. Добавьте склад в настройках.
            </p>
          )}

          {transferOrganizationId && transferFromWarehouseId && transferToWarehouseId && (
            <div className="warehouse-ops-transfer-route">
              <span className="warehouse-ops-transfer-route-label">Маршрут:</span>
              <strong>{transferWarehouseLabel(transferFromWarehouse)}</strong>
              <span className="warehouse-ops-transfer-route-arrow">→</span>
              <strong>{transferWarehouseLabel(transferToWarehouse)}</strong>
            </div>
          )}

          {transferActiveCell?.location ? (
            <div className="warehouse-ops-hint" style={{ marginTop: 10 }} role="status">
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span>
                  Текущая ячейка:{' '}
                  <code className="address-code">{transferActiveCell.location.code}</code>
                  {(transferActiveCell.items || []).length > 1
                    ? ' — выберите товар'
                    : null}
                </span>
                <button
                  type="button"
                  className="btn btn-link btn-sm p-0"
                  onClick={() => setTransferActiveCell(null)}
                >
                  сбросить ячейку
                </button>
              </div>
              {(transferActiveCell.items || []).length > 1 ? (
                <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {(transferActiveCell.items || []).map((it) => (
                    <button
                      key={it.productId}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={opLoading}
                      onClick={async () => {
                        const pickMode = transferActiveCell.pickMode;
                        if (pickMode === 'destination' || pickMode === 'identify') {
                          const n = await addTransferItemFromProduct(
                            { id: it.productId, sku: it.sku, name: it.name },
                            {
                              fromWarehouseId: transferFromWarehouseId,
                              ...(pickMode === 'destination'
                                ? {
                                    toLocationId: transferActiveCell.location.id,
                                    toLocationCode: transferActiveCell.location.code,
                                  }
                                : {}),
                              quantity: 1,
                            }
                          );
                          if (n > 0) {
                            setOpMessage(
                              `Товар ${it.sku}: +${n} шт со склада-источника${
                                pickMode === 'destination'
                                  ? ` → ${transferActiveCell.location.code}`
                                  : ''
                              }`
                            );
                          }
                        } else {
                          const n = await putTransferFromActiveCell(it, it.quantity, {
                            replaceQuantity: true,
                          });
                          if (n !== 0) {
                            setOpMessage(
                              `Из ${transferActiveCell.location.code}: ${it.sku} — ${it.quantity} шт`
                            );
                          }
                        }
                        window.setTimeout(() => transferScanInputRef.current?.focus(), 0);
                      }}
                    >
                      {it.sku}
                      {transferActiveCell.pickMode
                        ? ''
                        : ` · ${it.quantity} шт`}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {transferToLocationCode ? (
            <p className="warehouse-ops-hint" style={{ marginTop: 8 }} role="status">
              Ячейка назначения:{' '}
              <code className="address-code">{transferToLocationCode}</code>{' '}
              <button
                type="button"
                className="btn btn-link btn-sm p-0"
                onClick={() => {
                  setTransferToLocationId(null);
                  setTransferToLocationCode('');
                  setTransferList((prev) =>
                    (Array.isArray(prev) ? prev : []).map((row) => ({
                      ...row,
                      toLocationId: null,
                      toLocationCode: '',
                    }))
                  );
                }}
              >
                сбросить
              </button>
            </p>
          ) : null}

          <form onSubmit={(e) => e.preventDefault()} className="warehouse-ops-scan-form warehouse-ops-scan-form--no-btn transfer-scan-form">
            <div className="warehouse-ops-scan-form-input-wrap">
              <span className="transfer-scan-sizer" aria-hidden="true">
                {transferActiveCell
                  ? 'Товар из ячейки (+1) или следующая ячейка'
                  : 'Сканируйте или найдите: ячейка, товар, артикул или название'}
              </span>
              <FastScanInput
                inputRef={transferScanInputRef}
                onScan={handleTransferScan}
                onManualQuery={handleTransferManualQuery}
                debounceMs={200}
                manualDebounceMs={400}
                placeholder={
                  transferActiveCell
                    ? 'Товар из ячейки (+1) или следующая ячейка'
                    : 'Сканируйте или найдите: ячейка, товар, артикул или название'
                }
                disabled={
                  !transferOrganizationId || !transferFromWarehouseId || !transferToWarehouseId
                }
                onBlur={() => {
                  setTimeout(() => {
                    if (suggestContext === 'transfer_scan') closeSuggest();
                  }, 150);
                }}
              />
              {suggestOpen && suggestContext === 'transfer_scan' && (
                <div className="warehouse-ops-suggest warehouse-ops-suggest--anchored">
                  <div className="warehouse-ops-suggest-title">{suggestTitle || 'Выберите товар'}</div>
                  <div className="warehouse-ops-suggest-list">
                    {(suggestList || []).map((p) => (
                      <button
                        key={p.id ?? `${p.sku || ''}-${p.name || ''}`}
                        type="button"
                        className="warehouse-ops-suggest-item"
                        onMouseDown={(ev) => {
                          ev.preventDefault();
                          const fn = suggestOnPickRef.current;
                          closeSuggest();
                          if (typeof fn === 'function') fn(p);
                        }}
                      >
                        <div className="warehouse-ops-suggest-sku">
                          {p.sku || '—'}
                          {p._cellQty != null ? ` · ${p._cellQty} шт` : ''}
                        </div>
                        <div className="warehouse-ops-suggest-name">{p.name || '—'}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </form>

          {transferList.length > 0 ? (
            <div className="warehouse-ops-receipts-list-wrap" style={{ marginTop: 12 }}>
              {transferFromWarehouseId && transferToWarehouseId && (
                <p className="warehouse-ops-transfer-list-route">
                  Перемещение:{' '}
                  <strong>{transferWarehouseLabel(transferFromWarehouse)}</strong>
                  {' → '}
                  <strong>{transferWarehouseLabel(transferToWarehouse)}</strong>
                </p>
              )}
              <table className="warehouse-ops-receipt-list-table table">
                <thead>
                  <tr>
                    <th>Артикул</th>
                    <th>Название</th>
                    <th>Откуда</th>
                    <th>Куда</th>
                    <th className="text-end">Кол-во</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {transferList.map((row, index) => {
                    const maxQty = Math.max(1, Number(row.warehouseMaxQty) || 1);
                    const rowKey = `${row.productId}:${row.fromLocationId || ''}:${row.toLocationId || ''}`;
                    const fromWhName = transferWarehouseLabel(transferFromWarehouse) || '—';
                    const toWhName = transferWarehouseLabel(transferToWarehouse) || '—';
                    const fromCell = String(row.fromLocationCode || '').trim();
                    const toCell = String(row.toLocationCode || '').trim();
                    return (
                    <tr key={rowKey}>
                      <td>{row.sku || '—'}</td>
                      <td>{row.name || '—'}</td>
                      <td>
                        <div>{fromWhName}</div>
                        {fromCell ? (
                          <div>
                            <code className="address-code">{fromCell}</code>
                          </div>
                        ) : null}
                        <div className="muted-hint">доступно {maxQty} шт</div>
                      </td>
                      <td>
                        <div>{toWhName}</div>
                        {toCell ? (
                          <div>
                            <code className="address-code">{toCell}</code>
                          </div>
                        ) : null}
                        <div className="muted-hint">
                          на складе {Math.max(0, Number(row.toWarehouseQty) || 0)} шт
                        </div>
                      </td>
                        <td className="text-end">
                          <input
                            type="number"
                            min={1}
                            max={maxQty}
                            value={row.quantity}
                            onChange={(e) => updateTransferQuantity(index, e.target.value)}
                            className="warehouse-ops-qty-input small"
                            disabled={opLoading}
                          />
                          <div className="muted-hint">из {maxQty}</div>
                        </td>
                      <td className="text-end">
                        <button
                          type="button"
                          className="transfer-row-delete"
                          title="Удалить товар"
                          aria-label={`Удалить ${row.sku || row.name || 'товар'}`}
                          onClick={() => removeTransferItem(row.productId, row.fromLocationId)}
                          disabled={opLoading}
                        >
                          <i className="pe-7s-trash" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <td colSpan={4}>Итого</td>
                    <td className="text-end">{sumTransferCost(transferList).units} шк</td>
                    <td className="text-end">
                      {sumTransferCost(transferList).hasCost
                        ? formatRub(sumTransferCost(transferList).sum)
                        : '—'}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          ) : null}

          {opMessage && mode === MODE_TRANSFER && (
            <div
              className={`warehouse-ops-msg ${
                String(opMessage).startsWith('Ошибка') ? 'error' : 'success'
              }`}
              style={{ marginTop: 12 }}
            >
              {opMessage}
            </div>
          )}
        </div>
      </Modal>

      {mode === MODE_RECEIPTS_LIST && !receiptDetail && (
        <div className="warehouse-ops-panel receipts-list-panel">
          {renderWarehouseDocumentsList({
            title: '',
            emptyText: 'Нет приёмок.',
            showSupplier: true
          })}
        </div>
      )}

      {receiptDetail && (
        <div className="warehouse-ops-panel receipts-list-panel">
          <div className="warehouse-ops-document-page-head">
            <Button type="button" variant="secondary" size="small" onClick={() => setReceiptDetail(null)}>
              ← К списку
            </Button>
            <PageHeading
              as="h2"
              className="warehouse-ops-document-page-title"
              iconClass={receiptDocumentIconClass(resolveReceiptDocumentType(receiptDetail))}
            >
              {`${receiptDocumentTypeLabel(resolveReceiptDocumentType(receiptDetail))} ${receiptDetail.receipt_number || receiptDetail.id}`}
            </PageHeading>
          </div>
          <>
            <p className="warehouse-ops-hint" style={{ marginBottom: 12 }}>
              {receiptDetail.created_at ? new Date(receiptDetail.created_at).toLocaleString('ru-RU') : ''}
              {receiptDetail.organization_name ? ` · Организация: ${receiptDetail.organization_name}` : ''}
              {receiptDetail.supplier_name ? ` · Поставщик: ${receiptDetail.supplier_name}` : ''}
              {resolveReceiptDocumentType(receiptDetail) === 'transfer'
                ? ` · Маршрут: ${formatDocumentWarehouseCell(receiptDetail)}`
                : ''}
            </p>
            {receiptDetail.lines && receiptDetail.lines.length > 0 ? (
              <div className="warehouse-ops-receipt-list-wrap">
                <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table">
                  <thead>
                    <tr>
                      <th>Артикул</th>
                      <th>Товар</th>
                      <th>Кол-во</th>
                      {receiptDocumentTypeShowsCost(resolveReceiptDocumentType(receiptDetail)) ? (
                        <th>Себестоимость, ₽</th>
                      ) : null}
                      {receiptDocumentTypeShowsCost(resolveReceiptDocumentType(receiptDetail)) ? (
                        <th>Сумма, ₽</th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody>
                    {receiptDetail.lines.map((line) => {
                      const qty = Number(line.quantity) || 0;
                      const unit =
                        line.cost != null && line.cost !== '' && Number.isFinite(Number(line.cost))
                          ? Number(line.cost)
                          : null;
                      const lineSum = unit != null ? unit * qty : null;
                      return (
                      <tr key={line.id}>
                        <td className="sku-cell">{line.product_sku || '—'}</td>
                        <td className="name-cell">{line.product_name || '—'}</td>
                        <td>{line.quantity}</td>
                          {receiptDocumentTypeShowsCost(resolveReceiptDocumentType(receiptDetail)) ? (
                          <td>{formatUnitCost(line.cost)}</td>
                          ) : null}
                          {receiptDocumentTypeShowsCost(resolveReceiptDocumentType(receiptDetail)) ? (
                            <td className="num-cell">{lineSum != null ? formatRub(lineSum) : '—'}</td>
                          ) : null}
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
                <p className="warehouse-ops-hint" style={{ marginTop: 10 }}>
                  {resolveReceiptDocumentType(receiptDetail) === 'transfer' ? (
                    <>
                      Итого: {sumTransferCost(receiptDetail.lines).units} шк
                      {' · '}
                      {sumTransferCost(receiptDetail.lines).hasCost
                        ? formatRub(sumTransferCost(receiptDetail.lines).sum)
                        : '—'}
                    </>
                  ) : (
                    <>
                      Итого:{' '}
                      {(receiptDetail.lines || []).reduce((s, l) => s + (Number(l.quantity) || 0), 0)} шт
                      {receiptDocumentTypeShowsCost(resolveReceiptDocumentType(receiptDetail))
                        ? (() => {
                            let sum = 0;
                            let has = false;
                            for (const l of receiptDetail.lines || []) {
                              const c = l.cost != null && l.cost !== '' ? Number(l.cost) : null;
                              if (c != null && Number.isFinite(c)) {
                                has = true;
                                sum += c * (Number(l.quantity) || 0);
                              }
                            }
                            return has ? ` · ${formatRub(sum)}` : '';
                          })()
                        : ''}
                    </>
                  )}
                </p>
              </div>
            ) : (
              <p className="warehouse-ops-receipt-list-empty">Нет строк.</p>
            )}
            <div className="warehouse-ops-receipt-detail-actions" style={{ marginTop: 16, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {receiptDetail.purchase_receipt_id &&
              String(receiptDetail.purchase_receipt_status) === 'scanning' &&
              receiptDetail.document_type !== 'return' &&
              receiptDetail.document_type !== 'customer_return' ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    const prId = receiptDetail.purchase_receipt_id;
                    const purchaseId = receiptDetail.purchase_id;
                    setReceiptDetail(null);
                    if (purchaseId != null) {
                      navigate(`/stock-levels/purchases/${purchaseId}/receipts/${prId}`);
                    } else {
                      navigate(
                        `/stock-levels/purchases?purchase_receipt=${encodeURIComponent(String(prId))}`
                      );
                    }
                  }}
                >
                  Редактировать приёмку
                </Button>
              ) : receiptDetail.purchase_receipt_id ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    const prId = receiptDetail.purchase_receipt_id;
                    const purchaseId = receiptDetail.purchase_id;
                    setReceiptDetail(null);
                    if (purchaseId != null) {
                      navigate(`/stock-levels/purchases/${purchaseId}/receipts/${prId}`);
                    } else {
                      navigate(
                        `/stock-levels/purchases?purchase_receipt=${encodeURIComponent(String(prId))}`
                      );
                    }
                  }}
                >
                  Открыть в закупке
                </Button>
              ) : null}
              {!(
                receiptDetail.purchase_receipt_id &&
                String(receiptDetail.purchase_receipt_status) === 'scanning'
              ) ? (
                <Button variant="secondary" onClick={openReceiptEdit}>
                  Редактировать
                </Button>
              ) : null}
              {['return', 'transfer', 'receipt'].includes(String(receiptDetail.document_type || 'receipt')) ? (
                <TransportTripLink
                  sourceType={
                    receiptDetail.document_type === 'return'
                      ? 'return_supplier'
                      : receiptDetail.document_type === 'transfer'
                        ? 'transfer'
                        : 'warehouse_receipt'
                  }
                  sourceId={receiptDetail.id}
                />
              ) : null}
              <Button
                variant="danger"
                onClick={async () => {
                  if (!receiptDetail?.id) return;
                  const docLabel = receiptDocumentTypeDeleteLabel(resolveReceiptDocumentType(receiptDetail));
                  if (!(await appConfirm(`Удалить ${docLabel} ${receiptDetail.receipt_number || receiptDetail.id}? Остатки будут пересчитаны.`, { danger: true }))) return;
                  setReceiptDeleteLoading(true);
                  try {
                    await receiptsApi.delete(receiptDetail.id);
                    setReceiptDetail(null);
                    setLookupError(null);
                    loadReceiptsList();
                    onRefresh?.();
                  } catch (e) {
                    const msg = e.response?.data?.message || e.message || 'не удалось удалить';
                    setOpMessage('Ошибка: ' + msg);
                    setLookupError(msg);
                  } finally {
                    setReceiptDeleteLoading(false);
                  }
                }}
                disabled={receiptDeleteLoading}
              >
                {receiptDeleteLoading ? 'Удаление…' : 'Удалить'}
              </Button>
            </div>
          </>
        </div>
      )}

      <Modal
        isOpen={receiptEditOpen}
        onClose={() => {
          if (receiptEditSaving) return;
          setReceiptEditOpen(false);
          setReceiptEditForm(null);
          setReceiptEditError(null);
        }}
        title={
          receiptEditForm
            ? `Редактирование ${receiptDocumentTypeLabelGenitive(resolveReceiptDocumentType(receiptEditForm))}`
            : 'Редактирование'
        }
        size="xl"
        closeOnBackdropClick={!receiptEditSaving}
        closeOnEscape={!receiptEditSaving}
      >
        {receiptEditForm && (
          <>
            {receiptEditError ? (
              <div className="alert alert-danger py-2" role="alert" style={{ marginBottom: 12 }}>
                {receiptEditError}
              </div>
            ) : null}
            <p className="warehouse-ops-hint" style={{ marginBottom: 12 }}>
              {resolveReceiptDocumentType(receiptEditForm) === 'transfer'
                ? 'Изменения отменят старое перемещение и проведут новое между выбранными складами.'
                : 'Изменения пересчитают остатки на складе: старые движения отменяются, затем проводятся новые.'}
            </p>
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                {resolveReceiptDocumentType(receiptEditForm) === 'transfer'
                  ? 'Склад-источник'
                  : 'Склад'}{' '}
                <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                value={receiptEditForm.warehouseId}
                onChange={(e) => setReceiptEditForm((f) => ({ ...f, warehouseId: e.target.value }))}
                className="warehouse-ops-select"
                disabled={receiptEditSaving}
              >
                <option value="">— Выберите склад —</option>
                {receiptEditWarehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {warehouseDisplayLabel(w)}
                  </option>
                ))}
              </select>
            </div>
            {resolveReceiptDocumentType(receiptEditForm) === 'transfer' ? (
              <div className="warehouse-ops-receipt-supplier-row" style={{ marginTop: 8 }}>
                <label>
                  Склад-получатель <span className="warehouse-ops-required-star">*</span>
                </label>
                <select
                  value={receiptEditForm.toWarehouseId || ''}
                  onChange={(e) => setReceiptEditForm((f) => ({ ...f, toWarehouseId: e.target.value }))}
                  className="warehouse-ops-select"
                  disabled={receiptEditSaving || !receiptEditForm.organizationId}
                >
                  <option value="">— Выберите склад —</option>
                  {receiptEditWarehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {warehouseDisplayLabel(w)}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            <div className="warehouse-ops-receipt-supplier-row" style={{ marginTop: 8 }}>
              <label>
                Организация <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                value={receiptEditForm.organizationId}
                onChange={(e) =>
                  setReceiptEditForm((f) => ({
                    ...f,
                    organizationId: e.target.value,
                    warehouseId: '',
                    toWarehouseId: '',
                  }))
                }
                className="warehouse-ops-select"
                disabled={receiptEditSaving}
              >
                <option value="">— Выберите организацию —</option>
                {(organizationOptions || []).map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name || o.id}
                  </option>
                ))}
              </select>
            </div>
            {receiptDocumentTypeNeedsSupplier(resolveReceiptDocumentType(receiptEditForm)) ? (
              <div className="warehouse-ops-receipt-supplier-row" style={{ marginTop: 8 }}>
                <label>
                  Поставщик <span className="warehouse-ops-required-star">*</span>
                </label>
                <select
                  value={receiptEditForm.supplierId}
                  onChange={(e) => setReceiptEditForm((f) => ({ ...f, supplierId: e.target.value }))}
                  className="warehouse-ops-select"
                  disabled={receiptEditSaving}
                >
                  <option value="">— Выберите поставщика —</option>
                  {(suppliers || []).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name || s.code || s.id}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            <div className="warehouse-ops-receipt-list-wrap" style={{ marginTop: 12 }}>
              <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table">
                <thead>
                  <tr>
                    <th>Артикул</th>
                    <th>Товар</th>
                    <th>Кол-во</th>
                    {receiptDocumentTypeShowsCost(resolveReceiptDocumentType(receiptEditForm)) ? <th>Себестоимость, ₽</th> : null}
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {(receiptEditForm.lines || []).map((line, index) => (
                    <tr key={`${line.productId}-${index}`}>
                      <td className="sku-cell">{line.sku || '—'}</td>
                      <td className="name-cell">{line.name || '—'}</td>
                      <td>
                        <input
                          type="number"
                          min={1}
                          value={line.quantity}
                          onChange={(e) => updateReceiptEditLine(index, 'quantity', e.target.value)}
                          className="warehouse-ops-qty-input small"
                          disabled={receiptEditSaving}
                        />
                      </td>
                      {receiptDocumentTypeShowsCost(resolveReceiptDocumentType(receiptEditForm)) ? (
                        <td>
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            value={line.cost}
                            onChange={(e) => updateReceiptEditLine(index, 'cost', e.target.value)}
                            className="warehouse-ops-qty-input small"
                            disabled={receiptEditSaving}
                          />
                        </td>
                      ) : null}
                      <td>
                        <Button
                          type="button"
                          variant="secondary"
                          size="small"
                          onClick={() => removeReceiptEditLine(index)}
                          disabled={receiptEditSaving || (receiptEditForm.lines || []).length <= 1}
                        >
                          Удалить
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ marginTop: 16, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button onClick={saveReceiptEdit} disabled={receiptEditSaving}>
                {receiptEditSaving ? 'Сохранение…' : 'Сохранить'}
              </Button>
              <Button
                variant="secondary"
                onClick={() => {
                  setReceiptEditOpen(false);
                  setReceiptEditForm(null);
                  setReceiptEditError(null);
                }}
                disabled={receiptEditSaving}
              >
                Отмена
              </Button>
            </div>
          </>
        )}
      </Modal>

      {mode === MODE_INVENTORY && !receiptDetail && !inventoryNewSession && inventoryDetailView?.session && (
        <div className="warehouse-ops-panel inventory-panel">
          <div className="warehouse-ops-document-page-head">
            <Button type="button" variant="secondary" size="small" onClick={() => setInventoryDetailView(null)}>
              ← К списку
            </Button>
            <PageHeading as="h2" className="warehouse-ops-document-page-title" iconClass="pe-7s-check">
              {inventoryDetailView?.session?.id
                ? `Инвентаризация №${inventoryDetailView.session.id}${
                    inventoryDetailView.session.warehouse_label ||
                    inventoryDetailView.session.warehouseLabel
                      ? ` · ${
                          inventoryDetailView.session.warehouse_label ||
                          inventoryDetailView.session.warehouseLabel
                        }`
                      : ''
                  }`
                : 'Инвентаризация'}
            </PageHeading>
          </div>
        {inventoryDetailView?.session && (
          <>
            <p className="warehouse-ops-hint" style={{ marginBottom: 12 }}>
              {inventoryDetailView.session.created_at
                ? new Date(inventoryDetailView.session.created_at).toLocaleString('ru-RU')
                : ''}
              {inventoryDetailView.session.lines_count != null
                ? ` · Позиций: ${inventoryDetailView.session.lines_count}`
                : ''}
              {inventoryDetailView.session.warehouse_label ||
              inventoryDetailView.session.warehouseLabel
                ? ` · Склад: ${
                    inventoryDetailView.session.warehouse_label ||
                    inventoryDetailView.session.warehouseLabel
                  }`
                : inventoryDetailView.session.warehouse_id != null
                  ? ` · Склад №${inventoryDetailView.session.warehouse_id}`
                  : ''}
            </p>
            {(() => {
              const catIds = normalizeInventoryCategoryIds(
                inventoryDetailView.session.category_ids ?? inventoryDetailView.session.categoryIds
              );
              if (!catIds.length) {
                return (
                  <p className="warehouse-ops-hint" style={{ marginTop: -4, marginBottom: 12 }}>
                    Область: весь склад (категории не ограничивали).
                  </p>
                );
              }
              return (
                <div className="warehouse-ops-inventory-category-chips" style={{ marginBottom: 12 }}>
                  {catIds.map((cid) => {
                    const cat = (inventoryCategories || []).find((c) => Number(c.id) === Number(cid));
                    return (
                      <span key={cid} className="warehouse-ops-inventory-category-chip">
                        {cat?.name || `#${cid}`}
                      </span>
                    );
                  })}
                </div>
              );
            })()}
            {Array.isArray(inventoryDetailView.lines) && inventoryDetailView.lines.length > 0 ? (
              <div className="warehouse-ops-receipt-list-wrap">
                <table className="warehouse-ops-receipt-list-table table warehouse-ops-inventory-table">
                  <thead>
                    <tr>
                      <th>Артикул</th>
                      <th>Товар</th>
                      <th>Было</th>
                      <th>Стало</th>
                      <th className="num-cell">
                        Себестоимость
                      </th>
                      <th className="num-cell">Излишек</th>
                      <th className="num-cell">Недостача</th>
                    </tr>
                  </thead>
                  <tbody>
                    {inventoryDetailView.lines.map((line) => {
                      const unit = getInventoryUnitCostRub({
                        cost: line.product_cost ?? line.productCost
                      });
                      const before = Number(line.quantity_before ?? 0);
                      const after = Number(line.quantity_after ?? 0);
                      const delta = after - before;
                      let plusRub = null;
                      let minusRub = null;
                      if (unit != null) {
                        if (delta > 0) plusRub = delta * unit;
                        if (delta < 0) minusRub = -delta * unit;
                      }
                      const unlisted = Boolean(line.is_unlisted_zero || line.isUnlistedZero);
                      return (
                        <tr
                          key={line.id}
                          className={unlisted ? 'warehouse-ops-inventory-row--will-zero' : undefined}
                        >
                          <td className="sku-cell">{line.product_sku || '—'}</td>
                          <td className="name-cell">
                            {line.product_name || '—'}
                            {unlisted ? (
                              <span className="warehouse-ops-inventory-will-zero-badge">
                                не пересчитан — обнулён
                              </span>
                            ) : null}
                          </td>
                          <td>{line.quantity_before} шт</td>
                          <td>{line.quantity_after} шт</td>
                          <td className="num-cell">{unit != null ? formatRub(unit) : '—'}</td>
                          <td className="num-cell warehouse-ops-inventory-plus">
                            {plusRub != null ? formatRub(plusRub) : '—'}
                          </td>
                          <td className="num-cell warehouse-ops-inventory-minus">
                            {minusRub != null ? formatRub(minusRub) : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="warehouse-ops-inventory-totals">
                      <td colSpan={5} className="warehouse-ops-inventory-totals-label">
                        Итого (по строкам с себестоимостью в карточке на момент просмотра):
                      </td>
                      <td className="num-cell warehouse-ops-inventory-plus">
                        {formatRub(inventorySavedMoneyTotals.plus)}
                      </td>
                      <td className="num-cell warehouse-ops-inventory-minus">
                        {formatRub(inventorySavedMoneyTotals.minus)}
                      </td>
                    </tr>
                    {inventorySavedMoneyTotals.unlistedCount > 0 ? (
                      <tr className="warehouse-ops-inventory-totals">
                        <td colSpan={5} className="warehouse-ops-inventory-totals-label">
                          В т.ч. автосписание непересчитанных ({inventorySavedMoneyTotals.unlistedCount} поз.):
                        </td>
                        <td className="num-cell">—</td>
                        <td className="num-cell warehouse-ops-inventory-minus">
                          {formatRub(inventorySavedMoneyTotals.unlistedMinus)}
                        </td>
                      </tr>
                    ) : null}
                    <tr className="warehouse-ops-inventory-totals warehouse-ops-inventory-totals-net">
                      <td colSpan={5} className="warehouse-ops-inventory-totals-label">
                        Чистая разница (излишек − недостача):
                      </td>
                      <td colSpan={2} className="num-cell warehouse-ops-inventory-net">
                        {formatRub(inventorySavedMoneyTotals.net)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            ) : (
              <p className="warehouse-ops-receipt-list-empty">Нет строк.</p>
            )}
            <p className="warehouse-ops-hint" style={{ marginTop: 16 }}>
              Удаление отменяет эффект документа: к текущим остаткам добавляется обратная поправка (было
              минус стало по каждой строке), в журнал пишется запись, затем документ удаляется.
            </p>
            <div className="warehouse-ops-receipt-detail-actions" style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button
                variant="secondary"
                onClick={startInventoryEdit}
                disabled={
                  opLoading ||
                  inventoryDeleteLoading ||
                  profile?.allow_manual_warehouse_stock_edit !== true
                }
                title={
                  profile?.allow_manual_warehouse_stock_edit === true
                    ? undefined
                    : 'Включите «Ручное изменение наличия на складе» в настройках аккаунта'
                }
              >
                Редактировать
              </Button>
              <Button
                variant="danger"
                onClick={async () => {
                  if (!inventoryDetailView?.session?.id) return;
                  if (
                    !(await appConfirm(
                      `Удалить инвентаризацию №${inventoryDetailView.session.id} и откатить остатки по её строкам?`,
                      { danger: true }
                    ))
                  ) {
                    return;
                  }
                  setInventoryDeleteLoading(true);
                  try {
                    await inventorySessionsApi.delete(inventoryDetailView.session.id);
                    setInventoryDetailView(null);
                    loadInventorySessions();
                    onRefresh?.();
                    setOpMessage('Инвентаризация удалена, остатки пересчитаны.');
                  } catch (e) {
                    setOpMessage(
                      'Ошибка: ' + (e.response?.data?.message || e.message || 'не удалось удалить')
                    );
                  } finally {
                    setInventoryDeleteLoading(false);
                  }
                }}
                disabled={inventoryDeleteLoading || profile?.allow_manual_warehouse_stock_edit !== true}
                title={
                  profile?.allow_manual_warehouse_stock_edit === true
                    ? undefined
                    : 'Включите «Ручное изменение наличия на складе» в настройках аккаунта'
                }
              >
                {inventoryDeleteLoading ? 'Удаление…' : 'Удалить инвентаризацию'}
              </Button>
            </div>
          </>
        )}
        </div>
      )}

      <Modal
        isOpen={productPickOpen}
        onClose={closeProductPick}
        title={productPickTitle || 'Выберите товар'}
        size="xl"
      >
        <div className="warehouse-ops-product-pick">
          {Array.isArray(productPickList) && productPickList.length > 0 ? (
            <div className="warehouse-ops-receipt-list-wrap">
              <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table">
                <thead>
                  <tr>
                    <th>Артикул</th>
                    <th>Товар</th>
                    <th>Наличие</th>
                    <th>Ожидается</th>
                    <th>Резерв</th>
                  </tr>
                </thead>
                <tbody>
                  {productPickList.map((p) => (
                    <tr
                      key={p.id ?? `${p.sku || ''}-${p.name || ''}`}
                      style={{ cursor: 'pointer' }}
                      onClick={() => {
                        try {
                          const fn = productPickOnPickRef.current;
                          if (typeof fn === 'function') fn(p);
                        } catch {
                          /* ignore */
                        }
                      }}
                    >
                      <td className="sku-cell">{p.sku || '—'}</td>
                      <td className="name-cell">{p.name || '—'}</td>
                      <td>{p.quantity ?? 0}</td>
                      <td>{p.incoming_quantity ?? p.incomingQuantity ?? 0}</td>
                      <td>{p.reserved_quantity ?? p.reservedQuantity ?? 0}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="warehouse-ops-receipt-list-empty">Нет подходящих товаров.</p>
          )}
          <div style={{ marginTop: 12 }}>
            <Button variant="secondary" onClick={closeProductPick}>Закрыть</Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={addReceiptModalOpen}
        onClose={() => setAddReceiptModalOpen(false)}
        title="Добавить поступление"
        headerExtra={receiptModalHeaderExtra}
        size="xl"
        closeOnBackdropClick={false}
        closeOnEscape={false}
      >
        <div className="warehouse-ops-panel receipt-panel" style={{ marginBottom: 0 }}>
          <div className="warehouse-ops-receipt-modal-settings">
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Организация <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                value={receiptOrganizationId}
                onChange={(e) => setReceiptOrganizationId(e.target.value)}
                className="warehouse-ops-select"
              >
                <option value="">— Выберите организацию —</option>
                {(organizationOptions || []).map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name || o.id}
                  </option>
                ))}
              </select>
            </div>
          <div className="warehouse-ops-receipt-supplier-row">
            <label>
              Склад приёмки <span className="warehouse-ops-required-star">*</span>
            </label>
            {receiptSessionEnabled && receiptSessionId ? (
                <div className="warehouse-ops-select warehouse-ops-select--readonly">
                {receiptWarehouseLabel || (receiptWarehouseId ? `Склад #${receiptWarehouseId}` : 'Загрузка…')}
                {isReceiptSessionGuest ? (
                    <span className="muted warehouse-ops-select-hint">
                    Склад задан создателем общей приёмки
                  </span>
                ) : null}
              </div>
            ) : (
            <select
              value={receiptWarehouseId}
              onChange={(e) => setReceiptWarehouseId(e.target.value)}
              className="warehouse-ops-select"
            >
              <option value="">— Выберите склад —</option>
              {ownWarehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {warehouseDisplayLabel(w)}
                </option>
              ))}
            </select>
            )}
          </div>
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Поставщик
                {receiptSessionEnabled && receiptSessionId ? null : (
                  <span className="warehouse-ops-required-star">*</span>
                )}
              </label>
              <select
                value={receiptSupplierId}
                onChange={(e) => setReceiptSupplierId(e.target.value)}
                className="warehouse-ops-select"
              >
                <option value="">
                  {receiptSessionEnabled && receiptSessionId
                    ? '— Без поставщика —'
                    : '— Выберите поставщика —'}
                </option>
                {(suppliers || []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name || s.code || s.id}
                  </option>
                ))}
              </select>
            </div>
            </div>
          {isReceiptSessionGuest && (
            <p className="warehouse-ops-hint" style={{ marginTop: 8 }}>
              Вы приглашены в общую приёмку: сканируйте товары — они попадут в общий список. Оформить документ может только создатель.
            </p>
          )}
          <p className="warehouse-ops-hint">
            {isReceiptScannerMode
              ? 'Сканируйте штрихкод штуки (+1) или ШК коробки (+шт. в упаковке из карточки товара). Удаление — кнопкой «Удалить товар» и сканом.'
              : 'Ручная приёмка: добавьте товары поиском и укажите количество в таблице. Режим можно сменить в настройках аккаунта.'}
          </p>
          <div className="receipt-scan-split">
              <form onSubmit={(e) => e.preventDefault()} className="warehouse-ops-scan-form warehouse-ops-scan-form--no-btn">
            <p className="receipt-scan-split__label">Скан товара</p>
            <div className="warehouse-ops-scan-form-input-wrap" style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <div style={{ flex: 1, minWidth: 200 }}>
                <FastScanInput
                  inputRef={scanInputRef}
                  onScan={handleReceiptScan}
                onManualQuery={handleReceiptManualQuery}
                  debounceMs={80}
                manualDebounceMs={400}
                  placeholder={
                    receiptRemoveMode
                      ? 'Сканируйте товар или ШК коробки для удаления'
                      : 'Штрихкод / ШК коробки / артикул'
                  }
                  disabled={!receiptWarehouseId}
                onBlur={() => {
                  setTimeout(() => {
                    if (suggestContext === 'receipt_modal_scan') closeSuggest();
                  }, 150);
                }}
              />
              </div>
              {isReceiptScannerMode ? (
                <Button
                  type="button"
                  variant={receiptRemoveMode ? 'primary' : 'secondary'}
                  disabled={!receiptWarehouseId}
                  onClick={() => {
                    setReceiptRemoveMode((v) => !v);
                    scanInputRef.current?.focus();
                  }}
                >
                  {receiptRemoveMode ? 'Отмена удаления' : 'Удалить товар'}
                </Button>
              ) : null}
              {suggestOpen && suggestContext === 'receipt_modal_scan' && (
                <div className="warehouse-ops-suggest warehouse-ops-suggest--anchored">
                  <div className="warehouse-ops-suggest-title">{suggestTitle || 'Выберите товар'}</div>
                  <div className="warehouse-ops-suggest-list">
                    {(suggestList || []).map((p) => (
                      <button
                        key={p.id ?? `${p.sku || ''}-${p.name || ''}`}
                        type="button"
                        className="warehouse-ops-suggest-item"
                        onMouseDown={(ev) => {
                          ev.preventDefault();
                          receiptSuppressScanRef.current = true;
                          clearScanField(scanInputRef.current);
                          window.setTimeout(() => {
                            receiptSuppressScanRef.current = false;
                          }, 500);
                          const fn = suggestOnPickRef.current;
                          closeSuggest();
                          if (typeof fn === 'function') fn(p);
                        }}
                      >
                        <div className="warehouse-ops-suggest-sku">{p.sku || '—'}</div>
                        <div className="warehouse-ops-suggest-name">{p.name || '—'}</div>
                      </button>
                    ))}
              </div>
            </div>
          )}
            </div>
          </form>

          <PackagingLabelScanField
            side
            idPrefix="warehouse-receipt-packaging-label"
            onAccepted={acceptPrintedPackagingIntoReceipt}
          />
          </div>

          {lookupError && <div className="warehouse-ops-error">{lookupError}</div>}
          {opMessage && <div className="warehouse-ops-msg success">{opMessage}</div>}

          <div className="warehouse-ops-receipt-list-section">
            <h4 className="warehouse-ops-receipt-list-title">Список товаров для поступления</h4>
            {receiptList.length === 0 ? (
              <p className="warehouse-ops-receipt-list-empty">Список пуст. Сканируйте товары или выберите из подсказок поиска.</p>
            ) : (
              <>
                <div className="warehouse-ops-receipt-list-wrap">
                  <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table">
                    <thead>
                      <tr>
                        <th>Артикул</th>
                        <th>Товар</th>
                        {receiptAddresses.enabled ? <th>Ячейка</th> : null}
                        <th>Кол-во</th>
                        <th>Себестоимость, ₽</th>
                        {!isReceiptScannerMode ? <th></th> : null}
                      </tr>
                    </thead>
                    <tbody>
                      {receiptList.map((item, index) => {
                        const cellCode = receiptAddresses.enabled
                          ? receiptAssignedCode(item.productId)
                          : null;
                        return (
                        <tr key={`${item.productId}-${index}`}>
                          <td className="sku-cell">{item.sku}</td>
                          <td className="name-cell">{item.name}</td>
                          {receiptAddresses.enabled ? (
                            <td>
                              <ReceiptAssignCell
                                warehouseId={receiptWarehouseId}
                                productId={item.productId}
                                address={cellCode}
                                onAssigned={receiptAddresses.reload}
                              />
                            </td>
                          ) : null}
                          <td>
                            {isReceiptScannerMode ? (
                              item.quantity
                            ) : (
                              <input
                                type="number"
                                min={1}
                                value={item.quantity}
                                onChange={(e) => updateReceiptQuantity(index, e.target.value)}
                                className="warehouse-ops-qty-input small"
                              />
                            )}
                          </td>
                          <td>
                <input
                  type="number"
                              min={0}
                              step={0.01}
                              placeholder="—"
                              value={item.cost ?? ''}
                              onChange={e => updateReceiptCost(index, e.target.value)}
                              className="warehouse-ops-cost-input"
                            />
                          </td>
                          {!isReceiptScannerMode ? (
                          <td>
                            <button
                              type="button"
                              className="warehouse-ops-remove-btn"
                              onClick={() => removeFromReceiptList(index)}
                              title="Удалить из списка"
                            >
                              ✕
                            </button>
                          </td>
                          ) : null}
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="warehouse-ops-receipt-cost-hint">Если указана себестоимость, она будет сохранена в карточке товара.</p>
              </>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={addReturnModalOpen}
        onClose={closeAddReturnModal}
        title="Возврат поставщику"
        size="xl"
        closeOnBackdropClick={!opLoading}
        closeOnEscape={!opLoading}
      >
        <div className="warehouse-ops-panel return-supplier-panel" style={{ marginBottom: 0 }}>
          <div className="warehouse-ops-receipt-modal-settings">
                <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Организация (от имени которой возврат) <span className="warehouse-ops-required-star">*</span>
              </label>
                  <select
                value={returnOrganizationId}
                onChange={(e) => setReturnOrganizationId(e.target.value)}
                    className="warehouse-ops-select"
                disabled={opLoading}
              >
                <option value="">— Выберите организацию —</option>
                {(organizationOptions || []).map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                    ))}
                  </select>
                </div>
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Склад списания <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                value={returnWarehouseId}
                onChange={(e) => setReturnWarehouseId(e.target.value)}
                className="warehouse-ops-select"
                disabled={!returnOrganizationId || opLoading}
              >
                <option value="">
                  {returnOrganizationId ? '— Выберите склад —' : '— Сначала выберите организацию —'}
                </option>
                {returnWarehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {warehouseDisplayLabel(w)}
                  </option>
                ))}
              </select>
            </div>
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Поставщик <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                value={returnSupplierId}
                onChange={(e) => setReturnSupplierId(e.target.value)}
                className="warehouse-ops-select"
                disabled={opLoading}
              >
                <option value="">— Выберите поставщика —</option>
                {(suppliers || []).map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name || s.code || s.id}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <p className="warehouse-ops-hint">
            Сканируйте штрихкод (1 скан = 1 шт) или введите артикул / название. Укажите себестоимость в таблице —
            сумма по строкам считается автоматически.
          </p>
          <form onSubmit={(e) => e.preventDefault()} className="warehouse-ops-scan-form warehouse-ops-scan-form--no-btn">
            <div className="warehouse-ops-scan-form-input-wrap">
              <FastScanInput
                inputRef={returnScanInputRef}
                onScan={handleReturnScan}
                onManualQuery={handleReturnManualQuery}
                debounceMs={200}
                manualDebounceMs={400}
                placeholder="Штрихкод, артикул или название"
                disabled={!returnWarehouseId || opLoading}
                onBlur={() => {
                  setTimeout(() => {
                    if (suggestContext === 'return_scan') closeSuggest();
                  }, 150);
                }}
              />
              {suggestOpen && suggestContext === 'return_scan' && (
                <div className="warehouse-ops-suggest warehouse-ops-suggest--anchored">
                  <div className="warehouse-ops-suggest-title">{suggestTitle || 'Выберите товар'}</div>
                  <div className="warehouse-ops-suggest-list">
                    {(suggestList || []).map((p) => (
                      <button
                        key={p.id ?? `${p.sku || ''}-${p.name || ''}`}
                        type="button"
                        className="warehouse-ops-suggest-item"
                        onMouseDown={(ev) => {
                          ev.preventDefault();
                          returnSuppressScanRef.current = true;
                          clearScanField(returnScanInputRef.current);
                          window.setTimeout(() => {
                            returnSuppressScanRef.current = false;
                          }, 500);
                          const fn = suggestOnPickRef.current;
                          closeSuggest();
                          if (typeof fn === 'function') fn(p);
                        }}
                      >
                        <div className="warehouse-ops-suggest-sku">{p.sku || '—'}</div>
                        <div className="warehouse-ops-suggest-name">{p.name || '—'}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </form>

          {lookupError && <div className="warehouse-ops-error">{lookupError}</div>}
          {opMessage && <div className="warehouse-ops-msg success">{opMessage}</div>}

          <div className="warehouse-ops-receipt-list-section">
            <h4 className="warehouse-ops-receipt-list-title">Позиции возврата</h4>
            {returnList.length === 0 ? (
              <p className="warehouse-ops-receipt-list-empty">
                Список пуст. Сканируйте товары или найдите по артикулу / названию.
              </p>
            ) : (
              <>
                <div className="warehouse-ops-receipt-list-wrap">
                  <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table">
                    <thead>
                      <tr>
                        <th>Артикул</th>
                        <th>Товар</th>
                        <th>Кол-во</th>
                        <th>Себестоимость, ₽</th>
                        <th>Сумма, ₽</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {returnList.map((item, index) => {
                        const maxQty = Math.max(1, Number(item.warehouseMaxQty) || 1);
                        const unitCost =
                          item.cost != null && item.cost !== '' ? Number(item.cost) : null;
                        const lineSum =
                          unitCost != null && Number.isFinite(unitCost)
                            ? unitCost * (Number(item.quantity) || 0)
                            : null;
                        return (
                        <tr key={`${item.productId}-${index}`}>
                          <td className="sku-cell">{item.sku}</td>
                          <td className="name-cell">{item.name}</td>
                          <td>
                            <input
                              type="number"
                              min={1}
                                max={maxQty}
                              value={item.quantity}
                                onChange={(e) => updateReturnQuantity(index, e.target.value)}
                              className="warehouse-ops-qty-input small"
                                disabled={opLoading}
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              min={0}
                              step={0.01}
                              placeholder="—"
                              value={item.cost ?? ''}
                                onChange={(e) => updateReturnCost(index, e.target.value)}
                              className="warehouse-ops-cost-input"
                                disabled={opLoading}
                            />
                          </td>
                            <td className="num-cell">{lineSum != null ? formatRub(lineSum) : '—'}</td>
                          <td>
                            <button
                              type="button"
                              className="warehouse-ops-remove-btn"
                                onClick={() => removeFromReturnList(index)}
                              title="Удалить из списка"
                                disabled={opLoading}
                            >
                              ✕
                            </button>
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <p className="warehouse-ops-receipt-cost-hint">
                  Себестоимость записывается в документ возврата и участвует в сумме. Карточка товара не меняется.
                </p>
                <div className="warehouse-ops-receipt-list-actions" style={{ alignItems: 'center', gap: 12 }}>
                  <div className="warehouse-ops-hint" style={{ margin: 0, flex: 1 }}>
                    Итого: {returnListTotals.units} шт
                    {returnListTotals.sumRub > 0 ? ` · ${formatRub(returnListTotals.sumRub)}` : ''}
                  </div>
                  <Button
                    onClick={applyReturnToSupplier}
                    disabled={
                      opLoading ||
                      !returnSupplierId ||
                      !returnOrganizationId ||
                      !returnWarehouseId ||
                      returnList.length === 0
                    }
                  >
                    {opLoading ? 'Оформление…' : 'Оформить возврат'}
                  </Button>
                  <Button variant="secondary" onClick={clearReturnList} disabled={opLoading}>
                    Очистить список
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={customerReturnModalOpen}
        onClose={closeCustomerReturnModal}
        title="Принять возврат на склад"
        size="xl"
        closeOnBackdropClick={!opLoading}
        closeOnEscape={!opLoading}
      >
        <div
          className={`warehouse-ops-panel return-customer-panel${
            suggestOpen && suggestContext === 'customer_return_scan' ? ' customer-return-panel--suggest' : ''
          }`}
          style={{ marginBottom: 0 }}
        >
          <p className="warehouse-ops-hint">
            Сначала выберите организацию и склад приёмки, затем добавьте товары: скан (1 шт) или ввод артикула / названия. Количество укажите в таблице ниже.
          </p>
          <div className="warehouse-ops-return-org-supplier">
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Организация (принимающая возврат) <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                value={customerReturnOrganizationId}
                onChange={e => setCustomerReturnOrganizationId(e.target.value)}
                className="warehouse-ops-select"
                disabled={opLoading}
              >
                <option value="">— Выберите организацию —</option>
                {(organizationOptions || []).map(org => (
                  <option key={org.id} value={org.id}>{org.name}</option>
                ))}
              </select>
            </div>
            <div className="warehouse-ops-receipt-supplier-row">
              <label>
                Склад приёмки <span className="warehouse-ops-required-star">*</span>
              </label>
              <select
                value={customerReturnWarehouseId}
                onChange={(e) => setCustomerReturnWarehouseId(e.target.value)}
                className="warehouse-ops-select"
                disabled={!customerReturnOrganizationId || opLoading}
              >
                <option value="">
                  {customerReturnOrganizationId ? '— Выберите склад —' : '— Сначала выберите организацию —'}
                </option>
                {customerReturnWarehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {warehouseDisplayLabel(w)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <p className="warehouse-ops-hint">
            Сканируйте штрихкод (1 скан = 1 шт) или введите артикул / название для выбора из списка.
          </p>
          <form onSubmit={(e) => e.preventDefault()} className="warehouse-ops-scan-form warehouse-ops-scan-form--no-btn">
            <div className="warehouse-ops-scan-form-input-wrap">
              <FastScanInput
                inputRef={customerReturnScanInputRef}
                onScan={handleCustomerReturnScan}
                onManualQuery={handleCustomerReturnManualQuery}
                debounceMs={200}
                manualDebounceMs={400}
                placeholder="Штрихкод, артикул или название"
                disabled={!customerReturnWarehouseId}
                onBlur={() => {
                  setTimeout(() => {
                    if (suggestContext === 'customer_return_scan') closeSuggest();
                  }, 150);
                }}
              />
              {suggestOpen && suggestContext === 'customer_return_scan' && (
                <div className="warehouse-ops-suggest warehouse-ops-suggest--anchored">
                  <div className="warehouse-ops-suggest-title">{suggestTitle || 'Выберите товар'}</div>
                  <div className="warehouse-ops-suggest-list">
                    {(suggestList || []).map((p) => (
                      <button
                        key={p.id ?? `${p.sku || ''}-${p.name || ''}`}
                        type="button"
                        className="warehouse-ops-suggest-item"
                        onMouseDown={(ev) => {
                          ev.preventDefault();
                          customerReturnSuppressScanRef.current = true;
                          clearScanField(customerReturnScanInputRef.current);
                          window.setTimeout(() => {
                            customerReturnSuppressScanRef.current = false;
                          }, 500);
                          const fn = suggestOnPickRef.current;
                          closeSuggest();
                          if (typeof fn === 'function') fn(p);
                        }}
                      >
                        <div className="warehouse-ops-suggest-sku">{p.sku || '—'}</div>
                        <div className="warehouse-ops-suggest-name">{p.name || '—'}</div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </form>

          {lookupError && <div className="warehouse-ops-error">{lookupError}</div>}
          {opMessage && <div className="warehouse-ops-msg success">{opMessage}</div>}

          <div className="warehouse-ops-receipt-list-section">
            <h4 className="warehouse-ops-receipt-list-title">Список товаров для приёмки на склад</h4>
            {customerReturnList.length === 0 ? (
              <p className="warehouse-ops-receipt-list-empty">Список пуст. Сканируйте товары или найдите по артикулу / названию.</p>
            ) : (
              <>
                <div className="warehouse-ops-receipt-list-wrap">
                  <table className="warehouse-ops-receipt-list-table warehouse-ops-receipt-list-table--line-items table">
                    <thead>
                      <tr>
                        <th>Артикул</th>
                        <th>Товар</th>
                        {customerReturnAddresses.enabled ? <th>Ячейка</th> : null}
                        <th>Кол-во</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {customerReturnList.map((item, index) => {
                        const cellCode = customerReturnAddresses.enabled
                          ? customerReturnAssignedCode(item.productId)
                          : null;
                        return (
                        <tr key={`${item.productId}-${index}`}>
                          <td className="sku-cell">{item.sku}</td>
                          <td className="name-cell">{item.name}</td>
                          {customerReturnAddresses.enabled ? (
                            <td>
                              <ReceiptAssignCell
                                warehouseId={customerReturnWarehouseId}
                                productId={item.productId}
                                address={cellCode}
                                onAssigned={customerReturnAddresses.reload}
                              />
                            </td>
                          ) : null}
                          <td>
                            <input
                              type="number"
                              min={1}
                              value={item.quantity}
                              onChange={e => updateCustomerReturnQuantity(index, e.target.value)}
                              className="warehouse-ops-qty-input small"
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="warehouse-ops-remove-btn"
                              onClick={() => removeFromCustomerReturnList(index)}
                              title="Удалить из списка"
                            >
                              ✕
                            </button>
                          </td>
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <div className="warehouse-ops-receipt-list-actions">
                  <Button
                    onClick={applyCustomerReturnToWarehouse}
                    disabled={opLoading || !customerReturnWarehouseId}
                  >
                    {opLoading ? 'Оформление…' : 'Оформить возврат на склад'}
                  </Button>
                  <Button variant="secondary" onClick={clearCustomerReturnList} disabled={opLoading}>
                    Очистить список
                  </Button>
                </div>
              </>
            )}
          </div>
        </div>
      </Modal>

      {mode === MODE_TABLE && null}

      <LinkBarcodeToProductModal
        isOpen={linkBarcodeModalOpen}
        onClose={closeLinkBarcodeModal}
        barcode={linkBarcodeScanned}
        products={products}
        onLinked={handleLinkBarcodeLinked}
      />
    </div>
  );
}

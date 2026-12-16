/**
 * Вкладка «Упаковка» поставки FBO: грузоместа и сканирование.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fboSuppliesApi } from '../../services/fboSupplies.api';
import { purchasesApi } from '../../services/purchases.api';
import { Button } from '../../components/common/Button/Button';
import { OrderLabelIcon } from '../../components/common/OrderLabelIcon/OrderLabelIcon';
import { Modal } from '../../components/common/Modal/Modal';
import { BarcodeScanField } from '../../components/common/BarcodeScanField/BarcodeScanField';
import { playEventSound, SOUND_EVENTS } from '../../utils/soundSettings';
import { useChestnyZnakEnabled } from '../../hooks/useChestnyZnakEnabled.js';
import { FboSupplyPackingRemoveModal } from './FboSupplyPackingRemoveModal.jsx';
import { FboCargoContentMeta } from './FboCargoContentMeta.jsx';
import { FboCargoUnitKind } from './FboCargoUnitKind.jsx';
import { FboCargoBarcodeEdit } from './FboCargoBarcodeEdit.jsx';
import { FboTransportCargoes } from './FboTransportCargoes.jsx';
import {
  cargoWeightExceededMessage,
  cargoWeightSummary,
  formatCargoBarcodeLabel,
  isWbCargoQrPayload,
  fmtVolumeL,
  fmtWeightG,
  humanizeWbCargoQrInText,
} from './fboPackingFormat.js';
import {
  buildStatsMap,
  isSupplyItemPackingComplete,
  sortSupplyItemsForPacking,
} from './fboSupplyPackingSort.js';
import {
  filterSupplyItemsByQuery,
  normalizeProductSearchQuery,
  supplyItemMatchesQuery,
} from '../../utils/productSearch';
import { ozonPlacementZoneLabel } from '../../constants/ozonPlacementZones';
import { FboSupplyItemPackingCell } from './FboSupplyItemPackingCell.jsx';
import { fboBoxPrintKind } from '../../utils/labelPrinterSettings.js';
import {
useProductLabelPrint,
  canUsePrintHelper,
  resolvePrintHelperUrl,
} from '../../hooks/useProductLabelPrint.js';
import { appConfirm } from '../../utils/uiFeedback.js';
import { useToastMessage } from '../../context/UiFeedbackContext.jsx';
import { useProductAddresses } from '../../hooks/useProductAddresses';
import { CollectItemDetails } from './FboSupplyCollect.jsx';
import '../Assembly/Assembly.css';
import {
  FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK,
  FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK,
  parseClientFboSupplyProgressMode,
} from '../../utils/profileFlags.js';

/** Лимит сервера на одно создание грузомест в Ozon. */
const OZON_CARGO_CREATE_MAX = 30;
const NO_CATEGORY_VALUE = '__none__';

const EMPTY_EXPRESS_FOCUS_ITEM = {
  productName: '—',
  sku: '—',
  barcode: '—',
  collected: '—',
  planned: '—',
  remaining: null,
  displayAttributeValue: '—',
  isKit: false,
  inStock: null,
  sourceOnHand: null,
  productId: null,
};

function expressPurchaseStorageKey(supplyId) {
  return `fbo-express-purchase:${supplyId}`;
}

function expressModeStorageKey(supplyId) {
  return `fbo-express-mode:${supplyId}`;
}

function formatExpressPurchaseOption(p) {
  const supplier = p?.supplier_name || 'Без поставщика';
  const exp = Math.max(0, Number(p?.expected_total) || 0);
  const rec = Math.max(0, Number(p?.received_total) || 0);
  const left = Math.max(0, exp - rec);
  const wh = p?.warehouse_name ? ` · ${p.warehouse_name}` : '';
  return `№${p.id} · ${supplier} · осталось ${left} шт.${wh}`;
}

function CargoActionsMenu({
  isOzon,
  isWb,
  isYm,
  scanLoading,
  creatingOnOzon,
  syncingFromOzon,
  printingLabels,
  hasCargo,
  ozonCreateCount,
  onOzonCreateCountChange,
  ozonCreatePrint,
  onOzonCreatePrintChange,
  onCreateOnOzon,
  onSyncFromOzon,
  onPrintLabels,
  onPrintYmLabels,
}) {
  const rootRef = useRef(null);
  const [open, setOpen] = useState(false);
  const busy = Boolean(creatingOnOzon) || syncingFromOzon || printingLabels;

  useEffect(() => {
    if (!open) return undefined;
    const onPointer = (event) => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const run = (action) => {
    setOpen(false);
    action();
  };

  const label = creatingOnOzon
    ? 'Ozon…'
    : syncingFromOzon
      ? 'Загрузка…'
      : printingLabels
        ? 'Печать…'
        : 'Грузоместа';

  const itemDisabled = scanLoading || busy;

  return (
    <div className="fbo-cargo-menu" ref={rootRef}>
      <Button
        type="button"
        variant="secondary"
        disabled={scanLoading || busy}
        aria-haspopup="menu"
        aria-expanded={open}
        className="fbo-cargo-menu__toggle"
        onClick={() => setOpen((value) => !value)}
      >
        {label}
        <span className="fbo-cargo-menu__caret" aria-hidden="true" />
      </Button>
      {open ? (
        <div className="fbo-cargo-menu__panel" role="menu">
          {isOzon ? (
            <>
              <div className="fbo-cargo-menu__opts">
                <label className="fbo-ozon-create-opts__count" title="Сколько грузомест создать на Ozon за раз">
                  Кол-во
                  <input
                    type="number"
                    min={1}
                    max={OZON_CARGO_CREATE_MAX}
                    step={1}
                    value={ozonCreateCount}
                    disabled={Boolean(creatingOnOzon)}
                    onChange={(event) => onOzonCreateCountChange(event.target.value.replace(/[^\d]/g, ''))}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.preventDefault();
                    }}
                  />
                </label>
                <label
                  className="fbo-ozon-create-opts__print"
                  title="После создания сразу получить этикетки новых грузомест и отправить на печать"
                >
                  <input
                    type="checkbox"
                    checked={ozonCreatePrint}
                    disabled={Boolean(creatingOnOzon)}
                    onChange={(event) => onOzonCreatePrintChange(event.target.checked)}
                  />
                  Печать этикеток после создания
                </label>
              </div>
              <button
                type="button"
                role="menuitem"
                className="fbo-cargo-menu__item"
                disabled={itemDisabled}
                onClick={() => run(() => onCreateOnOzon('box'))}
              >
                Короб на Ozon
              </button>
              <button
                type="button"
                role="menuitem"
                className="fbo-cargo-menu__item"
                disabled={itemDisabled}
                onClick={() => run(() => onCreateOnOzon('pallet'))}
              >
                Паллета на Ozon
              </button>
              <div className="fbo-cargo-menu__sep" />
              <button
                type="button"
                role="menuitem"
                className="fbo-cargo-menu__item"
                disabled={itemDisabled}
                onClick={() => run(onSyncFromOzon)}
              >
                Подтянуть из Ozon
              </button>
            </>
          ) : null}
          {isWb ? (
            <button
              type="button"
              role="menuitem"
              className="fbo-cargo-menu__item"
              disabled={scanLoading || printingLabels || !hasCargo}
              title="QR-этикетки коробов WB: в коде полный $Ts, на печати — номер короба"
              onClick={() => run(onPrintLabels)}
            >
              Печать этикеток
            </button>
          ) : null}
          {isYm ? (
            <button
              type="button"
              role="menuitem"
              className="fbo-cargo-menu__item"
              disabled={scanLoading || printingLabels}
              title="Скачать ярлыки грузомест, созданные в кабинете Маркета, и отправить на печать"
              onClick={() => run(onPrintYmLabels)}
            >
              Ярлыки Маркета
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function cargoContentMatchesQuery(line, query) {
  return supplyItemMatchesQuery(
    {
      productName: line?.productName,
      name: line?.productName,
      sku: line?.sku,
      barcode: line?.barcode || line?.productBarcode,
    },
    query
  );
}

function cargoMatchesProductQuery(cargo, query) {
  if (!normalizeProductSearchQuery(query)) return true;
  return (cargo?.contents || []).some((line) => cargoContentMatchesQuery(line, query));
}

function fmtDt(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function placementKindLabel(lineOrItem) {
  if (!lineOrItem) return '—';
  const raw =
    lineOrItem.placementKindLabel ||
    ozonPlacementZoneLabel(
      lineOrItem.placementZone ?? lineOrItem.supplyPlacementZone,
      lineOrItem.ozonTags ?? lineOrItem.supplyOzonTags
    );
  if (raw === 'Сортируемый') return 'Сорт.';
  if (raw === 'Несортируемый') return 'Несорт';
  return raw;
}

function resolveCargoPrintKind(cargoUnits, cargoIds, marketplace = 'ozon') {
  const idSet = new Set((cargoIds || []).map(String));
  const matched = (cargoUnits || []).filter(
    (c) => idSet.has(String(c.id)) || idSet.has(String(c.barcode)) || idSet.has(String(c.cargoUnitId))
  );
  const boxKind = fboBoxPrintKind(marketplace);
  if (!matched.length) return boxKind;
  const kinds = new Set(matched.map((c) => (c.cargoKind === 'pallet' ? 'pallet' : 'box')));
  if (kinds.size === 1 && kinds.has('pallet')) return 'pallet';
  if (kinds.size === 1) return boxKind;
  // Смешанная печать — печатаем пачками по типу ниже; здесь fallback.
  return boxKind;
}

export function FboSupplyPacking({
  supplyId,
  marketplace = 'ozon',
  supplyItems = [],
  packing,
  onPackingChange,
  onBreakdownClick,
  onItemQuantitySaved,
  itemSearchQuery = '',
  onItemSearchQueryChange,
  printHelperUrl = '',
  /** packing — обычная упаковка; express — приёмка+сборка+упаковка+этикетка за один скан */
  mode = 'packing',
  onSupplyStatusChange,
  /** Склад списания поставки — для фильтра закупок в экспрессе */
  deductionWarehouseId = null,
  /** Если списание со склада включено — в экспрессе нужна закупка для приёмки */
  deductStock = true,
}) {
  const isExpress = mode === 'express';
  const [scanLoading, setScanLoading] = useState(false);
  const { enabled: chestnyZnakEnabled } = useChestnyZnakEnabled();
  const [scanError, setScanError] = useState(null);
  const [scanMsg, setScanMsg] = useState(null);
  const [activeCargoUnitId, setActiveCargoUnitId] = useState(null);
  const [removeModalOpen, setRemoveModalOpen] = useState(false);
  const [creatingOnOzon, setCreatingOnOzon] = useState(null);
  const [ozonCreateCount, setOzonCreateCount] = useState('1');
  const [ozonCreatePrint, setOzonCreatePrint] = useState(true);
  const [syncingFromOzon, setSyncingFromOzon] = useState(false);
  const [printingLabels, setPrintingLabels] = useState(false);
  const [newCargoMode, setNewCargoMode] = useState(false);
  const [weightWarning, setWeightWarning] = useState(null);
  const [placementWarning, setPlacementWarning] = useState(null);
  const [overageConfirm, setOverageConfirm] = useState(null);
  const [overageConfirmBusy, setOverageConfirmBusy] = useState(false);
  /** Экспресс: какие грузоместа раскрыты в списке. */
  const [openExpressCargoIds, setOpenExpressCargoIds] = useState(() => new Set());
  const [categoryFilter, setCategoryFilter] = useState('');
  const [expressPurchases, setExpressPurchases] = useState([]);
  const [expressPurchasesLoading, setExpressPurchasesLoading] = useState(false);
  const [expressPurchasesError, setExpressPurchasesError] = useState(null);
  const [expressPurchaseId, setExpressPurchaseId] = useState('');
  const [expressFocus, setExpressFocus] = useState(null);
  const expressAddressIds = useMemo(() => {
    const item = expressFocus?.item;
    if (!isExpress || !item) return [];
    const ids = [];
    if (item.productId) ids.push(item.productId);
    for (const component of item.kitComponents || []) {
      if (component.productId) ids.push(component.productId);
    }
    return ids;
  }, [isExpress, expressFocus]);
  const expressAddresses = useProductAddresses(expressAddressIds, {
    warehouseId: deductionWarehouseId,
  });
  /** null — ещё не знаем; collect_pack — приёмка уже отдельно, закупка не нужна. */
  const [expressProgressMode, setExpressProgressMode] = useState(null);
  const expressCollectPackOnly = expressProgressMode === FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK;
  const expressNeedsPurchase =
    isExpress && deductStock && expressProgressMode != null && !expressCollectPackOnly;
  const scanLoadingRef = useRef(false);
  const { printProductLabel, printing: labelPrinting, setError: setPrintHookError } =
    useProductLabelPrint(printHelperUrl);

  scanLoadingRef.current = scanLoading;

  const statsByItemId = useMemo(
    () => buildStatsMap(packing?.itemStats),
    [packing?.itemStats]
  );

  const sortedSupplyItems = useMemo(
    () => sortSupplyItemsForPacking(supplyItems, statsByItemId),
    [supplyItems, statsByItemId]
  );

  const selectedExpressPurchase = useMemo(() => {
    if (!isExpress || !expressNeedsPurchase || !expressPurchaseId) return null;
    return expressPurchases.find((p) => String(p.id) === String(expressPurchaseId)) || null;
  }, [isExpress, expressNeedsPurchase, expressPurchaseId, expressPurchases]);

  const expressSupplierId = useMemo(() => {
    const raw = selectedExpressPurchase?.supplier_id;
    if (raw == null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }, [selectedExpressPurchase]);

  const supplierScopedItems = useMemo(() => {
    if (!isExpress || expressSupplierId == null) return sortedSupplyItems;
    return sortedSupplyItems.filter((it) => Number(it.supplierId) === expressSupplierId);
  }, [isExpress, expressSupplierId, sortedSupplyItems]);

  const categoryOptions = useMemo(() => {
    const map = new Map();
    let hasNone = false;
    for (const it of supplierScopedItems) {
      const id = it.productCategoryId;
      if (id == null) {
        hasNone = true;
        continue;
      }
      if (!map.has(id)) {
        map.set(id, it.productCategoryName || `Категория #${id}`);
      }
    }
    const opts = [...map.entries()]
      .map(([id, name]) => ({ value: String(id), label: name }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
    if (hasNone) {
      opts.push({ value: NO_CATEGORY_VALUE, label: 'Без категории' });
    }
    return opts;
  }, [supplierScopedItems]);

  useEffect(() => {
    if (!categoryFilter) return;
    if (!categoryOptions.some((opt) => opt.value === categoryFilter)) {
      setCategoryFilter('');
    }
  }, [categoryFilter, categoryOptions]);

  const filteredSupplyItems = useMemo(() => {
    let list = supplierScopedItems;
    if (categoryFilter) {
      list = list.filter((it) => {
        if (categoryFilter === NO_CATEGORY_VALUE) return it.productCategoryId == null;
        return String(it.productCategoryId) === categoryFilter;
      });
    }
    return filterSupplyItemsByQuery(list, itemSearchQuery);
  }, [supplierScopedItems, itemSearchQuery, categoryFilter]);

  /** Экспресс: только то, что ещё нужно отсканировать (план ≠ упаковано). */
  const expressPendingItems = useMemo(
    () =>
      filteredSupplyItems.filter(
        (it) => !isSupplyItemPackingComplete(statsByItemId.get(String(it.id)), it)
      ),
    [filteredSupplyItems, statsByItemId]
  );

  const itemSearchActive = Boolean(normalizeProductSearchQuery(itemSearchQuery));
  const expressSupplierFilterActive = isExpress && expressSupplierId != null;
  const expressFilterActive = Boolean(categoryFilter) || itemSearchActive || expressSupplierFilterActive;

  const cargoUnits = packing?.cargoUnits || [];
  const ozonMeta = packing?.ozonMeta;

  const sortedCargoUnits = useMemo(() => {
    if (!activeCargoUnitId) return cargoUnits;
    return [...cargoUnits].sort((a, b) => {
      const aActive = String(a.id) === String(activeCargoUnitId);
      const bActive = String(b.id) === String(activeCargoUnitId);
      if (aActive && !bActive) return -1;
      if (!aActive && bActive) return 1;
      return Number(a.id) - Number(b.id);
    });
  }, [cargoUnits, activeCargoUnitId]);

  const visibleCargoUnits = useMemo(() => {
    if (!itemSearchActive) return sortedCargoUnits;
    return sortedCargoUnits.filter((cargo) => cargoMatchesProductQuery(cargo, itemSearchQuery));
  }, [sortedCargoUnits, itemSearchActive, itemSearchQuery]);

  const expressCargoFeed = useMemo(() => {
    const list = [...cargoUnits].sort((a, b) => Number(a.id) - Number(b.id));
    if (!itemSearchActive) return list;
    return list.filter((cargo) => cargoMatchesProductQuery(cargo, itemSearchQuery));
  }, [cargoUnits, itemSearchActive, itemSearchQuery]);

  useEffect(() => {
    if (!isExpress || !supplyId) {
      setExpressProgressMode(null);
      return undefined;
    }
    let stored = '';
    try {
      stored = String(sessionStorage.getItem(expressModeStorageKey(supplyId)) || '');
    } catch {
      stored = '';
    }
    if (
      stored === FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK ||
      stored === FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK
    ) {
      setExpressProgressMode(stored);
      return undefined;
    }
    let cancelled = false;
    fboSuppliesApi
      .getProgressNorms()
      .then((data) => {
        if (cancelled) return;
        setExpressProgressMode(parseClientFboSupplyProgressMode(data?.fboSupplyProgressMode));
      })
      .catch(() => {
        if (!cancelled) setExpressProgressMode(FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK);
      });
    return () => {
      cancelled = true;
    };
  }, [isExpress, supplyId]);

  useEffect(() => {
    if (!isExpress || !supplyId || !expressNeedsPurchase) {
      setExpressPurchases([]);
      setExpressPurchaseId('');
      setExpressPurchasesError(null);
      return undefined;
    }
    let cancelled = false;
    setExpressPurchasesLoading(true);
    setExpressPurchasesError(null);
    (async () => {
      try {
        const rows = await purchasesApi.list({ activeOnly: true, limit: 200 });
        const list = Array.isArray(rows) ? rows : [];
        const whId =
          deductionWarehouseId != null && deductionWarehouseId !== ''
            ? Number(deductionWarehouseId)
            : null;
        const filtered = list.filter((p) => {
          if (String(p?.status || '') !== 'open') return false;
          const exp = Math.max(0, Number(p?.expected_total) || 0);
          const rec = Math.max(0, Number(p?.received_total) || 0);
          if (exp <= rec) return false;
          if (Number.isFinite(whId) && whId > 0) {
            return Number(p?.warehouse_id) === whId;
          }
          return true;
        });
        if (cancelled) return;
        setExpressPurchases(filtered);
        let stored = '';
        try {
          stored = String(sessionStorage.getItem(expressPurchaseStorageKey(supplyId)) || '');
        } catch {
          stored = '';
        }
        const stillOk = filtered.some((p) => String(p.id) === stored);
        setExpressPurchaseId(stillOk ? stored : '');
      } catch (e) {
        if (cancelled) return;
        setExpressPurchases([]);
        setExpressPurchaseId('');
        setExpressPurchasesError(
          e?.response?.data?.message || e?.message || 'Не удалось загрузить закупки'
        );
      } finally {
        if (!cancelled) setExpressPurchasesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isExpress, supplyId, deductionWarehouseId, expressNeedsPurchase]);

  useEffect(() => {
    if (!isExpress || !supplyId) return;
    try {
      if (expressPurchaseId) {
        sessionStorage.setItem(expressPurchaseStorageKey(supplyId), String(expressPurchaseId));
      } else {
        sessionStorage.removeItem(expressPurchaseStorageKey(supplyId));
      }
    } catch {
      /* ignore */
    }
  }, [isExpress, supplyId, expressPurchaseId]);

  useEffect(() => {
    if (!cargoUnits.length) {
      setActiveCargoUnitId(null);
      return;
    }
    const stillValid =
      activeCargoUnitId != null &&
      cargoUnits.some((c) => String(c.id) === String(activeCargoUnitId));
    if (!stillValid) {
      setActiveCargoUnitId(cargoUnits[cargoUnits.length - 1]?.id ?? null);
    }
  }, [cargoUnits, activeCargoUnitId]);

  useEffect(() => {
    if (!isExpress || activeCargoUnitId == null) return;
    const key = String(activeCargoUnitId);
    setOpenExpressCargoIds((prev) => {
      if (prev.size === 1 && prev.has(key)) return prev;
      return new Set([key]);
    });
  }, [isExpress, activeCargoUnitId]);

  const sendExpressPrint = useCallback(
    async (printInfo) => {
      if (!printInfo?.productId) return;
      const copies = Math.max(1, Math.min(99, Number(printInfo.copies) || 1));
      const helperUrl = resolvePrintHelperUrl(printHelperUrl);
      if (canUsePrintHelper(helperUrl) && copies === 1) {
        const ok = await printProductLabel(printInfo.productId, {
          copies,
          marketplace: printInfo.marketplace || marketplace || undefined,
          allowBrowserFallback: false,
        });
        if (!ok) {
          setScanError(
            'Print Helper не ответил. Проверьте помощник печати или напечатайте этикетку на вкладке «Сборка».'
          );
        }
        return;
      }
      await printProductLabel(printInfo.productId, {
        copies,
        marketplace: printInfo.marketplace || marketplace || undefined,
      });
    },
    [marketplace, printHelperUrl, printProductLabel]
  );

  const applyScanResult = useCallback(
    async (data, { scannedAsNewCargo = false } = {}) => {
      if (data?.action === 'ignored_duplicate') {
        setScanMsg(data.message || 'Этот КИ уже в поставке');
        playEventSound(SOUND_EVENTS.scan_error);
        if (data?.packing) {
          onPackingChange(data.packing, {
            supplyStatus: data.supplyStatus,
            packingAllMatch: data.packingAllMatch,
            statusReverted: data.statusReverted,
            lastPackAt: data.lastPackAt ?? null,
          });
        }
        return;
      }
      if (data?.activeCargoUnitId != null) {
        setActiveCargoUnitId(data.activeCargoUnitId);
      }
      if (scannedAsNewCargo && (data?.action === 'cargo_created' || data?.action === 'cargo_selected')) {
        setNewCargoMode(false);
      }
      if (data?.packing) {
        onPackingChange(data.packing, {
          supplyStatus: data.supplyStatus,
          packingAllMatch: data.packingAllMatch,
          statusReverted: data.statusReverted,
          lastPackAt: data.lastPackAt ?? null,
        });
        if (data.statusReverted) {
          setScanMsg('Статус сброшен в «Новая»: сборка не совпадает с планом');
        }
        const nextActiveId = data.activeCargoUnitId ?? activeCargoUnitId;
        const nextActive = (data.packing.cargoUnits || []).find(
          (c) => String(c.id) === String(nextActiveId)
        );
        setWeightWarning(data?.weightWarning || cargoWeightExceededMessage(nextActive) || null);
      } else {
        setWeightWarning(data?.weightWarning || null);
      }
      if (data?.supplyStatus != null || data?.lastCollectAt != null) {
        onSupplyStatusChange?.(data.supplyStatus, {
          lastCollectAt: data.lastCollectAt ?? null,
        });
      }
      if (!data?.statusReverted) {
        setScanMsg(data?.message || 'Готово');
      }
      if (isExpress && data?.collect?.item) {
        setExpressFocus({
          item: data.collect.item,
          label: data.action === 'kit_progress' ? 'Комплектующая' : 'Собрано и упаковано',
          quantityInCargo: data.quantityInCargo ?? null,
        });
      }
      playEventSound(SOUND_EVENTS.scan_ok);
      if (isExpress && data?.action === 'kit_progress') {
        // Комплектующая принята — этикетка и упаковка после полного набора комплекта.
        return;
      }
      if (isExpress && data?.action === 'express_packed' && data?.print?.productId) {
        await sendExpressPrint(data.print);
      }
      if (isExpress && data?.received && data?.receive?.purchaseId) {
        const pid = Number(data.receive.purchaseId);
        setExpressPurchases((prev) =>
          (Array.isArray(prev) ? prev : []).map((p) => {
            if (Number(p.id) !== pid) return p;
            const rec = Math.max(0, Number(p.received_total) || 0) + 1;
            const exp = Math.max(0, Number(p.expected_total) || 0);
            return { ...p, received_total: rec, expected_total: exp };
          })
        );
      }
    },
    [activeCargoUnitId, onPackingChange, onSupplyStatusChange, isExpress, sendExpressPrint]
  );

  const handleScan = useCallback(
    async (raw, { allowOverage = false, scanMode } = {}) => {
      const trimmed = (raw || '').trim();
      if (trimmed.length < 2 || scanLoadingRef.current) return;
      const mode = scanMode === 'cargo' || scanMode === 'product'
        ? scanMode
        : newCargoMode
          ? 'cargo'
          : 'product';
      setScanError(null);
      setScanMsg(null);
      setWeightWarning(null);
      setPlacementWarning(null);
      setPrintHookError?.(null);
      setScanLoading(true);
      try {
        const scanPayload = {
          barcode: trimmed,
          activeCargoUnitId,
          scanMode: mode,
          ...(allowOverage ? { allowOverage: true } : {}),
          ...(isExpress && expressPurchaseId && Number(expressPurchaseId) > 0
            ? { purchaseId: Number(expressPurchaseId) }
            : {}),
          ...(isExpress && expressProgressMode ? { expressMode: expressProgressMode } : {}),
        };
        const data = isExpress
          ? await fboSuppliesApi.expressScan(supplyId, scanPayload)
          : await fboSuppliesApi.packingScan(supplyId, scanPayload);
        await applyScanResult(data, { scannedAsNewCargo: mode === 'cargo' });
      } catch (e) {
        playEventSound(SOUND_EVENTS.scan_error);
        const payload = e.response?.data || {};
        const msg = payload.message || e.message || 'Ошибка сканирования';
        if (
          (payload.code === 'CARGO_BARCODE_IS_PRODUCT' ||
            payload.code === 'PRODUCT_SCANNED_WITHOUT_CARGO') &&
          mode === 'cargo'
        ) {
          setNewCargoMode(false);
        }
        if (
          e.response?.status === 409 &&
          (payload.code === 'PACKING_OVERAGE' || payload.code === 'COLLECT_OVERAGE')
        ) {
          setOverageConfirm({
            barcode: trimmed,
            message: msg,
            productName: payload.productName || payload.name || null,
            planned: payload.planned,
            packed: payload.packed ?? payload.collected,
            sku: payload.sku || null,
          });
          setScanError(null);
          setPlacementWarning(null);
        } else if (e.response?.status === 409 && payload.code === 'PLACEMENT_ZONE_CONFLICT') {
          setPlacementWarning(msg);
          setScanError(null);
        } else {
          setScanError(msg);
          setPlacementWarning(null);
        }
      } finally {
        setScanLoading(false);
      }
    },
    [
      supplyId,
      activeCargoUnitId,
      newCargoMode,
      applyScanResult,
      isExpress,
      expressPurchaseId,
      expressProgressMode,
      setPrintHookError,
    ]
  );

  const handleConfirmOverage = async () => {
    if (!overageConfirm?.barcode || overageConfirmBusy) return;
    setOverageConfirmBusy(true);
    setScanError(null);
    try {
      const scanPayload = {
        barcode: overageConfirm.barcode,
        activeCargoUnitId,
        scanMode: 'product',
        allowOverage: true,
        ...(isExpress && expressPurchaseId && Number(expressPurchaseId) > 0
          ? { purchaseId: Number(expressPurchaseId) }
          : {}),
        ...(isExpress && expressProgressMode ? { expressMode: expressProgressMode } : {}),
      };
      const data = isExpress
        ? await fboSuppliesApi.expressScan(supplyId, scanPayload)
        : await fboSuppliesApi.packingScan(supplyId, scanPayload);
      setOverageConfirm(null);
      await applyScanResult(data);
    } catch (e) {
      playEventSound(SOUND_EVENTS.scan_error);
      setScanError(e.response?.data?.message || e.message || 'Не удалось добавить товар');
      setOverageConfirm(null);
    } finally {
      setOverageConfirmBusy(false);
    }
  };

  const handleCancelOverage = () => {
    if (overageConfirmBusy) return;
    setOverageConfirm(null);
    setScanMsg('Лишний товар не добавлен');
  };

  const handleNewCargoMode = () => {
    setScanError(null);
    if (newCargoMode) {
      setNewCargoMode(false);
      setScanMsg(null);
      return;
    }
    setNewCargoMode(true);
    setScanMsg('Отсканируйте штрихкод коробки или паллеты');
  };

  const handleSelectCargo = (cargoId) => {
    setNewCargoMode(false);
    setActiveCargoUnitId(cargoId);
  };

  const handleCreateOnOzon = async (cargoKind = 'box') => {
    const count = Math.min(OZON_CARGO_CREATE_MAX, Math.max(1, parseInt(ozonCreateCount, 10) || 1));
    setOzonCreateCount(String(count));
    setCreatingOnOzon(cargoKind);
    setScanError(null);
    setScanMsg(null);
    try {
      const data = await fboSuppliesApi.createOzonCargoUnits(supplyId, { count, cargoKind });
      if (data?.packing) {
        onPackingChange(
          { ...data.packing, ozonMeta: data.ozonMeta ?? data.packing.ozonMeta },
          {
            ozonMeta: data.ozonMeta,
          }
        );
        if (data.created?.length) {
          const last = data.created[data.created.length - 1];
          if (last?.cargoUnitId) setActiveCargoUnitId(last.cargoUnitId);
        }
      }
      const createdMsg = data?.message || 'Грузоместо создано на Ozon';
      setScanMsg(createdMsg);
      playEventSound(SOUND_EVENTS.scan_ok);
      const createdIds = (data?.createdCargoIds || []).map(String).filter(Boolean);
      if (ozonCreatePrint && createdIds.length) {
        setPrintingLabels(true);
        setScanMsg(`${createdMsg} Получаем этикетки у Ozon…`);
        try {
          const res = await fboSuppliesApi.printCargoLabels(supplyId, createdIds, {
            kind: cargoKind === 'pallet' ? 'pallet' : fboBoxPrintKind(marketplace),
            marketplace,
            printHelperUrl,
          });
          setScanMsg(
            `${createdMsg} ${
              res?.via === 'helper'
                ? 'Этикетки отправлены на принтер.'
                : res?.opened === false
                  ? 'Этикетки скачаны файлом PDF.'
                  : 'Этикетки отправлены на печать.'
            }`
          );
        } catch (pe) {
          setScanError(
            `Грузоместа созданы, но этикетки не получены: ${
              pe.message || 'ошибка'
            }. Напечатайте этикетку с карточки грузоместа.`
          );
        } finally {
          setPrintingLabels(false);
        }
      }
    } catch (e) {
      playEventSound(SOUND_EVENTS.scan_error);
      setScanError(e.response?.data?.message || e.message || 'Не удалось создать грузоместо на Ozon');
    } finally {
      setCreatingOnOzon(null);
    }
  };

  const handleSyncFromOzon = async () => {
    setSyncingFromOzon(true);
    setScanError(null);
    setScanMsg(null);
    try {
      const data = await fboSuppliesApi.syncOzonCargoUnits(supplyId);
      if (data?.packing) {
        onPackingChange(
          { ...data.packing, ozonMeta: data.ozonMeta ?? data.packing.ozonMeta },
          { ozonMeta: data.ozonMeta }
        );
        const lastNew = (data.created || []).filter((c) => !c.existed).pop();
        if (lastNew?.cargoUnitId) setActiveCargoUnitId(lastNew.cargoUnitId);
      }
      setScanMsg(data?.message || 'Грузоместа синхронизированы из Ozon');
      playEventSound(SOUND_EVENTS.scan_ok);
    } catch (e) {
      playEventSound(SOUND_EVENTS.scan_error);
      setScanError(e.response?.data?.message || e.message || 'Не удалось подтянуть грузоместа из Ozon');
    } finally {
      setSyncingFromOzon(false);
    }
  };

  const handlePrintCargoLabels = async (cargoIds, e) => {
    e?.stopPropagation?.();
    const ids = (cargoIds || []).filter(Boolean);
    if (!ids.length) return;
    setPrintingLabels(true);
    setScanError(null);
    const waitingMsg =
      marketplace === 'wb'
        ? `Печатаем QR-этикетки (${ids.length})…`
        : `Печатаем этикетки (${ids.length})…`;
    setScanMsg(waitingMsg);
    try {
      const boxes = [];
      const pallets = [];
      for (const id of ids) {
        const unit = cargoUnits.find(
          (c) => String(c.id) === String(id) || String(c.barcode) === String(id) || String(c.cargoUnitId) === String(id)
        );
        if (unit?.cargoKind === 'pallet') pallets.push(id);
        else boxes.push(id);
      }
      // Короба и паллеты — параллельно (разные принтеры), иначе ждать Ozon дважды подряд.
      const boxKind = fboBoxPrintKind(marketplace);
      if (!boxes.length && !pallets.length) {
        await fboSuppliesApi.printCargoLabels(supplyId, ids, {
          kind: resolveCargoPrintKind(cargoUnits, ids, marketplace),
          marketplace,
          printHelperUrl,
        });
      } else {
        await Promise.all([
          boxes.length
            ? fboSuppliesApi.printCargoLabels(supplyId, boxes, {
                kind: boxKind,
                marketplace,
                printHelperUrl,
              })
            : null,
          pallets.length
            ? fboSuppliesApi.printCargoLabels(supplyId, pallets, {
                kind: 'pallet',
                marketplace,
                printHelperUrl,
              })
            : null,
        ]);
      }
      setScanMsg(`Этикетки отправлены: ${ids.map((id) => formatCargoBarcodeLabel(id)).join(', ')}`);
    } catch (e) {
      setScanError(e.message || e.response?.data?.message || 'Не удалось получить этикетки');
    } finally {
      setPrintingLabels(false);
    }
  };

  const handlePrintAllCargoLabels = async () => {
    const ids = cargoUnits.map((c) => c.barcode).filter(Boolean);
    if (!ids.length) {
      setScanError('Нет грузомест с номерами для печати этикеток');
      return;
    }
    await handlePrintCargoLabels(ids);
  };

  const handlePrintYmLabels = async () => {
    setPrintingLabels(true);
    setScanError(null);
    setScanMsg(null);
    try {
      const res = await fboSuppliesApi.printYmCargoLabels(supplyId, { printHelperUrl });
      setScanMsg(
        res?.via === 'helper'
          ? 'Ярлыки грузомест Маркета отправлены на принтер.'
          : res?.opened === false
            ? 'Ярлыки грузомест Маркета скачаны файлом PDF.'
            : 'Ярлыки грузомест Маркета отправлены на печать.'
      );
    } catch (err) {
      setScanError(err.message || 'Не удалось получить ярлыки грузомест из Маркета');
    } finally {
      setPrintingLabels(false);
    }
  };

  const handleDeleteCargo = async (cargoUnitId, e) => {
    e?.stopPropagation?.();
    if (!await appConfirm('Удалить грузоместо и весь его состав?')) return;
    try {
      const data = await fboSuppliesApi.deleteCargoUnit(supplyId, cargoUnitId);
      if (data?.packing) {
        onPackingChange(data.packing, {
          supplyStatus: data.supplyStatus,
          packingAllMatch: data.packingAllMatch,
          statusReverted: data.statusReverted,
          lastPackAt: data.lastPackAt ?? null,
        });
        const nextActive = (data.packing.cargoUnits || []).find(
          (c) => String(c.id) === String(activeCargoUnitId) && String(c.id) !== String(cargoUnitId)
        );
        setWeightWarning(nextActive ? cargoWeightExceededMessage(nextActive) : null);
      }
      if (String(activeCargoUnitId) === String(cargoUnitId)) {
        setActiveCargoUnitId(null);
        setWeightWarning(null);
      }
    } catch (e) {
      setScanError(e.response?.data?.message || e.message || 'Не удалось удалить');
    }
  };

  const activeCargo = cargoUnits.find((c) => String(c.id) === String(activeCargoUnitId));
  const isOzon = marketplace !== 'wb' && marketplace !== 'ym' && marketplace !== 'yandex';
  const isWb = marketplace === 'wb';
  const isYm = marketplace === 'ym' || marketplace === 'yandex';
  const activeWeightWarning =
    weightWarning || (activeCargo ? cargoWeightExceededMessage(activeCargo) : null);
  useToastMessage(scanError ? humanizeWbCargoQrInText(scanError) : '', 'error');
  useToastMessage(placementWarning, 'warning');
  useToastMessage(!scanError ? activeWeightWarning : '', 'warning');
  useToastMessage(ozonMeta?.cargoCountWarning, 'warning');
  useToastMessage(ozonMeta?.filledCargoWarning, 'warning');
  useToastMessage(ozonMeta?.error ? `Ozon: ${ozonMeta.error}` : '', 'warning');
  useToastMessage(scanMsg && !scanError ? humanizeWbCargoQrInText(scanMsg) : '', 'success');

  const handlePackingChange = (nextPacking, meta) => {
    onPackingChange?.(nextPacking, meta);
    const nextActive = (nextPacking?.cargoUnits || []).find(
      (c) => String(c.id) === String(activeCargoUnitId)
    );
    setWeightWarning(nextActive ? cargoWeightExceededMessage(nextActive) : null);
  };

  return (
    <div className={`fbo-packing${isExpress ? ' fbo-packing--express' : ''}`}>
      {isExpress ? (
        <div className="fbo-express-mode">
          <label className="fbo-collect-category-filter">
            Режим экспресса
            <select
              className="form-select form-select-sm"
              value={expressProgressMode || FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK}
              disabled={!expressProgressMode}
              aria-label="Режим экспресса"
              onChange={(e) => {
                const next =
                  e.target.value === FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK
                    ? FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK
                    : FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK;
                setExpressProgressMode(next);
                try {
                  sessionStorage.setItem(expressModeStorageKey(supplyId), next);
                } catch {
                  /* режим останется до обновления страницы */
                }
              }}
            >
              <option value={FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK}>
                Приёмка — сборка — упаковка
              </option>
              <option value={FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK}>Сборка — упаковка</option>
            </select>
          </label>
          <p className="fbo-packing-hint">
            {expressCollectPackOnly
              ? 'Скан: грузоместо, затем товар — сборка, упаковка и этикетка. Закупку выбирать не нужно.'
              : 'Скан: грузоместо, затем товар. Если штуки нет на складе, она принимается из выбранной закупки, затем сборка, упаковка и этикетка.'}
          </p>
        </div>
      ) : null}
      {isExpress && expressNeedsPurchase ? (
        <div className="fbo-express-filters">
          <label className="fbo-collect-category-filter" style={{ flex: '1 1 280px' }}>
              <select
                className="form-select form-select-sm"
                value={expressPurchaseId}
                onChange={(e) => setExpressPurchaseId(e.target.value)}
                disabled={expressPurchasesLoading}
                aria-label="Закупка для приёмки в экспрессе"
              >
                <option value="">
                  {expressPurchasesLoading ? 'Загрузка…' : 'Выберите закупку…'}
                </option>
                {expressPurchases.map((p) => (
                  <option key={p.id} value={String(p.id)}>
                    {formatExpressPurchaseOption(p)}
                  </option>
                ))}
              </select>
              {expressPurchasesError ? (
                <span className="text-danger small">{expressPurchasesError}</span>
              ) : null}
          </label>
        </div>
      ) : null}
      {isExpress ? (
        <div className="fbo-express-toolbar fbo-packing-scan-row">
          <CargoActionsMenu
            isOzon={isOzon}
            isWb={isWb}
            isYm={isYm}
            scanLoading={scanLoading}
            creatingOnOzon={creatingOnOzon}
            syncingFromOzon={syncingFromOzon}
            printingLabels={printingLabels}
            hasCargo={cargoUnits.length > 0}
            ozonCreateCount={ozonCreateCount}
            onOzonCreateCountChange={setOzonCreateCount}
            ozonCreatePrint={ozonCreatePrint}
            onOzonCreatePrintChange={setOzonCreatePrint}
            onCreateOnOzon={handleCreateOnOzon}
            onSyncFromOzon={handleSyncFromOzon}
            onPrintLabels={handlePrintAllCargoLabels}
            onPrintYmLabels={handlePrintYmLabels}
          />
          <div className="fbo-express-filters__pair fbo-express-filters__pair--toolbar">
            <label className="fbo-collect-category-filter">
              <span className="muted-hint">Категория</span>
              <select
                className="form-select form-select-sm"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                aria-label="Фильтр по категории в экспрессе"
              >
                <option value="">Все категории</option>
                {categoryOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="fbo-collect-search-filter">
              <span className="muted-hint">Поиск</span>
              <input
                type="search"
                className="form-control form-control-sm"
                value={itemSearchQuery}
                onChange={(e) => onItemSearchQueryChange?.(e.target.value)}
                placeholder="Название, артикул или штрихкод"
                autoComplete="off"
                spellCheck={false}
                aria-label="Поиск товаров в экспрессе"
              />
            </label>
          </div>
        </div>
      ) : null}

      {scanLoading ? (
        <div className="alert alert-info" role="status">
          Сканирование…
        </div>
      ) : null}

      {isExpress ? (
        <>
          <div className="fbo-express-columns">
            <div className="fbo-express-side">
            <div className="assembly-next fbo-express-focus" aria-live="polite">
              <div className="assembly-hint-card assembly-hint-card--readable">
                <div className="fbo-express-focus__scan">
                  <BarcodeScanField
                    id="fbo-express-barcode"
                    placeholder="Отсканируйте штрихкод товара"
                    className="assembly-scan-input"
                    formClassName="fbo-express-focus__scan-form fbo-collect-scan-form warehouse-ops-scan-form warehouse-ops-scan-form--no-btn"
                    loading={scanLoading || labelPrinting}
                    disabled={scanLoading || labelPrinting}
                    enableGlobalCapture
                    autoFocus={Boolean(activeCargoUnitId)}
                    debounceMs={80}
                    onScan={(code) => handleScan(code, { scanMode: 'product' })}
                  />
                </div>
                <div className="assembly-next__label">
                  <span>{expressFocus?.label || 'Товар'}</span>
                </div>
                <CollectItemDetails
                  item={expressFocus?.item || EMPTY_EXPRESS_FOCUS_ITEM}
                  addresses={expressAddresses}
                  onPrint={(it) => {
                    if (!it?.productId) return;
                    printProductLabel(it.productId, {
                      copies: 1,
                      marketplace: marketplace || undefined,
                    });
                  }}
                  printingId={labelPrinting ? expressFocus?.item?.id : null}
                  printing={labelPrinting}
                  packedInCargo={expressFocus?.quantityInCargo ?? '—'}
                />
              </div>
            </div>
            <section className="fbo-express-col fbo-express-col--pending">
              <h4 className="fbo-packing-section-title">
                К скану
                <span className="text-muted fw-normal" style={{ fontSize: 13, marginLeft: 8 }}>
                  осталось {expressPendingItems.length}
                  {expressFilterActive
                    ? ` · найдено ${expressPendingItems.length} из ${sortedSupplyItems.length}`
                    : null}
                </span>
              </h4>
              <div className="table-responsive fbo-express-col__scroll">
                <table className="table table-sm table-hover mb-0 fbo-express-pending-table">
                  <thead>
                    <tr>
                      <th>Название</th>
                      <th>Артикул</th>
                      <th>Штрихкод</th>
                      <th title="Упаковано / план">Осталось</th>
                    </tr>
                  </thead>
                  <tbody>
                    {expressPendingItems.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="text-muted text-center py-3">
                          {filteredSupplyItems.length === 0
                            ? expressSupplierFilterActive && !categoryFilter && !itemSearchActive
                              ? 'Нет товаров этого поставщика'
                              : expressFilterActive
                                ? 'Ничего не найдено'
                                : 'Нет строк'
                            : 'Всё упаковано'}
                        </td>
                      </tr>
                    ) : null}
                    {expressPendingItems.map((it) => {
                      const stat = statsByItemId.get(String(it.id));
                      const planned = stat?.planned ?? it.quantity ?? 0;
                      const packed = stat?.packed ?? 0;
                      return (
                        <tr key={it.id}>
                          <td
                            className="fbo-express-pending-name"
                            title={it.productName || it.name || ''}
                          >
                            {it.productName || it.name || '—'}
                          </td>
                          <td>{it.sku || '—'}</td>
                          <td>{it.barcode || '—'}</td>
                          <td>
                            <FboSupplyItemPackingCell
                              supplyId={supplyId}
                              itemId={it.id}
                              packed={packed}
                              planned={planned}
                              byCargo={stat?.byCargo || []}
                              onSaved={onItemQuantitySaved}
                              onBreakdownClick={() =>
                                onBreakdownClick?.({
                                  ...it,
                                  packed,
                                  planned,
                                  stat,
                                  byCargo: stat?.byCargo || [],
                                })
                              }
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
            </div>

            <div className="fbo-express-side">
            <div className="fbo-express-cargo-scan">
              <BarcodeScanField
                id="fbo-express-cargo-barcode"
                label="Грузоместо"
                placeholder="Штрихкод коробки или паллеты"
                className="assembly-scan-input"
                formClassName="fbo-express-cargo-scan__form fbo-collect-scan-form warehouse-ops-scan-form warehouse-ops-scan-form--no-btn"
                loading={scanLoading || labelPrinting}
                disabled={scanLoading || labelPrinting}
                autoFocus={!activeCargoUnitId}
                debounceMs={80}
                onScan={(code) => handleScan(code, { scanMode: 'cargo' })}
              />
            </div>
            <div className="fbo-express-cargo-head">
              <h4 className="fbo-packing-section-title" style={{ margin: 0, flex: 1 }}>
                Грузоместа ({cargoUnits.length})
                {activeCargo?.barcode ? (
                  <span
                    className="text-muted fw-normal"
                    style={{ fontSize: 13, marginLeft: 8 }}
                    title={activeCargo.barcode}
                  >
                    активное: {formatCargoBarcodeLabel(activeCargo.barcode)}
                  </span>
                ) : null}
              </h4>
            </div>
            {cargoUnits.length === 0 ? (
              <p className="text-muted" style={{ margin: 0 }}>
                Пока нет грузомест — отсканируйте штрихкод коробки в поле «Грузоместо».
              </p>
            ) : expressCargoFeed.length === 0 ? (
              <p className="text-muted" style={{ margin: 0 }}>
                Нет грузомест с этим товаром.
              </p>
            ) : (
              <div className="assembly-collected fbo-express-cargo-feed">
                <div className="assembly-feed" aria-label="Грузоместа">
                  {expressCargoFeed.map((cargo) => {
                    const cargoKey = String(cargo.id);
                    const open = openExpressCargoIds.has(cargoKey);
                    const isActive = cargoKey === String(activeCargoUnitId);
                    const lines = itemSearchActive
                      ? (cargo.contents || []).filter((line) =>
                          cargoContentMatchesQuery(line, itemSearchQuery)
                        )
                      : cargo.contents || [];
                    const toggleCargo = () => {
                      setOpenExpressCargoIds((prev) =>
                        prev.size === 1 && prev.has(cargoKey) ? new Set() : new Set([cargoKey])
                      );
                      handleSelectCargo(cargo.id);
                    };
                    return (
                      <article
                        key={cargo.id}
                        className={[
                          'assembly-feed__item',
                          open ? 'assembly-feed__item--open' : '',
                          isActive ? 'fbo-express-cargo-feed__item--active' : '',
                          cargo.weightExceeded ? 'fbo-express-cargo-feed__item--over' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <div
                          className="assembly-feed__summary"
                          role="button"
                          tabIndex={0}
                          aria-expanded={open}
                          title={open ? 'Свернуть грузоместо' : 'Раскрыть грузоместо'}
                          onClick={toggleCargo}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter' && e.key !== ' ') return;
                            e.preventDefault();
                            toggleCargo();
                          }}
                        >
                          <div className="assembly-feed__head">
                            <span className="assembly-feed__line" title={cargo.barcode}>
                              {formatCargoBarcodeLabel(cargo.barcode)}
                            </span>
                            <FboCargoUnitKind
                              supplyId={supplyId}
                              cargo={cargo}
                              onPackingChange={handlePackingChange}
                              onClick={(e) => e.stopPropagation()}
                            />
                            {isActive ? <span className="badge bg-primary">активно</span> : null}
                          </div>
                          <div className="fbo-express-cargo-total">
                            <span className="fbo-express-cargo-total__label">Итого</span>
                            <strong className="fbo-express-cargo-total__qty">
                              {cargo.totalQuantity ?? 0}
                            </strong>
                            {(cargo.totalVolumeL > 0 || cargo.totalWeightG > 0) ? (
                              <span className="fbo-express-cargo-total__meta">
                                {fmtVolumeL(cargo.totalVolumeL)} · {cargoWeightSummary(cargo)}
                              </span>
                            ) : null}
                          </div>
                        </div>
                        {open ? (
                          <div className="assembly-feed__card fbo-express-cargo-feed__card">
                            <div className="fbo-express-cargo-meta">
                              {isWb && isWbCargoQrPayload(cargo.barcode) ? (
                                <FboCargoBarcodeEdit
                                  supplyId={supplyId}
                                  cargo={cargo}
                                  onPackingChange={handlePackingChange}
                                />
                              ) : null}
                              {(isOzon || isWb) && cargo.barcode ? (
                                <Button
                                  variant="secondary"
                                  size="small"
                                  className="fbo-cargo-label-btn"
                                  disabled={printingLabels}
                                  onClick={(e) => handlePrintCargoLabels([cargo.barcode], e)}
                                  title="Печать этикетки грузоместа"
                                  aria-label="Печать этикетки грузоместа"
                                >
                                  <OrderLabelIcon size={16} title="Этикетка грузоместа" />
                                </Button>
                              ) : null}
                              {isActive ? (
                                <Button
                                  variant="secondary"
                                  size="small"
                                  disabled={scanLoading}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setRemoveModalOpen(true);
                                  }}
                                >
                                  Убрать товар
                                </Button>
                              ) : null}
                              <Button
                                variant="secondary"
                                size="small"
                                onClick={(e) => handleDeleteCargo(cargo.id, e)}
                              >
                                Удалить ГМ
                              </Button>
                            </div>
                            {lines.length === 0 ? (
                              <p className="text-muted small mb-0">
                                {itemSearchActive
                                  ? 'В этом грузоместе нет такого товара.'
                                  : 'Пусто — отсканируйте товары.'}
                              </p>
                            ) : (
                              <div className="table-responsive">
                                <table className="table table-sm fbo-cargo-items-table mb-0">
                                  <thead>
                                    <tr>
                                      <th>Товар</th>
                                      <th>Артикул</th>
                                      <th className="text-end">Кол-во</th>
                                      {isOzon ? <th>Размещение</th> : null}
                                      <th>Срок годности</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {lines.map((line) => (
                                      <tr key={line.id}>
                                        <td>{line.productName || line.sku || '—'}</td>
                                        <td>{line.sku || '—'}</td>
                                        <td className="text-end">
                                          <strong>{line.quantity}</strong>
                                        </td>
                                        {isOzon ? (
                                          <td className="fbo-cargo-items-table__meta">
                                            <span
                                              className={`badge ${
                                                placementKindLabel(line) === 'Сорт.'
                                                  ? 'bg-info text-dark'
                                                  : placementKindLabel(line) === 'Несорт'
                                                    ? 'bg-secondary'
                                                    : 'bg-light text-dark border'
                                              }`}
                                            >
                                              {placementKindLabel(line)}
                                            </span>
                                            <FboCargoContentMeta
                                              supplyId={supplyId}
                                              line={line}
                                              marketplace={marketplace}
                                              onPackingChange={handlePackingChange}
                                              variant="inline"
                                              showZone
                                              showExpiry={false}
                                            />
                                          </td>
                                        ) : null}
                                        <td className="fbo-cargo-items-table__meta">
                                          <FboCargoContentMeta
                                            supplyId={supplyId}
                                            line={line}
                                            marketplace={marketplace}
                                            onPackingChange={handlePackingChange}
                                            variant="inline"
                                            showZone={false}
                                            showExpiry
                                          />
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </div>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              </div>
            )}
            </div>
          </div>

          {isOzon ? (
            <FboTransportCargoes
              printHelperUrl={printHelperUrl}
              supplyId={supplyId}
              packing={packing}
              onPackingChange={onPackingChange}
              disabled={scanLoading || creatingOnOzon || syncingFromOzon || printingLabels}
            />
          ) : null}
        </>
      ) : (
        <div className="fbo-packing-work">
        <div className="fbo-packing-work__cargo">
          <h4 className="fbo-packing-section-title">
            Грузоместа ({cargoUnits.length})
          </h4>
          <div className="fbo-packing-scan">
            <BarcodeScanField
              id="fbo-packing-barcode"
              label="Штрихкод"
              className="form-control"
              formClassName="fbo-packing-scan-row warehouse-ops-scan-form warehouse-ops-scan-form--no-btn"
              placeholder={
                newCargoMode
                  ? 'Штрихкод грузоместа (коробки / паллеты), не товара'
                  : !activeCargoUnitId
                    ? 'Сначала штрихкод грузоместа, затем товар внутрь'
                    : 'Товар в активное грузоместо'
              }
              loading={scanLoading || labelPrinting}
              disabled={scanLoading || labelPrinting}
              enableGlobalCapture
              debounceMs={80}
              onScan={handleScan}
              hint={
                isOzon ? null : (
                  <>
                    Сначала отсканируйте штрихкод <strong>коробки или паллеты</strong> — откроется грузоместо.
                    Затем сканируйте <strong>товары из этой поставки</strong>
                    {chestnyZnakEnabled ? (
                      <>
                        {' '}
                        или <strong>код маркировки</strong>
                      </>
                    ) : null}{' '}
                    (+1 шт. за скан).
                    Для следующей коробки нажмите <strong>«Новое грузоместо»</strong> и отсканируйте её штрихкод.
                    {isYm ? (
                      <>
                        {' '}
                        Ярлыки грузомест Маркет создаёт только в кабинете: страница поставки →{' '}
                        <strong>«Ярлыки для грузомест»</strong> → «Создать» (не позже чем за 3 ч до поставки). Затем
                        нажмите <strong>«Ярлыки Маркета»</strong>, чтобы распечатать их отсюда.
                      </>
                    ) : null}
                  </>
                )
              }
            >
              <CargoActionsMenu
                isOzon={isOzon}
                isWb={isWb}
                isYm={isYm}
                scanLoading={scanLoading}
                creatingOnOzon={creatingOnOzon}
                syncingFromOzon={syncingFromOzon}
                printingLabels={printingLabels}
                hasCargo={cargoUnits.length > 0}
                ozonCreateCount={ozonCreateCount}
                onOzonCreateCountChange={setOzonCreateCount}
                ozonCreatePrint={ozonCreatePrint}
                onOzonCreatePrintChange={setOzonCreatePrint}
                onCreateOnOzon={handleCreateOnOzon}
                onSyncFromOzon={handleSyncFromOzon}
                onPrintLabels={handlePrintAllCargoLabels}
                onPrintYmLabels={handlePrintYmLabels}
              />
              <div className="fbo-packing-scan-actions">
                <Button
                  type="button"
                  variant={newCargoMode ? 'primary' : 'secondary'}
                  disabled={scanLoading || creatingOnOzon}
                  onClick={handleNewCargoMode}
                  title="Добавить или переключить грузоместо по скану коробки"
                >
                  {newCargoMode ? 'Отмена' : 'Новое грузоместо'}
                </Button>
              </div>
            </BarcodeScanField>
          </div>
          {marketplace === 'wb' ? (
            <p className="fbo-packing-hint" style={{ marginTop: 4 }}>
              Формат WB: баркод, кол-во, ШК короба (номер), ШК для печати (QR $Ts), срок годности.
            </p>
          ) : null}
          {cargoUnits.length === 0 ? (
            <p className="text-muted">
              {isOzon
                ? 'Пока нет грузомест — нажмите «Новое грузоместо» и отсканируйте коробку.'
                : 'Пока нет грузомест — отсканируйте штрихкод коробки или нажмите «Новое грузоместо».'}
            </p>
          ) : visibleCargoUnits.length === 0 ? (
            <p className="text-muted">Нет грузомест с этим товаром.</p>
          ) : (
            <div className="fbo-cargo-list">
              {visibleCargoUnits.map((cargo) => {
                const isActive = String(cargo.id) === String(activeCargoUnitId);
                return (
                  <div
                    key={cargo.id}
                    className={[
                      'fbo-cargo-card',
                      isActive ? 'fbo-cargo-card--active' : 'fbo-cargo-card--collapsed',
                      cargo.weightExceeded ? 'fbo-cargo-card--overweight' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <div
                      className="fbo-cargo-card__head"
                      role="button"
                      tabIndex={0}
                      aria-expanded={isActive}
                      title={isActive ? 'Активное грузоместо' : 'Сделать активным и раскрыть'}
                      onClick={() => handleSelectCargo(cargo.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleSelectCargo(cargo.id);
                        }
                      }}
                    >
                      <div className="fbo-cargo-card__title">
                        <strong title={cargo.barcode}>{formatCargoBarcodeLabel(cargo.barcode)}</strong>
                        {isActive ? <span className="badge bg-primary ms-2">активно</span> : null}
                        {cargo.transportCargoBarcode ? (
                          <span className="badge bg-secondary ms-2" title="Привязан к транспортному грузоместу">
                            ТГМ {cargo.transportCargoBarcode}
                          </span>
                        ) : null}
                        <FboCargoUnitKind
                          supplyId={supplyId}
                          cargo={cargo}
                          onPackingChange={handlePackingChange}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </div>
                      <span
                        className={`fbo-cargo-card__summary${
                          cargo.weightExceeded ? ' fbo-cargo-card__summary--over' : ''
                        }`}
                      >
                        <span className="fbo-cargo-card__stat">
                          <strong>{cargo.totalQuantity ?? 0}</strong>
                          <span className="fbo-cargo-card__stat-label">шт</span>
                        </span>
                        <span className="fbo-cargo-card__stat">
                          <strong>{fmtVolumeL(cargo.totalVolumeL)}</strong>
                        </span>
                        <span
                          className="fbo-cargo-card__stat"
                          title={
                            cargo.cargoKind === 'pallet' ? cargoWeightSummary(cargo) : undefined
                          }
                        >
                          <strong>{fmtWeightG(cargo.totalWeightG)}</strong>
                          {cargo.weightExceeded ? (
                            <span className="fbo-cargo-card__overweight">лимит</span>
                          ) : null}
                        </span>
                      </span>
                      <span className="text-muted small">{fmtDt(cargo.createdAt)}</span>
                      {(isOzon || isWb) && cargo.barcode ? (
                        <Button
                          variant="secondary"
                          size="small"
                          className="fbo-cargo-label-btn"
                          disabled={printingLabels}
                          onClick={(e) => handlePrintCargoLabels([cargo.barcode], e)}
                          title="Печать этикетки грузоместа"
                          aria-label="Печать этикетки грузоместа"
                        >
                          <OrderLabelIcon size={16} title="Этикетка грузоместа" />
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        size="small"
                        disabled={scanLoading}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSelectCargo(cargo.id);
                          setRemoveModalOpen(true);
                        }}
                      >
                        Убрать товар
                      </Button>
                      <Button
                        variant="secondary"
                        size="small"
                        onClick={(e) => handleDeleteCargo(cargo.id, e)}
                      >
                        Удалить
                      </Button>
                    </div>
                    {isActive ? (
                      <div className="fbo-cargo-card__body">
                        {isWb && isWbCargoQrPayload(cargo.barcode) ? (
                          <FboCargoBarcodeEdit
                            supplyId={supplyId}
                            cargo={cargo}
                            onPackingChange={handlePackingChange}
                            onClick={(e) => e.stopPropagation()}
                          />
                        ) : null}
                        {(cargo.contents || []).length === 0 ? (
                          <p className="text-muted small mb-0">Пусто — отсканируйте товары.</p>
                        ) : (
                          <div className="table-responsive">
                            <table className="table table-sm fbo-cargo-items-table mb-0">
                              <thead>
                                <tr>
                                  <th className="fbo-cargo-items-table__name">Товар</th>
                                  <th>Артикул</th>
                                  <th className="text-end">Кол-во</th>
                                  {isOzon ? <th>Размещение</th> : null}
                                  <th>Срок годности</th>
                                  <th className="text-end fbo-cargo-items-table__measure">
                                    <span>Объём</span>
                                    <span>Масса</span>
                                  </th>
                                </tr>
                              </thead>
                              <tbody>
                                {(cargo.contents || []).map((line) => (
                                  <tr key={line.id}>
                                    <td
                                      className="fbo-cargo-items-table__name"
                                      title={line.productName || line.sku || ''}
                                    >
                                      {line.productName || line.sku || '—'}
                                    </td>
                                    <td>{line.sku || '—'}</td>
                                    <td className="text-end">
                                      <strong>{line.quantity}</strong>
                                    </td>
                                    {isOzon ? (
                                      <td className="fbo-cargo-items-table__meta">
                                        <div className="fbo-placement-kind">
                                          <span
                                            className={`badge ${
                                              placementKindLabel(line) === 'Сорт.'
                                                ? 'bg-info text-dark'
                                                : placementKindLabel(line) === 'Несорт'
                                                  ? 'bg-secondary'
                                                  : 'bg-light text-dark border'
                                            }`}
                                          >
                                            {placementKindLabel(line)}
                                          </span>
                                        </div>
                                        <FboCargoContentMeta
                                          supplyId={supplyId}
                                          line={line}
                                          marketplace={marketplace}
                                          onPackingChange={handlePackingChange}
                                          variant="inline"
                                          showZone
                                          showExpiry={false}
                                        />
                                      </td>
                                    ) : null}
                                    <td className="fbo-cargo-items-table__meta">
                                      <FboCargoContentMeta
                                        supplyId={supplyId}
                                        line={line}
                                        marketplace={marketplace}
                                        onPackingChange={handlePackingChange}
                                        variant="inline"
                                        showZone={false}
                                        showExpiry
                                      />
                                    </td>
                                    <td className="text-end text-muted fbo-cargo-items-table__measure">
                                      <span>{fmtVolumeL(line.lineVolumeL)}</span>
                                      <span>{fmtWeightG(line.lineWeightG)}</span>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}

          {isOzon ? (
            <FboTransportCargoes
              printHelperUrl={printHelperUrl}
              supplyId={supplyId}
              packing={packing}
              onPackingChange={onPackingChange}
              disabled={scanLoading || creatingOnOzon || syncingFromOzon || printingLabels}
            />
          ) : null}
        </div>

        <div className="fbo-packing-work__items">
          <div className="fbo-packing-items-head">
            <h4 className="fbo-packing-section-title">
              Товары
              {itemSearchActive || categoryFilter ? (
                <span className="text-muted fw-normal" style={{ fontSize: 13, marginLeft: 8 }}>
                  · найдено {filteredSupplyItems.length} из {sortedSupplyItems.length}
                </span>
              ) : null}
            </h4>
            <label className="fbo-packing-items-category">
              <select
                className="form-select form-select-sm"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                aria-label="Фильтр по категории"
              >
                <option value="">Все категории</option>
                {categoryOptions.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <input
              type="search"
              className="form-control form-control-sm fbo-packing-items-search"
              value={itemSearchQuery}
              onChange={(e) => onItemSearchQueryChange?.(e.target.value)}
              placeholder="Название, артикул или штрихкод"
              autoComplete="off"
              spellCheck={false}
              aria-label="Поиск товаров в поставке"
            />
          </div>
          <div className="table-responsive">
            <table className="table table-sm table-hover">
              <thead>
                <tr>
                  <th>Название</th>
                  <th>Артикул</th>
                  <th>Штрихкод</th>
                  {isOzon ? <th>Размещение</th> : null}
                  <th title="Упаковано / план; нажмите на план (справа), чтобы изменить количество в поставке">Расхождения</th>
                </tr>
              </thead>
              <tbody>
                {filteredSupplyItems.length === 0 ? (
                  <tr>
                    <td colSpan={isOzon ? 5 : 4} className="text-muted text-center py-3">
                      {itemSearchActive || categoryFilter ? 'Ничего не найдено' : 'Нет строк'}
                    </td>
                  </tr>
                ) : null}
                {filteredSupplyItems.map((it) => {
                  const stat = statsByItemId.get(String(it.id));
                  const planned = stat?.planned ?? it.quantity ?? 0;
                  const packed = stat?.packed ?? 0;
                  const complete = isSupplyItemPackingComplete(stat, it);
                  return (
                    <tr key={it.id} className={complete ? 'fbo-item-row--complete' : ''}>
                      <td>{it.productName || it.name || '—'}</td>
                      <td>{it.sku || '—'}</td>
                      <td>{it.barcode || '—'}</td>
                      {isOzon ? (
                        <td>
                          <span
                            className={`badge ${
                              placementKindLabel(it) === 'Сорт.'
                                ? 'bg-info text-dark'
                                : placementKindLabel(it) === 'Несорт'
                                  ? 'bg-secondary'
                                  : 'bg-light text-dark border'
                            }`}
                          >
                            {placementKindLabel(it)}
                          </span>
                        </td>
                      ) : null}
                      <td>
                        <FboSupplyItemPackingCell
                          supplyId={supplyId}
                          itemId={it.id}
                          packed={packed}
                          planned={planned}
                          byCargo={stat?.byCargo || []}
                          onSaved={onItemQuantitySaved}
                          onBreakdownClick={() =>
                            onBreakdownClick?.({
                              ...it,
                              packed,
                              planned,
                              stat,
                              byCargo: stat?.byCargo || [],
                            })
                          }
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        </div>
      )}

      <FboSupplyPackingRemoveModal
        isOpen={removeModalOpen}
        onClose={() => setRemoveModalOpen(false)}
        supplyId={supplyId}
        activeCargoUnitId={activeCargoUnitId}
        activeCargoBarcode={activeCargo?.barcode}
        onPackingChange={handlePackingChange}
        revertCollect={isExpress}
      />

      <Modal
        isOpen={Boolean(overageConfirm)}
        onClose={handleCancelOverage}
        title="Лишний товар"
        size="medium"
        closeOnBackdropClick={!overageConfirmBusy}
        closeOnEscape={!overageConfirmBusy}
      >
        <p className="mb-2">
          {overageConfirm?.message ||
            'Упаковано больше, чем в поставке. Добавить ещё 1 шт. в грузоместо?'}
        </p>
        {overageConfirm?.sku || overageConfirm?.productName ? (
          <p className="text-muted small mb-3">
            {[overageConfirm.sku, overageConfirm.productName].filter(Boolean).join(' · ')}
            {overageConfirm.planned != null && overageConfirm.packed != null
              ? ` · план ${overageConfirm.planned}, уже ${overageConfirm.packed}`
              : null}
          </p>
        ) : null}
        <div className="d-flex flex-wrap gap-2 justify-content-end">
          <Button
            type="button"
            variant="secondary"
            onClick={handleCancelOverage}
            disabled={overageConfirmBusy}
          >
            Не добавлять
          </Button>
          <Button type="button" variant="primary" onClick={handleConfirmOverage} disabled={overageConfirmBusy}>
            {overageConfirmBusy ? 'Добавление…' : 'Добавить всё равно'}
          </Button>
        </div>
      </Modal>
    </div>
  );
}

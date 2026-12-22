/**
 * Расчёт закупки по выбранным поставкам FBO
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { fboSuppliesApi } from '../../services/fboSupplies.api';
import { ToastOnly } from '../../context/UiFeedbackContext.jsx';
import { useSuppliers } from '../../hooks/useSuppliers';
import { useOrganizations } from '../../hooks/useOrganizations';
import { useWarehouses } from '../../hooks/useWarehouses';
import { Button } from '../../components/common/Button/Button';
import {
  calcPurchaseTotals,
  collapsePurchaseRowsByProduct,
  componentQtyToKitUnits,
  copyTextToClipboard,
  expandCollapsedPurchaseItems,
  filterPurchaseRows,
  filterPurchaseRowsBySupplier,
  filterPurchaseRowsNeedingSupplyFix,
  rowNeedsSupplyFix,
  shortfallCollapsedPurchaseItems,
  getPurchaseRowDisplayName,
  isPurchasablePurchaseRow,
  kitUnitsToComponentQty,
  mergePurchasedProgress,
  incomingForPurchaseSupplies,
  recalcPurchaseRow,
  recalcPurchaseRows,
  reservedForPurchaseSupplies,
  sortCollapsedPurchasePreview,
  sortPurchaseRowsWithProgress,
} from './fboPurchaseCalcUtils';
import { FboPurchaseReplaceModal } from './FboPurchaseReplaceModal';
import { FboPurchaseCreateModal, parseDraftQty } from './FboPurchaseCreateModal';
import { FboOpenCalcSessionsBanner } from './FboOpenCalcSessionsBanner.jsx';
import { StockSectionHeader } from '../StockLevels/StockSectionHeader.jsx';
import { STOCK_SECTION_HEADERS } from '../StockLevels/stockSectionHeaders.js';
import { useAuth } from '../../context/AuthContext.jsx';
import {
  isProfileProductSupplierBindingEnabled,
  isProfileSupplierSyncEnabled,
} from '../../utils/profileFlags.js';
import './FboSupplies.css';

import { appConfirm } from '../../utils/uiFeedback.js';

function supplierSendsOrders(supplier) {
  const code = String(supplier?.code || '').trim().toLowerCase();
  return code === 'mikado' || code === 'микадо' || code === 'moskvorechie' || code === 'москворечье';
}

function formatPurchaseDate(ymd) {
  const s = String(ymd || '').slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return s || '—';
  return `${m[3]}.${m[2]}.${m[1]}`;
}

function fmtMoney(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function applyCalcRows(data, { withProgress = false, prevRows = [] } = {}) {
  let rows = recalcPurchaseRows(data?.rows || []);
  if (withProgress) {
    rows = mergePurchasedProgress(rows, prevRows.length ? prevRows : data?.rows || []);
  }
  rows = sortPurchaseRowsWithProgress(rows);
  const totals = calcPurchaseTotals(rows);
  return { ...data, rows, totals };
}

function isRowSelectable(row) {
  return isPurchasablePurchaseRow(row) && Boolean(row?.productId);
}

function isRowPendingPurchase(row) {
  return isRowSelectable(row) && (Number(row.remainingToPurchase) || 0) > 0;
}

function supplyLineReserve(row, cell) {
  if (!cell || row?.rowType === 'kit' || row?.isKitHeader) return null;
  if (cell.reserved == null || cell.reserved === '') return null;
  return Math.max(0, Number(cell.reserved) || 0);
}

function SupplyReserveNote({ row, cell }) {
  const n = supplyLineReserve(row, cell);
  const path = Math.max(0, Number(cell?.reservedIncoming) || 0);
  if (n == null && path <= 0) return null;
  return (
    <div className="fbo-pc-supply-reserve" title="С наличия и с открытой закупки под эту поставку">
      {n != null ? `рез. ${n}` : null}
      {path > 0 ? `${n != null ? ' · ' : ''}путь ${path}` : null}
    </div>
  );
}

export function FboPurchaseCalculation() {
  const navigate = useNavigate();
  const location = useLocation();
  const { profile } = useAuth();
  const supplierBindingEnabled = isProfileProductSupplierBindingEnabled(profile);
  const [copiedSkuKey, setCopiedSkuKey] = useState(null);
  const copiedSkuTimerRef = useRef(null);

  const copySku = useCallback(async (rowKey, sku) => {
    const ok = await copyTextToClipboard(sku);
    if (!ok) return;
    if (copiedSkuTimerRef.current) clearTimeout(copiedSkuTimerRef.current);
    setCopiedSkuKey(rowKey);
    copiedSkuTimerRef.current = setTimeout(() => {
      setCopiedSkuKey(null);
      copiedSkuTimerRef.current = null;
    }, 1200);
  }, []);

  useEffect(
    () => () => {
      if (copiedSkuTimerRef.current) clearTimeout(copiedSkuTimerRef.current);
    },
    []
  );
  const sessionIdFromUrl = useMemo(() => {
    const q = new URLSearchParams(location.search).get('session');
    const n = q != null ? parseInt(q, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  }, [location.search]);

  const supplyIds = useMemo(() => {
    const fromState = location.state?.supplyIds;
    if (Array.isArray(fromState) && fromState.length) {
      return fromState.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0);
    }
    const q = new URLSearchParams(location.search).get('ids');
    if (!q) return [];
    return q
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n) && n > 0);
  }, [location.state, location.search]);

  const { suppliers } = useSuppliers();
  const { organizations } = useOrganizations();
  const { warehouses } = useWarehouses();

  const [calc, setCalc] = useState(null);
  const [session, setSession] = useState(null);
  const [purchaseLinks, setPurchaseLinks] = useState([]);
  const [selectedRowKeys, setSelectedRowKeys] = useState(() => new Set());
  const [successMsg, setSuccessMsg] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState(null);
  const [savingCell, setSavingCell] = useState(null);
  const [purchaseOpen, setPurchaseOpen] = useState(false);
  const [purchaseSaving, setPurchaseSaving] = useState(false);
  const [createSupplierId, setCreateSupplierId] = useState('');
  const [createOrganizationId, setCreateOrganizationId] = useState('');
  const [createWarehouseId, setCreateWarehouseId] = useState('');
  const [maxWaitDays, setMaxWaitDays] = useState('');
  const [replaceCtx, setReplaceCtx] = useState(null);
  const [replaceSaving, setReplaceSaving] = useState(false);
  const [purchaseDraftQty, setPurchaseDraftQty] = useState({});
  const [purchaseProductOverrideByKey, setPurchaseProductOverrideByKey] = useState({});
  const [purchaseModalErr, setPurchaseModalErr] = useState(null);
  const [exportLoading, setExportLoading] = useState(false);
  const [deletingSession, setDeletingSession] = useState(false);
  const [filterSupplierId, setFilterSupplierId] = useState('');
  const [restoringCell, setRestoringCell] = useState(null);
  const [search, setSearch] = useState('');
  const [suppliesOpen, setSuppliesOpen] = useState(false);
  const [filterSupplyFix, setFilterSupplyFix] = useState(false);

  const load = useCallback(async () => {
    if (!sessionIdFromUrl && !supplyIds.length) {
      setErr('Не выбраны поставки');
      setLoading(false);
      return;
    }
    setLoading(true);
    setErr(null);
    setSuccessMsg(null);
    try {
      let payload;
      if (sessionIdFromUrl) {
        // Полный расчёт без фильтра: фильтр по поставщику — на клиенте
        // (шапка комплекта тоже учитывает supplier_id комплекта).
        payload = await fboSuppliesApi.getPurchaseCalcSession(sessionIdFromUrl);
      } else {
        payload = await fboSuppliesApi.openPurchaseCalcSession(supplyIds);
        if (payload?.session?.id || payload?.id) {
          const sid = payload.session?.id ?? payload.id;
          navigate(`/stock-levels/fbo-supplies/purchase-calc?session=${sid}`, {
            replace: true,
            state: { supplyIds },
          });
        }
      }
      setSession(payload.session ?? { id: payload.id, supplyIds: payload.supplyIds });
      setPurchaseLinks(payload.purchaseLinks || []);
      if (payload.needsWarehouse || !payload.calc) {
        setCalc(null);
        setCreateWarehouseId('');
        setSelectedRowKeys(new Set());
        return;
      }
      setCalc(applyCalcRows(payload.calc, { withProgress: true }));
      setCreateOrganizationId(
        payload.calc?.defaultOrganizationId != null
          ? String(payload.calc.defaultOrganizationId)
          : ''
      );
      setCreateWarehouseId(
        payload.calc?.defaultWarehouseId != null ? String(payload.calc.defaultWarehouseId) : ''
      );
      setSelectedRowKeys(new Set());
    } catch (e) {
      setErr(e.response?.data?.message || e.message || 'Не удалось загрузить расчёт закупки');
    } finally {
      setLoading(false);
    }
  }, [sessionIdFromUrl, supplyIds, navigate]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    setSelectedRowKeys(new Set());
  }, [filterSupplierId]);

  const rowsBodyRef = useRef(null);

  // Пока фокус в таблице, порядок строк не меняем — иначе строка с полем ввода
  // уезжает вниз и браузер прокручивает страницу за ней.
  const updateRows = useCallback((updater) => {
    const keepOrder = Boolean(rowsBodyRef.current?.contains(document.activeElement));
    setCalc((prev) => {
      if (!prev) return prev;
      const nextRows = typeof updater === 'function' ? updater(prev.rows) : updater;
      let rows = mergePurchasedProgress(recalcPurchaseRows(nextRows), prev.rows);
      if (!keepOrder) rows = sortPurchaseRowsWithProgress(rows);
      return { ...prev, rows, totals: calcPurchaseTotals(rows) };
    });
  }, []);

  const handleRowsBlur = useCallback((e) => {
    const fromRow = e.target.closest('tr');
    if (fromRow && e.relatedTarget && fromRow.contains(e.relatedTarget)) return;
    setCalc((prev) => (prev ? { ...prev, rows: sortPurchaseRowsWithProgress(prev.rows) } : prev));
  }, []);

  const supplyIdsForExport = useMemo(
    () => session?.supplyIds || supplyIds,
    [session?.supplyIds, supplyIds]
  );

  const supplierFilteredRows = useMemo(
    () => filterPurchaseRowsBySupplier(calc?.rows || [], filterSupplierId),
    [calc?.rows, filterSupplierId]
  );

  const supplyFixRows = useMemo(
    () => (calc?.rows || []).filter((r) => isPurchasablePurchaseRow(r) && rowNeedsSupplyFix(r)),
    [calc?.rows]
  );

  useEffect(() => {
    if (filterSupplyFix && supplyFixRows.length === 0) setFilterSupplyFix(false);
  }, [filterSupplyFix, supplyFixRows.length]);

  const visibleRows = useMemo(() => {
    const searched = filterPurchaseRows(supplierFilteredRows, search);
    return filterSupplyFix ? filterPurchaseRowsNeedingSupplyFix(searched) : searched;
  }, [supplierFilteredRows, search, filterSupplyFix]);

  const visibleSelectableRows = useMemo(
    () => visibleRows.filter(isRowSelectable),
    [visibleRows]
  );

  const visibleTotals = useMemo(
    () => calcPurchaseTotals(visibleRows),
    [visibleRows]
  );

  const allSelectableSelected =
    visibleSelectableRows.length > 0 &&
    visibleSelectableRows.every((r) => selectedRowKeys.has(r.key));

  const toggleRowSelected = (rowKey) => {
    setSelectedRowKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setSelectedRowKeys((prev) => {
      const next = new Set(prev);
      for (const r of visibleSelectableRows) {
        if (allSelectableSelected) next.delete(r.key);
        else next.add(r.key);
      }
      return next;
    });
  };

  const handleSupplyQtyChange = (rowKey, supplyId, raw) => {
    const parsed = raw === '' ? '' : Math.max(0, parseInt(raw, 10) || 0);
    updateRows((rows) =>
      rows.map((r) => {
        if (r.key !== rowKey) return r;
        const supplyQty = { ...r.supplyQty, [supplyId]: parsed };
        return recalcPurchaseRow({ ...r, supplyQty });
      })
    );
  };

  const applyDeletedSupplyCell = useCallback(
    (rows, { rowKey, supplyId, supplyItemId, restore, kitProductId }) =>
      rows.map((r) => {
        const c = r.supplyCells?.[supplyId];
        const matchesItem = c?.supplyItemId === supplyItemId;
        const matchesKitSibling =
          Boolean(kitProductId) &&
          r.rowType === 'component' &&
          Number(r.kitProductId) === Number(kitProductId) &&
          Number(c?.kitProductId) === Number(kitProductId);

        if (!matchesItem && !matchesKitSibling) return r;

        if (r.key === rowKey && matchesItem) {
          return {
            ...r,
            supplyQty: { ...r.supplyQty, [supplyId]: 0 },
            supplyCells: {
              ...r.supplyCells,
              [supplyId]: {
                ...c,
                supplyItemId: null,
                quantity: 0,
                deleted: true,
                restore,
              },
            },
          };
        }

        const supplyQty = { ...r.supplyQty };
        const supplyCells = { ...r.supplyCells };
        delete supplyQty[supplyId];
        delete supplyCells[supplyId];
        return { ...r, supplyQty, supplyCells };
      }),
    []
  );

  const handleRestoreSupplyCell = useCallback(
    async (rowKey, supplyId) => {
      const row = calc?.rows?.find((r) => r.key === rowKey);
      const cell = row?.supplyCells?.[supplyId];
      if (!cell?.deleted || !cell.restore?.productId) return;

      const restoreQty = Math.max(1, Number(cell.restore.quantity) || 1);
      const restoreKey = `${rowKey}:${supplyId}`;
      setRestoringCell(restoreKey);
      setErr(null);
      try {
        await fboSuppliesApi.addSupplyItem(supplyId, {
          productId: cell.restore.productId,
          quantity: restoreQty,
        });
        await load();
      } catch (e) {
        setErr(e.response?.data?.message || e.message || 'Не удалось восстановить позицию');
      } finally {
        setRestoringCell(null);
      }
    },
    [calc?.rows, load]
  );

  const handleSupplyQtyBlur = useCallback(
    async (rowKey, supplyId) => {
    const row = calc?.rows?.find((r) => r.key === rowKey);
    if (!row) return;

    const cell = row.supplyCells?.[supplyId];
    if (!cell?.supplyItemId) return;

    const raw = row.supplyQty[supplyId];
    const isKitHeader = row.rowType === 'kit' || row.isKitHeader;

    if (isKitHeader) {
      const kitQty = raw === '' || raw == null ? 0 : Math.max(0, parseInt(raw, 10) || 0);
      const savedKitQty = Number(cell.quantity) || 0;

      if (cell.multiSource || cell.parts?.length > 1) {
        setErr('Несколько строк комплекта в этой поставке — измените количество в карточке поставки');
        return;
      }

      if (kitQty === savedKitQty) {
        if (raw === '') {
          updateRows((rows) =>
            rows.map((r) =>
              r.key === row.key
                ? { ...r, supplyQty: { ...r.supplyQty, [supplyId]: savedKitQty } }
                : r
            )
          );
        }
        return;
      }

      const cellKey = `${supplyId}:${cell.supplyItemId}`;
      setSavingCell(cellKey);
      setErr(null);
      try {
        const result = await fboSuppliesApi.updateSupplyItem(
          supplyId,
          cell.supplyItemId,
          kitQty
        );
        if (result.deleted) {
          const restore = {
            productId: row.productId,
            quantity: Math.max(1, savedKitQty || 1),
          };
          updateRows((rows) =>
            recalcPurchaseRows(
              applyDeletedSupplyCell(rows, {
                rowKey: row.key,
                supplyId,
                supplyItemId: cell.supplyItemId,
                restore,
                kitProductId: row.productId || row.kitProductId,
              })
            )
          );
        } else {
          await load();
        }
      } catch (e) {
        setErr(e.response?.data?.message || e.message || 'Не удалось сохранить количество');
        updateRows((rows) =>
          rows.map((r) =>
            r.key === row.key
              ? { ...r, supplyQty: { ...r.supplyQty, [supplyId]: savedKitQty } }
              : r
          )
        );
      } finally {
        setSavingCell(null);
      }
      return;
    }

    const componentQty = raw === '' || raw == null ? 0 : Math.max(0, parseInt(raw, 10) || 0);

    if (cell.multiSource || cell.parts?.length > 1) {
      setErr('Несколько комплектов дают эту позицию — измените количество в карточке поставки');
      return;
    }

    const isKitCell = cell.isKitComponent && cell.kitProductId;
    const perKit = Math.max(1, Number(cell.perKit) || 1);
    const savedComponentQty = isKitCell
      ? kitUnitsToComponentQty(cell.quantity, perKit)
      : Number(cell.quantity) || 0;

    if (componentQty === savedComponentQty) {
      if (raw === '') {
        updateRows((rows) =>
          rows.map((r) =>
            r.key === row.key
              ? recalcPurchaseRow({
                  ...r,
                  supplyQty: { ...r.supplyQty, [supplyId]: savedComponentQty },
                })
              : r
          )
        );
      }
      return;
    }

    const kitQtyToSave = isKitCell
      ? componentQtyToKitUnits(componentQty, perKit)
      : componentQty;

    const cellKey = `${supplyId}:${cell.supplyItemId}`;
    setSavingCell(cellKey);
    setErr(null);
    try {
      const result = await fboSuppliesApi.updateSupplyItem(
        supplyId,
        cell.supplyItemId,
        kitQtyToSave
      );
      const savedKitQty = result.deleted ? 0 : result.quantity;
      if (result.deleted) {
        const restoreProductId = isKitCell ? cell.kitProductId : row.productId;
        const restoreQty = isKitCell
          ? Math.max(1, Number(cell.quantity) || 1)
          : Math.max(1, savedComponentQty || 1);
        const restore = { productId: restoreProductId, quantity: restoreQty };
        updateRows((rows) =>
          recalcPurchaseRows(
            applyDeletedSupplyCell(rows, {
              rowKey: isKitCell
                ? rows.find(
                    (r) =>
                      (r.rowType === 'kit' || r.isKitHeader) &&
                      Number(r.productId) === Number(cell.kitProductId) &&
                      r.supplyCells?.[supplyId]?.supplyItemId === cell.supplyItemId
                  )?.key || row.key
                : row.key,
              supplyId,
              supplyItemId: cell.supplyItemId,
              restore,
              kitProductId: isKitCell ? cell.kitProductId : null,
            })
          )
        );
        return;
      }
      updateRows((rows) =>
        recalcPurchaseRows(
          rows.map((r) => {
            const c = r.supplyCells?.[supplyId];
            if (!c || c.supplyItemId !== cell.supplyItemId) return r;
            if (c.isKitComponent) {
              const pk = Math.max(1, Number(c.perKit) || 1);
              return {
                ...r,
                supplyQty: {
                  ...r.supplyQty,
                  [supplyId]: kitUnitsToComponentQty(savedKitQty, pk),
                },
                supplyCells: {
                  ...r.supplyCells,
                  [supplyId]: { ...c, quantity: savedKitQty },
                },
              };
            }
            return {
              ...r,
              supplyQty: { ...r.supplyQty, [supplyId]: savedKitQty },
              supplyCells: { ...r.supplyCells, [supplyId]: { ...c, quantity: savedKitQty } },
            };
          })
        )
      );
    } catch (e) {
      setErr(e.response?.data?.message || e.message || 'Не удалось сохранить количество');
      updateRows((rows) =>
        rows.map((r) =>
          r.key === row.key
            ? recalcPurchaseRow({
                ...r,
                supplyQty: { ...r.supplyQty, [supplyId]: savedComponentQty },
              })
            : r
        )
      );
    } finally {
      setSavingCell(null);
    }
    },
    [calc?.rows, updateRows, load, applyDeletedSupplyCell]
  );

  const collectReplaceTargets = (row) => {
    const supplies = calc?.supplies || [];
    const targets = [];
    for (const s of supplies) {
      const cell = row.supplyCells?.[s.id];
      if (!cell?.supplyItemId || cell.deleted) continue;
      if (cell.multiSource || (cell.parts?.length ?? 0) > 1) continue;
      const isKitComponent = Boolean(cell.isKitComponent && cell.kitProductId);
      const kitUnits = Math.max(0, Math.floor(Number(cell.quantity) || 0));
      const componentQty = Math.max(0, Math.floor(Number(row.supplyQty?.[s.id]) || 0));
      // Для аналога комплектующего в поставку пишем штуки; kitUnits — если ошибочно выбран комплект.
      const quantity = isKitComponent
        ? componentQty || kitUnits
        : kitUnits || componentQty;
      if (quantity < 1) continue;
      targets.push({
        supplyId: s.id,
        supplyLabel: s.label,
        supplyItemId: cell.supplyItemId,
        quantity,
        kitUnits: kitUnits || null,
        kitProductId: cell.kitProductId != null ? Number(cell.kitProductId) : null,
        isKitComponent,
      });
    }
    return targets;
  };

  const openReplaceRow = (row) => {
    if (!row || row.rowType === 'kit' || row.isKitHeader) return;
    const targets = collectReplaceTargets(row);
    if (!targets.length) {
      setErr('Нет поставок для замены по этой строке');
      return;
    }
    const anyKit = targets.some((t) => t.isKitComponent);
    setReplaceCtx({
      mode: anyKit ? 'add_all' : 'replace_all',
      targets,
      supplyLabel: `${targets.length} ${targets.length === 1 ? 'поставка' : 'поставок'}`,
      currentProductName: row.productName,
      currentSku: row.sku,
      defaultQty: Number(row.supplyQtyTotal) || targets[0].quantity,
    });
    setErr(null);
  };

  const handleReplaceConfirm = async ({ productId, quantity, product }) => {
    if (!replaceCtx) return;
    if (replaceCtx.mode === 'purchase_replace') {
      const rowKey = replaceCtx.rowKey;
      if (!rowKey || !productId) return;
      setPurchaseProductOverrideByKey((prev) => ({
        ...prev,
        [rowKey]: {
          productId: Number(productId),
          name: product?.name || product?.sku || `Товар #${productId}`,
          sku: product?.sku || null,
          barcode: product?.barcode || null,
          barcodes: Array.isArray(product?.barcodes) ? product.barcodes : undefined,
          cost: product?.cost != null ? Number(product.cost) : undefined,
        },
      }));
      setReplaceCtx(null);
      setPurchaseModalErr(null);
      return;
    }
    setReplaceSaving(true);
    setErr(null);
    try {
      if (replaceCtx.mode === 'replace_all' || replaceCtx.mode === 'add_all') {
        const targets = Array.isArray(replaceCtx.targets) ? replaceCtx.targets : [];
        const selectedIsKit =
          String(product?.product_type || product?.productType || '').toLowerCase() === 'kit';
        const parentKitIds = new Set(
          targets.map((t) => Number(t.kitProductId)).filter((n) => Number.isFinite(n) && n > 0)
        );
        if (parentKitIds.has(Number(productId))) {
          setErr(
            'Нельзя добавить сам комплект как аналог комплектующего — в поставку ушло бы число штук как число комплектов. Выберите обычный товар.'
          );
          return;
        }
        for (const t of targets) {
          if (replaceCtx.mode === 'add_all' || t.isKitComponent) {
            // Если выбран другой комплект — пишем число комплектов, иначе штуки комплектующего.
            const qtyToWrite =
              selectedIsKit && t.kitUnits != null && t.kitUnits > 0 ? t.kitUnits : t.quantity;
            await fboSuppliesApi.addSupplyItem(t.supplyId, {
              productId,
              quantity: qtyToWrite,
            });
          } else {
            await fboSuppliesApi.replaceSupplyItem(t.supplyId, t.supplyItemId, {
              productId,
              quantity: t.quantity,
            });
          }
        }
      } else if (replaceCtx.mode === 'add') {
        await fboSuppliesApi.addSupplyItem(replaceCtx.supplyId, { productId, quantity });
      } else {
        await fboSuppliesApi.replaceSupplyItem(replaceCtx.supplyId, replaceCtx.supplyItemId, {
          productId,
          quantity,
        });
      }
      setReplaceCtx(null);
      await load();
    } catch (e) {
      setErr(e.response?.data?.message || e.message || 'Не удалось сохранить замену');
    } finally {
      setReplaceSaving(false);
    }
  };

  const selectedPurchaseRows = useMemo(
    () => (calc?.rows || []).filter((r) => selectedRowKeys.has(r.key) && isRowSelectable(r)),
    [calc?.rows, selectedRowKeys]
  );

  /** В предпросмотре: схлопнуть по товару; позиции с 0 к закупке — внизу. */
  const purchasePreviewRows = useMemo(() => {
    const collapsed = collapsePurchaseRowsByProduct(
      selectedPurchaseRows,
      purchaseProductOverrideByKey
    );
    return sortCollapsedPurchasePreview(collapsed);
  }, [selectedPurchaseRows, purchaseProductOverrideByKey]);

  const selectedPurchaseItems = useMemo(() => {
    if (!purchaseOpen) return [];
    return expandCollapsedPurchaseItems(
      purchasePreviewRows,
      purchaseDraftQty,
      purchaseProductOverrideByKey
    );
  }, [purchaseOpen, purchasePreviewRows, purchaseDraftQty, purchaseProductOverrideByKey]);

  const selectedPurchaseDeclined = useMemo(() => {
    if (!purchaseOpen) return [];
    return shortfallCollapsedPurchaseItems(
      purchasePreviewRows,
      purchaseDraftQty,
      purchaseProductOverrideByKey
    );
  }, [purchaseOpen, purchasePreviewRows, purchaseDraftQty, purchaseProductOverrideByKey]);

  const openPurchaseModal = () => {
    const collapsed = collapsePurchaseRowsByProduct(selectedPurchaseRows, {});
    if (!collapsed.length) {
      setErr('Нет выбранных позиций для закупки');
      return;
    }
    const draft = {};
    for (const row of collapsed) {
      draft[row.key] = '0';
    }
    setPurchaseDraftQty(draft);
    setPurchaseProductOverrideByKey({});
    setPurchaseModalErr(null);
    setErr(null);
    setPurchaseOpen(true);
  };

  const openPurchaseProductReplace = (row) => {
    if (!row?.key) return;
    const qty = parseDraftQty(purchaseDraftQty[row.key]);
    const defaultQty = qty > 0 ? qty : Math.max(1, Number(row.remainingToPurchase) || 1);
    setReplaceCtx({
      mode: 'purchase_replace',
      rowKey: row.key,
      supplyLabel: null,
      currentProductName: purchaseProductOverrideByKey[row.key]?.name || row.productName,
      currentSku: purchaseProductOverrideByKey[row.key]?.sku || row.sku,
      defaultQty,
    });
    setPurchaseModalErr(null);
  };

  const handleExportExcel = async () => {
    if (!calc?.rows?.length || !supplyIdsForExport.length) return;
    setExportLoading(true);
    setErr(null);
    try {
      const { buffer, filename } = await fboSuppliesApi.downloadPurchaseCalcExcel({
        supplyIds: supplyIdsForExport,
        calc,
      });
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      let msg = e.response?.data?.message || e.message || 'Не удалось выгрузить Excel';
      if (e.response?.data instanceof ArrayBuffer) {
        try {
          const txt = new TextDecoder().decode(e.response.data);
          const j = JSON.parse(txt);
          msg = j.message || j.error || msg;
        } catch {
          /* ignore */
        }
      }
      setErr(msg);
    } finally {
      setExportLoading(false);
    }
  };

  const handleCreatePurchase = async (mode = 'create') => {
    const sid = session?.id ?? sessionIdFromUrl;
    if (!sid) {
      setPurchaseModalErr('Сессия расчёта не найдена');
      return;
    }
    if (!selectedPurchaseItems.length && !selectedPurchaseDeclined.length) {
      setPurchaseModalErr('Укажите количество или отметьте, что позиции не купили');
      return;
    }
    if (selectedPurchaseItems.length && !createSupplierId) {
      setPurchaseModalErr('Выберите поставщика');
      return;
    }
    const selectedSupplier = (suppliers || []).find(
      (s) => String(s.id) === String(createSupplierId)
    );
    const orderSend =
      mode === 'send' &&
      isProfileSupplierSyncEnabled(profile) &&
      supplierSendsOrders(selectedSupplier);
    let waitDays = null;
    if (orderSend) {
      const n = parseInt(maxWaitDays, 10);
      if (!Number.isFinite(n) || n < 0 || n > 60) {
        setPurchaseModalErr('Укажите, сколько дней готовы ждать товар (0–60)');
        return;
      }
      waitDays = n;
    }
    setPurchaseSaving(true);
    setPurchaseModalErr(null);
    setErr(null);
    setSuccessMsg(null);
    try {
      const res = await fboSuppliesApi.createPurchaseFromCalcSession(sid, {
        supplierId: createSupplierId ? Number(createSupplierId) : null,
        organizationId: Number(createOrganizationId),
        warehouseId: Number(createWarehouseId),
        items: selectedPurchaseItems,
        declined: selectedPurchaseDeclined,
        ...(waitDays != null ? { maxWaitDays: waitDays } : {}),
      });
      setSession(res.session);
      setPurchaseLinks(res.purchaseLinks || []);
      const nextCalc = applyCalcRows(res.calc, { withProgress: true });
      setCalc(nextCalc);
      setSelectedRowKeys(new Set());
      setPurchaseOpen(false);
      const fixCount = (nextCalc.rows || []).filter(rowNeedsSupplyFix).length;
      if (fixCount > 0) {
        setSuppliesOpen(true);
        setFilterSupplyFix(true);
      }
      const pid = res.purchaseId ?? res.purchase?.id;
      const pending = (res.calc?.rows || []).filter(isRowPendingPurchase).length;
      if (Array.isArray(res.purchases) && res.purchases.length) {
        const sent = res.purchases
          .map((p) => `№${p.id} (${p.warehouseName || 'склад'}, приезд ${formatPurchaseDate(p.plannedDeliveryDate)})`)
          .join('; ');
        const short = (res.uncovered || [])
          .filter((u) => u.missing > 0)
          .map((u) => `${u.sku || u.productId} — ${u.missing} шт.`)
          .join(', ');
        setSuccessMsg(
          [
            short
              ? `Отправлено поставщику: ${sent}. Не уложилось в срок: ${short}`
              : `Отправлено поставщику: ${sent}.`,
            fixCount > 0
              ? `В поставках осталось поправить ${fixCount} поз.: уменьшите или уберите то, что не купили.`
              : '',
          ]
            .filter(Boolean)
            .join(' ')
        );
      } else if (fixCount > 0) {
        setSuccessMsg(
          pid
            ? `Закупка №${pid} создана. В поставках осталось поправить ${fixCount} поз.: уменьшите или уберите то, что не купили.`
            : `Отмечено, что часть позиций не купили. В поставках осталось поправить ${fixCount} поз.`
        );
      } else if (res.session?.status === 'completed') {
        setSuccessMsg(
          pid
            ? `Закупка №${pid} создана. Все позиции расчёта оформлены — сессия завершена.`
            : 'Все позиции расчёта оформлены — сессия завершена.'
        );
      } else {
        setSuccessMsg(
          pid
            ? `Закупка №${pid} создана. Осталось оформить: ${pending} поз.`
            : `Закупка создана. Осталось оформить: ${pending} поз.`
        );
      }
    } catch (e) {
      setPurchaseModalErr(e.response?.data?.message || e.message || 'Не удалось создать закупку');
    } finally {
      setPurchaseSaving(false);
    }
  };

  const handleDeleteSession = async () => {
    const sid = session?.id ?? sessionIdFromUrl;
    if (!sid) return;
    if (
      !await appConfirm(
        `Удалить расчёт №${sid}?\nЗакупки, созданные из него, останутся. Удаляется только книга расчёта.`
      )
    ) {
      return;
    }
    setDeletingSession(true);
    setErr(null);
    try {
      await fboSuppliesApi.deletePurchaseCalcSession(sid);
      navigate('/stock-levels/fbo-supplies', { replace: true });
    } catch (e) {
      setErr(e.response?.data?.message || e.message || 'Не удалось удалить расчёт');
    } finally {
      setDeletingSession(false);
    }
  };

  const sectionHeader = STOCK_SECTION_HEADERS.fbo_purchase_calc;
  const calcNumber = session?.id ?? sessionIdFromUrl;
  const pageTitle = calcNumber ? `${sectionHeader.title} №${calcNumber}` : sectionHeader.title;

  if (loading) {
    return (
      <div className="fbo-supplies-page">
        <StockSectionHeader title={pageTitle} iconClass={sectionHeader.iconClass} subtitle={sectionHeader.subtitle} />
        Расчёт закупки…
      </div>
    );
  }

  return (
    <div className="fbo-supplies-page">
      <StockSectionHeader
        title={pageTitle}
        iconClass={sectionHeader.iconClass}
        subtitle={sectionHeader.subtitle}
        actions={
          session?.id ? (
            <Button
              type="button"
              variant="secondary"
              size="small"
              disabled={deletingSession}
              title="Удалить расчёт закупки"
              aria-label="Удалить расчёт закупки"
              onClick={() => void handleDeleteSession()}
            >
              {deletingSession ? '…' : 'Удалить'}
            </Button>
          ) : null
        }
      />

      <FboOpenCalcSessionsBanner excludeSessionId={session?.id ?? sessionIdFromUrl} compact />

      <div className="fbo-supplies-toolbar">
        <Button variant="secondary" size="small" onClick={() => navigate('/stock-levels/fbo-supplies')}>
          ← К поставкам
        </Button>
        {calc?.fboWarehouse?.label ? (
          <span className="fbo-forecast-settings-bar__field" style={{ margin: 0 }}>
            <span className="fbo-forecast-settings-bar__label">Склад</span>
            <strong>{calc.fboWarehouse.label}</strong>
          </span>
        ) : null}
        <div className="fbo-supplies-toolbar__spacer" />
        <Button
          variant="secondary"
          size="small"
          disabled={!calc?.rows?.length || exportLoading}
          onClick={handleExportExcel}
        >
          {exportLoading ? 'Выгрузка…' : 'Excel'}
        </Button>
        <Button
          variant="primary"
          size="small"
          disabled={!selectedPurchaseRows.length}
          onClick={openPurchaseModal}
        >
          Закупить выбранное ({selectedPurchaseRows.length})
        </Button>
      </div>

      {successMsg ? (
        <div className="alert alert-success" style={{ marginBottom: 12 }}>
          {successMsg}
        </div>
      ) : null}

      <ToastOnly message={err} />
      {!calc && !err ? (
        <div className="alert alert-info">
          Склад выбирается до расчёта. Вернитесь к поставкам, укажите склад и снова нажмите «Рассчитать закупку».
        </div>
      ) : null}

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 }}>
        <input
          type="search"
          className="form-control form-control-sm"
          style={{ width: 280 }}
          placeholder="Поиск: название, артикул или штрихкод"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {supplierBindingEnabled ? (
          <>
            <span className="muted" style={{ fontSize: 13 }}>Фильтр по поставщику</span>
            <select
              className="warehouse-ops-select"
              value={filterSupplierId}
              onChange={(e) => setFilterSupplierId(e.target.value)}
            >
              <option value="">Все товары</option>
              {(suppliers || []).map((s) => (
                <option key={s.id} value={String(s.id)}>
                  {s.name || `Поставщик #${s.id}`}
                </option>
              ))}
            </select>
          </>
        ) : null}
      </div>

      {supplyFixRows.length > 0 ? (
        <div className="alert alert-warning" style={{ marginBottom: 12 }}>
          В поставках осталось {supplyFixRows.length} поз., которые не закрыты закупкой.
          Раскройте поставки и уменьшите или уберите эти позиции.
          <button
            type="button"
            className="btn btn-link btn-sm p-0 ms-2"
            onClick={() => {
              setFilterSupplyFix((on) => !on);
              setSuppliesOpen(true);
            }}
          >
            {filterSupplyFix ? 'Показать все позиции' : 'Показать только их'}
          </button>
        </div>
      ) : null}

      {purchaseLinks.length > 0 ? (
        <div className="fbo-packing-hint" style={{ marginBottom: 12 }}>
          <strong>Закупки по этому расчёту:</strong>{' '}
          {purchaseLinks.map((l) => (
            <button
              key={l.id}
              type="button"
              className="btn btn-link btn-sm p-0 me-2"
              onClick={() =>
                navigate(`/stock-levels/purchases/${l.purchaseId}`)
              }
            >
              №{l.purchaseId}
              {l.supplierName ? ` (${l.supplierName})` : ''}
            </button>
          ))}
        </div>
      ) : null}

      {calc ? (
        <div className="fbo-purchase-calc-wrap table-responsive">
          <table className="table table-sm table-bordered fbo-purchase-calc-table">
            <thead>
              <tr>
                <th className="fbo-pc-check-col">
                  <input
                    type="checkbox"
                    checked={allSelectableSelected}
                    disabled={!visibleSelectableRows.length}
                    onChange={toggleSelectAll}
                    title="Выбрать все к закупке"
                  />
                </th>
                <th className="fbo-pc-sticky-col">Товар</th>
                <th>Артикул</th>
                <th title="Сумма количеств по всем поставкам">
                  <button
                    type="button"
                    className="fbo-pc-supplies-toggle"
                    aria-expanded={suppliesOpen}
                    title={suppliesOpen ? 'Скрыть поставки' : 'Показать поставки'}
                    onClick={() => setSuppliesOpen((open) => !open)}
                  >
                    <span className="fbo-pc-supplies-toggle__chevron" aria-hidden>
                      {suppliesOpen ? '▾' : '▸'}
                    </span>
                    В поставках
                  </button>
                </th>
                {suppliesOpen
                  ? calc.supplies.map((s) => (
                      <th key={s.id} className="fbo-pc-supply-col" title={s.columnTitle || s.label}>
                        <span className="fbo-pc-supply-head">
                          {s.marketplaceLabel ? (
                            <span className="fbo-pc-supply-mp">{s.marketplaceLabel}</span>
                          ) : null}
                          <span className="fbo-pc-supply-cluster">
                            {s.placementCluster || s.label}
                          </span>
                          {s.externalShipmentNumber ? (
                            <span className="fbo-pc-supply-num">{s.externalShipmentNumber}</span>
                          ) : null}
                        </span>
                      </th>
                    ))
                  : null}
                <th title="С наличия по поставкам этой строки, как на карточке поставки. Под числом — сколько закрыто открытой закупкой.">
                  Резерв
                </th>
                <th>К закупке</th>
                <th title="Сколько уже оформили закупками в этой сессии расчёта">Закуплено</th>
                <th>Себест.</th>
                <th>Итого себест.</th>
              </tr>
            </thead>
            <tbody ref={rowsBodyRef} onBlur={handleRowsBlur}>
              {(search.trim() || filterSupplierId || filterSupplyFix) && !visibleRows.length ? (
                <tr>
                  <td
                    colSpan={9 + (suppliesOpen ? calc.supplies.length : 0)}
                    className="text-center text-muted"
                  >
                    {filterSupplyFix
                      ? 'Нет позиций, которые нужно поправить в поставках'
                      : search.trim()
                        ? 'Ничего не найдено'
                        : 'Нет товаров выбранного поставщика в этом расчёте'}
                  </td>
                </tr>
              ) : null}
              {visibleRows.map((row) => {
                const isKitHeader = row.rowType === 'kit' || row.isKitHeader;
                const isComponent = row.rowType === 'component';
                const selectable = isRowSelectable(row);
                const checked = selectedRowKeys.has(row.key);
                const rowReplaceTargets = isKitHeader ? [] : collectReplaceTargets(row);
                return (
                <tr
                  key={row.key}
                  className={[
                    row.purchaseComplete && !isKitHeader && !rowNeedsSupplyFix(row)
                      ? 'fbo-item-row--complete'
                      : '',
                    rowNeedsSupplyFix(row) ? 'fbo-pc-row-supply-fix' : '',
                    checked ? 'fbo-pc-row-selected' : '',
                    isKitHeader ? 'fbo-pc-kit-header-row' : '',
                    isComponent ? 'fbo-pc-kit-component-row' : '',
                    selectable ? 'fbo-pc-row-selectable' : '',
                  ].filter(Boolean).join(' ')}
                  onClick={
                    selectable
                      ? (e) => {
                          if (e.target.closest('input, button, a, select, textarea')) return;
                          toggleRowSelected(row.key);
                        }
                      : undefined
                  }
                >
                  <td className="fbo-pc-check-col">
                    {selectable ? (
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleRowSelected(row.key)}
                        aria-label={`Выбрать ${row.sku || row.productName || 'позицию'}`}
                      />
                    ) : null}
                  </td>
                  <td className="fbo-pc-sticky-col">
                    {isKitHeader ? (
                      <div className="fbo-pc-kit-header-name">
                        <span className="badge bg-secondary me-1">комплект</span>
                        <span className="fbo-pc-name" title={getPurchaseRowDisplayName(row)}>
                          {getPurchaseRowDisplayName(row)}
                        </span>
                        {Number(row.wholeKitAvailable) > 0 ? (
                          <span
                            className="text-muted small"
                            title="Готовые комплекты на складе списания. Они закрывают поставку, комплектующие под них не закупаются."
                          >
                            готовых {Number(row.wholeKitAvailable)}
                          </span>
                        ) : null}
                      </div>
                    ) : (
                      <div
                        className={`${isComponent ? 'fbo-pc-kit-component-name' : 'fbo-pc-plain-name'} fbo-pc-row-replace`}
                      >
                        {isComponent ? <span className="fbo-pc-kit-component-marker" aria-hidden>↳</span> : null}
                        <span className="fbo-pc-name" title={getPurchaseRowDisplayName(row)}>
                          {getPurchaseRowDisplayName(row)}
                        </span>
                        {rowReplaceTargets.length > 0 ? (
                          <Button
                            type="button"
                            variant="secondary"
                            size="small"
                            className="btn-icon btn-icon-only fbo-pc-row-replace-btn"
                            disabled={replaceSaving}
                            title={
                              isComponent
                                ? 'Добавить аналог во все поставки (кол-во сохранится)'
                                : 'Заменить товар во всех поставках (кол-во сохранится)'
                            }
                            aria-label={
                              isComponent
                                ? 'Добавить аналог во все поставки'
                                : 'Заменить товар во всех поставках'
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              openReplaceRow(row);
                            }}
                          >
                            ⇄
                          </Button>
                        ) : null}
                      </div>
                    )}
                  </td>
                  <td>
                    {row.sku ? (
                      <button
                        type="button"
                        className={[
                          'fbo-pc-sku-copy',
                          copiedSkuKey === row.key ? 'fbo-pc-sku-copy--done' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        title={
                          copiedSkuKey === row.key
                            ? 'Скопировано'
                            : 'Нажмите, чтобы скопировать артикул'
                        }
                        aria-label={`Скопировать артикул ${row.sku}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          copySku(row.key, row.sku);
                        }}
                      >
                        {copiedSkuKey === row.key ? 'Скопировано' : row.sku}
                      </button>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td>
                    <strong>{row.supplyQtyTotal ?? 0}</strong>
                    {isKitHeader ? <span className="text-muted small"> компл.</span> : null}
                  </td>
                  {suppliesOpen
                    ? calc.supplies.map((s) => {
                    const cell = row.supplyCells?.[s.id];
                    const cellKey = cell?.supplyItemId
                      ? `${s.id}:${cell.supplyItemId}`
                      : null;
                    const restoreKey = `${row.key}:${s.id}`;
                    const isSaving = savingCell === cellKey;
                    const isRestoring = restoringCell === restoreKey;
                    const val = row.supplyQty[s.id];

                    if (cell?.deleted && cell.restore) {
                      return (
                        <td key={s.id} className="text-center">
                          <div className="fbo-pc-supply-stack">
                            <div className="fbo-pc-supply-cell">
                              <span className="text-muted">0</span>
                              <Button
                                variant="secondary"
                                size="small"
                                className="fbo-pc-restore-btn"
                                disabled={isRestoring || replaceSaving}
                                title="Восстановить позицию в поставке"
                                aria-label="Восстановить позицию в поставке"
                                onClick={() => handleRestoreSupplyCell(row.key, s.id)}
                              >
                                {isRestoring ? '…' : '↶'}
                              </Button>
                            </div>
                            <SupplyReserveNote row={row} cell={cell} />
                          </div>
                        </td>
                      );
                    }

                    const readOnlyCell =
                      !cell?.supplyItemId ||
                      cell.multiSource ||
                      (cell.parts?.length ?? 0) > 1;

                    if (readOnlyCell) {
                      return (
                        <td key={s.id} className="text-center">
                          <div className="fbo-pc-supply-stack">
                            <span>{val != null ? val : '—'}</span>
                            <SupplyReserveNote row={row} cell={cell} />
                          </div>
                        </td>
                      );
                    }
                    return (
                      <td key={s.id} className="text-center">
                        <div className="fbo-pc-supply-stack">
                          <div className="fbo-pc-supply-cell">
                            <input
                              type="number"
                              min={0}
                              max={99999}
                              className={`form-control form-control-sm fbo-pc-qty-input${
                                isSaving ? ' fbo-pc-qty-saving' : ''
                              }`}
                              value={val ?? 0}
                              disabled={isSaving}
                              title={
                                isKitHeader
                                  ? 'Количество комплектов в поставке'
                                  : cell.isKitComponent
                                    ? `${cell.quantity ?? 0} компл. × ${cell.perKit ?? 1} шт. В поставке сохраняется число комплектов.`
                                    : undefined
                              }
                              onChange={(e) =>
                                handleSupplyQtyChange(row.key, s.id, e.target.value)
                              }
                              onBlur={() => handleSupplyQtyBlur(row.key, s.id)}
                            />
                          </div>
                          <SupplyReserveNote row={row} cell={cell} />
                        </div>
                      </td>
                    );
                  })
                    : null}
                  <td>
                    {isKitHeader ? (
                      Number(row.wholeKitAvailable) > 0 ? (
                        <span title="Готовые комплекты, доступные этим поставкам">
                          {Number(row.wholeKitAvailable)}
                        </span>
                      ) : (
                        '—'
                      )
                    ) : (
                      <>
                        {reservedForPurchaseSupplies(row)}
                        {incomingForPurchaseSupplies(row) > 0 ? (
                          <div className="text-muted small">
                            путь {incomingForPurchaseSupplies(row)}
                          </div>
                        ) : null}
                      </>
                    )}
                  </td>
                  <td>
                    {isKitHeader ? (
                      <span className="text-muted">—</span>
                    ) : (
                      <>
                        <strong>{row.remainingToPurchase ?? row.toPurchase}</strong>
                        {rowNeedsSupplyFix(row) ? (
                          <div className="fbo-pc-supply-fix-note">
                            не купили {Math.max(0, Number(row.unboughtQty) || 0)} — поправьте поставки
                          </div>
                        ) : null}
                        {row.isKitComponentRow && row.perKit > 1 ? (
                          <div className="text-muted small">{row.perKit} шт./компл.</div>
                        ) : null}
                      </>
                    )}
                  </td>
                  <td
                    title={
                      isKitHeader
                        ? undefined
                        : 'Оформлено закупками в этой сессии (не уменьшается, пока не пересчитаете сессию)'
                    }
                  >
                    {isKitHeader ? '—' : row.purchasedQty > 0 ? row.purchasedQty : '—'}
                  </td>
                  <td>{isKitHeader ? '—' : fmtMoney(row.cost)}</td>
                  <td>{isKitHeader ? '—' : fmtMoney(row.lineCostTotal)}</td>
                </tr>
              );
              })}
            </tbody>
            <tfoot>
              <tr className="fbo-purchase-calc-tfoot">
                <th colSpan={3} className="text-end">
                  Итого к закупке
                </th>
                <th>
                  <strong>{visibleTotals.supplyQtyTotal ?? 0}</strong>
                </th>
                {suppliesOpen && calc.supplies.length ? (
                  <th colSpan={calc.supplies.length} />
                ) : null}
                <th />
                <th>
                  <strong>{visibleTotals.toPurchaseQty}</strong>
                </th>
                <th>{visibleTotals.purchasedQty > 0 ? visibleTotals.purchasedQty : '—'}</th>
                <th />
                <th>
                  <strong>{fmtMoney(visibleTotals.costSum)}</strong>
                </th>
              </tr>
            </tfoot>
          </table>
        </div>
      ) : null}

      <FboPurchaseReplaceModal
        context={replaceCtx}
        saving={replaceSaving}
        onClose={() => !replaceSaving && setReplaceCtx(null)}
        onConfirm={handleReplaceConfirm}
      />

      <FboPurchaseCreateModal
        isOpen={purchaseOpen}
        saving={purchaseSaving}
        rows={purchasePreviewRows}
        qtyByKey={purchaseDraftQty}
        productOverrideByKey={purchaseProductOverrideByKey}
        onQtyChange={(rowKey, value) => {
          setPurchaseDraftQty((prev) => ({ ...prev, [rowKey]: value }));
          setPurchaseModalErr(null);
        }}
        onReplaceProduct={openPurchaseProductReplace}
        suppliers={suppliers}
        organizations={organizations}
        warehouses={warehouses}
        supplierId={createSupplierId}
        organizationId={createOrganizationId}
        warehouseId={createWarehouseId}
        onSupplierChange={setCreateSupplierId}
        onOrganizationChange={setCreateOrganizationId}
        onWarehouseChange={setCreateWarehouseId}
        orderSend={
          isProfileSupplierSyncEnabled(profile) &&
          supplierSendsOrders(
            (suppliers || []).find((s) => String(s.id) === String(createSupplierId))
          )
        }
        maxWaitDays={maxWaitDays}
        onMaxWaitDaysChange={(value) => {
          setMaxWaitDays(value);
          setPurchaseModalErr(null);
        }}
        error={purchaseModalErr}
        onClose={() => !purchaseSaving && setPurchaseOpen(false)}
        onConfirm={handleCreatePurchase}
      />
    </div>
  );
}

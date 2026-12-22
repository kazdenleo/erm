/**
 * Прогноз закупки по продажам FBS
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { PageTitle } from '../../../components/layout/PageTitle/PageTitle';
import { Button } from '../../../components/common/Button/Button';
import { Modal } from '../../../components/common/Modal/Modal';
import { useOrganizations } from '../../../hooks/useOrganizations';
import { useWarehouses } from '../../../hooks/useWarehouses';
import { useSuppliers } from '../../../hooks/useSuppliers';
import { useCategories } from '../../../hooks/useCategories';
import {
  applySingleOrgWarehouseDefaults,
  useStockDestinationDefaults,
  warehouseDisplayLabel,
} from '../../../utils/stockDestinationDefaults';
import { procurementForecastApi } from '../../../services/procurementForecast.api';
import { purchasesApi } from '../../../services/purchases.api';
import { LowStockPanel } from '../LowStockPanel';
import { toastSuccess } from '../../../utils/uiFeedback.js';
import './ProcurementForecast.css';

function formatYmd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function defaultSalesRange(days = 7) {
  const n = Math.max(1, Math.floor(Number(days) || 7));
  const to = new Date();
  const from = new Date(to);
  from.setDate(from.getDate() - (n - 1));
  return { from: formatYmd(from), to: formatYmd(to) };
}

const SALES_PERIOD_PRESETS = [7, 14, 28];

function daysInclusiveYmd(fromYmd, toYmd) {
  if (!fromYmd || !toYmd) return null;
  const [y1, m1, d1] = fromYmd.split('-').map((x) => parseInt(x, 10));
  const [y2, m2, d2] = toYmd.split('-').map((x) => parseInt(x, 10));
  if (![y1, m1, d1, y2, m2, d2].every((n) => Number.isFinite(n))) return null;
  const start = Date.UTC(y1, m1 - 1, d1);
  const end = Date.UTC(y2, m2 - 1, d2);
  return Math.max(1, Math.floor((end - start) / 86400000) + 1);
}

function formatQty(n) {
  if (!Number.isFinite(n)) return '0';
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(n));
}

function formatCoef(n) {
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(Number(n) || 0);
}

function parseCost(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function formatMoney(n) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  return new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(n));
}

function lineCostTotal(qty, cost) {
  const unit = parseCost(cost);
  const q = Math.floor(Number(qty));
  if (unit == null || !Number.isFinite(q) || q <= 0) return null;
  return Math.round(q * unit * 100) / 100;
}

function sumKnownCosts(rows, qtyOf) {
  let costSum = 0;
  let linesWithoutCost = 0;
  let lines = 0;
  for (const row of rows || []) {
    const qty = Math.floor(Number(qtyOf(row)));
    if (!Number.isFinite(qty) || qty <= 0) continue;
    lines += 1;
    const total = lineCostTotal(qty, row.cost);
    if (total == null) linesWithoutCost += 1;
    else costSum += total;
  }
  return {
    costSum: Math.round(costSum * 100) / 100,
    linesWithoutCost,
    lines,
  };
}

export function ProcurementForecast() {
  const initialRange = useMemo(() => defaultSalesRange(7), []);
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') === 'low' ? 'low' : 'forecast';
  const { organizations } = useOrganizations();
  const { warehouses } = useWarehouses();
  const { suppliers } = useSuppliers();
  const { categories } = useCategories();
  const { destWarehouses, singleOrganizationId, singleWarehouseId } = useStockDestinationDefaults(
    organizations,
    warehouses
  );
  const ownWarehouses = useMemo(
    () =>
      (warehouses || []).filter(
        (w) => w && String(w.type || '').toLowerCase() !== 'supplier' && !w.supplierId
      ),
    [warehouses]
  );

  const setActiveTab = useCallback(
    (tab) => {
      const next = new URLSearchParams(searchParams);
      if (tab === 'low') next.set('tab', 'low');
      else next.delete('tab');
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const [organizationId, setOrganizationId] = useState('');
  const [warehouseId, setWarehouseId] = useState('');
  const [salesDateFrom, setSalesDateFrom] = useState(initialRange.from);
  const [salesDateTo, setSalesDateTo] = useState(initialRange.to);
  const [procurementDays, setProcurementDays] = useState(7);
  const [bufferPercent, setBufferPercent] = useState('');
  const [excludeStockoutDays, setExcludeStockoutDays] = useState(true);
  const [seasonality, setSeasonality] = useState(true);
  const [tableSupplierId, setTableSupplierId] = useState('');
  const [tableCategoryId, setTableCategoryId] = useState('');
  const [showZeroToPurchase, setShowZeroToPurchase] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [purchaseOpen, setPurchaseOpen] = useState(false);
  const [createSupplierId, setCreateSupplierId] = useState('');
  const [createOrganizationId, setCreateOrganizationId] = useState('');
  const [createWarehouseId, setCreateWarehouseId] = useState('');
  /** Позиции в окне создания: { productId, productName, productSku, quantity, cost } */
  const [purchaseDraftItems, setPurchaseDraftItems] = useState([]);
  const [purchaseSaving, setPurchaseSaving] = useState(false);
  const [successMsg, setSuccessMsg] = useState(null);

  useEffect(() => {
    applySingleOrgWarehouseDefaults({
      singleOrganizationId,
      singleWarehouseId,
      organizationId,
      warehouseId,
      setOrganizationId,
      setWarehouseId,
    });
  }, [singleOrganizationId, singleWarehouseId, organizationId, warehouseId]);

  useEffect(() => {
    if (!purchaseOpen) return;
    const nextOrg = createOrganizationId || organizationId;
    const nextWh = createWarehouseId || warehouseId;
    applySingleOrgWarehouseDefaults({
      singleOrganizationId,
      singleWarehouseId,
      organizationId: nextOrg,
      warehouseId: nextWh,
      setOrganizationId: setCreateOrganizationId,
      setWarehouseId: setCreateWarehouseId,
    });
  }, [
    purchaseOpen,
    singleOrganizationId,
    singleWarehouseId,
    organizationId,
    warehouseId,
    createOrganizationId,
    createWarehouseId,
  ]);

  const canLoad =
    String(organizationId || '').trim() !== '' && String(warehouseId || '').trim() !== '';

  const fetchForecast = useCallback(async () => {
    const bufRaw = String(bufferPercent || '').trim();
    const bufNum = bufRaw === '' ? 0 : Number(bufRaw);
    const res = await procurementForecastApi.getFbsForecast({
      organizationId,
      warehouseId,
      salesDateFrom,
      salesDateTo,
      procurementDays,
      bufferPercent: Number.isFinite(bufNum) ? bufNum : 0,
      excludeStockoutDays: excludeStockoutDays ? 1 : 0,
      seasonality: seasonality ? 1 : 0,
    });
    return res?.data ?? null;
  }, [
    organizationId,
    warehouseId,
    salesDateFrom,
    salesDateTo,
    procurementDays,
    bufferPercent,
    excludeStockoutDays,
    seasonality,
  ]);

  const applySalesPeriodPreset = (days) => {
    const range = defaultSalesRange(days);
    setSalesDateFrom(range.from);
    setSalesDateTo(range.to);
    setProcurementDays(days);
  };

  const activeSalesPreset = useMemo(() => {
    const n = daysInclusiveYmd(salesDateFrom, salesDateTo);
    if (n == null) return null;
    const today = formatYmd(new Date());
    if (salesDateTo !== today) return null;
    return SALES_PERIOD_PRESETS.includes(n) ? n : null;
  }, [salesDateFrom, salesDateTo]);

  const load = useCallback(async () => {
    if (!canLoad) {
      setError('Выберите организацию и склад');
      return;
    }
    setLoading(true);
    setError(null);
    setSuccessMsg(null);
    setSelectedIds(new Set());
    setTableSupplierId('');
    try {
      const next = await fetchForecast();
      setData(next);
    } catch (e) {
      setError(e?.response?.data?.message || e?.message || 'Не удалось построить прогноз');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [canLoad, fetchForecast]);

  const allItems = Array.isArray(data?.items) ? data.items : [];

  const categoryNameById = useMemo(() => {
    const m = new Map();
    for (const c of categories || []) {
      if (c?.id != null) m.set(Number(c.id), c.name || `#${c.id}`);
    }
    return m;
  }, [categories]);

  const tableSuppliers = useMemo(() => {
    const map = new Map();
    for (const row of allItems) {
      if (row.supplierId != null) {
        map.set(row.supplierId, row.supplierName || `#${row.supplierId}`);
      }
    }
    return [...map.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'));
  }, [allItems]);

  const tableCategories = useMemo(() => {
    const map = new Map();
    for (const row of allItems) {
      if (row.categoryId == null) continue;
      const id = Number(row.categoryId);
      if (!Number.isFinite(id)) continue;
      map.set(id, categoryNameById.get(id) || `Категория #${id}`);
    }
    return [...map.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name), 'ru'));
  }, [allItems, categoryNameById]);

  const applyTableFilters = useCallback(
    (list) => {
      let next = list;
      if (tableSupplierId) {
        const sid = parseInt(tableSupplierId, 10);
        next = next.filter((row) => row.supplierId === sid);
      }
      if (tableCategoryId) {
        const cid = parseInt(tableCategoryId, 10);
        next = next.filter((row) => Number(row.categoryId) === cid);
      }
      return next;
    },
    [tableSupplierId, tableCategoryId]
  );

  const items = useMemo(() => {
    let list = applyTableFilters(allItems);
    list = [...list].sort((a, b) => {
      const ta = Number(a.toPurchase) || 0;
      const tb = Number(b.toPurchase) || 0;
      const aNeed = ta > 0 ? 1 : 0;
      const bNeed = tb > 0 ? 1 : 0;
      if (aNeed !== bNeed) return bNeed - aNeed;
      if (tb !== ta) return tb - ta;
      return (Number(b.soldQty) || 0) - (Number(a.soldQty) || 0);
    });
    if (!showZeroToPurchase) {
      list = list.filter((row) => (Number(row.toPurchase) || 0) > 0);
    }
    return list;
  }, [allItems, applyTableFilters, showZeroToPurchase]);

  const selectableItems = useMemo(
    () => items.filter((row) => (Number(row.toPurchase) || 0) > 0),
    [items]
  );

  const hiddenZeroCount = useMemo(() => {
    const list = applyTableFilters(allItems);
    return list.filter((row) => (Number(row.toPurchase) || 0) <= 0).length;
  }, [allItems, applyTableFilters]);

  const toggleRow = (productId) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  };

  const toggleAll = () => {
    if (selectedIds.size >= selectableItems.length && selectableItems.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(selectableItems.map((r) => r.productId)));
    }
  };

  const openPurchase = () => {
    if (!selectedIds.size) return;
    const selectedRows = allItems.filter(
      (r) => selectedIds.has(r.productId) && (Number(r.toPurchase) || 0) > 0
    );
    if (!selectedRows.length) return;

    const draft = selectedRows.map((r) => ({
      productId: r.productId,
      productName: r.productName || '',
      productSku: r.productSku || '',
      quantity: Math.max(1, Math.round(Number(r.toPurchase) || 0)),
      cost: parseCost(r.cost),
    }));

    setPurchaseDraftItems(draft);
    // Поставщика не подставляем: в одной закупке могут быть товары разных поставщиков.
    setCreateSupplierId('');
    setCreateOrganizationId(organizationId || '');
    setCreateWarehouseId(warehouseId || '');
    setError(null);
    setPurchaseOpen(true);
  };

  const updateDraftQty = (productId, raw) => {
    setPurchaseDraftItems((prev) =>
      prev.map((it) =>
        it.productId === productId ? { ...it, quantity: raw } : it
      )
    );
  };

  const removeDraftItem = (productId) => {
    setPurchaseDraftItems((prev) => prev.filter((it) => it.productId !== productId));
  };

  const closePurchaseModal = () => {
    if (purchaseSaving) return;
    setPurchaseOpen(false);
    setPurchaseDraftItems([]);
  };

  const createPurchase = async () => {
    const sid = parseInt(createSupplierId, 10);
    const orgId = parseInt(createOrganizationId, 10);
    const whId = parseInt(createWarehouseId, 10);
    if (!Number.isFinite(sid) || sid < 1) {
      setError('Выберите поставщика для закупки');
      return;
    }
    if (!Number.isFinite(orgId) || orgId < 1) {
      setError('Выберите организацию для закупки');
      return;
    }
    if (!Number.isFinite(whId) || whId < 1) {
      setError('Выберите склад для закупки');
      return;
    }

    const itemsPayload = [];
    for (const it of purchaseDraftItems) {
      const qty = Math.floor(Number(it.quantity));
      if (!Number.isFinite(qty) || qty < 1) continue;
      itemsPayload.push({ productId: it.productId, quantity: qty });
    }
    if (!itemsPayload.length) {
      setError('Укажите количество хотя бы по одной позиции (или удалите ненужные)');
      return;
    }

    setPurchaseSaving(true);
    setError(null);
    try {
      const result = await purchasesApi.create({
        supplierId: sid,
        organizationId: orgId,
        warehouseId: whId,
        items: itemsPayload,
        note: `Прогноз закупки · продажи ${salesDateFrom}–${salesDateTo} · на ${procurementDays} дн.`,
      });
      const purchaseId = result?.id ?? result?.purchaseId;
      const purchasedIds = new Set(itemsPayload.map((x) => x.productId));

      setPurchaseOpen(false);
      setPurchaseDraftItems([]);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of purchasedIds) next.delete(id);
        return next;
      });

      // Остаёмся на прогнозе и обновляем «В пути» / «Закупить»
      setLoading(true);
      try {
        const next = await fetchForecast();
        setData(next);
        const okText = purchaseId
          ? `Создана закупка №${purchaseId}. Таблица обновлена — можно выбрать следующие позиции.`
          : 'Закупка создана. Таблица обновлена — можно выбрать следующие позиции.';
        setSuccessMsg(okText);
        toastSuccess(purchaseId ? `Закупка №${purchaseId} создана` : 'Закупка создана');
      } catch (reloadErr) {
        setSuccessMsg(
          purchaseId
            ? `Создана закупка №${purchaseId}. Не удалось обновить таблицу — нажмите «Сформировать таблицу».`
            : 'Закупка создана. Обновите таблицу вручную.'
        );
        toastSuccess(purchaseId ? `Закупка №${purchaseId} создана` : 'Закупка создана');
        setError(
          reloadErr?.response?.data?.message ||
            reloadErr?.message ||
            'Закупка создана, но прогноз не обновился'
        );
      } finally {
        setLoading(false);
      }
    } catch (e) {
      setError(e?.response?.data?.message || e?.message || 'Не удалось создать закупку');
    } finally {
      setPurchaseSaving(false);
    }
  };

  const draftQtyTotal = useMemo(
    () =>
      purchaseDraftItems.reduce((sum, it) => {
        const q = Math.floor(Number(it.quantity));
        return sum + (Number.isFinite(q) && q > 0 ? q : 0);
      }, 0),
    [purchaseDraftItems]
  );

  const visibleCostTotals = useMemo(
    () => sumKnownCosts(items, (row) => row.toPurchase),
    [items]
  );

  const draftCostTotals = useMemo(
    () => sumKnownCosts(purchaseDraftItems, (row) => row.quantity),
    [purchaseDraftItems]
  );

  return (
    <div className="procurement-forecast">
      <PageTitle
        iconClass="pe-7s-calculator"
        iconBgClass="bg-mean-fruit"
        title="Прогноз закупки"
        subtitle={
          activeTab === 'low'
            ? 'Уведомления и остаток дней запаса — что заканчивается и сколько заказать'
            : 'Продажи FBS за период → потребность на период закупки'
        }
        actions={
          <Link to="/stock-levels/purchases" className="procurement-forecast__back-link">
            ← К закупкам
          </Link>
        }
      />

      <div className="procurement-forecast__tabs" role="tablist" aria-label="Режим прогноза">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'forecast'}
          className={`procurement-forecast__tab${activeTab === 'forecast' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('forecast')}
        >
          План закупки
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'low'}
          className={`procurement-forecast__tab${activeTab === 'low' ? ' is-active' : ''}`}
          onClick={() => setActiveTab('low')}
        >
          Скоро закончится
        </button>
      </div>

      {activeTab === 'low' ? (
        <LowStockPanel ownWarehouses={ownWarehouses} />
      ) : (
        <>
      <div className="procurement-forecast__setup">
        <h3 className="procurement-forecast__setup-title">Параметры</h3>
        <div className="procurement-forecast__filters erp-filter-bar">
          <label className="procurement-forecast__field">
            <span>Организация</span>
            <select value={organizationId} onChange={(e) => setOrganizationId(e.target.value)}>
              <option value="">— выберите —</option>
              {(organizations || []).map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name || o.legalName || `#${o.id}`}
                </option>
              ))}
            </select>
          </label>
          <label className="procurement-forecast__field">
            <span>Склад</span>
            <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
              <option value="">— выберите —</option>
              {destWarehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {warehouseDisplayLabel(w, w.id)}
                </option>
              ))}
            </select>
          </label>
          <label className="procurement-forecast__field">
            <span>Период продаж</span>
            <div className="procurement-forecast__presets">
              {SALES_PERIOD_PRESETS.map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`procurement-forecast__preset-btn${
                    activeSalesPreset === d ? ' is-active' : ''
                  }`}
                  onClick={() => applySalesPeriodPreset(d)}
                >
                  {d} дн.
                </button>
              ))}
            </div>
          </label>
          <label className="procurement-forecast__field">
            <span>Продажи с</span>
            <input
              type="date"
              value={salesDateFrom}
              onChange={(e) => setSalesDateFrom(e.target.value)}
            />
          </label>
          <label className="procurement-forecast__field">
            <span>Продажи по</span>
            <input type="date" value={salesDateTo} onChange={(e) => setSalesDateTo(e.target.value)} />
          </label>
          <label className="procurement-forecast__field">
            <span>Закупка на, дней</span>
            <input
              type="number"
              min={1}
              max={365}
              value={procurementDays}
              onChange={(e) => setProcurementDays(Math.max(1, parseInt(e.target.value, 10) || 7))}
            />
          </label>
          <label className="procurement-forecast__field" title="Необязательно: запас сверх темпа продаж">
            <span>Запас, %</span>
            <input
              type="number"
              min={0}
              max={500}
              step={1}
              placeholder="0"
              value={bufferPercent}
              onChange={(e) => setBufferPercent(e.target.value)}
            />
          </label>
          <label
            className="procurement-forecast__toggle"
            title="Дни, когда товара не было на складе, не учитываются в темпе продаж — иначе они занижают прогноз"
          >
            <input
              type="checkbox"
              checked={excludeStockoutDays}
              onChange={(e) => setExcludeStockoutDays(e.target.checked)}
            />
            <span>Без дней «нет в наличии»</span>
          </label>
          <label className="procurement-forecast__toggle">
            <input type="checkbox" checked={seasonality} onChange={(e) => setSeasonality(e.target.checked)} />
            <span
              className="procurement-forecast__hint-target"
              title={
                'Умножает темп продаж на сезонный коэффициент.\n\n' +
                'Сравнивает продажи год назад: период как ваш «продажи» и период как будущая закупка (окно ≥ 28 дн.).\n' +
                'Считает только по категории товара и только если год назад данных достаточно. Иначе коэффициент = 1 (без поправки).\n' +
                'Коэффициент в пределах 0,5–3. Без галочки — текущий темп без сезонности.'
              }
            >
              Сезонность
              <span className="procurement-forecast__hint" aria-hidden="true">
                ?
              </span>
            </span>
          </label>
          <Button variant="primary" onClick={load} disabled={loading || !canLoad}>
            {loading ? 'Расчёт…' : 'Сформировать таблицу'}
          </Button>
        </div>
      </div>

      {error && <div className="procurement-forecast__error">{error}</div>}
      {successMsg && <div className="procurement-forecast__success">{successMsg}</div>}

      {data && (
        <>
          <div className="procurement-forecast__summary">
            <span>
              Продано за период: <strong>{formatQty(data.summary?.soldQty)}</strong> шт.
            </span>
            <span>
              К закупке: <strong>{formatQty(data.summary?.toPurchase)}</strong> шт. (
              {data.summary?.linesToPurchase || 0} поз.)
            </span>
            <span>
              Сумма себестоимости:{' '}
              <strong>{formatMoney(visibleCostTotals.costSum)}</strong>
              {visibleCostTotals.linesWithoutCost > 0
                ? ` · без себестоимости: ${visibleCostTotals.linesWithoutCost}`
                : ''}
            </span>
            <span className="muted">
              Формула: (продажи / {data.options?.excludeStockoutDays ? 'дней в наличии' : `${data.salesPeriod?.days} дн.`})
              {data.options?.seasonality ? ' × сезонность' : ''} × {data.procurementDays} дн.
              {Number(data.bufferPercent) > 0
                ? ` × (1 + ${Number(data.bufferPercent)}%)`
                : ''}{' '}
              − доступно − в пути − в комплектах
            </span>
            {data.options?.seasonality ? (
              <span
                className="muted"
                title={
                  data.options?.seasonLastYear
                    ? `Год назад: продажи ${data.options.seasonLastYear.sales?.from}–${data.options.seasonLastYear.sales?.to}, закупка ${data.options.seasonLastYear.future?.from}–${data.options.seasonLastYear.future?.to}`
                    : undefined
                }
              >
                Сезонность только по категориям с достаточными продажами год назад; иначе ×1
              </span>
            ) : null}
          </div>

          <div className="procurement-forecast__toolbar">
            <label className="procurement-forecast__field">
              <span>Поставщик</span>
              <select value={tableSupplierId} onChange={(e) => setTableSupplierId(e.target.value)}>
                <option value="">Все</option>
                {tableSuppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="procurement-forecast__field">
              <span>Категория</span>
              <select value={tableCategoryId} onChange={(e) => setTableCategoryId(e.target.value)}>
                <option value="">Все</option>
                {tableCategories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="procurement-forecast__toggle">
              <input
                type="checkbox"
                checked={showZeroToPurchase}
                onChange={(e) => setShowZeroToPurchase(e.target.checked)}
              />
              <span>
                Показать с «Закупить» = 0
                {hiddenZeroCount > 0 && !showZeroToPurchase
                  ? ` (скрыто ${hiddenZeroCount})`
                  : ''}
              </span>
            </label>
            <Button
              variant="primary"
              size="small"
              onClick={openPurchase}
              disabled={!selectedIds.size}
            >
              Создать закупку ({selectedIds.size})
            </Button>
          </div>

          <div className="procurement-forecast__table-wrap">
            <table className="procurement-forecast__table table">
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      checked={
                        selectableItems.length > 0 &&
                        selectableItems.every((r) => selectedIds.has(r.productId))
                      }
                      onChange={toggleAll}
                      aria-label="Выбрать все"
                    />
                  </th>
                  <th>Товар</th>
                  <th>Артикул</th>
                  <th>Поставщик</th>
                  <th className="procurement-forecast__num">Продано</th>
                  <th
                    className="procurement-forecast__num"
                    title="Дней в наличии из периода продаж. Темп считается только по ним"
                  >
                    В наличии, дн.
                  </th>
                  <th
                    className="procurement-forecast__num"
                    title="Сезонный коэффициент по категории (К). Если год назад данных мало — без поправки"
                  >
                    Сезон
                  </th>
                  <th className="procurement-forecast__num" title="Прогноз продаж на период закупки">
                    Потребность
                  </th>
                  <th
                    className="procurement-forecast__num"
                    title="Свободное количество на складе: наличие минус резерв (в т.ч. собранные, но не отгруженные заказы)"
                  >
                    Доступно
                  </th>
                  <th className="procurement-forecast__num">В пути</th>
                  <th
                    className="procurement-forecast__num"
                    title="Штуки комплектующей внутри собранных комплектов на этом складе"
                  >
                    В комплектах
                  </th>
                  <th className="procurement-forecast__num">Закупить</th>
                  <th
                    className="procurement-forecast__num procurement-forecast__num--money"
                    title="Себестоимость из карточки товара"
                  >
                    Себестоимость
                  </th>
                  <th
                    className="procurement-forecast__num procurement-forecast__num--money"
                    title="Закупить × себестоимость"
                  >
                    Сумма
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.length === 0 && (
                  <tr>
                    <td colSpan={14} className="procurement-forecast__empty">
                      {allItems.length === 0
                        ? 'Нет товаров с продажами или остатками за выбранные условия'
                        : showZeroToPurchase
                          ? 'Нет строк по выбранному фильтру поставщика'
                          : 'Нет позиций к закупке. Включите «Показать с Закупить = 0», чтобы увидеть закрытые строки.'}
                    </td>
                  </tr>
                )}
                {items.map((row) => {
                  const canSelect = (Number(row.toPurchase) || 0) > 0;
                  return (
                    <tr
                      key={row.productId}
                      className={row.isComponent ? 'procurement-forecast__row--component' : ''}
                    >
                      <td>
                        <input
                          type="checkbox"
                          checked={selectedIds.has(row.productId)}
                          disabled={!canSelect}
                          onChange={() => toggleRow(row.productId)}
                        />
                      </td>
                      <td>
                        {row.productName || '—'}
                        {row.isComponent ? (
                          <span className="procurement-forecast__badge">комплектующая</span>
                        ) : null}
                      </td>
                      <td>{row.productSku || '—'}</td>
                      <td>{row.supplierName || '—'}</td>
                      <td className="procurement-forecast__num">{formatQty(row.soldQty)}</td>
                      <td
                        className={`procurement-forecast__num${
                          Number(row.stockoutDays) > 0 ? ' procurement-forecast__num--warn' : ''
                        }`}
                        title={
                          Number(row.stockoutDays) > 0
                            ? `Не было в наличии ${row.stockoutDays} дн.; темп считается по ${row.effectiveDays} дн.`
                            : undefined
                        }
                      >
                        {row.inStockDays != null ? formatQty(row.inStockDays) : '—'}
                      </td>
                      <td
                        className="procurement-forecast__num"
                        title={
                          row.seasonalSource === 'category'
                            ? 'По категории товара'
                            : 'Нет надёжных данных за прошлый год по категории — без сезонной поправки'
                        }
                      >
                        {row.seasonalCoef != null &&
                        row.seasonalCoef !== 1 &&
                        row.seasonalSource === 'category'
                          ? `×${formatCoef(row.seasonalCoef)} К`
                          : '—'}
                      </td>
                      <td className="procurement-forecast__num" title={`${row.dailyRate ?? 0} шт/день`}>
                        {formatQty(row.projectedNeed)}
                      </td>
                      <td
                        className="procurement-forecast__num"
                        title={
                          Number(row.reserved) > 0
                            ? `Наличие ${formatQty(row.onHand)}, резерв ${formatQty(row.reserved)}`
                            : undefined
                        }
                      >
                        {formatQty(row.available ?? row.onHand)}
                      </td>
                      <td className="procurement-forecast__num">{formatQty(row.incoming)}</td>
                      <td
                        className="procurement-forecast__num"
                        title={
                          Number(row.onHandInKits) > 0
                            ? 'Уже есть в собранных комплектах на складе'
                            : undefined
                        }
                      >
                        {formatQty(row.onHandInKits)}
                      </td>
                      <td className="procurement-forecast__num procurement-forecast__num--buy">
                        {formatQty(row.toPurchase)}
                      </td>
                      <td className="procurement-forecast__num procurement-forecast__num--money">
                        {formatMoney(parseCost(row.cost))}
                      </td>
                      <td className="procurement-forecast__num procurement-forecast__num--money">
                        {formatMoney(lineCostTotal(row.toPurchase, row.cost))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              {items.length > 0 ? (
                <tfoot>
                  <tr>
                    <td colSpan={13} className="procurement-forecast__tfoot-label">
                      Сумма себестоимости
                      {visibleCostTotals.linesWithoutCost > 0
                        ? ` · без себестоимости: ${visibleCostTotals.linesWithoutCost}`
                        : ''}
                    </td>
                    <td className="procurement-forecast__num procurement-forecast__num--money">
                      <strong>{formatMoney(visibleCostTotals.costSum)}</strong>
                    </td>
                  </tr>
                </tfoot>
              ) : null}
            </table>
          </div>
        </>
      )}
        </>
      )}

      <Modal
        isOpen={purchaseOpen}
        onClose={closePurchaseModal}
        title="Создать закупку из прогноза"
        size="xl"
      >
        <p className="muted procurement-forecast__modal-hint">
          Проверьте позиции и количество. Лишние строки удалите. Поставщика укажите вручную
          (обязательно). Организация и склад — из параметров прогноза. После создания останетесь на
          этой странице — таблица обновится (в т.ч. «В пути»).
        </p>
        <div className="procurement-forecast__modal-fields procurement-forecast__modal-fields--row">
          <label className="procurement-forecast__field procurement-forecast__field--grow">
            <span>
              Поставщик <span className="procurement-forecast__required">*</span>
            </span>
            <select
              value={createSupplierId}
              onChange={(e) => setCreateSupplierId(e.target.value)}
              required
              aria-required="true"
            >
              <option value="">— выберите поставщика —</option>
              {(suppliers || []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name || `#${s.id}`}
                </option>
              ))}
            </select>
          </label>
          <label className="procurement-forecast__field procurement-forecast__field--grow">
            <span>Организация</span>
            <select
              value={createOrganizationId}
              onChange={(e) => setCreateOrganizationId(e.target.value)}
            >
              <option value="">— выберите —</option>
              {(organizations || []).map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name || o.legalName || `#${o.id}`}
                </option>
              ))}
            </select>
          </label>
          <label className="procurement-forecast__field procurement-forecast__field--grow">
            <span>Склад</span>
            <select value={createWarehouseId} onChange={(e) => setCreateWarehouseId(e.target.value)}>
              <option value="">— выберите —</option>
              {destWarehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {warehouseDisplayLabel(w, w.id)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="procurement-forecast__draft-list">
          <div className="procurement-forecast__draft-head">
            <span>Артикул</span>
            <span>Товар</span>
            <span className="procurement-forecast__draft-qty-label">Себестоимость</span>
            <span className="procurement-forecast__draft-qty-label">Кол-во</span>
            <span className="procurement-forecast__draft-qty-label">Сумма</span>
            <span />
          </div>
          {purchaseDraftItems.length === 0 ? (
            <p className="procurement-forecast__draft-empty">
              Список пуст — вернитесь к таблице и выберите позиции.
            </p>
          ) : (
            purchaseDraftItems.map((it) => (
              <div key={it.productId} className="procurement-forecast__draft-row">
                <div
                  className="procurement-forecast__draft-sku"
                  title="Артикул — удобно выделить и скопировать"
                >
                  {it.productSku || '—'}
                </div>
                <div className="procurement-forecast__draft-product">
                  <div className="procurement-forecast__draft-name">{it.productName || '—'}</div>
                </div>
                <div className="procurement-forecast__draft-money">
                  {formatMoney(parseCost(it.cost))}
                </div>
                <input
                  className="procurement-forecast__draft-qty"
                  type="number"
                  min={1}
                  step={1}
                  value={it.quantity}
                  onChange={(e) => updateDraftQty(it.productId, e.target.value)}
                  aria-label={`Количество ${it.productSku || it.productId}`}
                />
                <div className="procurement-forecast__draft-money">
                  {formatMoney(lineCostTotal(it.quantity, it.cost))}
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  onClick={() => removeDraftItem(it.productId)}
                  disabled={purchaseSaving}
                >
                  Удалить
                </Button>
              </div>
            ))
          )}
        </div>

        <div className="procurement-forecast__modal-footer">
          <span className="muted">
            Позиций: {purchaseDraftItems.length}, шт.: {formatQty(draftQtyTotal)}, сумма:{' '}
            {formatMoney(draftCostTotals.costSum)}
            {draftCostTotals.linesWithoutCost > 0
              ? ` · без себестоимости: ${draftCostTotals.linesWithoutCost}`
              : ''}
          </span>
          <div className="procurement-forecast__modal-actions">
            <Button variant="secondary" onClick={closePurchaseModal} disabled={purchaseSaving}>
              Отмена
            </Button>
            <Button
              variant="primary"
              onClick={createPurchase}
              disabled={
                purchaseSaving ||
                purchaseDraftItems.length === 0 ||
                !String(createSupplierId || '').trim()
              }
            >
              {purchaseSaving ? 'Создание…' : 'Создать закупку'}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

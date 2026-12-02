/**
 * Очередь карточек, с которыми нужно провести работу.
 * Данные из уже загруженных отчётов (ночь / вручную) — показываем сразу при открытии.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../../../components/common/Button/Button';
import { salesAnalyticsApi } from '../../../services/salesAnalytics.api';
import { productHypothesesApi } from '../../../services/productHypotheses.api';
import { userCategoriesApi } from '../../../services/userCategories.api';
import { productCardPath } from '../../../utils/productCardPath.js';
import { AnalyticsPeriodFilters } from '../shared/AnalyticsPeriodFilters';
import { DEFAULT_ANALYTICS_PERIOD, defaultAnalyticsRange } from '../shared/analyticsPeriod';
import { SortableTh, sortRows, useTableSort } from '../shared/tableSort';
import { DuplicateFixModal } from './DuplicateFixModal';
import { CostFixModal } from './CostFixModal';
import { DimensionsFixModal } from './DimensionsFixModal';
import '../SalesAnalytics/SalesAnalytics.css';
import '../ProductDynamics/ProductDynamics.css';
import './CardWork.css';

const MARKETPLACE_OPTIONS = [
  { value: 'all', label: 'Все маркетплейсы' },
  { value: 'ozon', label: 'Ozon' },
  { value: 'wb', label: 'Wildberries' },
  { value: 'ym', label: 'Яндекс Маркет' },
];

const SCHEME_OPTIONS = [
  { value: 'all', label: 'FBO + FBS' },
  { value: 'fbo', label: 'Только FBO' },
  { value: 'fbs', label: 'Только FBS' },
];

/** Плашки-фильтры по причине (клик открывает раздел). */
const REASON_PLAQUES = [
  { value: 'all', label: 'Карточек к работе' },
  { value: 'low_turnover', label: 'Низкая оборачиваемость' },
  { value: 'stockout', label: 'Нет остатка' },
  { value: 'low_content_rating', label: 'Качество' },
  { value: 'dim_mismatch', label: 'Размеры' },
  { value: 'high_drr', label: 'Высокий ДРР' },
  { value: 'high_returns', label: 'Много возвратов' },
  { value: 'duplicate', label: 'Дубли' },
  { value: 'missing_cost', label: 'Без себестоимости' },
  { value: 'certificate', label: 'Сертификаты' },
];

const NO_CATEGORY = '__no_category__';

const SORT_GETTERS = {
  article: (r) => r.erpSku || r.sku || '',
  productName: (r) => r.productName || '',
  marketplace: (r) => r.marketplaceLabel || r.marketplace || '',
  soldQty: (r) => Number(r.soldQty) || 0,
  stockQty: (r) => Number(r.stockQty) || 0,
  primary: (r) => r.primaryReason?.label || '',
  severity: (r) => (r.severity === 'high' ? 0 : 1),
};

const COST_SORT_GETTERS = {
  article: (r) => r.sku || '',
  productName: (r) => r.productName || '',
};

const CERT_SORT_GETTERS = {
  article: (r) => r.sku || '',
  productName: (r) => r.productName || '',
  issue: (r) => (r.issue === 'expired' ? 0 : r.issue === 'expiring' ? 1 : 2),
  daysLeft: (r) => (r.daysLeft == null ? 99999 : Number(r.daysLeft)),
};

function formatQty(n) {
  if (!Number.isFinite(Number(n))) return '0';
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Number(n));
}

function uniqueByCode(reasons) {
  const out = [];
  const seen = new Set();
  for (const r of reasons || []) {
    const code = r?.code || r?.label;
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(r);
  }
  return out;
}

/** В разделе фильтра — только причина этого раздела. */
function reasonsForSection(reasons, reasonFilter) {
  const list = uniqueByCode(reasons);
  if (!reasonFilter || reasonFilter === 'all') return list;
  const code =
    reasonFilter === 'overstock' || reasonFilter === 'high_turnover'
      ? 'low_turnover'
      : reasonFilter;
  return list.filter((r) => r.code === code);
}

function DimensionNote({ reason }) {
  if (!reason?.difference && !reason?.erpText) {
    return <p className="card-work__hint">{reason?.hint}</p>;
  }
  return (
    <div className="card-work-dim-note">
      <p>
        <span>Основное.</span> {reason.erpText || '—'}
      </p>
      <p>
        <span>Карточка.</span> {reason.cardText || '—'}
      </p>
      <p>
        <span>Замер склада.</span> {reason.measurementText || '—'}
      </p>
      <p>
        <span>Разница.</span> {reason.difference}
      </p>
      <p>
        <span>Что поменять.</span> {reason.action}
      </p>
    </div>
  );
}

function categoryOptionLabel(cat, byId) {
  const name = cat?.name || `Категория #${cat?.id}`;
  const parentId = cat?.parent_id ?? cat?.parentId;
  const parent = parentId != null ? byId.get(String(parentId)) : null;
  return parent?.name ? `${parent.name} / ${name}` : name;
}

/** Выбранная категория и все вложенные. */
function categoryIdsForFilter(categories, selected) {
  if (!selected || selected === NO_CATEGORY) return null;
  const childrenByParent = new Map();
  for (const cat of categories) {
    const parentId = cat?.parent_id ?? cat?.parentId;
    if (parentId == null || cat?.id == null) continue;
    const key = String(parentId);
    if (!childrenByParent.has(key)) childrenByParent.set(key, []);
    childrenByParent.get(key).push(String(cat.id));
  }
  const out = new Set();
  const stack = [String(selected)];
  while (stack.length) {
    const id = stack.pop();
    if (out.has(id)) continue;
    out.add(id);
    for (const child of childrenByParent.get(id) || []) stack.push(child);
  }
  return out;
}

function matchesCategory(categoryId, filter, allowedIds) {
  if (!filter) return true;
  const cid = categoryId != null && Number(categoryId) > 0 ? String(categoryId) : '';
  if (filter === NO_CATEGORY) return !cid;
  if (allowedIds) return cid !== '' && allowedIds.has(cid);
  return cid === String(filter);
}

export function CardWork() {
  const navigate = useNavigate();
  const initial = useMemo(() => defaultAnalyticsRange(DEFAULT_ANALYTICS_PERIOD), []);
  const [periodPreset, setPeriodPreset] = useState(DEFAULT_ANALYTICS_PERIOD);
  const [dateFrom, setDateFrom] = useState(initial.dateFrom);
  const [dateTo, setDateTo] = useState(initial.dateTo);
  const [marketplace, setMarketplace] = useState('all');
  const [scheme, setScheme] = useState('all');
  const [reason, setReason] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [dupLoading, setDupLoading] = useState(true);
  const [costLoading, setCostLoading] = useState(true);
  const [error, setError] = useState(null);
  const [dupError, setDupError] = useState(null);
  const [costError, setCostError] = useState(null);
  const [data, setData] = useState(null);
  const [duplicates, setDuplicates] = useState(null);
  const [missingCost, setMissingCost] = useState(null);
  const [certIssues, setCertIssues] = useState(null);
  const [certLoading, setCertLoading] = useState(true);
  const [certError, setCertError] = useState(null);
  const [fixTarget, setFixTarget] = useState(null);
  const [costFixId, setCostFixId] = useState(null);
  const [dimFix, setDimFix] = useState(null);
  const [activeHypothesisByProduct, setActiveHypothesisByProduct] = useState(() => new Map());
  const { sort, toggleSort } = useTableSort('severity', 'asc');
  const { sort: costSort, toggleSort: toggleCostSort } = useTableSort('article', 'asc');
  const { sort: certSort, toggleSort: toggleCertSort } = useTableSort('issue', 'asc');

  const loadQueue = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, hypRes] = await Promise.all([
        salesAnalyticsApi.getCardWork({
          dateFrom,
          dateTo,
          marketplace,
          scheme,
        }),
        productHypothesesApi.list({ status: 'active' }).catch(() => null),
      ]);
      setData(res?.data ?? null);
      const map = new Map();
      for (const item of hypRes?.data?.items || []) {
        const pid = Number(item.productId);
        if (Number.isFinite(pid) && pid > 0 && !map.has(pid)) {
          map.set(pid, Number(item.id) || 0);
        }
      }
      setActiveHypothesisByProduct(map);
    } catch (e) {
      setError(e?.response?.data?.message || e?.message || 'Не удалось загрузить очередь карточек');
      setData(null);
      setActiveHypothesisByProduct(new Map());
    } finally {
      setLoading(false);
    }
  }, [dateFrom, dateTo, marketplace, scheme]);

  const loadDuplicates = useCallback(async () => {
    setDupLoading(true);
    setDupError(null);
    try {
      const res = await salesAnalyticsApi.getCardWorkDuplicates();
      setDuplicates(res?.data ?? null);
    } catch (e) {
      setDupError(e?.response?.data?.message || e?.message || 'Не удалось загрузить дубли');
      setDuplicates(null);
    } finally {
      setDupLoading(false);
    }
  }, []);

  const loadMissingCost = useCallback(async () => {
    setCostLoading(true);
    setCostError(null);
    try {
      const res = await salesAnalyticsApi.getCardWorkMissingCost();
      setMissingCost(res?.data ?? null);
    } catch (e) {
      setCostError(e?.response?.data?.message || e?.message || 'Не удалось загрузить товары без себестоимости');
      setMissingCost(null);
    } finally {
      setCostLoading(false);
    }
  }, []);

  const loadCertificates = useCallback(async () => {
    setCertLoading(true);
    setCertError(null);
    try {
      const res = await salesAnalyticsApi.getCardWorkCertificates();
      setCertIssues(res?.data ?? null);
    } catch (e) {
      setCertError(e?.response?.data?.message || e?.message || 'Не удалось загрузить товары по сертификатам');
      setCertIssues(null);
    } finally {
      setCertLoading(false);
    }
  }, []);

  const load = useCallback(async () => {
    await Promise.all([loadQueue(), loadDuplicates(), loadMissingCost(), loadCertificates()]);
  }, [loadQueue, loadDuplicates, loadMissingCost, loadCertificates]);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  useEffect(() => {
    loadDuplicates();
  }, [loadDuplicates]);

  useEffect(() => {
    loadMissingCost();
  }, [loadMissingCost]);

  useEffect(() => {
    loadCertificates();
  }, [loadCertificates]);

  useEffect(() => {
    let cancelled = false;
    userCategoriesApi
      .getAll()
      .then((res) => {
        const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
        if (!cancelled) setCategories(list.filter(Boolean));
      })
      .catch(() => {
        if (!cancelled) setCategories([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const categoryById = useMemo(() => {
    const map = new Map();
    for (const cat of categories) {
      if (cat?.id == null) continue;
      map.set(String(cat.id), cat);
    }
    return map;
  }, [categories]);

  const categoryOptions = useMemo(
    () =>
      categories
        .filter((cat) => cat?.id != null)
        .map((cat) => ({
          value: String(cat.id),
          label: categoryOptionLabel(cat, categoryById),
        }))
        .sort((a, b) => a.label.localeCompare(b.label, 'ru')),
    [categories, categoryById]
  );

  const allowedCategoryIds = useMemo(
    () => categoryIdsForFilter(categories, categoryFilter),
    [categories, categoryFilter]
  );

  const inCategory = useCallback(
    (categoryId) => matchesCategory(categoryId, categoryFilter, allowedCategoryIds),
    [categoryFilter, allowedCategoryIds]
  );

  const queueByCategory = useMemo(() => {
    const list = Array.isArray(data?.items) ? data.items : [];
    return list.filter((row) => inCategory(row.categoryId));
  }, [data, inCategory]);

  const items = useMemo(() => {
    if (
      reason === 'duplicate' ||
      reason === 'missing_cost' ||
      reason === 'certificate'
    ) {
      return [];
    }
    const filtered =
      reason === 'all'
        ? queueByCategory
        : queueByCategory.filter((i) => (i.reasonCodes || []).includes(reason));
    return sortRows(filtered, sort, SORT_GETTERS);
  }, [queueByCategory, reason, sort]);
  const duplicateGroups = useMemo(() => {
    const groups = duplicates?.groups || [];
    if (!categoryFilter) return groups;
    return groups.filter((g) => (g.products || []).some((p) => inCategory(p.categoryId)));
  }, [duplicates, categoryFilter, inCategory]);
  const duplicateProductCount = useMemo(() => {
    const ids = new Set();
    for (const group of duplicateGroups) {
      for (const product of group.products || []) {
        if (inCategory(product.categoryId) && product.productId) ids.add(product.productId);
      }
    }
    return ids.size;
  }, [duplicateGroups, inCategory]);
  const missingCostItems = useMemo(
    () =>
      sortRows(
        (missingCost?.items || []).filter((p) => inCategory(p.categoryId)),
        costSort,
        COST_SORT_GETTERS
      ),
    [missingCost, costSort, inCategory]
  );
  const certificateBase = useMemo(
    () => (certIssues?.items || []).filter((p) => inCategory(p.categoryId)),
    [certIssues, inCategory]
  );
  const certificateItems = useMemo(
    () => sortRows(certificateBase, certSort, CERT_SORT_GETTERS),
    [certificateBase, certSort]
  );
  const certificatesMissing = useMemo(
    () => certificateItems.filter((p) => p.issue === 'missing'),
    [certificateItems]
  );
  const certificatesEnding = useMemo(
    () => certificateItems.filter((p) => p.issue === 'expiring' || p.issue === 'expired'),
    [certificateItems]
  );
  const plaqueCounts = useMemo(() => {
    const queueLoading = loading && data == null;
    const countCode = (code) =>
      queueByCategory.filter((row) => (row.reasonCodes || []).includes(code)).length;
    const missingCert = certificateBase.filter((p) => p.issue === 'missing').length;
    const expiringCert = certificateBase.filter(
      (p) => p.issue === 'expiring' || p.issue === 'expired'
    ).length;
    const expiredCert = certificateBase.filter((p) => p.issue === 'expired').length;
    return {
      all: { loading: queueLoading, value: queueByCategory.length },
      low_turnover: { loading: queueLoading, value: countCode('low_turnover') },
      stockout: { loading: queueLoading, value: countCode('stockout') },
      low_content_rating: { loading: queueLoading, value: countCode('low_content_rating') },
      dim_mismatch: { loading: queueLoading, value: countCode('dim_mismatch') },
      high_drr: { loading: queueLoading, value: countCode('high_drr') },
      high_returns: { loading: queueLoading, value: countCode('high_returns') },
      duplicate: {
        loading: dupLoading && duplicates == null,
        value: duplicateProductCount,
      },
      missing_cost: {
        loading: costLoading && missingCost == null,
        value: missingCostItems.length,
      },
      certificate: {
        loading: certLoading && certIssues == null,
        value: missingCert + expiringCert,
        missing: missingCert,
        ending: expiringCert,
        detail: !certLoading && expiredCert > 0 ? `истёк: ${formatQty(expiredCert)}` : '',
      },
    };
  }, [
    loading,
    data,
    queueByCategory,
    dupLoading,
    duplicates,
    duplicateProductCount,
    costLoading,
    missingCost,
    missingCostItems.length,
    certLoading,
    certIssues,
    certificateBase,
  ]);
  const selectReason = useCallback((value) => {
    setReason(value);
  }, []);
  const showDuplicates = reason === 'duplicate';
  const showMissingCost = reason === 'missing_cost';
  const showCertificates = reason === 'certificate';
  const showMainTable = !showDuplicates && !showMissingCost && !showCertificates;
  const hideSoldQty =
    reason === 'low_content_rating' || reason === 'dim_mismatch' || reason === 'high_drr';
  const showRowActions = reason === 'low_content_rating' || reason === 'dim_mismatch';
  const anyLoading = loading || dupLoading || costLoading || certLoading;

  const openHypothesis = useCallback(
    (row) => {
      const productId = Number(row.productId);
      if (!Number.isFinite(productId) || productId < 1) return;
      if (activeHypothesisByProduct.has(productId)) {
        navigate('/card-work/hypotheses');
        return;
      }
      const quality = reasonsForSection(row.reasons, 'low_content_rating')[0];
      const note = quality?.hint
        ? `Из «Работы с карточками» (качество): ${quality.hint}`
        : 'Из «Работы с карточками»: низкий контент-рейтинг.';
      navigate('/card-work/hypotheses', {
        state: {
          createFromAbc: {
            productId,
            productName: row.productName || '',
            productSku: row.erpSku || row.sku || '',
            marketplace: row.marketplace || marketplace,
            scheme,
            note,
          },
        },
      });
    },
    [navigate, marketplace, scheme, activeHypothesisByProduct]
  );

  const mainColSpan = 4 + (hideSoldQty ? 0 : 1) + 1 + (showRowActions ? 1 : 0);

  return (
    <div className="card-work">
      <div className="sales-analytics__filters erp-filter-bar">
        <AnalyticsPeriodFilters
          periodPreset={periodPreset}
          onPeriodPresetChange={setPeriodPreset}
          dateFrom={dateFrom}
          dateTo={dateTo}
          onDateFromChange={setDateFrom}
          onDateToChange={setDateTo}
        />
        <label className="sales-analytics__filter">
          <span>Схема</span>
          <select value={scheme} onChange={(e) => setScheme(e.target.value)}>
            {SCHEME_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
        <label className="sales-analytics__filter">
          <span>Категория</span>
          <select value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value)}>
            <option value="">Все категории</option>
            {categoryOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
            <option value={NO_CATEGORY}>Без категории</option>
          </select>
        </label>
        <label className="sales-analytics__filter">
          <span>Маркетплейс</span>
          <select value={marketplace} onChange={(e) => setMarketplace(e.target.value)}>
            {MARKETPLACE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
        <Button variant="primary" size="small" onClick={load} disabled={anyLoading}>
          {anyLoading ? 'Загрузка…' : 'Загрузить'}
        </Button>
        {loading && data != null ? (
          <span className="sales-analytics__filter-hint">Обновление…</span>
        ) : null}
      </div>

      {error && <div className="sales-analytics__error">{error}</div>}
      {dupError && showDuplicates ? <div className="sales-analytics__error">{dupError}</div> : null}
      {costError && showMissingCost ? <div className="sales-analytics__error">{costError}</div> : null}
      {certError && showCertificates ? <div className="sales-analytics__error">{certError}</div> : null}

      <div className="product-dynamics__summary-cards" role="group" aria-label="Причина">
        {REASON_PLAQUES.map((plaque) => {
          const count = plaqueCounts[plaque.value] || {};
          const active = reason === plaque.value;
          return (
            <div
              key={plaque.value}
              className={`product-dynamics__summary-card${active ? ' is-active' : ''}`}
              role="button"
              tabIndex={0}
              aria-pressed={active}
              title={`Показать: ${plaque.label}`}
              onClick={() => selectReason(plaque.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  selectReason(plaque.value);
                }
              }}
            >
              <div className="product-dynamics__summary-card-label">{plaque.label}</div>
              {plaque.value === 'certificate' ? (
                <div className="card-work__cert-split">
                  <div>
                    <span>Без</span>
                    <strong>{count.loading ? '…' : formatQty(count.missing)}</strong>
                  </div>
                  <div>
                    <span>Заканчивается</span>
                    <strong>{count.loading ? '…' : formatQty(count.ending)}</strong>
                  </div>
                  {count.detail ? <div className="card-work__plaque-sub">{count.detail}</div> : null}
                </div>
              ) : (
                <div className="product-dynamics__summary-card-value">
                  {count.loading ? '…' : formatQty(count.value)}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {showMainTable && reason === 'dim_mismatch' ? (
        <p className="card-work__section-lead card-work-dim-lead">
          В строке три источника. <strong>Основное</strong> — ваши размеры упаковки. <strong>Карточка</strong> —
          что сейчас на площадке. <strong>Замер склада</strong> — по чему считают логистику: у Ozon это сама
          карточка после закрепления, у Wildberries отдельный отчёт, у Яндекса отдельного отчёта нет.
          Ниже — в чём разница и что записать в «Основное». На маркетплейс из этого раздела ничего не отправляется.
        </p>
      ) : null}

      {showMainTable ? (
        <div className="sales-analytics__table-wrap" style={{ marginTop: reason === 'dim_mismatch' ? 0 : 16 }}>
          <table className="sales-analytics__table">
            <thead>
              <tr>
                <SortableTh sortKey="article" sort={sort} onSort={toggleSort}>
                  Артикул
                </SortableTh>
                <SortableTh sortKey="productName" sort={sort} onSort={toggleSort}>
                  Карточка
                </SortableTh>
                <SortableTh sortKey="marketplace" sort={sort} onSort={toggleSort}>
                  Маркетплейс
                </SortableTh>
                <SortableTh sortKey="primary" sort={sort} onSort={toggleSort}>
                  Что сделать
                </SortableTh>
                {!hideSoldQty ? (
                  <SortableTh sortKey="soldQty" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                    Продано, шт
                  </SortableTh>
                ) : null}
                <SortableTh sortKey="stockQty" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                  Остаток на МП
                </SortableTh>
                {showRowActions ? <th className="card-work__dup-actions-col" /> : null}
              </tr>
            </thead>
            <tbody>
              {!loading && data != null && items.length === 0 && (
                <tr>
                  <td colSpan={mainColSpan} className="sales-analytics__empty">
                    Нет карточек, требующих работы, по выбранным фильтрам.
                  </td>
                </tr>
              )}
              {loading && data == null && (
                <tr>
                  <td colSpan={mainColSpan} className="sales-analytics__empty">
                    Загрузка…
                  </td>
                </tr>
              )}
              {items.map((row) => {
                const productId = Number(row.productId) || 0;
                const sectionReasons = reasonsForSection(row.reasons, reason);
                const alreadyInWork = productId > 0 && activeHypothesisByProduct.has(productId);
                return (
                  <tr
                    key={`${row.productId || 'x'}-${row.sku}-${row.marketplace || 'mp'}`}
                    className={row.priority === 'high' ? 'card-work__priority-high' : undefined}
                  >
                    <td>
                      {row.productId ? (
                        <Link className="card-work__link" to={`/products/${row.productId}`}>
                          {row.erpSku || row.sku || '—'}
                        </Link>
                      ) : (
                        <strong>{row.erpSku || row.sku || '—'}</strong>
                      )}
                    </td>
                    <td>
                      {row.productId ? (
                        <Link className="card-work__link" to={`/products/${row.productId}`}>
                          {row.productName || '—'}
                        </Link>
                      ) : (
                        row.productName || '—'
                      )}
                    </td>
                    <td>{row.marketplaceLabel || row.marketplace || '—'}</td>
                    <td>
                      {reason === 'all'
                        ? sectionReasons.map((r) => (
                            <span key={r.code} className={`card-work__reason card-work__reason--${r.code}`}>
                              {r.label}
                            </span>
                          ))
                        : null}
                      {sectionReasons.map((r) =>
                        r.code === 'dim_mismatch' ? (
                          <DimensionNote key={`${r.code}-h`} reason={r} />
                        ) : (
                          <p key={`${r.code}-h`} className="card-work__hint">
                            {r.hint}
                          </p>
                        )
                      )}
                    </td>
                    {!hideSoldQty ? (
                      <td className="sales-analytics__num">{formatQty(row.soldQty)}</td>
                    ) : null}
                    <td className="sales-analytics__num">{formatQty(row.stockQty)}</td>
                    {showRowActions ? (
                      <td className="card-work__dup-actions-col">
                        {reason === 'dim_mismatch' ? (
                          <Button
                            variant="secondary"
                            size="small"
                            disabled={!productId}
                            onClick={() =>
                              setDimFix({
                                productId,
                                marketplace: row.marketplace,
                              })
                            }
                          >
                            Исправить
                          </Button>
                        ) : alreadyInWork ? (
                          <button
                            type="button"
                            className="card-work__in-work"
                            title="Уже есть гипотеза в работе — открыть список"
                            onClick={() => navigate('/card-work/hypotheses')}
                          >
                            В работе
                          </button>
                        ) : (
                          <Button
                            variant="secondary"
                            size="small"
                            disabled={!productId}
                            title={
                              productId
                                ? 'Создать гипотезу по этому товару'
                                : 'Товар не сопоставлен с карточкой MySell'
                            }
                            onClick={() => openHypothesis(row)}
                          >
                            В работу
                          </Button>
                        )}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {showDuplicates ? (
        <section className="card-work__duplicates" aria-labelledby="card-work-duplicates-title">
          <h2 id="card-work-duplicates-title" className="card-work__section-title">
            Дубли артикулов, артикулов продавца и штрихкодов
          </h2>
          <p className="card-work__section-lead">
            Сравниваем только однотипные идентификаторы: артикул MySell с MySell, артикул продавца с артикулом
            продавца, артикул производителя с артикулом производителя, штрихкод со штрихкодом. Бренд и
            название не сверяем. Совпавшие поля перечисляем один раз на группу — отдельно артикул продавца,
            производителя, штрихкод и т.д. Период продаж на этот список не влияет.
          </p>
          {dupLoading && duplicates == null ? (
            <p className="sales-analytics__empty">Загрузка дублей…</p>
          ) : !duplicateGroups.length ? (
            <p className="sales-analytics__empty">Совпадений идентификаторов не найдено.</p>
          ) : (
            <div className="card-work__dup-groups">
              {duplicateGroups.map((group) => (
                <div key={`${(group.kinds || []).join('-')}-${group.value}`} className="card-work__dup-group">
                  <div className="card-work__dup-head">
                    <strong className="card-work__dup-value">{group.value}</strong>
                    {(group.kindLabels || []).map((lab) => (
                      <span key={lab} className="card-work__reason card-work__reason--duplicate">
                        {lab}
                      </span>
                    ))}
                    <span className="card-work__dup-count">{group.products?.length || 0} шт.</span>
                  </div>
                  <table className="sales-analytics__table card-work__dup-table">
                    <thead>
                      <tr>
                        <th>Артикул MySell</th>
                        <th>Карточка</th>
                        <th>Где совпало</th>
                        <th className="card-work__dup-actions-col" />
                      </tr>
                    </thead>
                    <tbody>
                      {(group.products || []).map((p, idx) => (
                        <tr key={`${group.value}-${p.productId}`}>
                          <td>
                            <Link className="card-work__link" to={productCardPath(p.productId)}>
                              {p.sku || '—'}
                            </Link>
                          </td>
                          <td>
                            <Link className="card-work__link" to={productCardPath(p.productId)}>
                              {p.productName || '—'}
                            </Link>
                          </td>
                          {idx === 0 ? (
                            <td
                              className="card-work__dup-match-cell"
                              rowSpan={Math.max(group.products?.length || 1, 1)}
                            >
                              {(group.matchedFields || []).length ? (
                                <div className="card-work__dup-same card-work__dup-same--cell">
                                  {(group.matchedFields || []).map((f) => (
                                    <span
                                      key={`${f.label}:${f.value}`}
                                      className="card-work__reason card-work__reason--same"
                                    >
                                      {f.label}: {f.value}
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="card-work__dup-match-fallback">
                                  {(group.kindLabels || []).join(', ') || '—'}
                                  {group.value ? `: ${group.value}` : ''}
                                </span>
                              )}
                            </td>
                          ) : null}
                          {idx === 0 ? (
                            <td
                              className="card-work__dup-actions-col"
                              rowSpan={Math.max(group.products?.length || 1, 1)}
                            >
                              <Button
                                variant="secondary"
                                size="small"
                                onClick={() => setFixTarget(group)}
                              >
                                Исправить
                              </Button>
                            </td>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {showMissingCost ? (
        <section className="card-work__duplicates" aria-labelledby="card-work-cost-title">
          <h2 id="card-work-cost-title" className="card-work__section-title">
            Без себестоимости
          </h2>
          <p className="card-work__section-lead">
            Товары без себестоимости в карточке (пусто или ≤ 0). Период продаж на этот список не влияет.
            «Исправить» — указать или изменить себестоимость и сохранить карточку.
          </p>
          {costLoading && missingCost == null ? (
            <p className="sales-analytics__empty">Загрузка…</p>
          ) : !missingCostItems.length ? (
            <p className="sales-analytics__empty">Все карточки с себестоимостью.</p>
          ) : (
            <div className="sales-analytics__table-wrap">
              <table className="sales-analytics__table card-work__dup-table">
                <thead>
                  <tr>
                    <SortableTh sortKey="article" sort={costSort} onSort={toggleCostSort}>
                      Артикул MySell
                    </SortableTh>
                    <SortableTh sortKey="productName" sort={costSort} onSort={toggleCostSort}>
                      Карточка
                    </SortableTh>
                    <th>Себестоимость</th>
                    <th className="card-work__dup-actions-col" />
                  </tr>
                </thead>
                <tbody>
                  {missingCostItems.map((p) => (
                    <tr key={p.productId}>
                      <td>
                        <Link className="card-work__link" to={productCardPath(p.productId)}>
                          {p.sku || '—'}
                        </Link>
                      </td>
                      <td>
                        <Link className="card-work__link" to={productCardPath(p.productId)}>
                          {p.productName || '—'}
                        </Link>
                        {p.isKit ? (
                          <span className="card-work__reason card-work__reason--missing_cost">
                            Комплект
                          </span>
                        ) : null}
                      </td>
                      <td>{p.cost == null ? '—' : formatQty(p.cost)}</td>
                      <td className="card-work__dup-actions-col">
                        <Button
                          variant="secondary"
                          size="small"
                          onClick={() => setCostFixId(p.productId)}
                        >
                          Исправить
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}

      {showCertificates ? (
        <section className="card-work__duplicates" aria-labelledby="card-work-cert-title">
          <h2 id="card-work-cert-title" className="card-work__section-title">
            Сертификаты
          </h2>
          <p className="card-work__section-lead">
            Отдельно товары без привязанного сертификата и товары, у которых документ истекает в ближайшие
            6 месяцев или уже истёк. Период продаж на список не влияет. Привязка — в{' '}
            <Link to="/settings/certificates">Настройки → Сертификаты</Link>.
          </p>
          {certLoading && certIssues == null ? (
            <p className="sales-analytics__empty">Загрузка…</p>
          ) : !certificateItems.length ? (
            <p className="sales-analytics__empty">Все карточки с действующими сертификатами.</p>
          ) : (
            [
              {
                title: 'Без сертификата',
                rows: certificatesMissing,
                empty: 'Нет товаров без сертификата.',
              },
              {
                title: 'Заканчивается срок',
                rows: certificatesEnding,
                empty: 'Нет истекающих и истёкших сертификатов.',
              },
            ].map((group) => (
              <div key={group.title}>
                <h3 className="card-work__cert-group-title">
                  {group.title}
                  <span>{formatQty(group.rows.length)}</span>
                </h3>
                {group.rows.length ? (
                  <div className="sales-analytics__table-wrap">
                    <table className="sales-analytics__table card-work__dup-table">
                      <thead>
                        <tr>
                          <SortableTh sortKey="article" sort={certSort} onSort={toggleCertSort}>
                            Артикул MySell
                          </SortableTh>
                          <SortableTh sortKey="productName" sort={certSort} onSort={toggleCertSort}>
                            Карточка
                          </SortableTh>
                          <SortableTh sortKey="issue" sort={certSort} onSort={toggleCertSort}>
                            Статус
                          </SortableTh>
                          <th>Документ</th>
                          <SortableTh sortKey="daysLeft" sort={certSort} onSort={toggleCertSort}>
                            Срок
                          </SortableTh>
                          <th className="card-work__dup-actions-col" />
                        </tr>
                      </thead>
                      <tbody>
                        {group.rows.map((p) => (
                          <tr
                            key={`${group.title}-${p.productId}-${p.issue}-${p.certificateId || 'x'}`}
                            className={
                              p.issue === 'expired' || p.issue === 'missing'
                                ? 'card-work__priority-high'
                                : undefined
                            }
                          >
                            <td>
                              <Link className="card-work__link" to={productCardPath(p.productId)}>
                                {p.sku || '—'}
                              </Link>
                            </td>
                            <td>
                              <Link className="card-work__link" to={productCardPath(p.productId)}>
                                {p.productName || '—'}
                              </Link>
                              {p.brandName ? <p className="card-work__hint">{p.brandName}</p> : null}
                            </td>
                            <td>
                              <span
                                className={`card-work__reason card-work__reason--certificate_${p.issue}`}
                              >
                                {p.issueLabel || p.issue}
                              </span>
                            </td>
                            <td>{p.certificateNumber || '—'}</td>
                            <td>{p.issue === 'missing' ? '—' : p.phaseLabel || p.validTo || '—'}</td>
                            <td className="card-work__dup-actions-col">
                              <Button
                                variant="secondary"
                                size="small"
                                onClick={() => navigate('/settings/certificates')}
                              >
                                К сертификатам
                              </Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="sales-analytics__empty">{group.empty}</p>
                )}
              </div>
            ))
          )}
        </section>
      ) : null}

      <DuplicateFixModal
        isOpen={!!fixTarget}
        group={fixTarget}
        onClose={() => setFixTarget(null)}
        onSaved={loadDuplicates}
      />

      <CostFixModal
        isOpen={costFixId != null}
        productId={costFixId}
        onClose={() => setCostFixId(null)}
        onSaved={loadMissingCost}
      />

      <DimensionsFixModal
        isOpen={dimFix != null}
        productId={dimFix?.productId}
        marketplace={dimFix?.marketplace}
        onClose={() => setDimFix(null)}
        onSaved={loadQueue}
      />

      <p className="sales-analytics__hint">
        Каждая строка — один маркетплейс: продажи и остаток не суммируются между Ozon / WB / Яндекс.
        Низкая оборачиваемость — запас больше 45 дней или продаж нет при остатке на МП.
        Нет остатка — на этом МП продажи есть, а склад МП 0.
        Качество — контент-рейтинг Ozon или Яндекс.Маркета ниже порога из настроек аккаунта
        (включается тумблером «Показывать в работе над карточкой»). Оценки обновляются при синхронизации карточки
        и ночью; «В работу» создаёт гипотезу, как в ABC. В «Качестве» и «Размерах» столбец продаж скрыт.
        Размеры — габариты упаковки на карточке или замер склада не совпадают с вкладкой «Основное»
        (пустые значения не считаются расхождением; для WB и Яндекс.Маркета сравнение в сантиметрах).
        Импорт с Ozon больше не затирает уже заполненное «Основное». Замер Ozon — это сама карточка после
        закрепления. Замеры WB подтягиваются ночью из отчётов склада и удержаний. «Исправить» показывает
        три числа и записывает выбранное только в «Основное», без отправки на маркетплейс. «Скрыть» убирает
        строку, пока размеры снова не изменятся.
        Дубли — несколько карточек с одинаковым полем одного типа (MySell↔MySell, артикул продавца↔продавца,
        артикул производителя↔производителя, ШК↔ШК). Разные типы не склеиваем. Список дублей не зависит от периода.
        Без себестоимости — в карточке не задан cost (пусто или ≤ 0); период продаж не влияет.
        Сертификаты — один раздел: отдельно карточки без документа и карточки, у которых срок истекает
        в ближайшие 6 месяцев или уже истёк. Если среди заканчивающихся есть истёкшие, их число подписано на плашке.
        Уведомления в колокольчике: за полгода раз в месяц, в последний месяц и после истечения — каждый день.
        Категория оставляет товары выбранной категории и вложенных. «Без категории» — карточки без категории MySell.
        «Исправить» открывает форму правки. Клик по артикулу открывает карточку товара.
      </p>
    </div>
  );
}

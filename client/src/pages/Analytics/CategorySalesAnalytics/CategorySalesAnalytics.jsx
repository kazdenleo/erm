/**
 * Аналитика продаж по категориям товаров
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { PageTitle } from '../../../components/layout/PageTitle/PageTitle';
import { Button } from '../../../components/common/Button/Button';
import { salesAnalyticsApi } from '../../../services/salesAnalytics.api';
import '../SalesAnalytics/SalesAnalytics.css';
import './CategorySalesAnalytics.css';
import { AnalyticsPeriodFilters } from '../shared/AnalyticsPeriodFilters';
import { DEFAULT_ANALYTICS_PERIOD, defaultAnalyticsRange } from '../shared/analyticsPeriod';
import { SortableTh, sortRows, useTableSort } from '../shared/tableSort';

function formatQty(n) {
  if (!Number.isFinite(n)) return '0';
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(n));
}

function formatRub(n) {
  if (!Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('ru-RU', {
    style: 'currency',
    currency: 'RUB',
    maximumFractionDigits: 0,
  }).format(n);
}

const CATEGORY_SORT_GETTERS = {
  categoryName: (r) => r.categoryName || r.productName || '',
  soldQty: (r) => Number(r.soldQty) || 0,
  soldAmount: (r) => Number(r.soldAmount) || 0,
  costsTotal: (r) => Number(r.costsTotal) || 0,
  costAmount: (r) => Number(r.costAmount) || 0,
  additionalExpensesAmount: (r) => Number(r.additionalExpensesAmount) || 0,
  taxAmount: (r) => Number(r.taxAmount) || 0,
  netIncome: (r) => Number(r.netIncome) || 0,
  commissionAmount: (r) => Number(r.commissionAmount) || 0,
  logisticsAmount: (r) => Number(r.logisticsAmount) || 0,
  storageAmount: (r) => Number(r.storageAmount) || 0,
  penaltyAmount: (r) => Number(r.penaltyAmount) || 0,
  acquiringAmount: (r) => Number(r.acquiringAmount) || 0,
  otherDeductions: (r) => Number(r.otherDeductions) || 0,
};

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

/** Детализация «Затрат» — показывается при раскрытии колонки. Себестоимость и доп. расходы отдельно. */
const COST_BREAKDOWN_COLS = [
  { key: 'commissionAmount', label: 'Комиссия', title: 'Комиссия / вознаграждение МП' },
  { key: 'logisticsAmount', label: 'Логистика', title: 'Доставка, ПВЗ, возвратная логистика' },
  { key: 'storageAmount', label: 'Хранение', title: 'Хранение на складе МП' },
  { key: 'penaltyAmount', label: 'Штрафы', title: 'Штрафы и удержания за нарушения' },
  { key: 'acquiringAmount', label: 'Эквайринг', title: 'Эквайринг / приём платежа' },
  { key: 'otherDeductions', label: 'Прочее', title: 'Прочие удержания и списания' },
];

function CostCells({ row, costsExpanded }) {
  if (!costsExpanded) return null;
  return COST_BREAKDOWN_COLS.map((col) => (
    <td key={col.key} className="sales-analytics__num category-sales-analytics__cost-detail">
      {formatRub(Number(row[col.key]) || 0)}
    </td>
  ));
}

export function CategorySalesAnalytics() {
  const initial = useMemo(() => defaultAnalyticsRange(DEFAULT_ANALYTICS_PERIOD), []);
  const [periodPreset, setPeriodPreset] = useState(DEFAULT_ANALYTICS_PERIOD);
  const [dateFrom, setDateFrom] = useState(initial.dateFrom);
  const [dateTo, setDateTo] = useState(initial.dateTo);
  const [marketplace, setMarketplace] = useState('all');
  const [scheme, setScheme] = useState('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [data, setData] = useState(null);
  const [expanded, setExpanded] = useState(() => new Set());
  const [costsExpanded, setCostsExpanded] = useState(false);
  const { sort, toggleSort } = useTableSort('soldAmount', 'desc');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await salesAnalyticsApi.getByCategory({
        dateFrom,
        dateTo,
        marketplace,
        scheme,
      });
      setData(res?.data ?? null);
    } catch (e) {
      setError(e?.response?.data?.message || e?.message || 'Не удалось загрузить аналитику');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [dateFrom, dateTo, marketplace, scheme]);

  useEffect(() => {
    load();
  }, [load]);

  const summary = data?.summary || {};
  const taxMeta = data?.taxMeta || null;
  const categories = useMemo(() => {
    const list = (Array.isArray(data?.categories) ? data.categories : [])
      .map((cat) => {
        const products = (cat.products || []).filter((p) => {
          const pid = Number(p.productId) || 0;
          const sku = String(p.sku || '').trim();
          const name = String(p.productName || '').trim();
          const soldQty = Number(p.soldQty) || 0;
          const soldAmount = Number(p.soldAmount) || 0;
          if (pid > 0) return true;
          if (!sku || sku === '—' || sku === '-' || sku === '0') return false;
          if (soldQty === 0 && soldAmount === 0 && (!name || name === '—')) return false;
          return true;
        });
        if (!products.length) return null;
        const taxAmount = products.reduce((s, p) => s + (Number(p.taxAmount) || 0), 0);
        const netIncome = products.reduce((s, p) => s + (Number(p.netIncome) || 0), 0);
        const costsTotal = products.reduce((s, p) => s + (Number(p.costsTotal) || 0), 0);
        const costAmount = products.reduce((s, p) => s + (Number(p.costAmount) || 0), 0);
        const additionalExpensesAmount = products.reduce(
          (s, p) => s + (Number(p.additionalExpensesAmount) || 0),
          0
        );
        return {
          ...cat,
          products: sortRows(products, sort, CATEGORY_SORT_GETTERS),
          productsCount: products.length,
          taxAmount,
          netIncome,
          costsTotal,
          costAmount,
          additionalExpensesAmount,
        };
      })
      .filter(Boolean);
    return sortRows(list, sort, CATEGORY_SORT_GETTERS);
  }, [data, sort]);
  const colCount = 9 + (costsExpanded ? COST_BREAKDOWN_COLS.length : 0);

  const toggleCategory = (categoryId) => {
    const key = String(categoryId ?? 0);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const expandAll = () => {
    setExpanded(new Set(categories.map((c) => String(c.categoryId ?? 0))));
  };

  const collapseAll = () => setExpanded(new Set());

  return (
    <div className="sales-analytics category-sales-analytics">
      <PageTitle
        iconClass="pe-7s-portfolio"
        iconBgClass="bg-mean-fruit"
        title="По категориям"
        subtitle="По уже загруженным отчётам (ночью и вручную). Смена фильтров пересчитывает сразу; «Загрузить» — обновить"
      />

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
          <span>Маркетплейс</span>
          <select value={marketplace} onChange={(e) => setMarketplace(e.target.value)}>
            {MARKETPLACE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
        <Button variant="primary" size="small" onClick={load} disabled={loading}>
          {loading ? 'Загрузка…' : 'Загрузить'}
        </Button>
        {loading && data != null ? (
          <span className="sales-analytics__filter-hint">Обновление…</span>
        ) : null}
        <Button variant="secondary" size="small" onClick={expandAll} disabled={!categories.length}>
          Развернуть все
        </Button>
        <Button variant="secondary" size="small" onClick={collapseAll} disabled={!expanded.size}>
          Свернуть все
        </Button>
      </div>

      {error && <div className="sales-analytics__error">{error}</div>}

      <div className="sales-analytics__cards">
        <div className="sales-analytics__card sales-analytics__card--sold">
          <div className="sales-analytics__card-label">Сумма продаж</div>
          <div className="sales-analytics__card-value">{formatRub(summary.soldAmount)}</div>
          <div className="sales-analytics__card-sub">{formatQty(summary.soldQty)} шт.</div>
        </div>
        <div className="sales-analytics__card sales-analytics__card--canceled">
          <div className="sales-analytics__card-label">Затраты</div>
          <div className="sales-analytics__card-value">{formatRub(summary.costsTotal)}</div>
          <div className="sales-analytics__card-sub">Удержания МП</div>
        </div>
        <div className="sales-analytics__card">
          <div className="sales-analytics__card-label">Налоги</div>
          <div className="sales-analytics__card-value">{formatRub(summary.taxAmount)}</div>
          <div className="sales-analytics__card-sub">
            {taxMeta?.vatRate > 0
              ? `НДС ${Math.round(taxMeta.vatRate * 100)}%: ${formatRub(summary.vatAmount)} · налог: ${formatRub(summary.incomeTaxAmount)}`
              : taxMeta?.taxSystemLabel || 'По схеме организации'}
          </div>
        </div>
        <div className="sales-analytics__card sales-analytics__card--returned">
          <div className="sales-analytics__card-label">Чистая прибыль</div>
          <div className="sales-analytics__card-value">{formatRub(summary.netIncome)}</div>
          <div className="sales-analytics__card-sub">
            {formatQty(summary.categoriesCount)} катег. · {formatQty(summary.productsCount)} тов.
          </div>
        </div>
      </div>

      <div className="sales-analytics__table-wrap">
        <table className="sales-analytics__table category-sales-analytics__table">
          <thead>
            <tr>
              <th className="category-sales-analytics__col-toggle" />
              <SortableTh sortKey="categoryName" sort={sort} onSort={toggleSort}>
                Категория / товар
              </SortableTh>
              <SortableTh sortKey="soldQty" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                Продано
              </SortableTh>
              <SortableTh sortKey="soldAmount" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                Сумма продаж
              </SortableTh>
              {costsExpanded &&
                COST_BREAKDOWN_COLS.map((col) => (
                  <SortableTh
                    key={col.key}
                    sortKey={col.key}
                    sort={sort}
                    onSort={toggleSort}
                    className="sales-analytics__num category-sales-analytics__cost-detail-th"
                    title={col.title}
                  >
                    {col.label}
                  </SortableTh>
                ))}
              <th
                className={`sales-analytics__num sales-analytics__th-sortable${
                  sort.key === 'costsTotal' ? ' is-active' : ''
                }`}
                aria-sort={
                  sort.key === 'costsTotal'
                    ? sort.dir === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : 'none'
                }
              >
                <button
                  type="button"
                  className="sales-analytics__sort-btn"
                  onClick={() => toggleSort('costsTotal')}
                >
                  <span>Затраты</span>
                  <span className="sales-analytics__sort-ind" aria-hidden>
                    {sort.key === 'costsTotal' ? (sort.dir === 'asc' ? '↑' : '↓') : ''}
                  </span>
                </button>
                <button
                  type="button"
                  className={`category-sales-analytics__col-expand${
                    costsExpanded ? ' is-open' : ''
                  }`}
                  onClick={() => setCostsExpanded((v) => !v)}
                  title={
                    costsExpanded
                      ? 'Скрыть разбивку затрат'
                      : 'Показать разбивку: комиссия, логистика…'
                  }
                  aria-expanded={costsExpanded}
                >
                  <span className="category-sales-analytics__chevron" aria-hidden>
                    {costsExpanded ? '▾' : '▸'}
                  </span>
                </button>
              </th>
              <SortableTh
                sortKey="costAmount"
                sort={sort}
                onSort={toggleSort}
                className="sales-analytics__num"
                title="qty × себестоимость товара в MySell"
              >
                Себестоимость
              </SortableTh>
              <SortableTh
                sortKey="additionalExpensesAmount"
                sort={sort}
                onSort={toggleSort}
                className="sales-analytics__num"
                title="qty × дополнительные расходы из карточки товара"
              >
                Доп. расходы
              </SortableTh>
              <SortableTh
                sortKey="taxAmount"
                sort={sort}
                onSort={toggleSort}
                className="sales-analytics__num"
                title="По схеме организации. УСН 15% / ОСН — только с прибыли; при убытке = 0"
              >
                Налоги
              </SortableTh>
              <SortableTh sortKey="netIncome" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                Чистая прибыль
              </SortableTh>
            </tr>
          </thead>
          <tbody>
            {!loading && categories.length === 0 && (
              <tr>
                <td colSpan={colCount} className="sales-analytics__empty">
                  {data == null
                    ? loading
                      ? 'Загрузка…'
                      : 'Нет данных. Сначала загрузите отчёты на вкладках «Продажи FBO» / «Продажи FBS».'
                    : 'Нет данных. Сначала загрузите отчёты на вкладках «Продажи FBO» / «Продажи FBS».'}
                </td>
              </tr>
            )}
            {categories.map((cat) => {
              const key = String(cat.categoryId ?? 0);
              const isOpen = expanded.has(key);
              return (
                <React.Fragment key={key}>
                  <tr
                    className={`category-sales-analytics__cat-row${isOpen ? ' is-open' : ''}`}
                    onClick={() => toggleCategory(cat.categoryId)}
                  >
                    <td className="category-sales-analytics__col-toggle">
                      <span className="category-sales-analytics__chevron" aria-hidden>
                        {isOpen ? '▾' : '▸'}
                      </span>
                    </td>
                    <td>
                      <strong>{cat.categoryName || 'Без категории'}</strong>
                      <span className="category-sales-analytics__meta">
                        {' '}
                        · {formatQty(cat.productsCount)} тов.
                      </span>
                    </td>
                    <td className="sales-analytics__num">{formatQty(cat.soldQty)}</td>
                    <td className="sales-analytics__num">{formatRub(cat.soldAmount)}</td>
                    <CostCells row={cat} costsExpanded={costsExpanded} />
                    <td className="sales-analytics__num">{formatRub(cat.costsTotal)}</td>
                    <td className="sales-analytics__num">{formatRub(cat.costAmount)}</td>
                    <td className="sales-analytics__num">{formatRub(cat.additionalExpensesAmount)}</td>
                    <td
                      className="sales-analytics__num sales-analytics__num--hint"
                      title={cat.taxTooltip || undefined}
                    >
                      {formatRub(cat.taxAmount)}
                    </td>
                    <td className="sales-analytics__num">{formatRub(cat.netIncome)}</td>
                  </tr>
                  {isOpen &&
                    (cat.products || []).map((p) => (
                      <tr
                        key={`${key}-${p.productId || 'x'}-${p.sku}`}
                        className="category-sales-analytics__product-row"
                      >
                        <td />
                        <td className="category-sales-analytics__product-cell">
                          <div>{p.productName || '—'}</div>
                          <div className="category-sales-analytics__meta">
                            Артикул: {p.erpSku || '—'}
                          </div>
                        </td>
                        <td className="sales-analytics__num">{formatQty(p.soldQty)}</td>
                        <td className="sales-analytics__num">{formatRub(p.soldAmount)}</td>
                        <CostCells row={p} costsExpanded={costsExpanded} />
                        <td className="sales-analytics__num">{formatRub(p.costsTotal)}</td>
                        <td className="sales-analytics__num">{formatRub(p.costAmount)}</td>
                        <td className="sales-analytics__num">{formatRub(p.additionalExpensesAmount)}</td>
                        <td
                          className="sales-analytics__num sales-analytics__num--hint"
                          title={p.taxTooltip || undefined}
                        >
                          {formatRub(p.taxAmount)}
                        </td>
                        <td className="sales-analytics__num">{formatRub(p.netIncome)}</td>
                      </tr>
                    ))}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <p className="sales-analytics__hint">
        Затраты = удержания маркетплейса (комиссия, логистика, хранение и др.), без себестоимости и доп. расходов.
        Нажмите на заголовок «Затраты», чтобы раскрыть статьи. «Налоги» = НДС (если указан в организации) + налог
        по схеме. Чистая прибыль = пришло от МП − себестоимость − доп. расходы − налоги.
        {taxMeta?.taxSystemLabel ? (
          <>
            {' '}
            Схема: «{taxMeta.taxSystemLabel}»
            {taxMeta.organizationName ? ` (${taxMeta.organizationName})` : ''}.
          </>
        ) : null}{' '}
        Данные берутся из загруженных финансовых отчётов FBO/FBS.
      </p>
    </div>
  );
}

/**
 * Остатки на маркетплейсах по товарам: последний снимок API, штуки и себестоимость.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PageTitle } from '../../../components/layout/PageTitle/PageTitle';
import { Button } from '../../../components/common/Button/Button';
import { marketplaceInventoryApi } from '../../../services/marketplaceInventory.api';
import { SortableTh, sortRows, useTableSort } from '../shared/tableSort';
import {
  SelectFilter,
  SummaryCards,
  errorMessage,
  formatQty,
  formatRub,
  marketplaceLabel,
} from '../shared/analyticsKit';
import '../SalesAnalytics/SalesAnalytics.css';
import '../ProductDynamics/ProductDynamics.css';
import './MarketplaceStocks.css';

const MARKETPLACE_OPTIONS = [
  { value: 'all', label: 'Все маркетплейсы' },
  { value: 'ozon', label: 'Ozon' },
  { value: 'wildberries', label: 'Wildberries' },
  { value: 'yandex', label: 'Яндекс Маркет' },
];

const MATCH_OPTIONS = [
  { value: 'all', label: 'Все строки' },
  { value: 'matched', label: 'Есть в каталоге' },
  { value: 'unmatched', label: 'Не сопоставились' },
];

const STATE_OPTIONS = [
  { value: 'all', label: 'Все статусы' },
  { value: 'mp_warehouse', label: 'На складе МП' },
  { value: 'inbound', label: 'В поставках' },
  { value: 'to_customer', label: 'К клиенту' },
  { value: 'returning', label: 'Возвраты' },
  { value: 'blocked', label: 'Проблемные' },
];

const MP_SHORT = { ozon: 'Ozon', wildberries: 'Wildberries', yandex: 'Яндекс Маркет' };

const SORT_GETTERS = {
  article: (r) => r.erpSku || r.externalSku || '',
  productName: (r) => r.productName || '',
  marketplace: (r) => r.marketplace || '',
  warehouse: (r) => r.qty?.mp_warehouse || 0,
  inbound: (r) => r.qty?.inbound || 0,
  toCustomer: (r) => r.qty?.to_customer || 0,
  returning: (r) => r.qty?.returning || 0,
  blocked: (r) => r.qty?.blocked || 0,
  total: (r) => r.qty?.total || 0,
  cost: (r) => r.cost?.total || 0,
};

function QtyCell({ qty, cost }) {
  const q = Number(qty) || 0;
  const c = Number(cost) || 0;
  if (!q && !c) return <span className="text-muted">—</span>;
  return (
    <div className="mp-stocks__qty">
      <span>{formatQty(q, 0)}</span>
      {c > 0 ? <span className="mp-stocks__qty-cost">{formatRub(c)}</span> : null}
    </div>
  );
}

function warehouseLabel(name) {
  const n = String(name || '').trim();
  if (!n || n === 'ozon') return '';
  if (n === 'fbs') return 'Заказы FBS';
  if (n === 'fbs-return' || n === 'returns') return 'Возвраты';
  return n;
}

function warehouseLines(places) {
  const map = new Map();
  for (const place of places || []) {
    if (place?.state !== 'mp_warehouse') continue;
    const qty = Number(place.qty) || 0;
    if (qty <= 0) continue;
    const name = warehouseLabel(place.warehouse) || 'Без названия';
    map.set(name, (map.get(name) || 0) + qty);
  }
  return [...map.entries()]
    .map(([name, qty]) => ({ name, qty }))
    .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'ru'));
}

function rowKey(row) {
  return `${row.marketplace}|${row.productId || 0}|${row.externalSku}`;
}

const reportCache = new Map();

function reportCacheKey({ marketplace, q, match }) {
  return `${marketplace}|${match}|${q}`;
}

function snapshotLabel(rows) {
  const map = new Map();
  for (const row of rows || []) {
    if (!row?.marketplace || map.has(row.marketplace) || !row.snapshotAt) continue;
    const d = new Date(row.snapshotAt);
    map.set(row.marketplace, Number.isNaN(d.getTime()) ? '' : d.toLocaleString('ru-RU'));
  }
  return [...map.entries()]
    .map(([mp, at]) => `${MP_SHORT[mp] || marketplaceLabel(mp)}: ${at}`)
    .join(' · ');
}

export function MarketplaceStocks() {
  const [marketplace, setMarketplace] = useState('all');
  const [match, setMatch] = useState('all');
  const [stateFilter, setStateFilter] = useState('all');
  const [q, setQ] = useState('');
  const initialCacheKey = reportCacheKey({ marketplace: 'all', q: '', match: 'all' });
  const [loading, setLoading] = useState(!reportCache.has(initialCacheKey));
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState(null);
  const [data, setData] = useState(() => reportCache.get(initialCacheKey) || null);
  const [openKeys, setOpenKeys] = useState(() => new Set());
  const { sort, toggleSort } = useTableSort('cost', 'desc');

  const toggleWarehouses = (key) => {
    setOpenKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const load = useCallback(async () => {
    const key = reportCacheKey({ marketplace, q, match });
    const known = reportCache.has(key);
    if (!known) setLoading(true);
    setError(null);
    try {
      const res = await marketplaceInventoryApi.getStockReport({ marketplace, q, match });
      reportCache.set(key, res);
      setData(res);
    } catch (e) {
      setError(errorMessage(e, 'Не удалось загрузить остатки'));
      if (!known) setData(null);
    } finally {
      setLoading(false);
    }
  }, [marketplace, q, match]);

  const refreshFromMarketplaces = useCallback(async () => {
    setSyncing(true);
    setError(null);
    try {
      await marketplaceInventoryApi.runNow({ force: true });
      await load();
    } catch (e) {
      setError(errorMessage(e, 'Не удалось обновить снимок с маркетплейсов'));
      setLoading(false);
    } finally {
      setSyncing(false);
    }
  }, [load]);

  useEffect(() => {
    const key = reportCacheKey({ marketplace, q, match });
    const known = reportCache.get(key);
    if (known) setData(known);
    const t = setTimeout(() => {
      load();
    }, 250);
    return () => clearTimeout(t);
  }, [load, marketplace, q, match]);

  const rows = useMemo(() => {
    const list = Array.isArray(data?.rows) ? data.rows : [];
    if (stateFilter === 'all') return list;
    return list.filter((row) => Number(row.qty?.[stateFilter]) > 0);
  }, [data, stateFilter]);
  const sorted = useMemo(() => sortRows(rows, sort, SORT_GETTERS), [rows, sort]);
  const footer = useMemo(() => {
    const acc = {
      mp_warehouse: 0,
      inbound: 0,
      to_customer: 0,
      returning: 0,
      blocked: 0,
      total: 0,
      cost: 0,
    };
    for (const row of sorted) {
      acc.mp_warehouse += Number(row.qty?.mp_warehouse) || 0;
      acc.inbound += Number(row.qty?.inbound) || 0;
      acc.to_customer += Number(row.qty?.to_customer) || 0;
      acc.returning += Number(row.qty?.returning) || 0;
      acc.blocked += Number(row.qty?.blocked) || 0;
      acc.total += Number(row.qty?.total) || 0;
      acc.cost += Number(row.cost?.total) || 0;
    }
    return acc;
  }, [sorted]);
  const summary = data?.summary || {};
  const snaps = snapshotLabel(rows);

  return (
    <div className="sales-analytics mp-stocks">
      <PageTitle
        iconClass="pe-7s-box2"
        iconBgClass="bg-mean-fruit"
        title="Остатки маркетплейсов"
        subtitle="Ночной снимок. «Обновить» запрашивает остатки у маркетплейсов сейчас"
      />

      <div className="sales-analytics__filters erp-filter-bar">
        <SelectFilter label="Маркетплейс" value={marketplace} onChange={setMarketplace} options={MARKETPLACE_OPTIONS} />
        <SelectFilter label="Сопоставление" value={match} onChange={setMatch} options={MATCH_OPTIONS} />
        <SelectFilter label="Статус" value={stateFilter} onChange={setStateFilter} options={STATE_OPTIONS} />
        <label className="sales-analytics__filter">
          <span>Поиск</span>
          <input
            type="search"
            value={q}
            placeholder="Артикул, название, SKU МП"
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
        <Button variant="primary" size="small" onClick={refreshFromMarketplaces} disabled={syncing}>
          {syncing ? 'Обновление…' : 'Обновить'}
        </Button>
      </div>

      {snaps ? <p className="sales-analytics__hint">Загружено с маркетплейсов: {snaps}</p> : null}

      {error ? <div className="sales-analytics__error">{error}</div> : null}

      {data ? (
        <SummaryCards
          cards={[
            { label: 'Позиций', value: formatQty(rows.length, 0) },
            { label: 'Штук', value: formatQty(footer.total, 0) },
            { label: 'В пути к клиенту', value: formatQty(footer.to_customer, 0) },
            { label: 'От клиента', value: formatQty(footer.returning, 0) },
            { label: 'Себестоимость', value: formatRub(footer.cost) },
            stateFilter === 'all' && summary.unmatchedQty
              ? {
                  label: 'Без карточки',
                  value: `${formatQty(summary.unmatchedQty, 0)} шт`,
                  tone: 'warning',
                  title: 'Эти штуки есть в снимке API, но SKU не нашёлся в каталоге — в рубли они не входят',
                }
              : null,
          ]}
        />
      ) : null}

      <div className="sales-analytics__table-wrap">
        <table className="sales-analytics__table">
          <thead>
            <tr>
              <SortableTh sortKey="article" sort={sort} onSort={toggleSort}>
                Артикул
              </SortableTh>
              <SortableTh sortKey="productName" sort={sort} onSort={toggleSort}>
                Товар
              </SortableTh>
              <SortableTh sortKey="marketplace" sort={sort} onSort={toggleSort}>
                МП
              </SortableTh>
              <SortableTh sortKey="warehouse" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                На складе МП
              </SortableTh>
              <SortableTh sortKey="toCustomer" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                В пути к клиенту
              </SortableTh>
              <SortableTh sortKey="returning" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                От клиента
              </SortableTh>
              <SortableTh sortKey="inbound" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                В поставках
              </SortableTh>
              <SortableTh sortKey="blocked" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                Проблемные
              </SortableTh>
              <SortableTh sortKey="total" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                Итого, шт
              </SortableTh>
              <SortableTh sortKey="cost" sort={sort} onSort={toggleSort} className="sales-analytics__num">
                Себестоимость
              </SortableTh>
            </tr>
          </thead>
          <tbody>
            {!loading && data != null && sorted.length === 0 ? (
              <tr>
                <td colSpan={10} className="sales-analytics__empty">
                  Нет строк. Снимок создаётся раз в сутки или по кнопке «Обновить».
                </td>
              </tr>
            ) : null}
            {sorted.map((r) => {
              const key = rowKey(r);
              const lines = warehouseLines(r.places);
              const isOpen = openKeys.has(key) && lines.length > 0;
              return (
              <React.Fragment key={key}>
              <tr className={r.matched ? '' : 'mp-stocks__unmatched'}>
                <td>
                  <div className="mp-stocks__article">
                    <div>
                      {r.productId ? (
                        <Link to={`/products/${r.productId}`}>
                          <strong>{r.erpSku || r.externalSku || '—'}</strong>
                        </Link>
                      ) : (
                        <strong>{r.externalSku || '—'}</strong>
                      )}
                      {r.matched && r.externalSku && r.externalSku !== r.erpSku ? (
                        <div className="text-muted small">{r.externalSku}</div>
                      ) : null}
                    </div>
                    <span className="mp-stocks__article-qty" title="Всего штук">
                      {formatQty(r.qty?.total || 0, 0)}
                    </span>
                  </div>
                </td>
                <td>
                  {r.productId ? (
                    <Link to={`/products/${r.productId}`}>{r.productName || '—'}</Link>
                  ) : (
                    r.productName || 'Нет в каталоге'
                  )}
                  {lines.length ? (
                    <button
                      type="button"
                      className="mp-stocks__toggle"
                      aria-expanded={isOpen}
                      onClick={() => toggleWarehouses(key)}
                    >
                      {isOpen ? 'Скрыть склады' : `${lines.length} скл.`}
                    </button>
                  ) : null}
                </td>
                <td>{MP_SHORT[r.marketplace] || marketplaceLabel(r.marketplace)}</td>
                <td className="sales-analytics__num">
                  {isOpen ? null : <QtyCell qty={r.qty?.mp_warehouse} cost={r.cost?.mp_warehouse} />}
                </td>
                <td className="sales-analytics__num">
                  <QtyCell qty={r.qty?.to_customer} cost={r.cost?.to_customer} />
                </td>
                <td className="sales-analytics__num">
                  <QtyCell qty={r.qty?.returning} cost={r.cost?.returning} />
                </td>
                <td className="sales-analytics__num">
                  <QtyCell qty={r.qty?.inbound} cost={r.cost?.inbound} />
                </td>
                <td className="sales-analytics__num">
                  <QtyCell qty={r.qty?.blocked} cost={r.cost?.blocked} />
                </td>
                <td className="sales-analytics__num">{formatQty(r.qty?.total || 0, 0)}</td>
                <td className="sales-analytics__num">{r.matched ? formatRub(r.cost?.total || 0) : '—'}</td>
              </tr>
              {isOpen
                ? lines.map((line) => (
                    <tr key={`${key}|${line.name}`} className="mp-stocks__wh">
                      <td />
                      <td className="mp-stocks__wh-name">{line.name}</td>
                      <td />
                      <td className="sales-analytics__num">{formatQty(line.qty, 0)}</td>
                      <td />
                      <td />
                      <td />
                      <td />
                      <td />
                      <td />
                    </tr>
                  ))
                : null}
              </React.Fragment>
              );
            })}
          </tbody>
          {sorted.length > 0 ? (
            <tfoot>
              <tr>
                <td colSpan={3}>Итого по отбору</td>
                <td className="sales-analytics__num">{formatQty(footer.mp_warehouse, 0)}</td>
                <td className="sales-analytics__num">{formatQty(footer.to_customer, 0)}</td>
                <td className="sales-analytics__num">{formatQty(footer.returning, 0)}</td>
                <td className="sales-analytics__num">{formatQty(footer.inbound, 0)}</td>
                <td className="sales-analytics__num">{formatQty(footer.blocked, 0)}</td>
                <td className="sales-analytics__num">{formatQty(footer.total, 0)}</td>
                <td className="sales-analytics__num">{formatRub(footer.cost)}</td>
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>

      <p className="sales-analytics__hint">
        На складе — снимок склада маркетплейса. К клиенту по Ozon и Яндексу прибавлены текущие заказы FBS
        (отгружен, в доставке, у курьера). Wildberries путь к клиенту и обратно уже есть в отчёте складов.
        Яндекс «на складе» — магазин FBO, не остаток FBS нашего склада. Рубли — штуки × себестоимость карточки. {snaps ? `Снимки: ${snaps}.` : ''}
      </p>
    </div>
  );
}

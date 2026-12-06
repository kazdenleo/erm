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

const PLACE_GROUPS = [
  ['mp_warehouse', 'На складе'],
  ['inbound', 'В поставках'],
  ['to_customer', 'В пути к клиенту'],
  ['returning', 'От клиента'],
  ['blocked', 'Проблемные'],
];

function warehouseLabel(name) {
  const n = String(name || '').trim();
  if (!n || n === 'ozon') return '';
  if (n === 'fbs') return 'Заказы FBS';
  if (n === 'returns') return 'Возвраты';
  return n;
}

function groupPlaces(places) {
  const buckets = new Map();
  for (const place of places || []) {
    const qty = Number(place?.qty) || 0;
    if (qty <= 0) continue;
    const state = String(place.state || '');
    const name = warehouseLabel(place.warehouse);
    const key = `${state}\0${name}`;
    const prev = buckets.get(key);
    if (prev) prev.qty += qty;
    else buckets.set(key, { state, name, qty });
  }
  return PLACE_GROUPS.map(([state, label]) => {
    const rows = [...buckets.values()]
      .filter((row) => row.state === state)
      .sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'ru'));
    const qty = rows.reduce((sum, row) => sum + row.qty, 0);
    return { state, label, qty, rows };
  }).filter((group) => group.qty > 0);
}

function PlacesDropdown({ places }) {
  const groups = groupPlaces(places);
  if (!groups.length) return null;
  const onWarehouse = groups.find((g) => g.state === 'mp_warehouse');
  const toCustomer = groups.find((g) => g.state === 'to_customer');
  const fromCustomer = groups.find((g) => g.state === 'returning');
  const namedWarehouses = (onWarehouse?.rows || []).filter((row) => row.name).length;
  const summary = [
    namedWarehouses ? `${namedWarehouses} скл.` : null,
    toCustomer ? `к клиенту ${formatQty(toCustomer.qty, 0)}` : null,
    fromCustomer ? `от клиента ${formatQty(fromCustomer.qty, 0)}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <details className="mp-stocks__places">
      <summary>{summary || 'Где лежит'}</summary>
      {groups.map((group) => (
        <div key={group.state} className="mp-stocks__place-group">
          <div className="mp-stocks__place-title">
            <span>{group.label}</span>
            <span>{formatQty(group.qty, 0)}</span>
          </div>
          {group.rows.some((row) => row.name) ? (
            <ul className="mp-stocks__place-list">
              {group.rows
                .filter((row) => row.name)
                .map((row) => (
                  <li key={`${group.state}|${row.name}`}>
                    <span>{row.name}</span>
                    <span>{formatQty(row.qty, 0)}</span>
                  </li>
                ))}
            </ul>
          ) : null}
        </div>
      ))}
    </details>
  );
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
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState(null);
  const [data, setData] = useState(null);
  const { sort, toggleSort } = useTableSort('cost', 'desc');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await marketplaceInventoryApi.getStockReport({ marketplace, q, match });
      setData(res);
    } catch (e) {
      setError(errorMessage(e, 'Не удалось загрузить остатки'));
      setData(null);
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
    const t = setTimeout(() => {
      load();
    }, 250);
    return () => clearTimeout(t);
  }, [load]);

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
        <Button variant="primary" size="small" onClick={refreshFromMarketplaces} disabled={loading || syncing}>
          {syncing ? 'Обновление…' : 'Обновить'}
        </Button>
      </div>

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
            {sorted.map((r) => (
              <tr key={`${r.marketplace}|${r.productId || 0}|${r.externalSku}`} className={r.matched ? '' : 'mp-stocks__unmatched'}>
                <td>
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
                </td>
                <td>
                  {r.productId ? (
                    <Link to={`/products/${r.productId}`}>{r.productName || '—'}</Link>
                  ) : (
                    r.productName || 'Нет в каталоге'
                  )}
                  <PlacesDropdown places={r.places} />
                </td>
                <td>{MP_SHORT[r.marketplace] || marketplaceLabel(r.marketplace)}</td>
                <td className="sales-analytics__num">
                  <QtyCell qty={r.qty?.mp_warehouse} cost={r.cost?.mp_warehouse} />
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
            ))}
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
        Штуки приходят из API: Ozon — остатки и статусы складов плюс FBS «в пути»; Wildberries — отчёт по складам
        (в том числе inWayToClient); Яндекс Маркет — склад FIT. Рубли считаются как штуки × себестоимость карточки,
        если артикул снимка нашёлся в каталоге. {snaps ? `Снимки: ${snaps}.` : ''}
      </p>
    </div>
  );
}

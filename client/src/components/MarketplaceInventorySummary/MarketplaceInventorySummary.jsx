import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { marketplaceInventoryApi } from '../../services/marketplaceInventory.api.js';
import { getMarketplaceTableBadge } from '../../constants/marketplaceUi';
import './MarketplaceInventorySummary.css';

function fmtRub(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(n));
}

function fmtQty(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0';
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 }).format(Math.round(n));
}

function rowsFromPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.data)) return payload.data;
  return [];
}

const SUMMARY_REREAD_MS = 5 * 60 * 1000;
let summaryCache = null;

export function MarketplaceInventorySummary({ visible }) {
  const [mpInv, setMpInv] = useState(summaryCache);

  useEffect(() => {
    let cancelled = false;
    if (!visible) return undefined;
    const pull = () => {
      marketplaceInventoryApi
        .getSummary()
        .then((payload) => {
          const rows = rowsFromPayload(payload);
          summaryCache = rows;
          if (!cancelled) setMpInv(rows);
        })
        .catch(() => {
          if (!cancelled) setMpInv((prev) => prev ?? []);
        });
    };
    pull();
    const t = setInterval(pull, SUMMARY_REREAD_MS);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [visible]);

  const mpInvByMp = useMemo(() => {
    const list = Array.isArray(mpInv) ? mpInv : [];
    const map = new Map();
    for (const it of list) {
      const mp = String(it?.marketplace || '').toLowerCase();
      if (mp) map.set(mp, it);
    }
    return map;
  }, [mpInv]);

  const tableRows = useMemo(() => {
    const defs = [
      { mp: 'ozon', label: 'Ozon' },
      { mp: 'wildberries', label: 'Wildberries' },
      { mp: 'yandex', label: 'Яндекс Маркет' },
    ];
    const pick = (row, state) => {
      const totals = Array.isArray(row?.totals) ? row.totals : [];
      const costs = Array.isArray(row?.costs) ? row.costs : [];
      const t = totals.find((x) => String(x?.state || '').toLowerCase() === state);
      const c = costs.find((x) => String(x?.state || '').toLowerCase() === state);
      return {
        qty: Number(t?.qty ?? 0) || 0,
        cost: Number(c?.costSum ?? 0) || 0,
      };
    };
    return defs.map((d) => {
      const row = mpInvByMp.get(d.mp);
      const onHand = pick(row, 'mp_warehouse');
      const toCustomer = pick(row, 'to_customer');
      const fromCustomer = pick(row, 'returning');
      return {
        ...d,
        onHand: onHand.qty,
        toCustomer: toCustomer.qty,
        fromCustomer: fromCustomer.qty,
        cost: onHand.cost + toCustomer.cost + fromCustomer.cost,
        loadedAt: row?.snapshot?.created_at || null,
      };
    });
  }, [mpInvByMp]);

  if (!visible) return null;

  const hasAnySnapshot = tableRows.some((p) => p.onHand || p.toCustomer || p.fromCustomer || p.cost);
  const totalOnHand = tableRows.reduce((sum, p) => sum + p.onHand, 0);
  const totalToCustomer = tableRows.reduce((sum, p) => sum + p.toCustomer, 0);
  const totalFromCustomer = tableRows.reduce((sum, p) => sum + p.fromCustomer, 0);
  const totalCost = tableRows.reduce((sum, p) => sum + p.cost, 0);
  const loadedAt = tableRows
    .map((p) => {
      const raw = p.loadedAt;
      if (!raw) return '';
      const d = new Date(raw);
      if (Number.isNaN(d.getTime())) return '';
      return `${p.label} — ${d.toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
    })
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="card mb-0 mp-inv-block" title="На складе — остаток маркетплейса. К клиенту по Ozon и Яндексу — заказы FBS, которые уже ушли со склада. От клиента — возвраты в пути. Себестоимость включает эти штуки.">
      <div className="card-header d-flex flex-wrap align-items-center justify-content-between gap-2">
        <div className="card-header-title mb-0 d-flex align-items-center flex-wrap gap-2">
          <i className="header-icon pe-7s-box2 icon-gradient bg-mean-fruit me-1" />
          Остатки маркетплейсов
        </div>
      </div>
      <div className="card-body pt-0">
        {hasAnySnapshot ? (
          <div className="table-responsive">
            <table className="align-middle mb-0 table table-hover table-sm mp-inv-table">
              <thead>
                <tr>
                  <th>Маркетплейс</th>
                  <th className="text-end">На складе</th>
                  <th className="text-end">К клиенту</th>
                  <th className="text-end">От клиента</th>
                  <th className="text-end">Себестоимость</th>
                </tr>
              </thead>
              <tbody>
                {tableRows.map((p) => {
                  const badge = getMarketplaceTableBadge(p.mp);
                  return (
                  <tr key={p.mp}>
                    <td>
                      {badge ? (
                        <span className={`mp-badge ${badge.badgeClass} me-1`} title={badge.name} aria-label={badge.name}>
                          {badge.shortLabel}
                        </span>
                      ) : null}
                      <span className="fw-semibold">{p.label}</span>
                    </td>
                    <td className="text-end mp-inv-cell__num">{fmtQty(p.onHand)}</td>
                    <td className="text-end mp-inv-cell__num">{fmtQty(p.toCustomer)}</td>
                    <td className="text-end mp-inv-cell__num">{fmtQty(p.fromCustomer)}</td>
                    <td className="text-end mp-inv-cell__num">{p.cost ? fmtRub(p.cost) : '—'}</td>
                  </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <td className="fw-semibold">Всего</td>
                  <td className="text-end mp-inv-cell__num">{fmtQty(totalOnHand)}</td>
                  <td className="text-end mp-inv-cell__num">{fmtQty(totalToCustomer)}</td>
                  <td className="text-end mp-inv-cell__num">{fmtQty(totalFromCustomer)}</td>
                  <td className="text-end mp-inv-cell__num">{fmtRub(totalCost)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <div className="text-muted small py-3">
            {mpInv == null ? 'Загрузка…' : 'Нет снимка остатков.'}
          </div>
        )}
        {loadedAt ? (
          <div className="text-muted small mt-2">Склад загружен: {loadedAt}</div>
        ) : null}
        <div className="mt-2">
          <Link to="/analytics/mp-stocks" className="small">
            Подробно по товарам
          </Link>
        </div>
      </div>
    </div>
  );
}


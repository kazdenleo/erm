import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { marketplaceInventoryApi } from '../../services/marketplaceInventory.api.js';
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

export function MarketplaceInventorySummary({ visible }) {
  const [mpInv, setMpInv] = useState(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    if (!visible) {
      setMpInv(null);
      return;
    }
    marketplaceInventoryApi
      .getSummary()
      .then((payload) => {
        if (!cancelled) setMpInv(rowsFromPayload(payload));
      })
      .catch(() => {
        if (!cancelled) setMpInv([]);
      });
    const t = setInterval(() => {
      marketplaceInventoryApi
        .getSummary()
        .then((payload) => {
          if (!cancelled) setMpInv(rowsFromPayload(payload));
        })
        .catch(() => {});
    }, 5 * 60 * 1000);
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
      { mp: 'ozon', label: 'Ozon', icon: '🟠' },
      { mp: 'wildberries', label: 'Wildberries', icon: '🟣' },
      { mp: 'yandex', label: 'Яндекс Маркет', icon: '🔴' },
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
      const parts = ['mp_warehouse', 'inbound', 'to_customer', 'returning', 'blocked'].map((state) =>
        pick(row, state)
      );
      return {
        ...d,
        qty: parts.reduce((sum, part) => sum + part.qty, 0),
        cost: parts.reduce((sum, part) => sum + part.cost, 0),
        snapshotAt: row?.snapshot?.created_at
          ? new Date(row.snapshot.created_at).toLocaleString('ru-RU')
          : null,
      };
    });
  }, [mpInvByMp]);

  const handleRefresh = async () => {
    if (!visible || refreshing) return;
    setRefreshing(true);
    try {
      const payload = await marketplaceInventoryApi.runNow();
      setMpInv(rowsFromPayload(payload));
    } catch {
      // ignore
    } finally {
      setRefreshing(false);
    }
  };

  if (!visible) return null;

  const hasAnySnapshot = tableRows.some((p) => p.qty || p.cost);
  const totalQty = tableRows.reduce((sum, p) => sum + p.qty, 0);
  const totalCost = tableRows.reduce((sum, p) => sum + p.cost, 0);

  return (
    <div className="card mb-0 mp-inv-block" title="Суммы последнего снимка API. Разбивка по товарам — в аналитике.">
      <div className="card-header d-flex flex-wrap align-items-center justify-content-between gap-2">
        <div className="card-header-title mb-0 d-flex align-items-center flex-wrap gap-2">
          <i className="header-icon pe-7s-box2 icon-gradient bg-mean-fruit me-1" />
          Остатки маркетплейсов
        </div>
        <button
          type="button"
          className="btn btn-sm btn-wide btn-shadow btn-secondary"
          onClick={() => void handleRefresh()}
          disabled={refreshing}
          title="Создать новый снапшот по API маркетплейсов"
          aria-label="Обновить остатки маркетплейсов сейчас"
        >
          {refreshing ? 'Загрузка…' : '↻ Обновить'}
        </button>
      </div>
      <div className="card-body pt-0">
        {hasAnySnapshot ? (
          <div className="table-responsive">
            <table className="align-middle mb-0 table table-hover table-sm mp-inv-table">
              <thead>
                <tr>
                  <th>Маркетплейс</th>
                  <th className="text-end">Штук</th>
                  <th className="text-end">Себестоимость</th>
                  <th className="text-nowrap d-none d-md-table-cell">Снимок</th>
                </tr>
              </thead>
              <tbody>
                {tableRows.map((p) => (
                  <tr key={p.mp}>
                    <td>
                      <span className="me-1" aria-hidden>
                        {p.icon}
                      </span>
                      <span className="fw-semibold">{p.label}</span>
                    </td>
                    <td className="text-end mp-inv-cell__num">{p.qty ? fmtQty(p.qty) : '—'}</td>
                    <td className="text-end mp-inv-cell__num">{p.cost ? fmtRub(p.cost) : '—'}</td>
                    <td className="text-muted small d-none d-md-table-cell">{p.snapshotAt ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td className="fw-semibold">Всего</td>
                  <td className="text-end mp-inv-cell__num">{fmtQty(totalQty)}</td>
                  <td className="text-end mp-inv-cell__num">{fmtRub(totalCost)}</td>
                  <td className="d-none d-md-table-cell" />
                </tr>
              </tfoot>
            </table>
          </div>
        ) : (
          <div className="text-muted small py-3">Нет снапшотов. Нажмите «Обновить», чтобы создать первый.</div>
        )}
        <div className="mt-2">
          <Link to="/analytics/mp-stocks" className="small">
            Подробно по товарам
          </Link>
        </div>
      </div>
    </div>
  );
}


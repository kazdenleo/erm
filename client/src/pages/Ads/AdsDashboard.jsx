import React, { useCallback, useEffect, useState } from 'react';
import adsApi from '../../services/ads.api';
import './Ads.css';

const MP_OPTIONS = [
  { value: '', label: 'Все МП' },
  { value: 'ozon', label: 'Ozon' },
  { value: 'wildberries', label: 'Wildberries' },
  { value: 'yandex', label: 'Яндекс.Маркет' },
];

function fmtMoney(n) {
  const v = Number(n) || 0;
  return v.toLocaleString('ru-RU', { maximumFractionDigits: 0 });
}

function fmtPct(n) {
  if (n == null || Number.isNaN(Number(n))) return '—';
  return `${Number(n).toFixed(2)}%`;
}

export function AdsDashboard() {
  const [marketplace, setMarketplace] = useState('');
  const [days, setDays] = useState(14);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState(null);
  const [data, setData] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adsApi.getDashboard({
        marketplace: marketplace || undefined,
        days,
      });
      setData(res?.data || null);
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Ошибка загрузки');
    } finally {
      setLoading(false);
    }
  }, [marketplace, days]);

  useEffect(() => {
    load();
  }, [load]);

  const onSync = async () => {
    setSyncing(true);
    setError(null);
    try {
      await adsApi.sync({
        marketplace: marketplace || undefined,
        days,
      });
      await load();
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Ошибка синхронизации');
    } finally {
      setSyncing(false);
    }
  };

  const totals = data?.totals || {};

  return (
    <div className="ads-dash">
      <div className="ads-toolbar">
        <div className="ads-filter-group">
          <span className="ads-filter-group__label">Маркетплейс</span>
          <div className="erp-filter-row" role="group" aria-label="Маркетплейс">
            {MP_OPTIONS.map((o) => (
              <button
                key={o.value || 'all'}
                type="button"
                className={`erp-filter-btn${marketplace === o.value ? ' erp-filter-btn--active' : ''}`}
                onClick={() => setMarketplace(o.value)}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
        <div className="ads-filter-group">
          <span className="ads-filter-group__label">Период</span>
          <div className="erp-filter-row" role="group" aria-label="Период">
            {[7, 14, 30].map((d) => (
              <button
                key={d}
                type="button"
                className={`erp-filter-btn${days === d ? ' erp-filter-btn--active' : ''}`}
                onClick={() => setDays(d)}
              >
                {d} дн.
              </button>
            ))}
          </div>
        </div>
        <div className="ads-toolbar__actions">
          <button type="button" className="btn btn-primary" onClick={onSync} disabled={syncing}>
            {syncing ? 'Синхронизация…' : 'Синхронизировать'}
          </button>
          <button type="button" className="btn btn-light" onClick={load} disabled={loading}>
            Обновить
          </button>
        </div>
      </div>

      {error && <div className="ads-error">{error}</div>}
      {loading && <div className="ads-muted">Загрузка…</div>}

      {!loading && data && (
        <>
          <div className="ads-kpi-row">
            <div className="ads-kpi">
              <div className="ads-kpi__label">Расход</div>
              <div className="ads-kpi__value">{fmtMoney(totals.spend)} ₽</div>
            </div>
            <div className="ads-kpi">
              <div className="ads-kpi__label">Выручка (реклама)</div>
              <div className="ads-kpi__value">{fmtMoney(totals.revenue)} ₽</div>
            </div>
            <div className="ads-kpi">
              <div className="ads-kpi__label">ДРР</div>
              <div className="ads-kpi__value">{fmtPct(totals.drrPercent)}</div>
            </div>
            <div className="ads-kpi">
              <div className="ads-kpi__label">Позиций / в рекламе</div>
              <div className="ads-kpi__value">
                {totals.skus || 0} / {totals.activeSkus || 0}
              </div>
            </div>
          </div>

          {(data.byMarketplace || []).length > 0 && (
            <div className="ads-table-wrap">
              <table className="ads-table">
                <thead>
                  <tr>
                    <th>МП</th>
                    <th>Позиций</th>
                    <th>Активных</th>
                    <th>Расход</th>
                    <th>Выручка</th>
                    <th>ДРР</th>
                  </tr>
                </thead>
                <tbody>
                  {data.byMarketplace.map((r) => (
                    <tr key={r.marketplace}>
                      <td>{r.marketplace}</td>
                      <td>{r.skus}</td>
                      <td>{r.activeSkus}</td>
                      <td>{fmtMoney(r.spend)}</td>
                      <td>{fmtMoney(r.revenue)}</td>
                      <td>{fmtPct(r.drrPercent)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="ads-section-title">Товары</h3>
          <div className="ads-table-wrap">
            <table className="ads-table">
              <thead>
                <tr>
                  <th>МП</th>
                  <th>Артикул</th>
                  <th>Товар</th>
                  <th>Расход</th>
                  <th>Выручка</th>
                  <th>ДРР</th>
                  <th>Клики</th>
                  <th>Статус</th>
                </tr>
              </thead>
              <tbody>
                {(data.skus || []).length === 0 ? (
                  <tr>
                    <td colSpan={8} className="ads-muted">
                      Нет данных. Настройте ключи рекламы в Интеграциях и нажмите «Синхронизировать».
                    </td>
                  </tr>
                ) : (
                  data.skus.map((r) => (
                    <tr key={`${r.marketplace}:${r.skuKey}`}>
                      <td>{r.marketplace}</td>
                      <td>{r.erpSku || '—'}</td>
                      <td>{r.productName || r.erpSku || '—'}</td>
                      <td>{fmtMoney(r.spend)}</td>
                      <td>{fmtMoney(r.revenue)}</td>
                      <td>{fmtPct(r.drrPercent)}</td>
                      <td>{r.clicks || 0}</td>
                      <td>
                        {r.inActiveCampaign === true ? (
                          <span className="ads-badge ads-badge--ok">в рекламе</span>
                        ) : r.inActiveCampaign === false ? (
                          <span className="ads-badge">выкл</span>
                        ) : (
                          <span className="ads-badge">—</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

export default AdsDashboard;

/**
 * Кандидаты FBS → склад маркетплейса.
 * 2+ продажи за окно дней и товар ещё не в открытой поставке FBO.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { fboSuppliesApi } from '../../services/fboSupplies.api';
import { pricesApi } from '../../services/prices.api';
import { Button } from '../../components/common/Button/Button';
import { isProfileFbsToFboEnabled } from '../../utils/profileFlags.js';
import { FboSuppliesSubNav } from './FboSuppliesSubNav.jsx';
import './FboSupplies.css';
import './FboSuppliesSubNav.css';

const MP_CHIPS = [
  { id: '', label: 'Все' },
  { id: 'ozon', label: 'Ozon' },
  { id: 'wb', label: 'Wildberries' },
  { id: 'ym', label: 'Яндекс Маркет' },
];

const MP_BADGE = { ozon: 'OZ', wb: 'WB', ym: 'YM' };

function formatRub(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${Math.round(n).toLocaleString('ru-RU')} ₽`;
}

function workingFloor(row) {
  if (row.priceScheme === 'fbs' || row.priceScheme === 'fbo') return row.priceScheme;
  const fbs = Number(row.minPriceFbs);
  const fbo = Number(row.minPriceFbo);
  const fbsOk = Number.isFinite(fbs) && fbs > 0;
  const fboOk = Number.isFinite(fbo) && fbo > 0;
  if (fbsOk && fboOk) {
    if (fbs === fbo) return 'both';
    return fbs > fbo ? 'fbs' : 'fbo';
  }
  if (fbsOk) return 'fbs';
  if (fboOk) return 'fbo';
  return null;
}

function formatDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  return d.toLocaleDateString('ru-RU');
}

export function FbsToFboCandidates() {
  const { user } = useAuth();
  const enabled = isProfileFbsToFboEnabled(user?.profile);
  const [days, setDays] = useState(30);
  const [minOrders, setMinOrders] = useState(2);
  const [marketplace, setMarketplace] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState(null);
  const [schemeSaving, setSchemeSaving] = useState(false);
  const [schemeMsg, setSchemeMsg] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await fboSuppliesApi.getFbsToFboCandidates({
        days,
        minOrders,
        marketplace: marketplace || undefined,
      });
      setData(res);
    } catch (e) {
      setErr(e?.response?.data?.message || e?.message || 'Не удалось загрузить кандидатов');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [days, minOrders, marketplace]);

  useEffect(() => {
    if (!enabled) return;
    load();
  }, [enabled, load]);

  const rows = data?.rows || [];
  const fboTargets = rows.filter(
    (row) => row.recommendation === 'send_to_fbo' && row.priceScheme !== 'fbo'
  );

  const applyScheme = async (targets, scheme) => {
    const items = (targets || []).map((row) => ({
      productId: row.productId,
      marketplace: row.marketplace,
      activePriceScheme: scheme === 'max' ? null : scheme,
    }));
    if (!items.length) return;
    setSchemeSaving(true);
    setErr(null);
    setSchemeMsg(null);
    try {
      await pricesApi.saveCommercial(items);
      const label = scheme === 'fbo' ? 'FBO' : scheme === 'fbs' ? 'FBS' : 'максимуму из двух';
      setSchemeMsg(`Минимум по ${label} сохранён для ${items.length} товаров`);
      await load();
    } catch (e) {
      setErr(e?.response?.data?.message || e?.message || 'Не удалось сохранить схему минимума');
    } finally {
      setSchemeSaving(false);
    }
  };

  if (!enabled) {
    return (
      <div className="fbo-supplies-page">
        <FboSuppliesSubNav />
        <p className="fbo-forecast-note">
          Раздел доступен аккаунту «Автолюбитель», когда суперадминистратор включил его в настройках аккаунта.
        </p>
      </div>
    );
  }

  const suggestCount = data?.suggestCount ?? 0;

  return (
    <div className="fbo-supplies-page">
      <FboSuppliesSubNav />

      <div className="fbo-supplies-toolbar">
        <div className="fbo-forecast-period-chips" role="tablist" aria-label="Площадка">
          {MP_CHIPS.map((mp) => (
            <button
              key={mp.id || 'all'}
              type="button"
              role="tab"
              aria-selected={marketplace === mp.id}
              className={`fbo-forecast-period-chip${marketplace === mp.id ? ' is-active' : ''}`}
              disabled={loading || schemeSaving}
              onClick={() => {
                if (mp.id !== marketplace) setMarketplace(mp.id);
              }}
            >
              {mp.label}
            </button>
          ))}
        </div>
        <div className="fbo-supplies-toolbar__spacer" />
        <Button
          variant="primary"
          onClick={() => applyScheme(fboTargets, 'fbo')}
          disabled={loading || schemeSaving || fboTargets.length === 0}
        >
          {schemeSaving ? 'Сохранение…' : 'Кандидатам минимум FBO'}
        </Button>
        <Button variant="secondary" onClick={load} disabled={loading || schemeSaving}>
          {loading ? 'Загрузка…' : 'Обновить'}
        </Button>
      </div>

      {err ? (
        <div className="alert alert-danger" role="alert">
          {err}
        </div>
      ) : null}
      {schemeMsg ? <div className="fbs-fbo-candidates__note">{schemeMsg}</div> : null}

      <div className="fbo-forecast-meta">
        <span>
          Окно: <strong>{days} дн.</strong>
        </span>
        <span>
          От <strong>{minOrders}</strong> продаж FBS
        </span>
        <span>
          В списке: <strong>{rows.length}</strong>
        </span>
        <span>
          К поставке: <strong>{suggestCount}</strong>
        </span>
      </div>

      <div className="fbo-forecast-filters">
        <label>
          Окно, дней
          <select
            className="form-select form-select-sm"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            <option value={14}>14</option>
            <option value={30}>30</option>
          </select>
        </label>
        <label>
          Минимум заказов
          <select
            className="form-select form-select-sm"
            value={minOrders}
            onChange={(e) => setMinOrders(Number(e.target.value))}
          >
            <option value={2}>2</option>
            <option value={3}>3</option>
          </select>
        </label>
      </div>

      {loading && rows.length === 0 ? (
        <p className="text-muted">Считаем продажи FBS…</p>
      ) : !loading && rows.length === 0 ? (
        <p className="text-muted">
          Нет товаров с {minOrders} продажами FBS за {days} дней. Нужен загруженный отчёт FBS в аналитике.
        </p>
      ) : (
        <div className="fbo-forecast-table-wrap">
          <table className="fbo-forecast-table">
            <thead>
              <tr>
                <th>Артикул</th>
                <th className="fbo-forecast-col-name">Товар</th>
                <th>МП</th>
                <th>Кластер</th>
                <th className="num">Заказы</th>
                <th className="num">Штук</th>
                <th className="num">К поставке</th>
                <th>Продажа</th>
                <th>Поставщик</th>
                <th>Минимум</th>
                <th>Статус</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const floor = workingFloor(row);
                const scheme = row.priceScheme || 'max';
                return (
                  <tr key={`${row.marketplace}-${row.productId}`}>
                    <td className="fbs-fbo-candidates__sku">{row.sku || '—'}</td>
                    <td className="fbo-forecast-col-name">
                      <div className="fbo-forecast-name" title={row.name || undefined}>
                        {row.name || '—'}
                      </div>
                    </td>
                    <td>
                      <span className={`mp-badge ${row.marketplace}`} title={MP_CHIPS.find((c) => c.id === row.marketplace)?.label}>
                        {MP_BADGE[row.marketplace] || row.marketplace}
                      </span>
                    </td>
                    <td className="fbs-fbo-candidates__cluster" title={row.clusterHint || undefined}>
                      {row.cluster || '—'}
                    </td>
                    <td className="num">{row.ordersCount}</td>
                    <td className="num">{row.qty}</td>
                    <td className="num fbo-forecast-supply-cell">{row.suggestedQty}</td>
                    <td>{formatDate(row.lastSaleDate)}</td>
                    <td className="fbs-fbo-candidates__supplier">{row.supplierName || '—'}</td>
                    <td className="fbs-fbo-candidates__mins">
                      <div
                        className="fbs-fbo-candidates__scheme"
                        role="group"
                        aria-label={`Схема минимума ${row.sku || row.productId}`}
                      >
                        {[
                          ['max', 'макс'],
                          ['fbs', 'FBS'],
                          ['fbo', 'FBO'],
                        ].map(([value, label]) => (
                          <button
                            key={value}
                            type="button"
                            className={scheme === value ? 'is-on' : ''}
                            disabled={schemeSaving}
                            onClick={() => {
                              if (scheme !== value) applyScheme([row], value);
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <div className="fbs-fbo-candidates__min-lines">
                        <span className={floor === 'fbs' || floor === 'both' ? 'is-on' : ''}>
                          FBS {formatRub(row.minPriceFbs)}
                        </span>
                        <span className={floor === 'fbo' || floor === 'both' ? 'is-on' : ''}>
                          FBO {formatRub(row.minPriceFbo)}
                        </span>
                      </div>
                    </td>
                    <td>
                      {row.inOpenSupply ? (
                        <Link
                          className="fbs-fbo-candidates__supply-link"
                          to={`/stock-levels/fbo-supplies/${row.openSupplyId}`}
                        >
                          В поставке {row.openSupplyNumber || `#${row.openSupplyId}`}
                        </Link>
                      ) : (
                        <span className="fbo-status-badge fbo-status-badge--ready_for_supply">К поставке</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="fbo-forecast-note">
        В список попадают товары с продажами FBS за окно, по которым ещё нет открытой поставки.
        К поставке — штуки за это окно. Кластер есть у Wildberries: регион, куда товар уезжал чаще.
        Минимум на площадку считается по FBS, по FBO или по большей из двух.
      </p>
    </div>
  );
}

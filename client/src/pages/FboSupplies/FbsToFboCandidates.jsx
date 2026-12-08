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

const MP_LABEL = { ozon: 'Ozon', wb: 'Wildberries', ym: 'Яндекс Маркет' };

function formatRub(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${Math.round(n).toLocaleString('ru-RU')} ₽`;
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
        <h1 className="fbo-supplies-page__title">С FBS на склад</h1>
        <p className="fbs-fbo-candidates__lead">
          Раздел доступен только аккаунту «Автолюбитель» и только когда суперадминистратор включил его в настройках аккаунта.
        </p>
      </div>
    );
  }

  return (
    <div className="fbo-supplies-page">
      <FboSuppliesSubNav />
      <div className="fbs-fbo-candidates__head">
        <div>
          <h1 className="fbo-supplies-page__title">С FBS на склад</h1>
          <p className="fbs-fbo-candidates__lead">
            Товар попадает в список после {minOrders} продаж FBS за {days} дней. Количество к поставке —
            сколько штук продано за это окно. Кластер — регион покупателей Wildberries, куда товар уезжал чаще.
            Склад приёмки выбирается уже при создании поставки. Если поставка на эту площадку уже открыта, строка не предлагается повторно.
            Минимум на маркетплейс можно считать по FBS, по FBO или по большей из двух — отдельно для каждого товара.
          </p>
        </div>
        <div className="fbs-fbo-candidates__actions">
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
      </div>

      <div className="fbs-fbo-candidates__filters">
        <label>
          Окно, дней
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            <option value={14}>14</option>
            <option value={30}>30</option>
          </select>
        </label>
        <label>
          Минимум заказов
          <select value={minOrders} onChange={(e) => setMinOrders(Number(e.target.value))}>
            <option value={2}>2</option>
            <option value={3}>3</option>
          </select>
        </label>
        <label>
          Площадка
          <select value={marketplace} onChange={(e) => setMarketplace(e.target.value)}>
            <option value="">Все</option>
            <option value="ozon">Ozon</option>
            <option value="wb">Wildberries</option>
            <option value="ym">Яндекс Маркет</option>
          </select>
        </label>
        <span className="fbs-fbo-candidates__count">
          К поставке: {data?.suggestCount ?? 0}
        </span>
      </div>

      {err ? <div className="fbs-fbo-candidates__error">{err}</div> : null}
      {schemeMsg ? <div className="fbs-fbo-candidates__note">{schemeMsg}</div> : null}

      <div className="fbo-supplies-table-wrap">
        <table className="fbo-supplies-table fbs-fbo-candidates__table">
          <thead>
            <tr>
              <th>Артикул</th>
              <th>Товар</th>
              <th>Площадка</th>
              <th>Кластер</th>
              <th>Заказы</th>
              <th>Штук</th>
              <th>К поставке</th>
              <th>Последняя продажа</th>
              <th>Поставщик</th>
              <th>Минимум</th>
              <th>Решение</th>
            </tr>
          </thead>
          <tbody>
            {loading && rows.length === 0 ? (
              <tr>
                <td colSpan={11}>Считаем продажи FBS…</td>
              </tr>
            ) : null}
            {!loading && rows.length === 0 ? (
              <tr>
                <td colSpan={11}>
                  Нет товаров с {minOrders} продажами FBS за {days} дней. Нужен загруженный отчёт FBS в аналитике.
                </td>
              </tr>
            ) : null}
            {rows.map((row) => (
              <tr key={`${row.marketplace}-${row.productId}`}>
                <td>{row.sku || '—'}</td>
                <td>{row.name || '—'}</td>
                <td>{MP_LABEL[row.marketplace] || row.marketplace}</td>
                <td className="fbs-fbo-candidates__cluster" title={row.clusterHint || undefined}>
                  {row.cluster || '—'}
                </td>
                <td>{row.ordersCount}</td>
                <td>{row.qty}</td>
                <td>{row.suggestedQty}</td>
                <td>{formatDate(row.lastSaleDate)}</td>
                <td>{row.supplierName || '—'}</td>
                <td className="fbs-fbo-candidates__mins">
                  <div>FBS {formatRub(row.minPriceFbs)}</div>
                  <div>FBO {formatRub(row.minPriceFbo)}</div>
                  <select
                    className="fbs-fbo-candidates__scheme"
                    value={row.priceScheme || 'max'}
                    disabled={schemeSaving}
                    aria-label={`Схема минимума ${row.sku || row.productId}`}
                    onChange={(e) => applyScheme([row], e.target.value)}
                  >
                    <option value="max">Макс. из двух</option>
                    <option value="fbs">Считать по FBS</option>
                    <option value="fbo">Считать по FBO</option>
                  </select>
                </td>
                <td>
                  {row.inOpenSupply ? (
                    <Link to={`/stock-levels/fbo-supplies/${row.openSupplyId}`}>
                      Уже в поставке {row.openSupplyNumber || `#${row.openSupplyId}`}
                    </Link>
                  ) : (
                    <span className="fbs-fbo-candidates__suggest">Отправить на склад</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

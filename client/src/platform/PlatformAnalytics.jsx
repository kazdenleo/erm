/**
 * Воронка сайта и продаж для суперадмина.
 */
import React, { useCallback, useEffect, useState } from 'react';
import api from '../services/api.js';
import { PageHeading } from '../components/layout/PageHeading/PageHeading.jsx';
import './platform.css';

export function PlatformAnalytics() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.get('/analytics/funnel', { params: { days } });
      setData(res.data?.data || null);
    } catch (e) {
      setError(e?.response?.data?.message || e.message || 'Не удалось загрузить');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    load();
  }, [load]);

  const funnel = data?.funnel || [];
  const maxVal = Math.max(1, ...funnel.map((s) => s.value || 0));
  const accounts = data?.accounts || {};
  const traffic = data?.traffic || {};

  return (
    <div className="platform-page">
      <div className="platform-page__head" style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <PageHeading iconClass="pe-7s-graph2" style={{ margin: 0 }}>Аналитика и воронка</PageHeading>
          <p className="platform-muted" style={{ margin: '6px 0 0' }}>
            Заходы на сайт, демо и продажи. Период: последние {days} дн.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <select
            className="form-select form-select-sm"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            aria-label="Период"
          >
            <option value={7}>7 дней</option>
            <option value={30}>30 дней</option>
            <option value={90}>90 дней</option>
          </select>
          <button type="button" className="btn btn-sm btn-outline-primary" onClick={load} disabled={loading}>
            Обновить
          </button>
        </div>
      </div>

      {error ? <p className="text-danger" style={{ marginTop: 12 }}>{error}</p> : null}
      {loading && !data ? <p className="platform-muted">Загрузка…</p> : null}

      {data ? (
        <>
          <div className="platform-cards" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(140px,1fr))', gap: 10, marginTop: 16 }}>
            <Stat label="Лендинг (просмотры)" value={traffic.landingViews} />
            <Stat label="Сессии лендинга" value={traffic.landingSessions} />
            <Stat label="Демо создано" value={funnel.find((f) => f.id === 'demo_submit')?.value || 0} />
            <Stat label="Оплаты / активации" value={funnel.find((f) => f.id === 'paid')?.value || 0} />
            <Stat label="Платящие сейчас" value={accounts.activePaid} />
            <Stat label="Мест по акции" value={accounts.promoSeatsLeft} />
          </div>

          <section className="card" style={{ marginTop: 18, padding: 16 }}>
            <h2 style={{ marginTop: 0, fontSize: 18 }}>Воронка</h2>
            <div style={{ display: 'grid', gap: 10 }}>
              {funnel.map((step) => {
                const value = Number(step.value) || 0;
                const widthPct = value <= 0 ? 0 : Math.max(2, Math.round((100 * value) / maxVal));
                return (
                <div key={step.id}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginBottom: 4 }}>
                    <span>{step.label}</span>
                    <strong>
                      {step.value}
                      {typeof step.rate === 'number' ? (
                        <span className="platform-muted" style={{ fontWeight: 500 }}>
                          {' '}
                          · {step.rate}%
                        </span>
                      ) : null}
                    </strong>
                  </div>
                  <div style={{ height: 10, background: '#e8eee9', borderRadius: 999, overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${widthPct}%`,
                        height: '100%',
                        background: widthPct > 0 ? 'linear-gradient(90deg,#1faa6e,#42d498)' : 'transparent',
                        borderRadius: 999,
                      }}
                    />
                  </div>
                </div>
                );
              })}
            </div>
          </section>

          <section className="card" style={{ marginTop: 14, padding: 16 }}>
            <h2 style={{ marginTop: 0, fontSize: 18 }}>Кабинеты</h2>
            <ul className="platform-muted" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
              <li>Всего кабинетов: <strong>{accounts.total}</strong></li>
              <li>Создано за период: <strong>{accounts.createdInPeriod}</strong></li>
              <li>План «Демо»: <strong>{accounts.demoPlans}</strong></li>
              <li>Бесплатный период (trial): <strong>{accounts.freeTrial}</strong></li>
              <li>Активная подписка: <strong>{accounts.activePaid}</strong></li>
              <li>Просрочено / suspended: <strong>{accounts.pastDue}</strong> / <strong>{accounts.suspended}</strong></li>
              <li>Заявки на тариф в ожидании: <strong>{accounts.pendingRequests}</strong></li>
            </ul>
          </section>

          <section className="card" style={{ marginTop: 14, padding: 16 }}>
            <h2 style={{ marginTop: 0, fontSize: 18 }}>Яндекс.Метрика</h2>
            {data.metrikaId ? (
              <p style={{ margin: 0 }}>
                Счётчик <strong>{data.metrikaId}</strong> подключён.{' '}
                <a
                  href={`https://metrika.yandex.ru/dashboard?id=${encodeURIComponent(data.metrikaId)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Открыть кабинет Метрики →
                </a>
              </p>
            ) : (
              <p className="platform-muted" style={{ margin: 0 }}>
                Чтобы видеть источники трафика и вебвизор, создайте счётчик на metrika.yandex.ru и
                добавьте в <code>server/.env</code>: <code>YANDEX_METRIKA_ID=XXXXXXXX</code>, затем
                перезапустите API.
              </p>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

function Stat({ label, value }) {
  return (
    <div className="card" style={{ padding: '12px 14px' }}>
      <div className="platform-muted" style={{ fontSize: 12 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 800, marginTop: 4 }}>{value ?? '—'}</div>
    </div>
  );
}

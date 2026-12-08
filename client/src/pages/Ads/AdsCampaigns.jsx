import React, { useCallback, useEffect, useState } from 'react';
import adsApi from '../../services/ads.api';
import './Ads.css';

const MP_OPTIONS = [
  { value: '', label: 'Все МП' },
  { value: 'ozon', label: 'Ozon' },
  { value: 'wildberries', label: 'Wildberries' },
  { value: 'yandex', label: 'Яндекс.Маркет' },
];

const MP_LABEL = {
  ozon: 'Ozon',
  wildberries: 'WB',
  yandex: 'Яндекс',
};

const STATUS_LABEL = {
  RUNNING: 'Активна',
  PAUSED: 'Пауза',
  FINISHED: 'Завершена',
  READY: 'Готова',
  ARCHIVED: 'Архив',
  MODERATION: 'Модерация',
};

const TYPE_LABEL = {
  SKU: 'Оплата за клик',
  SEARCH_PROMO: 'Оплата за заказ',
  BANNER: 'Баннер',
  BRAND_SHELF: 'Бренд-полка',
  VIDEO_BANNER: 'Видео',
  boost: 'Буст продаж',
  market: 'Кабинет',
  aggregate: 'Сводка',
};

function statusLabel(status) {
  if (!status) return '—';
  return STATUS_LABEL[String(status).toUpperCase()] || status;
}

function typeLabel(type) {
  if (!type) return '—';
  return TYPE_LABEL[String(type)] || type;
}

export function AdsCampaigns() {
  const [marketplace, setMarketplace] = useState('');
  const [list, setList] = useState([]);
  const [selected, setSelected] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [bidDrafts, setBidDrafts] = useState({});
  const [budgetDraft, setBudgetDraft] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adsApi.listCampaigns({
        marketplace: marketplace || undefined,
      });
      setList(res?.data || []);
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Ошибка');
    } finally {
      setLoading(false);
    }
  }, [marketplace]);

  useEffect(() => {
    load();
  }, [load]);

  const openCampaign = async (id) => {
    setBusy(true);
    setError(null);
    try {
      const res = await adsApi.getCampaign(id);
      setSelected(res?.data || null);
      setBudgetDraft(
        res?.data?.dailyBudget != null ? String(res.data.dailyBudget) : ''
      );
      const drafts = {};
      for (const p of res?.data?.products || []) {
        drafts[p.id] = p.bid != null ? String(p.bid) : '';
      }
      setBidDrafts(drafts);
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Ошибка');
    } finally {
      setBusy(false);
    }
  };

  const patchStatus = async (status) => {
    if (!selected?.id) return;
    setBusy(true);
    setError(null);
    try {
      await adsApi.patchCampaign(selected.id, { status });
      await openCampaign(selected.id);
      await load();
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Ошибка');
    } finally {
      setBusy(false);
    }
  };

  const onSync = async () => {
    setSyncing(true);
    setError(null);
    try {
      await adsApi.sync({ marketplace: marketplace || undefined, days: 14 });
      await load();
      if (selected?.id) await openCampaign(selected.id);
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Ошибка синхронизации');
    } finally {
      setSyncing(false);
    }
  };

  const saveBudget = async () => {
    if (!selected?.id) return;
    const amount = Number(budgetDraft);
    if (selected.marketplace === 'wildberries') {
      const ok = window.confirm(
        `Пополнить бюджет кампании WB на ${Number.isFinite(amount) ? amount : budgetDraft} ₽? Сумма спишется со счёта кабинета.`
      );
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    try {
      await adsApi.patchCampaign(selected.id, { dailyBudget: amount });
      await openCampaign(selected.id);
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Ошибка');
    } finally {
      setBusy(false);
    }
  };

  const saveBid = async (productId) => {
    if (!selected?.id) return;
    setBusy(true);
    setError(null);
    try {
      await adsApi.patchCampaignProduct(selected.id, productId, {
        bid: Number(bidDrafts[productId]),
      });
      await openCampaign(selected.id);
    } catch (e) {
      setError(e?.response?.data?.error || e.message || 'Ошибка');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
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
        <div className="ads-toolbar__actions">
          <button type="button" className="btn btn-primary" onClick={onSync} disabled={syncing || loading}>
            {syncing ? 'Синхронизация…' : 'Синхронизировать'}
          </button>
          <button type="button" className="btn btn-light" onClick={load} disabled={loading}>
            Обновить
          </button>
        </div>
      </div>

      {error && (
        <div className="ads-muted" style={{ color: 'var(--error, #ef4444)' }}>
          {error}
        </div>
      )}

      <div className="ads-split">
        <div className="ads-table-wrap">
          <table className="ads-table">
            <thead>
              <tr>
                <th>МП</th>
                <th>Название</th>
                <th>Статус</th>
                <th>Товары</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={4} className="ads-muted">
                    Загрузка…
                  </td>
                </tr>
              ) : list.length === 0 ? (
                <tr>
                  <td colSpan={4} className="ads-muted">
                    Кампаний нет. Нажмите «Синхронизировать» — подтянем кабинеты Ozon, WB и Яндекс.Маркет.
                  </td>
                </tr>
              ) : (
                list.map((c) => (
                  <tr
                    key={c.id}
                    style={{ cursor: 'pointer', background: selected?.id === c.id ? 'rgba(59,130,246,0.08)' : undefined }}
                    onClick={() => openCampaign(c.id)}
                  >
                    <td>{MP_LABEL[c.marketplace] || c.marketplace}</td>
                    <td>{c.name || c.externalId}</td>
                    <td>{statusLabel(c.status)}</td>
                    <td>{c.productsCount}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div>
          {!selected ? (
            <div className="ads-muted">Выберите кампанию</div>
          ) : (
            <>
              <h3 style={{ marginTop: 0 }}>
                {selected.name || selected.externalId}{' '}
                <span className="ads-badge">{selected.marketplace}</span>
              </h3>
              <div className="ads-muted">
                {MP_LABEL[selected.marketplace] || selected.marketplace} · ID: {selected.externalId} ·{' '}
                {statusLabel(selected.status)} · {typeLabel(selected.campaignType)}
              </div>
              {selected.controls === false && (
                <div className="ads-muted" style={{ marginTop: 8 }}>
                  Эту строку можно только смотреть. Управление — в кабинете маркетплейса
                  {selected.marketplace === 'yandex' ? ' или в кампании «Буст продаж», если задан business_id' : ''}.
                </div>
              )}
              {selected.controls !== false && selected.controls !== 'bids' && (
                <div className="ads-actions" style={{ margin: '10px 0' }}>
                  <button
                    type="button"
                    className="btn btn-warning"
                    disabled={busy}
                    onClick={() => patchStatus('pause')}
                  >
                    Пауза
                  </button>
                  <button
                    type="button"
                    className="btn btn-success"
                    disabled={busy}
                    onClick={() => patchStatus('resume')}
                  >
                    Старт
                  </button>
                </div>
              )}
              {selected.controls !== false && selected.controls !== 'bids' && (
                <div className="ads-form-row">
                  <label>
                    {selected.marketplace === 'wildberries'
                      ? 'Пополнение бюджета, ₽'
                      : selected.budgetKind === 'weekly'
                        ? 'Недельный бюджет, ₽'
                        : 'Дневной бюджет, ₽'}
                    <input
                      value={budgetDraft}
                      onChange={(e) => setBudgetDraft(e.target.value)}
                      type="number"
                      min="0"
                    />
                  </label>
                  <button type="button" className="btn btn-primary" disabled={busy} onClick={saveBudget}>
                    {selected.marketplace === 'wildberries' ? 'Пополнить' : 'Сохранить бюджет'}
                  </button>
                </div>
              )}
              {selected.marketplace === 'wildberries' && selected.controls !== false && (
                <div className="ads-muted" style={{ marginBottom: 8 }}>
                  Пополнение списывает деньги со счёта WB, это не дневной лимит.
                </div>
              )}

              <div className="ads-table-wrap">
                <table className="ads-table">
                  <thead>
                    <tr>
                      <th>Товар</th>
                      <th>ДРР</th>
                      <th>{selected.bidUnit === 'percent' ? 'Ставка, %' : 'Ставка, ₽'}</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {(selected.products || []).length === 0 ? (
                      <tr>
                        <td colSpan={4} className="ads-muted">
                          Нет товаров в кампании
                        </td>
                      </tr>
                    ) : (
                      selected.products.map((p) => (
                        <tr key={p.id}>
                          <td>
                            <div>{p.title || p.skuKey}</div>
                            {p.title && <div className="ads-muted">{p.skuKey}</div>}
                          </td>
                          <td>
                            {p.drrPercent != null ? `${Number(p.drrPercent).toFixed(2)}%` : '—'}
                          </td>
                          <td>
                            <input
                              style={{ width: 90 }}
                              value={bidDrafts[p.id] ?? ''}
                              onChange={(e) =>
                                setBidDrafts((prev) => ({ ...prev, [p.id]: e.target.value }))
                              }
                              type="number"
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="btn btn-sm btn-light"
                              disabled={busy || selected.controls === false}
                              onClick={() => saveBid(p.id)}
                            >
                              OK
                            </button>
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
      </div>
    </div>
  );
}

export default AdsCampaigns;

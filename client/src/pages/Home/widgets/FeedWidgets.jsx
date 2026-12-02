/**
 * Виджеты главной: новости МП и уведомления.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { marketplaceNewsApi } from '../../../services/marketplaceNews.api.js';
import { integrationsApi } from '../../../services/integrations.api';
import { notifyNotificationsChanged } from '../../../hooks/useNotificationsCount';
import { rewriteLegacyProductCardUrl } from '../../../utils/productCardPath.js';
import { cachedLoad, errorMessage } from './widgetUtils';

const LIMIT_OPTIONS = [3, 5, 10];

function pickLimit(settings, fallback = 5) {
  const n = Number(settings?.limit);
  return LIMIT_OPTIONS.includes(n) ? n : fallback;
}

function formatDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return String(iso);
  }
}

const SOURCE_LABELS = {
  ozon: 'Ozon',
  wildberries: 'WB',
  yandex: 'Яндекс',
};

function FeedCard({ icon, title, to, loading, error, onReload, children, badge }) {
  return (
    <div className="card mb-0 home-feed-card">
      <div className="card-header d-flex flex-wrap align-items-center justify-content-between gap-2">
        <div className="card-header-title mb-0">
          <i className={`header-icon ${icon} icon-gradient bg-mean-fruit me-2`} />
          {title}
          {badge != null && badge > 0 ? <span className="home-feed-card__badge">{badge}</span> : null}
        </div>
        {to ? (
          <Link to={to} className="home-kpi-card__more">
            Все →
          </Link>
        ) : null}
      </div>
      <div className="card-body">
        {error ? (
          <div className="text-danger small">
            {error}{' '}
            <button type="button" className="btn btn-link btn-sm p-0 align-baseline" onClick={onReload}>
              Повторить
            </button>
          </div>
        ) : loading ? (
          <div className="text-muted small">Загрузка…</div>
        ) : (
          children
        )}
      </div>
    </div>
  );
}

function LimitSettings({ settings, onChange, label = 'Сколько строк показывать' }) {
  const limit = pickLimit(settings);
  return (
    <label className="form-label small mb-0">
      {label}
      <select
        className="form-select form-select-sm mt-1"
        value={limit}
        onChange={(e) => onChange({ ...settings, limit: Number(e.target.value) })}
      >
        {LIMIT_OPTIONS.map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
    </label>
  );
}

export function MarketplaceNewsWidget({ settings }) {
  const limit = pickLimit(settings);
  const unreadOnly = Boolean(settings?.unreadOnly);
  const [items, setItems] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const load = useCallback(
    (force = false) => {
      setLoading(true);
      setError(null);
      const key = `mp-news-widget:${limit}:${unreadOnly ? 1 : 0}`;
      return cachedLoad(
        key,
        () => marketplaceNewsApi.list({ limit, offset: 0, unreadOnly }),
        { force }
      )
        .then((res) => {
          const data = res?.data || res || {};
          setItems(Array.isArray(data.items) ? data.items : []);
          setUnreadCount(typeof data.unreadCount === 'number' ? data.unreadCount : 0);
        })
        .catch((e) => {
          setError(errorMessage(e, 'Не удалось загрузить новости'));
          setItems([]);
          setUnreadCount(0);
        })
        .finally(() => setLoading(false));
    },
    [limit, unreadOnly]
  );

  useEffect(() => {
    load();
  }, [load]);

  return (
    <FeedCard
      icon="pe-7s-news-paper"
      title="Новости маркетплейсов"
      to="/marketplace-news"
      loading={loading}
      error={error}
      onReload={() => load(true)}
      badge={unreadCount}
    >
      {items.length === 0 ? (
        <div className="text-muted small">
          {unreadOnly ? 'Непрочитанных новостей нет.' : 'Пока нет новостей по тарифам и условиям.'}
        </div>
      ) : (
        <ul className="home-feed-list">
          {items.map((item) => (
            <li key={item.id}>
              <Link
                to="/marketplace-news"
                className={`home-feed-item${item.isRead ? '' : ' home-feed-item--unread'}`}
              >
                <div className="home-feed-item__meta">
                  {!item.isRead ? <span className="home-feed-item__dot" aria-hidden /> : null}
                  <span className="home-feed-item__source">
                    {SOURCE_LABELS[item.source] || item.source}
                  </span>
                  <time dateTime={item.publishedAt || undefined}>{formatDate(item.publishedAt)}</time>
                </div>
                <div className="home-feed-item__title">{item.title}</div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </FeedCard>
  );
}

export function MarketplaceNewsWidgetSettings({ settings, onChange }) {
  return (
    <div className="d-flex flex-column gap-2">
      <LimitSettings settings={settings} onChange={onChange} />
      <label className="form-check mb-0">
        <input
          className="form-check-input"
          type="checkbox"
          checked={Boolean(settings?.unreadOnly)}
          onChange={(e) => onChange({ ...settings, unreadOnly: e.target.checked })}
        />
        <span className="form-check-label">Только непрочитанные</span>
      </label>
    </div>
  );
}

function notificationOpenUrl(n) {
  const direct = String(n?.meta?.url || n?.meta?.link || '').trim();
  const sid = n?.meta?.session_id ?? n?.meta?.sessionId ?? null;
  if (n?.type === 'inventory_session_invite' && sid != null && String(sid).trim() !== '') {
    return `/stock-levels/warehouse?op=inventory&inv_session=${encodeURIComponent(String(sid).trim())}`;
  }
  if (n?.type === 'receipt_session_invite' && sid != null && String(sid).trim() !== '') {
    return `/stock-levels/warehouse?op=receipts_list&session=${encodeURIComponent(String(sid).trim())}`;
  }
  const receiptId = n?.meta?.receipt_id ?? n?.meta?.receiptId ?? null;
  if (n?.type === 'purchase_receipt_invite' && receiptId != null && String(receiptId).trim() !== '') {
    const purchaseId = n?.meta?.purchase_id ?? n?.meta?.purchaseId ?? null;
    if (purchaseId != null && String(purchaseId).trim() !== '') {
      return `/stock-levels/purchases/${encodeURIComponent(String(purchaseId).trim())}/receipts/${encodeURIComponent(String(receiptId).trim())}`;
    }
    return `/stock-levels/purchases?purchase_receipt=${encodeURIComponent(String(receiptId).trim())}`;
  }
  if (n?.type === 'employee_birthday_soon') return '/settings/users';
  if (direct) return rewriteLegacyProductCardUrl(direct);
  if (sid != null && String(sid).trim() !== '') {
    return `/stock-levels/warehouse?op=receipts_list&session=${encodeURIComponent(String(sid).trim())}`;
  }
  return '';
}

export function NotificationsWidget({ settings }) {
  const navigate = useNavigate();
  const limit = pickLimit(settings);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [dismissing, setDismissing] = useState(null);

  const load = useCallback(
    (force = false) => {
      setLoading(true);
      setError(null);
      return cachedLoad(
        `home-notifications-widget:${limit}`,
        async () => {
          const data = await integrationsApi.getNotifications({ warn_days: 10 });
          const list = Array.isArray(data) ? data : data?.data || [];
          return list.slice(0, limit);
        },
        { force }
      )
        .then((list) => {
          setItems(Array.isArray(list) ? list : []);
        })
        .catch((e) => {
          setError(errorMessage(e, 'Не удалось загрузить уведомления'));
          setItems([]);
        })
        .finally(() => setLoading(false));
    },
    [limit]
  );

  useEffect(() => {
    load();
  }, [load]);

  const dismissOne = async (id) => {
    const key = String(id || '');
    if (!key) return;
    setDismissing(key);
    try {
      await integrationsApi.dismissNotifications([key]);
      setItems((prev) => prev.filter((n) => String(n?.id || '') !== key));
      notifyNotificationsChanged();
    } catch (e) {
      setError(errorMessage(e, 'Не удалось отметить просмотренным'));
    } finally {
      setDismissing(null);
    }
  };

  return (
    <FeedCard
      icon="pe-7s-bell"
      title="Уведомления"
      to="/notifications"
      loading={loading}
      error={error}
      onReload={() => load(true)}
      badge={items.length}
    >
      {items.length === 0 ? (
        <div className="text-muted small">Уведомлений нет.</div>
      ) : (
        <ul className="home-feed-list">
          {items.map((n) => {
            const id = String(n?.id || '');
            const openUrl = notificationOpenUrl(n);
            const tone =
              n.severity === 'error' ? 'danger' : n.severity === 'warn' ? 'warn' : 'info';
            return (
              <li key={id || `${n.type}_${n.title}`}>
                <div className={`home-feed-item home-feed-item--${tone}`}>
                  <div className="home-feed-item__meta">
                    {n.marketplace ? <span className="home-feed-item__source">{n.marketplace}</span> : null}
                    <time>{formatDate(n?.created_at || n?.createdAt || n?.checked_at)}</time>
                  </div>
                  <div className="home-feed-item__title">{n.title || 'Уведомление'}</div>
                  {n.message ? <div className="home-feed-item__text">{n.message}</div> : null}
                  <div className="home-feed-item__actions">
                    {openUrl ? (
                      <button
                        type="button"
                        className="btn btn-link btn-sm p-0"
                        onClick={() => navigate(openUrl)}
                      >
                        Открыть
                      </button>
                    ) : null}
                    {id ? (
                      <button
                        type="button"
                        className="btn btn-link btn-sm p-0"
                        disabled={dismissing === id}
                        onClick={() => dismissOne(id)}
                      >
                        Просмотрено
                      </button>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </FeedCard>
  );
}

export function NotificationsWidgetSettings({ settings, onChange }) {
  return <LimitSettings settings={settings} onChange={onChange} />;
}

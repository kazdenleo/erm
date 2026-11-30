/**
 * Лента операционных новостей МП для пользователей аккаунта (тарифы / условия, без API).
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { marketplaceNewsApi } from '../../services/marketplaceNews.api.js';
import { Button } from '../../components/common/Button/Button';
import { Modal } from '../../components/common/Modal/Modal';
import { PageTitle } from '../../components/layout/PageTitle/PageTitle';
import {
  defaultMarketplaceNewsSettings,
  parseMarketplaceNewsSettings,
} from '../../utils/marketplaceNewsSettings.js';
import { MarketplaceNewsSettingsForm } from './MarketplaceNewsSettingsForm';
import { NewsCopyTextButton } from '../../components/marketplaceNews/NewsCopyTextButton.jsx';
import '../../platform/platform.css';
import './MarketplaceNews.css';

const SOURCE_LABELS = {
  ozon: 'Ozon',
  wildberries: 'Wildberries',
  yandex: 'Яндекс Маркет',
};

function formatDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('ru-RU');
  } catch {
    return String(iso);
  }
}

export function MarketplaceNews() {
  const [loading, setLoading] = useState(true);
  const [markingAll, setMarkingAll] = useState(false);
  const [error, setError] = useState('');
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [offset, setOffset] = useState(0);
  const [source, setSource] = useState('all');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [openItem, setOpenItem] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState(defaultMarketplaceNewsSettings);
  const [settingsDraft, setSettingsDraft] = useState(defaultMarketplaceNewsSettings);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [settingsSaved, setSettingsSaved] = useState('');
  const pageSize = 30;

  const enabledSourceIds = useMemo(() => {
    const s = parseMarketplaceNewsSettings(settings);
    if (!s.enabled) return [];
    return Object.keys(SOURCE_LABELS).filter((key) => s.sources?.[key] !== false);
  }, [settings]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await marketplaceNewsApi.list({
        limit: pageSize,
        offset,
        source: source === 'all' ? undefined : source,
        unreadOnly,
      });
      if (res?.ok && res?.data) {
        setItems(Array.isArray(res.data.items) ? res.data.items : []);
        setTotal(typeof res.data.total === 'number' ? res.data.total : 0);
        setUnreadCount(typeof res.data.unreadCount === 'number' ? res.data.unreadCount : 0);
        if (res.data.settings) {
          const parsed = parseMarketplaceNewsSettings(res.data.settings);
          setSettings(parsed);
        }
      } else {
        setItems([]);
        setTotal(0);
        setUnreadCount(0);
      }
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Ошибка загрузки');
      setItems([]);
      setTotal(0);
      setUnreadCount(0);
    } finally {
      setLoading(false);
    }
  }, [offset, source, unreadOnly]);

  useEffect(() => {
    load();
  }, [load]);

  const onSourceChange = (next) => {
    setSource(next);
    setOffset(0);
  };

  const openSettings = async () => {
    setSettingsError('');
    setSettingsSaved('');
    setSettingsOpen(true);
    try {
      const res = await marketplaceNewsApi.getSettings();
      const parsed = parseMarketplaceNewsSettings(res?.data);
      setSettings(parsed);
      setSettingsDraft(parsed);
    } catch (err) {
      setSettingsDraft(parseMarketplaceNewsSettings(settings));
      setSettingsError(err?.response?.data?.message || err?.message || 'Не удалось загрузить настройки');
    }
  };

  const saveSettings = async () => {
    setSettingsSaving(true);
    setSettingsError('');
    setSettingsSaved('');
    try {
      const payload = parseMarketplaceNewsSettings(settingsDraft);
      const res = await marketplaceNewsApi.updateSettings(payload);
      const parsed = parseMarketplaceNewsSettings(res?.data || payload);
      setSettings(parsed);
      setSettingsDraft(parsed);
      setSettingsSaved('Сохранено');
      setOffset(0);
      if (source !== 'all' && parsed.enabled && parsed.sources?.[source] === false) {
        setSource('all');
      }
      await load();
    } catch (err) {
      setSettingsError(err?.response?.data?.message || err?.message || 'Не удалось сохранить');
    } finally {
      setSettingsSaving(false);
    }
  };

  const openNews = async (item) => {
    setOpenItem(item);
    if (item?.isRead || !item?.id) return;
    try {
      const res = await marketplaceNewsApi.markRead(item.id);
      const updated = res?.data;
      if (updated) {
        setOpenItem(updated);
        setItems((prev) => prev.map((x) => (x.id === updated.id ? { ...x, ...updated } : x)));
        setUnreadCount((c) => Math.max(0, c - 1));
      }
    } catch {
      // просмотр всё равно доступен
    }
  };

  const closeNews = () => setOpenItem(null);

  const markAllRead = async () => {
    setMarkingAll(true);
    setError('');
    try {
      await marketplaceNewsApi.markAllRead({
        source: source === 'all' ? undefined : source,
      });
      await load();
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Не удалось отметить прочитанными');
    } finally {
      setMarkingAll(false);
    }
  };

  const pageCount = total <= 0 ? 1 : Math.ceil(total / pageSize);
  const pageMax = Math.max(0, pageCount - 1);
  const pageIndex = Math.min(Math.floor(offset / pageSize), pageMax);
  const feedDisabled = parseMarketplaceNewsSettings(settings).enabled === false;

  const sourceFilters = [
    { id: 'all', label: 'Все МП' },
    ...enabledSourceIds.map((id) => ({ id, label: SOURCE_LABELS[id] || id })),
  ];

  return (
    <div className="marketplace-news platform-mp-news">
      <div className="platform-mp-news__head">
        <div>
          <PageTitle
            iconClass="pe-7s-news-paper"
            title="Новости маркетплейсов"
            subtitle={
              unreadCount > 0
                ? `Тарифы и условия работы МП. Непрочитанных: ${unreadCount}.`
                : 'Тарифы и условия работы на Ozon, Wildberries и Яндекс Маркете'
            }
          />
        </div>
        <div className="platform-mp-news__actions">
          <Button type="button" variant="secondary" onClick={openSettings}>
            Настройки
          </Button>
          {unreadCount > 0 ? (
            <Button type="button" variant="secondary" onClick={markAllRead} disabled={markingAll || loading}>
              {markingAll ? 'Отмечаем…' : 'Прочитать все'}
            </Button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="error" style={{ marginTop: '12px', marginBottom: '12px' }}>
          {error}
        </div>
      ) : null}

      {!feedDisabled && sourceFilters.length > 1 ? (
        <div className="platform-mp-news__filters" role="group" aria-label="Фильтр по маркетплейсу">
          {sourceFilters.map((f) => (
            <button
              key={f.id}
              type="button"
              className={`platform-mp-news__chip${source === f.id ? ' platform-mp-news__chip--active' : ''}`}
              onClick={() => onSourceChange(f.id)}
            >
              {f.label}
            </button>
          ))}
          <button
            type="button"
            className={`platform-mp-news__chip${unreadOnly ? ' platform-mp-news__chip--active' : ''}`}
            onClick={() => {
              setUnreadOnly((v) => !v);
              setOffset(0);
            }}
          >
            Только непрочитанные
            {unreadCount > 0 ? ` (${unreadCount})` : ''}
          </button>
        </div>
      ) : null}

      {loading ? (
        <p className="marketplace-news__muted" style={{ marginTop: '1rem' }}>
          Загрузка…
        </p>
      ) : feedDisabled ? (
        <div className="marketplace-news__empty" style={{ marginTop: '1rem' }}>
          Лента отключена в настройках.{' '}
          <button type="button" className="marketplace-news__link-btn" onClick={openSettings}>
            Включить
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="marketplace-news__empty" style={{ marginTop: '1rem' }}>
          {unreadOnly
            ? 'Непрочитанных новостей нет.'
            : enabledSourceIds.length === 0
              ? 'Не выбран ни один маркетплейс. Откройте настройки ленты.'
              : 'Пока нет новостей по тарифам и условиям.'}
        </div>
      ) : (
        <ul className="platform-mp-news__list">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={`platform-mp-news__card${item.isRead ? '' : ' platform-mp-news__card--unread'}`}
                onClick={() => openNews(item)}
              >
                <div className="platform-mp-news__meta">
                  {!item.isRead ? <span className="platform-mp-news__dot" aria-label="Непрочитано" /> : null}
                  <span className={`platform-mp-news__badge platform-mp-news__badge--${item.source}`}>
                    {SOURCE_LABELS[item.source] || item.source}
                  </span>
                  <time dateTime={item.publishedAt || undefined}>{formatDate(item.publishedAt)}</time>
                  {item.isRead ? <span className="platform-mp-news__read-label">прочитано</span> : null}
                </div>
                <h2 className="platform-mp-news__title">{item.title}</h2>
                {item.summary ? <p className="platform-mp-news__summary">{item.summary}</p> : null}
                <span className="platform-mp-news__open-hint">Открыть полностью</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {total > pageSize ? (
        <div className="platform-mp-pager">
          <span className="marketplace-news__muted">
            {total} · стр. {pageIndex + 1} из {pageCount}
          </span>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <Button
              type="button"
              variant="secondary"
              disabled={pageIndex <= 0 || loading}
              onClick={() => setOffset(Math.max(0, offset - pageSize))}
            >
              Назад
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={pageIndex >= pageMax || loading}
              onClick={() => setOffset(offset + pageSize)}
            >
              Вперёд
            </Button>
          </div>
        </div>
      ) : null}

      <Modal
        isOpen={!!openItem}
        onClose={closeNews}
        title={openItem?.title || 'Новость'}
        size="large"
        scrollable
      >
        {openItem ? (
          <div className="platform-mp-news-detail">
            <div className="platform-mp-news-detail__toolbar">
              <p className="marketplace-news__muted platform-mp-news-detail__meta">
                {SOURCE_LABELS[openItem.source] || openItem.source}
                {openItem.publishedAt ? ` · ${formatDate(openItem.publishedAt)}` : ''}
              </p>
              <NewsCopyTextButton
                title={openItem.title}
                body={openItem.body || openItem.summary || ''}
              />
            </div>
            <div className="platform-mp-news-detail__body">
              {openItem.body || openItem.summary || 'Текст недоступен'}
            </div>
            {openItem.url ? (
              <p className="platform-mp-news-detail__footer">
                <a href={openItem.url} target="_blank" rel="noopener noreferrer">
                  Открыть источник
                </a>
              </p>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <Modal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        title="Настройки новостей"
        size="medium"
      >
        <MarketplaceNewsSettingsForm
          value={settingsDraft}
          onChange={setSettingsDraft}
          onSave={saveSettings}
          saving={settingsSaving}
          savedMessage={settingsSaved}
          error={settingsError}
        />
      </Modal>
    </div>
  );
}

/**
 * Settings Page
 * Страница настроек приложения
 */

import React, { useState, useEffect, useCallback } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { profilesApi } from '../../services/profiles.api.js';
import { productAttributesApi } from '../../services/productAttributes.api.js';
import {
  accountSettingsFromProfile,
  isProfileBoolFlag,
  parseClientEmployeeMetricsSettings,
  FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK,
  FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK,
} from '../../utils/profileFlags.js';
import { EXTRA_SALES_SCHEME_FLAGS } from '../../constants/marketplaceSalesSchemes.js';
import {
  NOTIFICATION_CHANNEL_MODES,
  NOTIFICATION_CHANNELS,
  TELEGRAM_EVENTS,
  emptyTelegramSettings,
  notificationSettingsPayload,
} from '../../utils/notificationSettings.js';
import { PROFILE_TIMEZONE_OPTIONS } from '../../constants/profileTimezones.js';
import { useWarehouses } from '../../hooks/useWarehouses';
import { Button } from '../../components/common/Button/Button';
import {
  BUILTIN_SOUNDS,
  SOUND_EVENTS,
  loadSoundSettings,
  saveSoundSettings,
  playEventSound,
  readAudioFileAsDataUrl,
} from '../../utils/soundSettings';
import { usersApi } from '../../services/users.api.js';
import { shortUserName } from '../../utils/userName.js';
import { AccessMultiSelect } from './Users/AccessMultiSelect.jsx';
import './Users/Users.css';
import './Settings.css';

import { appConfirm, appNotify } from '../../utils/uiFeedback.js';

export function Settings() {
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const settingsTab = String(searchParams.get('tab') || '').trim();
  const showNotificationsTab =
    settingsTab === 'notifications' || location.hash === '#notifications';
  const { isProfileAdmin, isTenantAccountAdmin, isAccountAdmin, profileId, refreshUser } = useAuth();
  const canEditAccount =
    profileId != null && (isProfileAdmin || isTenantAccountAdmin || isAccountAdmin);
  const { warehouses, loadWarehouses } = useWarehouses();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [resettingAllStock, setResettingAllStock] = useState(false);
  const [resetAllStockMessage, setResetAllStockMessage] = useState('');
  const [error, setError] = useState('');
  const [soundForm, setSoundForm] = useState(loadSoundSettings);
  const [soundError, setSoundError] = useState('');
  const [form, setForm] = useState({
    name: '',
    contact_email: '',
    contact_phone: '',
    allow_private_orders: false,
    manual_orders_warehouse_id: '',
    fbs_enabled: true,
    fbo_enabled: false,
    dbs_enabled: false,
    edbs_enabled: false,
    cnc_enabled: false,
    rfbs_enabled: false,
    booking_enabled: false,
    jit_fbs_enabled: false,
    fbo_deduction_warehouse_id: '',
    require_reserved_stock_for_assembly: false,
    auto_send_to_assembly_on_reserve: false,
    allow_manual_warehouse_stock_edit: false,
    allow_stock_history_reset: false,
    procurement_status_enabled: true,
    kits_enabled: true,
    production_enabled: true,
    allow_product_supplier_binding: false,
    display_length_unit: 'mm',
    display_weight_unit: 'g',
    packing_display_attribute_id: '',
    purchase_receipt_mode: 'scanner',
    timezone: 'Europe/Moscow',
    card_quality_settings: {
      showInCardWork: false,
      thresholds: { ozon: 70, wb: 70, ym: 70 },
    },
    notification_settings: notificationSettingsPayload(null),
    employee_metrics_settings: parseClientEmployeeMetricsSettings(null),
  });
  const [accountUsers, setAccountUsers] = useState([]);
  const [accountUsersLoading, setAccountUsersLoading] = useState(false);
  const [telegramTesting, setTelegramTesting] = useState(false);
  const [telegramTestMessage, setTelegramTestMessage] = useState('');
  const [productAttributes, setProductAttributes] = useState([]);

  const loadAccount = useCallback(async () => {
    if (!canEditAccount) return;
    setLoading(true);
    setError('');
    try {
      const [res, attrsRes] = await Promise.all([
        profilesApi.getMe(),
        productAttributesApi.getAll().catch(() => null),
      ]);
      const nextForm = accountSettingsFromProfile(res?.data);
      if (nextForm) setForm(nextForm);
      const attrsRaw = attrsRes?.data;
      setProductAttributes(Array.isArray(attrsRaw) ? attrsRaw : []);
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Не удалось загрузить данные аккаунта');
    } finally {
      setLoading(false);
    }
  }, [canEditAccount]);

  useEffect(() => {
    loadAccount();
  }, [loadAccount]);

  useEffect(() => {
    if (!showNotificationsTab) return undefined;
    const t = window.setTimeout(() => {
      document.getElementById('notifications')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
    return () => window.clearTimeout(t);
  }, [showNotificationsTab, canEditAccount, loading]);

  useEffect(() => {
    if (canEditAccount) {
      loadWarehouses();
    }
  }, [canEditAccount, loadWarehouses]);

  useEffect(() => {
    if (!canEditAccount) {
      setAccountUsers([]);
      return undefined;
    }
    let cancelled = false;
    setAccountUsersLoading(true);
    usersApi
      .getInviteCandidates()
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.data) ? res.data : Array.isArray(res) ? res : [];
        setAccountUsers(list.filter(Boolean));
      })
      .catch(() => {
        if (!cancelled) setAccountUsers([]);
      })
      .finally(() => {
        if (!cancelled) setAccountUsersLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [canEditAccount]);

  const ownWarehouses = warehouses.filter((w) => w.type === 'warehouse');
  const notificationUserOptions = accountUsers.map((u) => ({
    id: Number(u.id),
    label: shortUserName(u) || String(u.email || u.phone || u.id),
  }));

  const setNotificationChannel = (channelKey, patch) => {
    setForm((f) => {
      const prevSettings = f.notification_settings || {};
      const prevChannels = prevSettings.channels || {};
      const prev = prevChannels[channelKey] || { mode: 'all', userIds: [] };
      const nextCfg = { ...prev, ...patch };
      if (nextCfg.mode !== 'users') nextCfg.userIds = [];
      return {
        ...f,
        notification_settings: {
          ...prevSettings,
          channels: {
            ...prevChannels,
            [channelKey]: nextCfg,
          },
        },
      };
    });
  };

  const setTelegram = (patch) => {
    setForm((f) => {
      const prevSettings = f.notification_settings || {};
      const prev = prevSettings.telegram || emptyTelegramSettings();
      return {
        ...f,
        notification_settings: {
          ...prevSettings,
          telegram: { ...prev, ...patch },
        },
      };
    });
  };

  const testTelegram = async () => {
    const tg = form.notification_settings?.telegram || emptyTelegramSettings();
    setTelegramTesting(true);
    setTelegramTestMessage('');
    setError('');
    try {
      const res = await profilesApi.testTelegram({
        botToken: tg.botToken || '',
        chatId: tg.chatId || '',
      });
      if (!res?.ok) throw new Error(res?.message || 'Не удалось отправить');
      setTelegramTestMessage('Сообщение отправлено в Telegram.');
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Ошибка отправки в Telegram');
    } finally {
      setTelegramTesting(false);
    }
  };

  const saveAccount = async () => {
    const name = form.name.trim();
    if (!name) {
      appNotify('Укажите название аккаунта');
      return;
    }
    if (form.allow_private_orders && !String(form.manual_orders_warehouse_id || '').trim()) {
      appNotify('Укажите склад списания остатков для ручных заказов');
      return;
    }
    if (form.fbo_enabled && !String(form.fbo_deduction_warehouse_id || '').trim()) {
      appNotify('Укажите склад списания остатков для поставок FBO');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = {
        name,
        contact_email: form.contact_email.trim() || null,
        contact_phone: form.contact_phone.trim() || null,
        allow_private_orders: form.allow_private_orders,
        manual_orders_warehouse_id: form.allow_private_orders
          ? form.manual_orders_warehouse_id || null
          : null,
        fbs_enabled: form.fbs_enabled !== false,
        fbo_enabled: form.fbo_enabled,
        dbs_enabled: form.dbs_enabled === true,
        edbs_enabled: form.edbs_enabled === true,
        cnc_enabled: form.cnc_enabled === true,
        rfbs_enabled: form.rfbs_enabled === true,
        booking_enabled: form.booking_enabled === true,
        jit_fbs_enabled: form.jit_fbs_enabled === true,
        fbo_deduction_warehouse_id: form.fbo_enabled ? form.fbo_deduction_warehouse_id || null : null,
        require_reserved_stock_for_assembly: form.require_reserved_stock_for_assembly,
        auto_send_to_assembly_on_reserve: form.auto_send_to_assembly_on_reserve,
        allow_manual_warehouse_stock_edit: form.allow_manual_warehouse_stock_edit,
        allow_stock_history_reset: form.allow_stock_history_reset,
        procurement_status_enabled: form.procurement_status_enabled,
        kits_enabled: form.kits_enabled,
        production_enabled: form.production_enabled,
        allow_product_supplier_binding: form.allow_product_supplier_binding,
        display_length_unit: form.display_length_unit === 'cm' ? 'cm' : 'mm',
        display_weight_unit: form.display_weight_unit === 'kg' ? 'kg' : 'g',
        packing_display_attribute_id: form.packing_display_attribute_id
          ? Number(form.packing_display_attribute_id)
          : null,
        purchase_receipt_mode: form.purchase_receipt_mode === 'manual' ? 'manual' : 'scanner',
        timezone: form.timezone || 'Europe/Moscow',
        card_quality_settings: {
          showInCardWork: form.card_quality_settings?.showInCardWork === true,
          thresholds: {
            ozon: Number(form.card_quality_settings?.thresholds?.ozon) || 70,
            wb: Number(form.card_quality_settings?.thresholds?.wb) || 70,
            ym: Number(form.card_quality_settings?.thresholds?.ym) || 70,
          },
        },
        notification_settings: notificationSettingsPayload(form.notification_settings),
        employee_metrics_settings: form.employee_metrics_settings,
      };
      const res = await profilesApi.updateMe(payload);
      if (!res?.ok) {
        throw new Error(res?.message || 'Ошибка сохранения');
      }
      const saved = accountSettingsFromProfile(res.data);
      if (saved) setForm(saved);
      await refreshUser();

      const flagChecks = [
        ['allow_manual_warehouse_stock_edit', 'ручное изменение наличия на складе'],
        ['allow_stock_history_reset', 'сброс истории остатков'],
      ];
      const notSaved = flagChecks
        .filter(([key]) => !!payload[key] !== !!saved?.[key])
        .map(([, label]) => label);
      if (notSaved.length > 0) {
        setError(
          `Не удалось сохранить настройки: ${notSaved.join(', ')}. Перезапустите API-сервер (node server.js) и сохраните снова.`
        );
        return;
      }
      appNotify('Сохранено');
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Ошибка сохранения');
    } finally {
      setSaving(false);
    }
  };

  const resetAllStockHistory = async () => {
    if (!isProfileBoolFlag(form.allow_stock_history_reset)) return;
    const confirmed = await appConfirm(
      'Будет удалена вся история движений остатков по всем товарам аккаунта (кроме комплектов).\n\n' +
        'Текущие значения «В пути», «Наличие», «Резерв» и «Доступно» останутся без изменений.\n\n' +
        'Операция необратима. Продолжить?'
    );
    if (!confirmed) return;

    setResettingAllStock(true);
    setResetAllStockMessage('');
    setError('');
    try {
      const res = await profilesApi.resetAllStockHistory();
      if (!res?.ok) {
        throw new Error(res?.message || 'Не удалось выполнить сброс');
      }
      const data = res.data || {};
      const processed = Number(data.productsProcessed) || 0;
      const total = Number(data.productsTotal) || 0;
      const errors = Array.isArray(data.errors) ? data.errors : [];
      if (errors.length > 0) {
        setResetAllStockMessage(
          `Обработано ${processed} из ${total} товаров. Ошибки: ${errors.length}. Подробности в консоли.`
        );
        console.warn('[Settings] stock history reset errors:', errors);
      } else {
        setResetAllStockMessage(`Готово: история остатков сброшена для ${processed} товаров.`);
      }
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Ошибка массового сброса истории остатков');
    } finally {
      setResettingAllStock(false);
    }
  };

  return (
    <div className="settings-page card">
      <h1 className="title">{showNotificationsTab ? 'Уведомления' : 'Настройки'}</h1>
      <p className="subtitle">
        {showNotificationsTab
          ? 'Колокольчик и Telegram: кому и о каких событиях сообщать.'
          : 'Общие настройки системы.'}
      </p>

      {showNotificationsTab && canEditAccount ? (
        <section id="notifications" className="settings-account-section" style={{ marginBottom: 18 }}>
          <h2 className="h5">Каналы уведомлений</h2>
          <p className="text-muted small mb-3">
            Приглашения в сессии (инвентаризация, приёмка) всегда приходят только приглашённому.
          </p>
          {error && <p className="text-danger">{error}</p>}
          {loading ? (
            <p className="text-muted small mb-0">Загрузка…</p>
          ) : (
            <div className="settings-account-form">
              {accountUsersLoading ? (
                <p className="text-muted small mb-3">Загрузка списка пользователей…</p>
              ) : null}
              {NOTIFICATION_CHANNELS.map((ch) => {
                const cfg = form.notification_settings?.channels?.[ch.key] || {
                  mode: ch.defaultMode,
                  userIds: [],
                };
                const mode = cfg.mode || ch.defaultMode;
                return (
                  <div
                    key={ch.key}
                    style={{
                      marginBottom: 16,
                      paddingBottom: 14,
                      borderBottom: '1px solid var(--bs-border-color, #e5e7eb)',
                    }}
                  >
                    <div style={{ marginBottom: 8 }}>
                      <strong>{ch.title}</strong>
                      <span
                        className="text-muted small"
                        style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}
                      >
                        {ch.hint}
                      </span>
                    </div>
                    <label className="settings-account-label" style={{ marginBottom: 8 }}>
                      Кому показывать
                      <select
                        className="login-input"
                        value={mode}
                        onChange={(e) =>
                          setNotificationChannel(ch.key, {
                            mode: e.target.value,
                            userIds: e.target.value === 'users' ? cfg.userIds || [] : [],
                          })
                        }
                        disabled={accountUsersLoading}
                      >
                        {NOTIFICATION_CHANNEL_MODES.map((m) => (
                          <option key={m.value} value={m.value}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    {mode === 'users' && !accountUsersLoading ? (
                      <AccessMultiSelect
                        label="Пользователи"
                        emptyLabel="Никого не выбрано — уведомления не показываются"
                        options={notificationUserOptions}
                        value={cfg.userIds || []}
                        onChange={(nextIds) =>
                          setNotificationChannel(ch.key, { mode: 'users', userIds: nextIds })
                        }
                      />
                    ) : null}
                  </div>
                );
              })}
              <div style={{ marginTop: 8, marginBottom: 16 }}>
                <h2 className="h5" style={{ marginBottom: 8 }}>Telegram</h2>
                <p className="text-muted small mb-3">
                  Сообщения уходят в чат, который вы укажете. Заказы и продажи можно включить отдельно
                  от служебных уведомлений колокольчика. Приглашения в инвентаризацию и приёмку остаются
                  только в приложении.
                </p>
                {(() => {
                  const tg = form.notification_settings?.telegram || emptyTelegramSettings();
                  const orderEvents = TELEGRAM_EVENTS.filter((ev) => ev.group === 'orders');
                  const systemEvents = TELEGRAM_EVENTS.filter((ev) => ev.group === 'system');
                  const renderEvent = (ev) => (
                    <label key={ev.key} className="settings-account-toggle" style={{ marginBottom: 8 }}>
                      <input
                        type="checkbox"
                        checked={tg.events?.[ev.key] === true}
                        onChange={(e) =>
                          setTelegram({
                            events: { ...(tg.events || {}), [ev.key]: e.target.checked },
                          })
                        }
                      />
                      <span>
                        <strong>{ev.title}</strong>
                        <span
                          className="text-muted small"
                          style={{ display: 'block', fontWeight: 'normal', marginTop: 2 }}
                        >
                          {ev.hint}
                        </span>
                      </span>
                    </label>
                  );
                  return (
                    <>
                      <label className="settings-account-toggle" style={{ marginBottom: 12 }}>
                        <input
                          type="checkbox"
                          checked={tg.enabled === true}
                          onChange={(e) => setTelegram({ enabled: e.target.checked })}
                        />
                        <span>
                          <strong>Отправлять уведомления в Telegram</strong>
                        </span>
                      </label>
                      <label className="settings-account-label">
                        Токен бота
                        <span className="text-muted small" style={{ fontWeight: 'normal' }}>
                          Создайте бота в @BotFather и вставьте токен. После сохранения поле очищается,
                          токен остаётся на сервере.
                        </span>
                        <input
                          className="login-input"
                          type="password"
                          autoComplete="new-password"
                          value={tg.botToken || ''}
                          placeholder={
                            tg.hasBotToken
                              ? `Сохранён ${tg.botTokenHint || ''}`.trim()
                              : '123456789:AA...'
                          }
                          onChange={(e) => setTelegram({ botToken: e.target.value })}
                        />
                      </label>
                      <label className="settings-account-label">
                        Chat id
                        <span className="text-muted small" style={{ fontWeight: 'normal' }}>
                          Напишите боту /start или добавьте его в группу. Id можно узнать у @userinfobot
                          (в группе id обычно начинается с -100). Несколько чатов — через запятую.
                        </span>
                        <input
                          className="login-input"
                          value={tg.chatId || ''}
                          placeholder="123456789 или -1001234567890"
                          onChange={(e) => setTelegram({ chatId: e.target.value })}
                        />
                      </label>
                      <div style={{ marginTop: 4 }}>
                        <div className="text-muted small" style={{ marginBottom: 8 }}>
                          Заказы и продажи. Уже лежащие в базе старые заказы не дублируются: сообщение
                          уходит о новых за последние 7 дней и о смене статуса.
                        </div>
                        {orderEvents.map(renderEvent)}
                      </div>
                      <div style={{ marginTop: 8 }}>
                        <div className="text-muted small" style={{ marginBottom: 8 }}>
                          Служебные события — те же, что могут появляться в колокольчике.
                        </div>
                        {systemEvents.map(renderEvent)}
                      </div>
                      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                        <Button
                          type="button"
                          variant="outline-secondary"
                          onClick={testTelegram}
                          disabled={telegramTesting}
                        >
                          {telegramTesting ? 'Отправка…' : 'Проверить отправку'}
                        </Button>
                        {telegramTestMessage ? (
                          <span className="text-muted small">{telegramTestMessage}</span>
                        ) : null}
                      </div>
                    </>
                  );
                })()}
              </div>
              <div className="settings-account-actions" style={{ marginTop: 8 }}>
                <Button type="button" variant="primary" onClick={saveAccount} disabled={saving}>
                  {saving ? 'Сохранение…' : 'Сохранить'}
                </Button>
              </div>
            </div>
          )}
        </section>
      ) : showNotificationsTab ? (
        <section id="notifications" className="settings-account-section" style={{ marginBottom: 18 }}>
          <p className="text-muted small mb-0">
            Настраивать получателей уведомлений может только администратор аккаунта. Свои уведомления
            смотрите в колокольчике → «Уведомления».
          </p>
        </section>
      ) : null}

      {!showNotificationsTab ? (
      <section className="settings-account-section" style={{ marginBottom: 18 }}>
        <h2 className="h5">Звуки</h2>
        <p className="text-muted small mb-3">
          Включите короткие звуки для событий в интерфейсе. Настройки сохраняются в этом браузере (на этом ПК).
        </p>
        {soundError && <p className="text-danger">{soundError}</p>}

        <label className="settings-account-toggle" style={{ marginBottom: 10 }}>
          <input
            type="checkbox"
            checked={soundForm?.enabled !== false}
            onChange={(e) => {
              const on = e.target.checked;
              setSoundForm((prev) => {
                const next = { ...(prev || {}) };
                next.enabled = on;
                saveSoundSettings(next);
                return next;
              });
            }}
          />
          <span>
            <strong>Включить звуковые уведомления</strong>
            <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
              Можно отключить звуки полностью для этого пользователя/ПК.
            </span>
          </span>
        </label>

        {[
          { key: SOUND_EVENTS.scan_ok, title: 'Правильное сканирование', hint: 'Когда скан прошёл и товар/заказ найден.' },
          { key: SOUND_EVENTS.scan_error, title: 'Ошибка сканирования', hint: 'Когда скан прошёл, но ничего не найдено.' },
          { key: SOUND_EVENTS.new_order, title: 'Новый заказ', hint: 'Когда появляется новый заказ (опрос каждые 5 с при активной вкладке).' },
        ].map(({ key, title, hint }) => {
          const sel = soundForm?.[key] || { kind: 'builtin', id: 'beep_1' };
          const v =
            sel.kind === 'none' ? 'none' : sel.kind === 'custom' ? 'custom' : `builtin:${sel.id || 'beep_1'}`;
          const customRec = soundForm?.custom?.[key];
          const customName = typeof customRec === 'string' ? '' : (customRec?.name || '');
          return (
            <div key={key} className="settings-account-form" style={{ marginBottom: 12 }}>
              <label className="settings-account-label" style={{ marginBottom: 8 }}>
                {title}
                <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                  {hint}
                </span>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' }}>
                  <select
                    className="login-input"
                    style={{ maxWidth: 360 }}
                    value={v}
                    disabled={soundForm?.enabled === false}
                    onChange={(e) => {
                      const nextVal = e.target.value;
                      setSoundError('');
                      setSoundForm((prev) => {
                        const cur = { ...(prev || {}) };
                        if (nextVal === 'none') cur[key] = { kind: 'none' };
                        else if (nextVal === 'custom') cur[key] = { kind: 'custom' };
                        else if (nextVal.startsWith('builtin:')) cur[key] = { kind: 'builtin', id: nextVal.slice('builtin:'.length) };
                        saveSoundSettings(cur);
                        return cur;
                      });
                    }}
                  >
                    <option value="none">Без звука</option>
                    {BUILTIN_SOUNDS.map((s) => (
                      <option key={s.id} value={`builtin:${s.id}`}>
                        {s.label}
                      </option>
                    ))}
                    <option value="custom">Свой файл…</option>
                  </select>
                  <Button type="button" variant="outline-secondary" onClick={() => playEventSound(key)} disabled={soundForm?.enabled === false}>
                    Прослушать
                  </Button>
                </div>
              </label>

              {((soundForm?.[key] || {}).kind === 'custom') && (
                <label className="settings-account-label" style={{ marginTop: 6 }}>
                  Файл (mp3/wav/ogg)
                  {customName && (
                    <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                      Загружено: <strong>{customName}</strong>
                    </span>
                  )}
                  <input
                    type="file"
                    accept="audio/*"
                    className="login-input"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      if (!file) return;
                      try {
                        setSoundError('');
                        const dataUrl = await readAudioFileAsDataUrl(file);
                        setSoundForm((prev) => {
                          const next = { ...(prev || {}) };
                          next.custom = { ...(next.custom || {}) };
                          next.custom[key] = { dataUrl, name: file.name || 'загруженный файл' };
                          next[key] = { kind: 'custom' };
                          saveSoundSettings(next);
                          return next;
                        });
                      } catch (err) {
                        setSoundError(err?.message || 'Не удалось загрузить звук');
                      } finally {
                        // allow re-upload same file
                        e.target.value = '';
                      }
                    }}
                  />
                  <div style={{ marginTop: 8 }}>
                    <Button
                      type="button"
                      variant="outline-secondary"
                      onClick={() => {
                        setSoundForm((prev) => {
                          const next = { ...(prev || {}) };
                          next.custom = { ...(next.custom || {}) };
                          next.custom[key] = null;
                          saveSoundSettings(next);
                          return next;
                        });
                      }}
                    >
                      Удалить загруженный звук
                    </Button>
                  </div>
                </label>
              )}
            </div>
          );
        })}
      </section>
      ) : null}

      {canEditAccount && !showNotificationsTab && (
        <section className="settings-account-section">
          <h2 className="h5">Аккаунт</h2>
          <p className="text-muted small mb-3">
            Название аккаунта, контактная почта и телефон (для связи по аккаунту; не меняет email входа в систему).
          </p>
          {loading && <p className="text-muted">Загрузка...</p>}
          {error && <p className="text-danger">{error}</p>}
          {!loading && (
            <div className="settings-account-form">
              <label className="settings-account-label">
                Название аккаунта
                <input
                  type="text"
                  className="login-input"
                  value={form.name}
                  onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                  autoComplete="organization"
                />
              </label>
              <label className="settings-account-label">
                Часовой пояс
                <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                  Ночные обновления (отчёты МП, архив заказов, карточки, остатки МП, проверка API) выполняются
                  по этому поясу, а не по московскому времени сервера.
                </span>
                <select
                  className="form-select mt-1"
                  value={
                    PROFILE_TIMEZONE_OPTIONS.some((o) => o.value === form.timezone)
                      ? form.timezone
                      : 'Europe/Moscow'
                  }
                  onChange={(e) => setForm((f) => ({ ...f, timezone: e.target.value }))}
                >
                  {PROFILE_TIMEZONE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="settings-account-label">
                Контактный email
                <input
                  type="email"
                  className="login-input"
                  value={form.contact_email}
                  onChange={(e) => setForm((f) => ({ ...f, contact_email: e.target.value }))}
                  autoComplete="email"
                />
              </label>
              <label className="settings-account-label">
                Контактный телефон
                <input
                  type="tel"
                  className="login-input"
                  value={form.contact_phone}
                  onChange={(e) => setForm((f) => ({ ...f, contact_phone: e.target.value }))}
                  autoComplete="tel"
                />
              </label>
              <label className="settings-account-toggle" style={{ marginTop: 10 }}>
                <input
                  type="checkbox"
                  checked={form.procurement_status_enabled !== false}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, procurement_status_enabled: e.target.checked }))
                  }
                />
                <span>
                  <strong>Статус заказа «В закупке»</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Если выключено — заказы не переводятся в «В закупке» (вручную, при закупке и автозаказе).
                    Резерв с наличия и «в пути» по-прежнему создаётся для заказов в статусе «Новый».
                  </span>
                </span>
              </label>
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.kits_enabled !== false}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, kits_enabled: e.target.checked }))
                  }
                />
                <span>
                  <strong>Работать с комплектами</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Если выключено — в товарах скрывается поле «Тип товара», создание и редактирование
                    комплектов недоступны. Движение только по отдельным SKU.
                  </span>
                </span>
              </label>
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.production_enabled !== false}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, production_enabled: e.target.checked }))
                  }
                />
                <span>
                  <strong>Производство</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Если выключено — раздел «Производство» (сборка комплектов из комплектующих) скрыт в меню и недоступен по API.
                  </span>
                </span>
              </label>
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.allow_product_supplier_binding === true}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, allow_product_supplier_binding: e.target.checked }))
                  }
                />
                <span>
                  <strong>Привязка товаров к поставщику</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Если включено — в карточке товара можно указать поставщика; в списках товаров и остатков появится
                    фильтр по поставщику; при расчёте закупки учитывается привязка.
                  </span>
                </span>
              </label>

              <div style={{ marginTop: 16, marginBottom: 8 }}>
                <strong>Единицы измерения габаритов</strong>
                <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                  В карточке товара и массовом редактировании поля длины/веса показываются в выбранных единицах.
                  В базе по-прежнему мм и г. На маркетплейсы уходит в единицах кабинета МП (Ozon — мм/г, WB — см и г,
                  Яндекс.Маркет — см/кг).
                </span>
                <div className="row g-2 mt-2" style={{ maxWidth: 420 }}>
                  <div className="col-6">
                    <label className="text-muted small mb-1 d-block" htmlFor="settings-display-length-unit">
                      Длина / ширина / высота
                    </label>
                    <select
                      id="settings-display-length-unit"
                      className="form-select form-select-sm"
                      value={form.display_length_unit === 'cm' ? 'cm' : 'mm'}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          display_length_unit: e.target.value === 'cm' ? 'cm' : 'mm',
                        }))
                      }
                    >
                      <option value="mm">мм</option>
                      <option value="cm">см</option>
                    </select>
                  </div>
                  <div className="col-6">
                    <label className="text-muted small mb-1 d-block" htmlFor="settings-display-weight-unit">
                      Вес
                    </label>
                    <select
                      id="settings-display-weight-unit"
                      className="form-select form-select-sm"
                      value={form.display_weight_unit === 'kg' ? 'kg' : 'g'}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          display_weight_unit: e.target.value === 'kg' ? 'kg' : 'g',
                        }))
                      }
                    >
                      <option value="g">г</option>
                      <option value="kg">кг</option>
                    </select>
                  </div>
                </div>
              </div>

              <div style={{ marginTop: 16, marginBottom: 8 }}>
                <strong>Режим приёмки</strong>
                <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                  Сканер: количество только сканом (шт. или ШК коробки), удаление — кнопкой «Удалить товар» и
                  повторным сканом. Ручная: можно править количество в таблице.
                </span>
                <div className="mt-2" style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                  <label className="form-check" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input
                      type="radio"
                      name="purchase_receipt_mode"
                      checked={form.purchase_receipt_mode !== 'manual'}
                      onChange={() => setForm((f) => ({ ...f, purchase_receipt_mode: 'scanner' }))}
                    />
                    Через сканер
                  </label>
                  <label className="form-check" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <input
                      type="radio"
                      name="purchase_receipt_mode"
                      checked={form.purchase_receipt_mode === 'manual'}
                      onChange={() => setForm((f) => ({ ...f, purchase_receipt_mode: 'manual' }))}
                    />
                    Ручная
                  </label>
                </div>
              </div>

              <div style={{ marginTop: 16, marginBottom: 8 }}>
                <strong>Атрибут на сборке</strong>
                <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                  Выбранный атрибут товара показывается рядом с названием на сборке поставок FBO и при сборке
                  заказов FBS.
                </span>
                <div className="mt-2" style={{ maxWidth: 420 }}>
                  <label className="text-muted small mb-1 d-block" htmlFor="settings-packing-display-attribute">
                    Атрибут
                  </label>
                  <select
                    id="settings-packing-display-attribute"
                    className="form-select form-select-sm"
                    value={form.packing_display_attribute_id || ''}
                    onChange={(e) =>
                      setForm((f) => ({
                        ...f,
                        packing_display_attribute_id: e.target.value || '',
                      }))
                    }
                  >
                    <option value="">Не показывать</option>
                    {productAttributes.map((attr) => (
                      <option key={attr.id} value={String(attr.id)}>
                        {attr.name || `Атрибут #${attr.id}`}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.auto_send_to_assembly_on_reserve === true}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, auto_send_to_assembly_on_reserve: e.target.checked }))
                  }
                />
                <span>
                  <strong>Автоотправка на сборку при резерве</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Если включено — заказ в статусе «Новый» или «В закупке» автоматически переводится «На сборку»,
                    когда под него полностью зарезервирован товар с фактического остатка на складе
                    (как при нажатии «Отправить на сборку»).
                  </span>
                </span>
              </label>
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.require_reserved_stock_for_assembly === true}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, require_reserved_stock_for_assembly: e.target.checked }))
                  }
                />
                <span>
                  <strong>Запрет «На сборку» без фактического резерва</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Если включено — заказ нельзя отправить «На сборку», пока под него не создан резерв товара и он покрыт фактическим остатком на складе.
                  </span>
                </span>
              </label>
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.allow_private_orders}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setForm((f) => ({
                      ...f,
                      allow_private_orders: on,
                      manual_orders_warehouse_id: on ? f.manual_orders_warehouse_id : '',
                    }));
                  }}
                />
                <span>
                  <strong>Работать с частными заказами</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Создание заказов вручную, фильтр «Ручной» в списке заказов и раздел «Клиенты» — база клиентов
                    с контактами и историей заказов. При выключении частные заказы и клиенты скрываются.
                  </span>
                </span>
              </label>
              {form.allow_private_orders && (
                <label className="settings-account-label" style={{ marginTop: 8, marginLeft: 28 }}>
                  Склад списания остатков
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Резерв и списание по ручным заказам выполняются с выбранного склада.
                  </span>
                  <select
                    className="login-input"
                    style={{ maxWidth: 420, marginTop: 8 }}
                    value={form.manual_orders_warehouse_id}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, manual_orders_warehouse_id: e.target.value }))
                    }
                  >
                    <option value="">— выберите склад —</option>
                    {ownWarehouses.map((w) => (
                      <option key={w.id} value={String(w.id)}>
                        {w.address ? `${w.address} (#${w.id})` : `Склад #${w.id}`}
                      </option>
                    ))}
                  </select>
                  {ownWarehouses.length === 0 && (
                    <span className="text-muted small" style={{ display: 'block', marginTop: 6 }}>
                      Нет складов типа «Склад». Создайте склад в разделе «Склады».
                    </span>
                  )}
                </label>
              )}
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.fbs_enabled !== false}
                  onChange={(e) => setForm((f) => ({ ...f, fbs_enabled: e.target.checked }))}
                />
                <span>
                  <strong>Работать по FBS</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Считать и показывать минимальные цены по схеме FBS (со своего склада).
                  </span>
                </span>
              </label>
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.fbo_enabled}
                  onChange={(e) => {
                    const on = e.target.checked;
                    setForm((f) => ({
                      ...f,
                      fbo_enabled: on,
                      fbo_deduction_warehouse_id: on ? f.fbo_deduction_warehouse_id : '',
                    }));
                  }}
                />
                <span>
                  <strong>Работать по FBO</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Мин. цены FBO на странице «Цены»; при поставках FBO подставляется склад списания остатков.
                  </span>
                </span>
              </label>
              {EXTRA_SALES_SCHEME_FLAGS.map((scheme) => (
                <label key={scheme.flag} className="settings-account-toggle">
                  <input
                    type="checkbox"
                    checked={form[scheme.flag] === true}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, [scheme.flag]: e.target.checked }))
                    }
                  />
                  <span>
                    <strong>{scheme.label}</strong>
                    <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                      {scheme.hint}
                    </span>
                  </span>
                </label>
              ))}
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.jit_fbs_enabled === true}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, jit_fbs_enabled: e.target.checked }))
                  }
                />
                <span>
                  <strong>JIT под FBS</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Операционный контур: срочная закупка под заказ FBS без отдельного тарифа маркетплейса.
                  </span>
                </span>
              </label>
              {form.fbo_enabled && (
                <>
                <label className="settings-account-label" style={{ marginTop: 8, marginLeft: 28 }}>
                  Склад списания для FBO
                  <select
                    className="login-input"
                    style={{ maxWidth: 420, marginTop: 8 }}
                    value={form.fbo_deduction_warehouse_id}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, fbo_deduction_warehouse_id: e.target.value }))
                    }
                  >
                    <option value="">— выберите склад —</option>
                    {ownWarehouses.map((w) => (
                      <option key={w.id} value={String(w.id)}>
                        {w.address ? `${w.address} (#${w.id})` : `Склад #${w.id}`}
                        {(w.isFboStock || w.is_fbo_stock) ? ' (FBO)' : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="settings-account-label" style={{ marginTop: 12, marginLeft: 28 }}>
                  Прогресс поставки FBO
                  <select
                    className="login-input"
                    style={{ maxWidth: 420, marginTop: 8 }}
                    value={
                      form.employee_metrics_settings?.fboSupplyProgressMode ||
                      FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK
                    }
                    onChange={(e) =>
                      setForm((f) => ({
                        ...f,
                        employee_metrics_settings: {
                          ...f.employee_metrics_settings,
                          fboSupplyProgressMode: e.target.value,
                        },
                      }))
                    }
                  >
                    <option value={FBO_SUPPLY_PROGRESS_MODE_RECEIPT_COLLECT_PACK}>
                      Приёмка — сборка — упаковка
                    </option>
                    <option value={FBO_SUPPLY_PROGRESS_MODE_COLLECT_PACK}>
                      Сборка — упаковка
                    </option>
                  </select>
                  <span className="text-muted small" style={{ display: 'block', marginTop: 6 }}>
                    Какие этапы учитывать в колонке «Прогресс» списка поставок FBO.
                  </span>
                </label>
                </>
              )}
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={isProfileBoolFlag(form.allow_manual_warehouse_stock_edit)}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, allow_manual_warehouse_stock_edit: e.target.checked }))
                  }
                />
                <span>
                  <strong>Ручное изменение наличия на складе</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    В списке остатков можно вручную задать «Наличие» и «Доступно» и сохранить галочкой. Одно значение
                    пересчитывает другое. При выключении оба поля только для чтения: остаток меняется приёмкой,
                    списанием, отгрузкой, инвентаризацией и другими документами.
                  </span>
                </span>
              </label>
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={isProfileBoolFlag(form.allow_stock_history_reset)}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, allow_stock_history_reset: e.target.checked }))
                  }
                />
                <span>
                  <strong>Сброс истории остатков по товару</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    В таблице остатков можно очистить историю по одному товару. В настройках аккаунта появится
                    кнопка массового сброса по всем товарам. При выключении функции кнопки скрыты.
                  </span>
                </span>
              </label>
              {isProfileBoolFlag(form.allow_stock_history_reset) && (
                <div className="settings-stock-reset-all">
                  <p className="text-muted small" style={{ marginBottom: 8 }}>
                    Удалить всю историю движений остатков по всем товарам аккаунта. Текущие «В пути», «Наличие»,
                    «Резерв» и «Доступно» сохранятся как начальные значения без прошлых записей журнала.
                  </p>
                  {resetAllStockMessage && (
                    <p className="text-success small" style={{ marginBottom: 8 }}>
                      {resetAllStockMessage}
                    </p>
                  )}
                  <Button
                    type="button"
                    variant="danger"
                    onClick={resetAllStockHistory}
                    disabled={resettingAllStock || saving}
                  >
                    {resettingAllStock ? 'Сброс истории…' : 'Обнулить все движения остатков'}
                  </Button>
                </div>
              )}
              <label className="settings-account-toggle">
                <input
                  type="checkbox"
                  checked={form.card_quality_settings?.showInCardWork === true}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      card_quality_settings: {
                        showInCardWork: e.target.checked,
                        thresholds: {
                          ozon: f.card_quality_settings?.thresholds?.ozon ?? 70,
                          wb: f.card_quality_settings?.thresholds?.wb ?? 70,
                          ym: f.card_quality_settings?.thresholds?.ym ?? 70,
                        },
                      },
                    }))
                  }
                />
                <span>
                  <strong>Показывать в работе над карточкой</strong>
                  <span className="text-muted small" style={{ display: 'block', fontWeight: 'normal', marginTop: 4 }}>
                    Если включено — товары с оценкой карточки ниже порога попадают в раздел
                    «Работа с карточками» в меню. Оценка Ozon и Яндекс.Маркета подтягивается с площадок
                    (при обновлении карточки и ночью). Wildberries балл качества карточки через API не отдаёт.
                  </span>
                </span>
              </label>
              {form.card_quality_settings?.showInCardWork === true && (
                <div style={{ marginLeft: 28, marginTop: 4 }}>
                  <span className="text-muted small" style={{ display: 'block', marginBottom: 8 }}>
                    Показывать карточки, если оценка ниже порога (0–100).
                  </span>
                  <div className="row g-2" style={{ maxWidth: 420 }}>
                    {[
                      { key: 'ozon', label: 'Ozon' },
                      { key: 'ym', label: 'Яндекс.Маркет' },
                      { key: 'wb', label: 'Wildberries', disabled: true },
                    ].map((mp) => (
                      <div className="col-4" key={mp.key}>
                        <label className="text-muted small mb-1 d-block" htmlFor={`settings-card-quality-${mp.key}`}>
                          {mp.label}
                        </label>
                        <input
                          id={`settings-card-quality-${mp.key}`}
                          type="number"
                          min={0}
                          max={100}
                          className="form-control form-control-sm"
                          disabled={mp.disabled === true}
                          title={mp.disabled ? 'Оценка карточки WB через API недоступна' : undefined}
                          value={form.card_quality_settings?.thresholds?.[mp.key] ?? 70}
                          onChange={(e) => {
                            const n = Number(e.target.value);
                            const next = Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : 0;
                            setForm((f) => ({
                              ...f,
                              card_quality_settings: {
                                showInCardWork: f.card_quality_settings?.showInCardWork === true,
                                thresholds: {
                                  ozon: f.card_quality_settings?.thresholds?.ozon ?? 70,
                                  wb: f.card_quality_settings?.thresholds?.wb ?? 70,
                                  ym: f.card_quality_settings?.thresholds?.ym ?? 70,
                                  [mp.key]: next,
                                },
                              },
                            }));
                          }}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="settings-account-toggle" style={{ display: 'block' }}>
                <strong>Показатели сотрудников: перерыв между сканами</strong>
                <span className="text-muted small" style={{ display: 'block', marginTop: 4, marginBottom: 8 }}>
                  Если между соседними сканами сотрудника прошло больше указанного времени, считается, что он
                  отошёл: этот промежуток не входит во время работы.
                </span>
                <div className="row g-2" style={{ maxWidth: 640 }}>
                  {[
                    { key: 'fbs', label: 'Сборка FBS, мин' },
                    { key: 'fboCollect', label: 'Сборка FBO, мин' },
                    { key: 'packing', label: 'Упаковка FBO, мин' },
                    { key: 'receipts', label: 'Приёмка, мин' },
                  ].map((it) => (
                    <div className="col-3" key={it.key}>
                      <label className="text-muted small mb-1 d-block" htmlFor={`settings-employee-idle-${it.key}`}>
                        {it.label}
                      </label>
                      <input
                        id={`settings-employee-idle-${it.key}`}
                        type="number"
                        min={0.5}
                        max={60}
                        step={0.5}
                        className="form-control form-control-sm"
                        value={Math.round(((form.employee_metrics_settings?.idleSec?.[it.key] ?? 180) / 60) * 10) / 10}
                        onChange={(e) => {
                          const min = Number(String(e.target.value).replace(',', '.'));
                          if (!Number.isFinite(min) || min < 0) return;
                          setForm((f) => ({
                            ...f,
                            employee_metrics_settings: {
                              ...f.employee_metrics_settings,
                              idleSec: {
                                ...(f.employee_metrics_settings?.idleSec || {}),
                                [it.key]: Math.round(min * 60),
                              },
                            },
                          }));
                        }}
                      />
                    </div>
                  ))}
                </div>
              </div>

              <div className="settings-account-actions">
                <Button type="button" variant="primary" onClick={saveAccount} disabled={saving}>
                  {saving ? 'Сохранение…' : 'Сохранить'}
                </Button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

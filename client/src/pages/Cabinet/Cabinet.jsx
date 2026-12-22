/**
 * Личный профиль пользователя: фото, ФИО, пароль и свои уведомления.
 * Реквизиты аккаунта — в «Настройки».
 */

import React, { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { usersApi } from '../../services/users.api.js';
import { authApi } from '../../services/auth.api.js';
import { Button } from '../../components/common/Button/Button';
import { buildFullName } from '../../utils/userName.js';
import { NOTIFICATION_CHANNELS, parseUserNotificationPrefs } from '../../utils/notificationSettings.js';
import './Cabinet.css';

import { appNotify } from '../../utils/uiFeedback.js';
import { PageHeading } from '../../components/layout/PageHeading/PageHeading.jsx';

export function Cabinet() {
  const { isAdmin, profileId, refreshUser } = useAuth();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [personal, setPersonal] = useState({
    lastName: '',
    firstName: '',
    middleName: '',
    phone: '',
    birthDate: '',
    email: '',
  });
  const [pwd, setPwd] = useState({ current: '', next: '', next2: '' });
  const [savingPersonal, setSavingPersonal] = useState(false);
  const [savingPwd, setSavingPwd] = useState(false);
  const [avatarUrl, setAvatarUrl] = useState('');
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [notifChannels, setNotifChannels] = useState(() => parseUserNotificationPrefs(null).channels);
  const [savingNotif, setSavingNotif] = useState(false);

  const load = useCallback(async () => {
    if (profileId == null && !isAdmin) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const uRes = await usersApi.getMe();
      const row = uRes?.data;
      if (row) {
        setPersonal({
          lastName: row.last_name ?? '',
          firstName: row.first_name ?? '',
          middleName: row.middle_name ?? '',
          phone: row.phone ?? '',
          birthDate: (row.birth_date || '').toString().slice(0, 10),
          email: row.email ?? '',
        });
        setAvatarUrl(row.avatar_url || '');
        setNotifChannels(parseUserNotificationPrefs(row.notification_prefs).channels);
      }
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Ошибка загрузки');
    } finally {
      setLoading(false);
    }
  }, [profileId, isAdmin]);

  useEffect(() => {
    load();
  }, [load]);

  const savePersonal = async () => {
    if (!personal.phone.trim()) {
      setError('Укажите номер телефона — по нему выполняется вход');
      return;
    }
    setSavingPersonal(true);
    setError('');
    try {
      await usersApi.updateMe({
        lastName: personal.lastName.trim() || null,
        firstName: personal.firstName.trim() || null,
        middleName: personal.middleName.trim() || null,
        phone: personal.phone.trim(),
        email: personal.email.trim() || null,
        birthDate: personal.birthDate.trim() || null,
      });
      await refreshUser();
      appNotify('Сохранено');
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Ошибка сохранения');
    } finally {
      setSavingPersonal(false);
    }
  };

  const applyAvatarFile = async (file) => {
    if (!file || !String(file.type || '').startsWith('image/')) {
      setError('Нужно изображение: jpg, png, webp или gif');
      return;
    }
    setAvatarBusy(true);
    setError('');
    try {
      const res = await usersApi.uploadAvatar(file);
      const url = res?.data?.avatar_url || '';
      setAvatarUrl(url);
      await refreshUser();
      appNotify('Фото профиля обновлено');
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Не удалось загрузить фото');
    } finally {
      setAvatarBusy(false);
    }
  };

  const removeAvatar = async () => {
    setAvatarBusy(true);
    setError('');
    try {
      await usersApi.deleteAvatar();
      setAvatarUrl('');
      await refreshUser();
      appNotify('Фото профиля удалено');
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Не удалось удалить фото');
    } finally {
      setAvatarBusy(false);
    }
  };

  const saveNotifications = async () => {
    setSavingNotif(true);
    setError('');
    try {
      await usersApi.updateMe({ notificationPrefs: { channels: notifChannels } });
      appNotify('Настройки уведомлений сохранены');
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Не удалось сохранить уведомления');
    } finally {
      setSavingNotif(false);
    }
  };

  const savePassword = async () => {
    if (pwd.next !== pwd.next2) {
      appNotify('Новый пароль и подтверждение не совпадают');
      return;
    }
    setSavingPwd(true);
    setError('');
    try {
      const res = await authApi.changePassword(pwd.current, pwd.next);
      if (res?.data?.token) {
        localStorage.setItem('token', res.data.token);
      }
      setPwd({ current: '', next: '', next2: '' });
      appNotify('Пароль изменён');
    } catch (err) {
      setError(err?.response?.data?.message || err?.message || 'Не удалось сменить пароль');
    } finally {
      setSavingPwd(false);
    }
  };

  if (profileId == null && !isAdmin) {
    return (
      <div className="card">
        <PageHeading iconClass="pe-7s-user">Кабинет</PageHeading>
        <p>У вашей учётной записи нет привязанного аккаунта. Обратитесь к администратору.</p>
      </div>
    );
  }

  if (profileId == null && isAdmin) {
    return (
      <div className="card cabinet-page">
        <PageHeading iconClass="pe-7s-user">Кабинет</PageHeading>
        <p className="subtitle">Раздел для пользователей с привязкой к аккаунту клиента.</p>
      </div>
    );
  }

  if (loading) {
    return <div className="cabinet-loading">Загрузка...</div>;
  }

  return (
    <div className="cabinet-page card">
      <PageHeading iconClass="pe-7s-user">Профиль</PageHeading>
      <p className="cabinet-hint">
        Название и контакты аккаунта — в <Link to="/settings">Настройках</Link>.
      </p>

      {error && <p className="cabinet-error-msg">{error}</p>}

      <section className="cabinet-section">
        <h2 className="cabinet-section-title">Ваш профиль</h2>
        <div className="cabinet-avatar">
          <div className="cabinet-avatar__preview" aria-hidden={!avatarUrl}>
            {avatarUrl ? (
              <img src={avatarUrl} alt="" />
            ) : (
              <span className="cabinet-avatar__placeholder">Фото</span>
            )}
          </div>
          <div className="cabinet-avatar__actions">
            <p className="cabinet-hint">
              Фото видно в шапке. Можно выбрать файл или вставить скриншот из буфера (Ctrl+V), когда курсор в этой
              области.
            </p>
            <div
              className="cabinet-avatar__paste"
              tabIndex={0}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData?.items || []);
                const img = items.find((it) => it.kind === 'file' && String(it.type || '').startsWith('image/'));
                const file = img?.getAsFile?.();
                if (!file) return;
                e.preventDefault();
                void applyAvatarFile(file);
              }}
            >
              <label className="cabinet-avatar__file">
                {avatarBusy ? 'Загрузка…' : 'Выбрать изображение'}
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  disabled={avatarBusy}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (file) void applyAvatarFile(file);
                  }}
                />
              </label>
              {avatarUrl ? (
                <Button type="button" variant="secondary" size="small" onClick={removeAvatar} disabled={avatarBusy}>
                  Удалить фото
                </Button>
              ) : null}
            </div>
          </div>
        </div>
        <p className="cabinet-hint">
          {buildFullName(personal)
            ? `Текущее отображение: ${buildFullName(personal)}.`
            : 'Заполните ФИО, телефон и дату рождения.'}{' '}
          Вход в систему — по телефону или email. Почта необязательна.
        </p>
        <div className="cabinet-form-grid">
          <label className="cabinet-input-label">
            Фамилия
            <input
              type="text"
              className="login-input"
              value={personal.lastName}
              onChange={(e) => setPersonal((p) => ({ ...p, lastName: e.target.value }))}
              autoComplete="family-name"
            />
          </label>
          <label className="cabinet-input-label">
            Имя
            <input
              type="text"
              className="login-input"
              value={personal.firstName}
              onChange={(e) => setPersonal((p) => ({ ...p, firstName: e.target.value }))}
              autoComplete="given-name"
            />
          </label>
          <label className="cabinet-input-label">
            Отчество
            <input
              type="text"
              className="login-input"
              value={personal.middleName}
              onChange={(e) => setPersonal((p) => ({ ...p, middleName: e.target.value }))}
              autoComplete="additional-name"
            />
          </label>
          <label className="cabinet-input-label">
            Телефон
            <input
              type="tel"
              className="login-input"
              value={personal.phone}
              onChange={(e) => setPersonal((p) => ({ ...p, phone: e.target.value }))}
              autoComplete="tel"
              placeholder="+7 999 123-45-67"
              required
            />
          </label>
          <label className="cabinet-input-label">
            Дата рождения
            <input
              type="date"
              className="login-input"
              value={personal.birthDate}
              onChange={(e) => setPersonal((p) => ({ ...p, birthDate: e.target.value }))}
              autoComplete="bday"
            />
          </label>
          <label className="cabinet-input-label">
            Почта
            <input
              type="email"
              className="login-input"
              value={personal.email}
              onChange={(e) => setPersonal((p) => ({ ...p, email: e.target.value }))}
              autoComplete="email"
            />
          </label>
        </div>
        <div className="cabinet-actions">
          <Button type="button" variant="primary" onClick={savePersonal} disabled={savingPersonal}>
            {savingPersonal ? 'Сохранение…' : 'Сохранить'}
          </Button>
        </div>

        <h3 className="cabinet-subtitle">Пароль входа</h3>
        <p className="cabinet-hint small">
          Пароль от вашей учётной записи ({personal.phone || personal.email || 'телефон'}). Забыли пароль вне сессии —{' '}
          <Link to="/forgot-password">восстановление по email</Link>
          {personal.email ? '' : ' (нужен email в профиле)'} или <Link to="/support">техподдержка</Link>.
        </p>
        <div className="cabinet-form-grid">
          <label className="cabinet-input-label">
            Текущий пароль
            <input
              type="password"
              className="login-input"
              value={pwd.current}
              onChange={(e) => setPwd((p) => ({ ...p, current: e.target.value }))}
              autoComplete="current-password"
            />
          </label>
          <label className="cabinet-input-label">
            Новый пароль (не менее 8 символов)
            <input
              type="password"
              className="login-input"
              value={pwd.next}
              onChange={(e) => setPwd((p) => ({ ...p, next: e.target.value }))}
              autoComplete="new-password"
            />
          </label>
          <label className="cabinet-input-label">
            Повтор нового пароля
            <input
              type="password"
              className="login-input"
              value={pwd.next2}
              onChange={(e) => setPwd((p) => ({ ...p, next2: e.target.value }))}
              autoComplete="new-password"
            />
          </label>
        </div>
        <div className="cabinet-actions">
          <Button type="button" variant="primary" onClick={savePassword} disabled={savingPwd}>
            {savingPwd ? 'Сохранение…' : 'Сменить пароль'}
          </Button>
        </div>
      </section>

      <section className="cabinet-section">
        <h2 className="cabinet-section-title">Мои уведомления</h2>
        <p className="cabinet-hint">
          Эти переключатели только для вас. Если администратор аккаунта отключил тип для всех, уведомление не придёт,
          даже если здесь оно включено.
        </p>
        <ul className="cabinet-notif-list">
          {NOTIFICATION_CHANNELS.map((ch) => (
            <li key={ch.key}>
              <label className="cabinet-notif-item">
                <input
                  type="checkbox"
                  checked={notifChannels[ch.key] !== false}
                  onChange={(e) =>
                    setNotifChannels((prev) => ({ ...prev, [ch.key]: e.target.checked }))
                  }
                />
                <span>
                  <span className="cabinet-notif-title">{ch.title}</span>
                  <span className="cabinet-hint">{ch.hint}</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
        <div className="cabinet-actions">
          <Button type="button" variant="primary" onClick={saveNotifications} disabled={savingNotif}>
            {savingNotif ? 'Сохранение…' : 'Сохранить уведомления'}
          </Button>
        </div>
      </section>
    </div>
  );
}

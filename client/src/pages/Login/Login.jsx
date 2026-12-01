/**
 * Login Page
 * Единый вход: пользователь → кабинет MySell, администратор продукта → /platform.
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { Button } from '../../components/common/Button/Button';
import { BrandLogo } from '../../components/brand/BrandLogo.jsx';
import './Login.css';

function reasonMessage(search) {
  try {
    const reason = new URLSearchParams(search || '').get('reason');
    if (reason === 'session') {
      return 'Вы вошли с другого устройства того же типа (компьютер или телефон). Эта сессия завершена — войдите снова.';
    }
    if (reason === 'daily') {
      return 'Сессия истекла: требуется повторный вход в новый день.';
    }
  } catch {
    /* ignore */
  }
  return '';
}

function isSystemAdmin(user) {
  return String(user?.role || '') === 'admin';
}

/** Куда увести уже авторизованного пользователя со страницы входа. */
function redirectPathForSession(user, fromPath) {
  if (!user) return null;
  if (user.mustChangePassword) return '/first-login-change-password';
  if (isSystemAdmin(user)) return '/platform/accounts';
  if (user?.profile?.onboarding?.completed === false) return '/onboarding';
  if (
    fromPath &&
    fromPath.startsWith('/') &&
    !fromPath.startsWith('/platform') &&
    fromPath !== '/login' &&
    fromPath !== '/platform-login'
  ) {
    return fromPath;
  }
  return '/';
}

export function Login() {
  const [loginValue, setLoginValue] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const { login: signIn, user, loading, isAuthenticated } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const from = location.state?.from?.pathname || '/';
  const reasonHint = useMemo(() => reasonMessage(location.search), [location.search]);

  useEffect(() => {
    const fromState =
      location.state?.login || location.state?.phone || location.state?.email || '';
    let fromQuery = '';
    try {
      fromQuery = new URLSearchParams(location.search || '').get('login') || '';
    } catch {
      /* ignore */
    }
    const prefill = String(fromState || fromQuery || '').trim();
    if (prefill) setLoginValue(prefill);
  }, [location.state, location.search]);

  const sessionRedirect =
    !loading && isAuthenticated && user ? redirectPathForSession(user, from) : null;

  if (loading) {
    return (
      <div className="login-page">
        <div className="login-card card">Загрузка…</div>
      </div>
    );
  }

  if (sessionRedirect) {
    return <Navigate to={sessionRedirect} replace />;
  }

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const result = await signIn(loginValue.trim(), password);
      if (result?.mustChangePassword) {
        navigate('/first-login-change-password', { replace: true });
        return;
      }
      if (isSystemAdmin(result?.user)) {
        navigate('/platform/accounts', { replace: true });
        return;
      }
      if (result?.user?.profile?.onboarding?.completed === false) {
        navigate('/onboarding', { replace: true });
        return;
      }
      const dest =
        from && from.startsWith('/') && !from.startsWith('/platform') ? from : '/';
      navigate(dest, { replace: true });
    } catch (err) {
      const status = err?.response?.status;
      const serverMsg = err?.response?.data?.message;
      let msg = serverMsg || err?.message || 'Ошибка входа';
      if (
        !serverMsg &&
        (err?.code === 'ERR_NETWORK' ||
          err?.code === 'ECONNREFUSED' ||
          (status === 500 && String(err?.message || '').includes('status code 500')))
      ) {
        msg =
          'Нет связи с сервером. Проверьте интернет и попробуйте ещё раз через минуту.';
      }
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-page">
      <div className="login-card card">
        <div className="login-brand">
          <Link to="/" aria-label="MySell">
            <BrandLogo height={36} />
          </Link>
        </div>
        <h1 className="login-title">Вход</h1>
        <form onSubmit={handleSubmit} className="login-form">
          {(error || reasonHint) && <div className="login-error">{error || reasonHint}</div>}
          <label className="login-label">
            Email или телефон
            <input
              type="text"
              className="login-input"
              value={loginValue}
              onChange={(e) => setLoginValue(e.target.value)}
              required
              autoComplete="username"
              placeholder="email@example.com или +7…"
            />
          </label>
          <label className="login-label">
            Пароль
            <input
              type="password"
              className="login-input"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="current-password"
            />
          </label>
          <Button type="submit" disabled={submitting} className="login-submit">
            {submitting ? 'Вход...' : 'Войти'}
          </Button>
          <p className="login-footer-text">
            <Link to="/forgot-password">Забыли пароль?</Link>
          </p>
          <p className="login-footer-text">
            Нет аккаунта? <Link to="/register">Регистрация</Link>
          </p>
        </form>
      </div>
    </div>
  );
}

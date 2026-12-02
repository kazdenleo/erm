/**
 * Оболочка админки продукта: без MySell-сайдбара, отдельная навигация.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { NavLink, Outlet, Link, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext.jsx';
import { BrandLogo } from '../components/brand/BrandLogo.jsx';
import { shortUserName } from '../utils/userName.js';
import { inquiriesApi } from '../services/inquiries.api.js';
import { platformMarketplaceNewsApi } from '../services/platformMarketplaceNews.api.js';
import './platform.css';

const nav = [
  { to: '/platform/accounts', label: 'Аккаунты' },
  { to: '/platform/analytics', label: 'Аналитика' },
  { to: '/platform/admins', label: 'Администраторы' },
  { to: '/platform/inquiries', label: 'Обращения', badgeKey: 'inquiries' },
  { to: '/platform/news', label: 'Новости МП', badgeKey: 'news' },
  { to: '/platform/notifications', label: 'Уведомления' },
];

function formatBadge(n) {
  const v = Number(n) || 0;
  if (v <= 0) return '';
  return v > 99 ? '99+' : String(v);
}

export function PlatformLayout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [badges, setBadges] = useState({ inquiries: 0, news: 0 });

  const loadBadges = useCallback(async () => {
    try {
      const [inq, news] = await Promise.all([
        inquiriesApi.summary().catch(() => null),
        platformMarketplaceNewsApi.list({ limit: 1, offset: 0 }).catch(() => null),
      ]);
      setBadges({
        inquiries: Number(inq?.data?.open) || 0,
        news: Number(news?.data?.unreadCount) || 0,
      });
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    loadBadges();
    const onFocus = () => loadBadges();
    window.addEventListener('focus', onFocus);
    const timer = window.setInterval(loadBadges, 60000);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(timer);
    };
  }, [loadBadges]);

  useEffect(() => {
    // После просмотра раздела обновим счётчики
    if (
      location.pathname.startsWith('/platform/inquiries') ||
      location.pathname.startsWith('/platform/news')
    ) {
      loadBadges();
    }
  }, [location.pathname, loadBadges]);

  const handleLogout = () => {
    logout();
    navigate('/login', { replace: true });
  };

  return (
    <div className="platform-shell app-theme-white">
      <header className="platform-header">
        <div className="platform-header__brand">
          <Link to="/platform/accounts" className="platform-header__brand-link" aria-label="MySell — админка">
            <BrandLogo height={28} className="platform-header__logo" />
            <span className="platform-header__title">Админка продукта</span>
          </Link>
        </div>
        <nav className="platform-header__nav" aria-label="Разделы админки">
          {nav.map((item) => {
            const badge =
              item.badgeKey === 'inquiries'
                ? formatBadge(badges.inquiries)
                : item.badgeKey === 'news'
                  ? formatBadge(badges.news)
                  : '';
            const badgeTitle =
              item.badgeKey === 'inquiries'
                ? 'Необработанные обращения'
                : item.badgeKey === 'news'
                  ? 'Непрочитанные новости'
                  : '';
            return (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  `platform-nav-link${isActive ? ' platform-nav-link--active' : ''}`
                }
              >
                <span>{item.label}</span>
                {badge ? (
                  <span className="platform-nav-badge" title={badgeTitle}>
                    {badge}
                  </span>
                ) : null}
              </NavLink>
            );
          })}
        </nav>
        <div className="platform-header__actions">
          <span className="platform-user-email" title={user?.email}>
            {shortUserName(user) || user?.email}
          </span>
          <button type="button" className="btn btn-sm btn-outline-danger" onClick={handleLogout}>
            Выход
          </button>
        </div>
      </header>
      <main className="platform-main">
        <Outlet />
      </main>
    </div>
  );
}

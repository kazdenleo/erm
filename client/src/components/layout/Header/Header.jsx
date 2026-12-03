import React, { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../../../context/AuthContext.jsx';
import { useNotificationsCount } from '../../../hooks/useNotificationsCount';
import { useFeedBadges } from '../../../hooks/useFeedBadges.js';
import { buildFullName, shortUserName } from '../../../utils/userName.js';
import { BrandLogo } from '../../brand/BrandLogo.jsx';
import { GlobalSearch } from './GlobalSearch';
import './Header.css';

export function Header({
  isSidebarClosed,
  onToggleSidebar,
  isMobileSidebarOpen,
  onToggleMobileSidebar,
  onCloseMobileSidebar,
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, isAdmin, profileId, logout } = useAuth();
  const notificationsCount = useNotificationsCount();
  const { inquiriesOpen, newsUnread } = useFeedBadges();
  const [profileOpen, setProfileOpen] = useState(false);
  const profileRef = useRef(null);
  const onNotifications = location.pathname.startsWith('/notifications');
  const onSupport = location.pathname.startsWith('/support');
  const onMarketplaceNews = location.pathname.startsWith('/marketplace-news');
  const onTraining = location.pathname.startsWith('/training');
  const onCabinet = location.pathname.startsWith('/cabinet');
  const onPlatform = location.pathname.startsWith('/platform');
  const fullUserName =
    buildFullName({
      lastName: user?.lastName ?? user?.last_name ?? '',
      firstName: user?.firstName ?? user?.first_name ?? '',
      middleName: user?.middleName ?? user?.middle_name ?? '',
    }) || user?.fullName || user?.email || 'Профиль';
  const userBadge = shortUserName(user) || user?.email || 'Профиль';
  const avatarUrl = user?.avatarUrl || user?.avatar_url || '';

  const handleLogout = () => {
    setProfileOpen(false);
    logout();
    navigate('/login', { replace: true });
  };

  useEffect(() => {
    setProfileOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!profileOpen) return undefined;
    const onDocClick = (e) => {
      if (profileRef.current && !profileRef.current.contains(e.target)) {
        setProfileOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('touchstart', onDocClick, { passive: true });
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('touchstart', onDocClick);
    };
  }, [profileOpen]);

  return (
    <div className="app-header header-shadow">
      <div className="app-header__logo">
        <BrandLogo
          variant={isSidebarClosed ? 'mark' : 'full'}
          className={`app-brand-logo${isSidebarClosed ? ' app-brand-logo--collapsed' : ''}`}
          height={28}
        />
        <div className="header__pane">
          <button
            type="button"
            className={`hamburger close-sidebar-btn hamburger--elastic ${isSidebarClosed ? 'is-active' : ''}`}
            onClick={onToggleSidebar}
            aria-label={isSidebarClosed ? 'Развернуть меню' : 'Свернуть меню'}
          >
            <span className="hamburger-box">
              <span className="hamburger-inner" />
            </span>
          </button>
        </div>
      </div>

      <div className="app-header__mobile-menu">
        <div>
          <button
            type="button"
            className={`hamburger hamburger--elastic mobile-toggle-nav ${isMobileSidebarOpen ? 'is-active' : ''}`}
            onClick={onToggleMobileSidebar}
            aria-label={isMobileSidebarOpen ? 'Закрыть меню' : 'Открыть меню'}
          >
            <span className="hamburger-box">
              <span className="hamburger-inner" />
            </span>
          </button>
        </div>
      </div>

      <div className="app-header__content">
        <div className="app-header-left">
          <GlobalSearch />
        </div>

        <div className="header-quick-actions" aria-label="Уведомления, обучение, профиль и техподдержка">
          <Link
            to="/notifications"
            className={`header-quick-action${onNotifications ? ' header-quick-action--active' : ''}`}
            title="Уведомления"
            aria-label="Уведомления"
            onClick={onCloseMobileSidebar}
          >
            <i className="pe-7s-bell" aria-hidden />
            {notificationsCount > 0 ? (
              <span className="header-quick-action__badge">
                {notificationsCount > 99 ? '99+' : notificationsCount}
              </span>
            ) : null}
          </Link>
          <Link
            to="/training"
            className={`header-quick-action${onTraining ? ' header-quick-action--active' : ''}`}
            title="Обучение"
            aria-label="Обучение"
            onClick={onCloseMobileSidebar}
          >
            <i className="pe-7s-study" aria-hidden />
          </Link>
          <Link
            to="/marketplace-news"
            className={`header-quick-action${onMarketplaceNews ? ' header-quick-action--active' : ''}`}
            title="Новости маркетплейсов"
            aria-label="Новости маркетплейсов"
            onClick={onCloseMobileSidebar}
          >
            <i className="pe-7s-news-paper" aria-hidden />
            {newsUnread > 0 ? (
              <span className="header-quick-action__badge" title="Непрочитанные новости">
                {newsUnread > 99 ? '99+' : newsUnread}
              </span>
            ) : null}
          </Link>
          <Link
            to="/support"
            className={`header-quick-action${onSupport ? ' header-quick-action--active' : ''}`}
            title="Поддержка и идеи"
            aria-label="Поддержка и идеи"
            onClick={onCloseMobileSidebar}
          >
            <i className="pe-7s-mail" aria-hidden />
            {inquiriesOpen > 0 ? (
              <span className="header-quick-action__badge" title="Необработанные обращения">
                {inquiriesOpen > 99 ? '99+' : inquiriesOpen}
              </span>
            ) : null}
          </Link>
          {user ? (
            <div
              ref={profileRef}
              className={`header-profile${profileOpen ? ' header-profile--open' : ''}`}
              title={fullUserName}
            >
              <button
                type="button"
                className={`header-quick-action header-profile__trigger${onCabinet || onPlatform ? ' header-quick-action--active' : ''}`}
                aria-label="Меню профиля"
                aria-haspopup="true"
                aria-expanded={profileOpen}
                onClick={() => setProfileOpen((v) => !v)}
              >
                <span className="header-profile__name">{userBadge}</span>
                {avatarUrl ? (
                  <img className="header-profile__avatar" src={avatarUrl} alt="" />
                ) : (
                  <i className="pe-7s-user" aria-hidden />
                )}
                {isAdmin ? <span className="header-profile__admin-dot" title="Администратор" aria-hidden /> : null}
              </button>
              <div className="header-profile__menu" role="menu">
                {profileId != null ? (
                  <Link role="menuitem" to="/cabinet" className="header-profile__item" onClick={() => setProfileOpen(false)}>
                    Изменить
                  </Link>
                ) : null}
                {isAdmin ? (
                  <Link role="menuitem" to="/platform/accounts" className="header-profile__item" onClick={() => setProfileOpen(false)}>
                    Админка продукта
                  </Link>
                ) : null}
                <button type="button" role="menuitem" className="header-profile__item header-profile__item--danger" onClick={handleLogout}>
                  Выход
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}


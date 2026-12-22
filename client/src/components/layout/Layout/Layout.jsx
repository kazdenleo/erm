/**
 * Layout Component
 * Основной layout компонент приложения
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { Header } from '../Header/Header';
import { Sidebar } from '../Sidebar/Sidebar';
import { useAuth } from '../../../context/AuthContext.jsx';
import { useNewOrdersSound } from '../../../hooks/useNewOrdersSound';
import { ProductCardModalProvider } from '../../../context/ProductCardModalContext.jsx';
import { NavSectionGuard } from '../../NavSectionGuard.jsx';
import { SubscriptionBanner } from '../../SubscriptionBanner/SubscriptionBanner.jsx';
import { DemoPageHint } from '../../DemoGuide/DemoPageHint.jsx';

const MOBILE_LAYOUT_MQ = '(max-width: 991.98px)';
const SIDEBAR_CLOSED_KEY = 'mysell.sidebarClosed';

function readSidebarClosedPref() {
  try {
    // По умолчанию меню свёрнуто. Закрепить открытым может сам пользователь.
    return localStorage.getItem(SIDEBAR_CLOSED_KEY) !== '0';
  } catch {
    return true;
  }
}

function writeSidebarClosedPref(closed) {
  try {
    localStorage.setItem(SIDEBAR_CLOSED_KEY, closed ? '1' : '0');
  } catch {
    /* ignore quota / private mode */
  }
}

function useMobileViewport() {
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(MOBILE_LAYOUT_MQ).matches : false
  );

  useEffect(() => {
    const mq = window.matchMedia(MOBILE_LAYOUT_MQ);
    const onChange = () => setIsMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return isMobile;
}

export function Layout({ children }) {
  const location = useLocation();
  const isMobileViewport = useMobileViewport();
  const [isSidebarClosed, setIsSidebarClosed] = useState(readSidebarClosedPref);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const { user, profileId, hasOrganizations, loading: authLoading } = useAuth();

  const closeMobileSidebar = useCallback(() => {
    setIsMobileSidebarOpen(false);
  }, []);

  // Глобальный звук "Новый заказ": работает на любой странице, пока пользователь авторизован.
  useNewOrdersSound({ enabled: Boolean(user?.id), profileId });

  const toggleSidebar = useCallback(() => {
    setIsSidebarClosed((v) => {
      const next = !v;
      writeSidebarClosedPref(next);
      return next;
    });
  }, []);

  const toggleMobileSidebar = useCallback(() => {
    setIsMobileSidebarOpen((v) => !v);
  }, []);

  useEffect(() => {
    closeMobileSidebar();
  }, [location.pathname, closeMobileSidebar]);

  useEffect(() => {
    if (!isMobileSidebarOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') closeMobileSidebar();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobileSidebarOpen, closeMobileSidebar]);

  useEffect(() => {
    document.body.classList.toggle('erm-mobile-menu-open', isMobileSidebarOpen);
    return () => document.body.classList.remove('erm-mobile-menu-open');
  }, [isMobileSidebarOpen]);

  return (
    <ProductCardModalProvider>
      <div
        className={[
          'app-container',
          'app-theme-white',
          'body-tabs-shadow',
          'fixed-sidebar',
          'fixed-header',
          isSidebarClosed && !isMobileViewport ? 'closed-sidebar' : '',
          isMobileSidebarOpen ? 'sidebar-mobile-open' : '',
        ].filter(Boolean).join(' ')}
      >
        {isMobileSidebarOpen ? (
          <button
            type="button"
            className="sidebar-mobile-overlay"
            aria-label="Закрыть меню"
            onClick={closeMobileSidebar}
          />
        ) : null}
        <Header
          isSidebarClosed={isSidebarClosed}
          onToggleSidebar={toggleSidebar}
          isMobileSidebarOpen={isMobileSidebarOpen}
          onToggleMobileSidebar={toggleMobileSidebar}
          onCloseMobileSidebar={closeMobileSidebar}
        />
        <div className="app-main">
          <Sidebar onNavigate={closeMobileSidebar} isSidebarClosed={isSidebarClosed && !isMobileViewport} />
          <div className="app-main__outer">
            <div className="app-main__inner">
              {!authLoading && user && profileId != null && hasOrganizations === false && (
                <div
                  className="alert alert-warning mx-3 mt-3 mb-0"
                  role="alert"
                  style={{ borderRadius: 8 }}
                >
                  У вашего аккаунта нет ни одной организации. Обратитесь к администратору аккаунта или создайте
                  организацию в разделе «Настройки → Организации».
                </div>
              )}
              {!authLoading && user ? (
                <div className="mx-3 mt-3 mb-0">
                  <SubscriptionBanner />
                </div>
              ) : null}
              {!authLoading && user ? <DemoPageHint /> : null}
              <div key={location.pathname} className="ui-page">
                {children && <NavSectionGuard>{children}</NavSectionGuard>}
              </div>
            </div>
          </div>
        </div>
      </div>
    </ProductCardModalProvider>
  );
}


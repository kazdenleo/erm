/**
 * Sidebar Component
 * Боковая панель навигации
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../../context/AuthContext.jsx';
import {
  isProfileFboEnabled,
  isProfileKitsEnabled,
  isProfilePrivateOrdersEnabled,
  isProfileProductionEnabled,
} from '../../../utils/profileFlags.js';
import { isNavFeatureEnabled } from '../../../utils/userNavSections.js';
import {
  analyticsGroupsToSidebarChildren,
  filterAnalyticsGroups,
} from '../../../pages/Analytics/analyticsNav.js';
import { BrandLogo } from '../../brand/BrandLogo.jsx';
import { useChestnyZnakEnabled } from '../../../hooks/useChestnyZnakEnabled.js';
import { questionsApi } from '../../../services/questions.api';
import { reviewsApi } from '../../../services/reviews.api';
import { marketplaceReturnsApi } from '../../../services/marketplaceReturns.api';
import { marketplaceReturnClaimsApi } from '../../../services/marketplaceReturnClaims.api';
import { employeeTasksApi } from '../../../services/employeeTasks.api';
import { WAREHOUSE_OPERATION_OPS, warehouseOpFromSearch } from '../../../pages/StockLevels/warehouseTabs.js';
import { OPEN_NAV_EVENT } from '../../../context/TrainingTourContext.jsx';

/** Подпункты «Склад»: операции склада (?op=) + закупка */
const opsByKey = Object.fromEntries((WAREHOUSE_OPERATION_OPS || []).map((t) => [t.op, t]));
const stockWarehouseChildren = [
  // Порядок в меню «Склад»:
  // Остатки → Закупка → Приёмка → Перемещение → Возврат поставщику → … → Списание
  {
    path: opsByKey.table?.to || '/stock-levels/warehouse',
    label: 'Остатки',
    iconClass: 'pe-7s-angle-right',
    warehouseOp: 'table',
    sectionKey: 'warehouse_stock',
  },
  { path: '/stock-levels/purchases', label: 'Закупка', iconClass: 'pe-7s-cart', sectionKey: 'warehouse_purchases' },
  { path: '/stock-levels/edo', label: 'Входящие ЭДО', iconClass: 'pe-7s-note2', sectionKey: 'warehouse_purchases' },
  { path: '/production', label: 'Производство', iconClass: 'pe-7s-tools', requiresProduction: true, sectionKey: 'warehouse_production' },
  {
    path: opsByKey.receipts_list?.to || '/stock-levels/warehouse?op=receipts_list',
    label: 'Приёмка',
    iconClass: 'pe-7s-angle-right',
    warehouseOp: 'receipts_list',
    sectionKey: 'warehouse_receipts',
  },
  {
    path: opsByKey.transfer?.to || '/stock-levels/warehouse?op=transfer',
    label: 'Перемещение',
    iconClass: 'pe-7s-angle-right',
    warehouseOp: 'transfer',
    sectionKey: 'warehouse_transfer',
  },
  {
    path: opsByKey.return_supplier?.to || '/stock-levels/warehouse?op=return_supplier',
    label: 'Возврат поставщику',
    iconClass: 'pe-7s-angle-right',
    warehouseOp: 'return_supplier',
    sectionKey: 'warehouse_return_supplier',
  },
  {
    path: opsByKey.return_customer?.to || '/stock-levels/warehouse?op=return_customer',
    label: 'Возвраты от клиентов',
    iconClass: 'pe-7s-angle-right',
    warehouseOp: 'return_customer',
    sectionKey: 'warehouse_return_customer',
  },
  {
    path: opsByKey.inventory?.to || '/stock-levels/warehouse?op=inventory',
    label: 'Инвентаризация',
    iconClass: 'pe-7s-angle-right',
    warehouseOp: 'inventory',
    sectionKey: 'warehouse_inventory',
  },
  {
    path: opsByKey.writeoff?.to || '/stock-levels/warehouse?op=writeoff',
    label: 'Списание',
    iconClass: 'pe-7s-angle-right',
    warehouseOp: 'writeoff',
    sectionKey: 'warehouse_writeoff',
  },
  {
    path: '/stock-levels/address-storage',
    label: 'Адресное хранение',
    iconClass: 'pe-7s-angle-right',
    sectionKey: 'warehouse_stock',
    tourId: 'nav-address-storage',
  },
  {
    path: '/stock-levels/marking',
    label: 'Маркировка',
    iconClass: 'pe-7s-ticket',
    sectionKey: 'warehouse_stock',
    requiresChestnyZnak: true,
  },
];

const menuItems = [
  { path: '/', label: 'Главная', iconClass: 'pe-7s-home', sectionKey: 'analytics', tourId: 'nav-home' },
  {
    path: '/analytics',
    label: 'Аналитика',
    iconClass: 'pe-7s-graph2',
    tourId: 'nav-analytics',
    children: [], // заполняется в visibleMenu из каталога отчётов
    analyticsMenu: true,
  },
  { path: '/card-work', label: 'Работа с карточками', iconClass: 'pe-7s-note2', sectionKey: 'card_work' },
  { path: '/products', label: 'Товары', iconClass: 'pe-7s-box2', sectionKey: 'products', tourId: 'nav-products' },
  { path: '/orders', label: 'Заказы', iconClass: 'pe-7s-note2', sectionKey: 'orders', tourId: 'nav-orders' },
  { path: '/transport', label: 'Перевозки', iconClass: 'pe-7s-car', sectionKey: 'transport' },
  { path: '/customers', label: 'Клиенты', iconClass: 'pe-7s-users', sectionKey: 'customers', requiresPrivateOrders: true },
  { path: '/tasks', label: 'Задачи', iconClass: 'pe-7s-check', sectionKey: 'tasks' },
  { path: '/stock-levels/fbo-supplies', label: 'Поставки FBO', iconClass: 'pe-7s-box2', requiresFbo: true, sectionKey: 'fbo', tourId: 'nav-fbo' },
  { path: '/questions', label: 'Вопросы', iconClass: 'pe-7s-comment', sectionKey: 'questions', tourId: 'nav-questions' },
  { path: '/reviews', label: 'Отзывы', iconClass: 'pe-7s-like2', sectionKey: 'reviews' },
  {
    path: '/stock-levels/warehouse',
    label: 'Склад',
    iconClass: 'pe-7s-display2',
    tourId: 'nav-warehouse',
    children: stockWarehouseChildren,
  },
  { path: '/prices', label: 'Цены', iconClass: 'pe-7s-cash', sectionKey: 'prices', tourId: 'nav-prices', children: [
    { path: '/prices', label: 'Минимальные цены', iconClass: 'pe-7s-angle-right', sectionKey: 'prices' },
    { path: '/prices/settings', label: 'Настройки', iconClass: 'pe-7s-angle-right', sectionKey: 'prices' },
    { path: '/prices/strategies', label: 'Стратегии', iconClass: 'pe-7s-angle-right', sectionKey: 'prices' },
    { path: '/prices/history', label: 'История изменения цен', iconClass: 'pe-7s-angle-right', sectionKey: 'prices' },
    { path: '/prices/promotions', label: 'Акции', iconClass: 'pe-7s-angle-right', sectionKey: 'prices' },
  ]},
  {
    path: '/ads',
    label: 'Продвижение',
    iconClass: 'pe-7s-graph1',
    sectionKey: 'ads',
    requiresPlanFeature: 'ads',
    children: [
      { path: '/ads', label: 'Дашборд', iconClass: 'pe-7s-angle-right', sectionKey: 'ads', requiresPlanFeature: 'ads' },
      { path: '/ads/campaigns', label: 'Кампании', iconClass: 'pe-7s-angle-right', sectionKey: 'ads', requiresPlanFeature: 'ads' },
      { path: '/ads/automation', label: 'Автоматизация', iconClass: 'pe-7s-angle-right', sectionKey: 'ads', requiresPlanFeature: 'ads' },
    ],
  },
  {
    path: '/settings',
    label: 'Настройки',
    iconClass: 'pe-7s-config',
    children: [
      { path: '/settings', label: 'Общие', iconClass: 'pe-7s-note', sectionKey: 'settings_general' },
      {
        path: '/settings?tab=notifications',
        label: 'Уведомления',
        iconClass: 'pe-7s-bell',
        sectionKey: 'settings_general',
        settingsTab: 'notifications',
      },
      {
        path: '/settings/online-store',
        label: 'Интернет-магазин',
        iconClass: 'pe-7s-shopbag',
        sectionKey: 'settings_general',
      },
      { path: '/settings/attributes', label: 'Атрибуты', iconClass: 'pe-7s-ticket', sectionKey: 'settings_attributes' },
      { path: '/settings/certificates', label: 'Сертификаты', iconClass: 'pe-7s-portfolio', sectionKey: 'settings_certificates' },
      { path: '/settings/labels', label: 'Этикетки', iconClass: 'pe-7s-news-paper', sectionKey: 'settings_labels', tourId: 'nav-settings-labels' },
      { path: '/settings/app', label: 'Приложение', iconClass: 'pe-7s-phone', sectionKey: 'settings_app' },
      { path: '/settings/content', label: 'Контент', iconClass: 'pe-7s-photo', sectionKey: 'settings_video_cover' },
      { path: '/settings/users', label: 'Пользователи', iconClass: 'pe-7s-users', tenantAdminOnly: true, sectionKey: 'settings_users', tourId: 'nav-settings-users' },
      { path: '/organizations', label: 'Организации', iconClass: 'pe-7s-culture', sectionKey: 'organizations', tourId: 'nav-organizations' },
      { path: '/warehouses', label: 'Склады', iconClass: 'pe-7s-home', sectionKey: 'warehouses', tourId: 'nav-warehouses' },
      { path: '/suppliers', label: 'Поставщики', iconClass: 'pe-7s-car', sectionKey: 'suppliers' },
      { path: '/categories', label: 'Категории', iconClass: 'pe-7s-folder', sectionKey: 'categories' },
      { path: '/brands', label: 'Бренды', iconClass: 'pe-7s-star', sectionKey: 'brands' },
      { path: '/integrations', label: 'Интеграции', iconClass: 'pe-7s-plug', sectionKey: 'integrations', tourId: 'nav-integrations' }
    ]
  },
];

/** data-tour для интерактивных туров обучения */
function tourAttrForMenuItem(item) {
  if (item?.tourId) return item.tourId;
  const path = String(item?.path || '').split('?')[0];
  const map = {
    '/': 'nav-home',
    '/analytics/sales': 'nav-analytics',
    '/products': 'nav-products',
    '/orders': 'nav-orders',
    '/questions': 'nav-questions',
    '/reviews': 'nav-reviews',
    '/prices': 'nav-prices',
    '/stock-levels/warehouse': 'nav-warehouse',
    '/stock-levels/address-storage': 'nav-address-storage',
    '/stock-levels/fbo-supplies': 'nav-fbo',
    '/training': 'nav-training',
  };
  return map[path] || undefined;
}

export function Sidebar({ onNavigate, isSidebarClosed = false }) {
  const location = useLocation();
  const { user, isAdmin, isProfileAdmin, isAccountAdmin, isTenantAccountAdmin, profile, features } = useAuth();
  const canManageUsers = isAccountAdmin;
  const navAllowed = useCallback(
    (sectionKey) => {
      if (!sectionKey) return true;
      if (isAccountAdmin || isAdmin) return true;
      return isNavFeatureEnabled(features, sectionKey);
    },
    [features, isAccountAdmin, isAdmin]
  );
  const planFeatureAllowed = useCallback(
    (key) => {
      if (!key) return true;
      if (isAdmin) return true;
      const sub = profile?.subscription;
      if (sub && sub.writeAllowed === false) return false;
      const f = sub?.features;
      if (f == null || typeof f !== 'object') return true;
      return f[key] === true;
    },
    [isAdmin, profile?.subscription]
  );
  const productionMenuEnabled =
    isProfileProductionEnabled(profile) && isProfileKitsEnabled(profile);
  const fboMenuEnabled = isProfileFboEnabled(profile);
  const privateOrdersMenuEnabled = isProfilePrivateOrdersEnabled(profile);
  const { enabled: chestnyZnakMenuEnabled } = useChestnyZnakEnabled();
  const NONE = '__none__';
  const [questionsNewCount, setQuestionsNewCount] = useState(0);
  const [reviewsNewCount, setReviewsNewCount] = useState(0);
  const [returnsWaitingCount, setReturnsWaitingCount] = useState(0);
  const [returnsClaimsPendingCount, setReturnsClaimsPendingCount] = useState(0);
  const [tasksOpenCount, setTasksOpenCount] = useState(0);

  const loadQuestionsStats = useCallback(async () => {
    if (user?.profileId == null || user?.profileId === '') {
      setQuestionsNewCount(0);
      return;
    }
    try {
      const { newCount } = await questionsApi.getStats();
      setQuestionsNewCount(typeof newCount === 'number' && Number.isFinite(newCount) ? newCount : 0);
    } catch {
      setQuestionsNewCount(0);
    }
  }, [user?.profileId]);

  const loadReviewsStats = useCallback(async () => {
    if (user?.profileId == null || user?.profileId === '') {
      setReviewsNewCount(0);
      return;
    }
    try {
      const { newCount } = await reviewsApi.getStats();
      setReviewsNewCount(typeof newCount === 'number' && Number.isFinite(newCount) ? newCount : 0);
    } catch {
      setReviewsNewCount(0);
    }
  }, [user?.profileId]);

  const loadReturnsStats = useCallback(async () => {
    if (user?.profileId == null || user?.profileId === '') {
      setReturnsWaitingCount(0);
      setReturnsClaimsPendingCount(0);
      return;
    }
    try {
      const [{ waitingCount }, claimsStats] = await Promise.all([
        marketplaceReturnsApi.getStats({ days: 31, marketplace: 'all' }),
        marketplaceReturnClaimsApi.getStats(),
      ]);
      setReturnsWaitingCount(typeof waitingCount === 'number' && Number.isFinite(waitingCount) ? waitingCount : 0);
      setReturnsClaimsPendingCount(
        typeof claimsStats?.pendingCount === 'number' && Number.isFinite(claimsStats.pendingCount)
          ? claimsStats.pendingCount
          : 0
      );
    } catch {
      setReturnsWaitingCount(0);
      setReturnsClaimsPendingCount(0);
    }
  }, [user?.profileId]);

  const loadTasksStats = useCallback(async () => {
    if (user?.profileId == null || user?.profileId === '') {
      setTasksOpenCount(0);
      return;
    }
    try {
      const { openCount } = await employeeTasksApi.getStats();
      setTasksOpenCount(typeof openCount === 'number' && Number.isFinite(openCount) ? openCount : 0);
    } catch {
      setTasksOpenCount(0);
    }
  }, [user?.profileId]);

  useEffect(() => {
    loadQuestionsStats();
    const t = setInterval(loadQuestionsStats, 60000);
    return () => clearInterval(t);
  }, [loadQuestionsStats]);

  useEffect(() => {
    loadReviewsStats();
    const t = setInterval(loadReviewsStats, 60000);
    return () => clearInterval(t);
  }, [loadReviewsStats]);

  useEffect(() => {
    loadTasksStats();
    const t = setInterval(loadTasksStats, 60000);
    return () => clearInterval(t);
  }, [loadTasksStats]);

  useEffect(() => {
    if (user?.profileId == null || user?.profileId === '') return undefined;
    loadReturnsStats();
    const interval = setInterval(loadReturnsStats, 5 * 60 * 1000);
    const onRefresh = () => {
      loadReturnsStats();
    };
    window.addEventListener('marketplace-returns-stats-refresh', onRefresh);
    window.addEventListener('marketplace-return-claims-stats-refresh', onRefresh);
    window.addEventListener('wb-returns-stats-refresh', onRefresh);
    return () => {
      clearInterval(interval);
      window.removeEventListener('marketplace-returns-stats-refresh', onRefresh);
      window.removeEventListener('marketplace-return-claims-stats-refresh', onRefresh);
      window.removeEventListener('wb-returns-stats-refresh', onRefresh);
    };
  }, [loadReturnsStats, user?.profileId]);

  useEffect(() => {
    const sp = new URLSearchParams(location.search || '');
    const onReturnsTab =
      location.pathname === '/stock-levels/warehouse' && warehouseOpFromSearch(sp) === 'return_customer';
    if (onReturnsTab || location.pathname === '/returns' || location.pathname === '/wb-returns') {
      loadReturnsStats();
    }
  }, [location.pathname, location.search, loadReturnsStats]);

  useEffect(() => {
    const onRefresh = () => loadQuestionsStats();
    window.addEventListener('questions-stats-refresh', onRefresh);
    return () => window.removeEventListener('questions-stats-refresh', onRefresh);
  }, [loadQuestionsStats]);

  useEffect(() => {
    const onRefresh = () => loadReviewsStats();
    window.addEventListener('reviews-stats-refresh', onRefresh);
    return () => window.removeEventListener('reviews-stats-refresh', onRefresh);
  }, [loadReviewsStats]);

  useEffect(() => {
    const onRefresh = () => loadTasksStats();
    window.addEventListener('employee-tasks-stats-refresh', onRefresh);
    return () => window.removeEventListener('employee-tasks-stats-refresh', onRefresh);
  }, [loadTasksStats]);

  useEffect(() => {
    if (location.pathname === '/questions') loadQuestionsStats();
  }, [location.pathname, loadQuestionsStats]);

  useEffect(() => {
    if (location.pathname === '/reviews') loadReviewsStats();
  }, [location.pathname, loadReviewsStats]);

  useEffect(() => {
    if (location.pathname === '/tasks') loadTasksStats();
  }, [location.pathname, loadTasksStats]);

  /** Активен ли подпункт (учёт ?op= у /stock-levels/warehouse; ?tab= у /settings; без ложного highlight родителя вроде /prices на /prices/strategies) */
  const childMatchesLocation = useCallback((sub, loc, siblings = []) => {
    const pathname = loc.pathname;
    const sp = new URLSearchParams(loc.search || '');
    if (sub.warehouseOp != null) {
      const op = warehouseOpFromSearch(sp);
      return pathname === '/stock-levels/warehouse' && op === sub.warehouseOp;
    }
    if (sub.settingsTab) {
      return pathname === '/settings' && sp.get('tab') === String(sub.settingsTab);
    }
    const rawPath = String(sub.path || '');
    const base = rawPath.split('#')[0].split('?')[0];
    if (!base) return false;
    // «Общие» настройки — только без tab=notifications
    if (base === '/settings' && pathname === '/settings') {
      const hasSettingsTabSibling = siblings.some((other) => other?.settingsTab);
      if (hasSettingsTabSibling) {
        return !sp.get('tab');
      }
    }
    if (pathname === base) return true;
    if (!pathname.startsWith(`${base}/`)) return false;
    // Если есть более длинный sibling, который тоже подходит — активен он, не короткий родитель.
    const hasMoreSpecificSibling = siblings.some((other) => {
      if (other === sub) return false;
      if (other.warehouseOp != null) return false;
      if (other.settingsTab) return false;
      const otherBase = String(other.path || '').split('#')[0].split('?')[0];
      if (!otherBase || otherBase.length <= base.length) return false;
      return pathname === otherBase || pathname.startsWith(`${otherBase}/`);
    });
    return !hasMoreSpecificSibling;
  }, []);

  const findActiveGroup = useCallback((loc) => {
    const path = loc.pathname || '';
    const group = menuItems.find((it) => {
      if (!Array.isArray(it.children) || it.children.length === 0) return false;
      if (path === it.path || (it.path !== '/' && path.startsWith(it.path))) return true;
      return it.children.some((sub) => childMatchesLocation(sub, loc, it.children));
    });
    return group?.path ?? null;
  }, [childMatchesLocation]);

  const [openGroup, setOpenGroup] = useState(() => findActiveGroup(location) ?? NONE);

  useEffect(() => {
    const activeGroup = findActiveGroup(location);
    if (!activeGroup) return;
    setOpenGroup((prev) => {
      if (prev === activeGroup) return prev;
      if (prev === NONE) return activeGroup;
      return activeGroup;
    });
  }, [location.pathname, location.search, findActiveGroup, location]);

  useEffect(() => {
    const onOpenNav = (e) => {
      const groupPath = e?.detail?.groupPath;
      if (!groupPath) return;
      setOpenGroup(String(groupPath));
    };
    window.addEventListener(OPEN_NAV_EVENT, onOpenNav);
    return () => window.removeEventListener(OPEN_NAV_EVENT, onOpenNav);
  }, []);

  const visibleMenu = useMemo(() => {
    const analyticsChildren = analyticsGroupsToSidebarChildren(
      filterAnalyticsGroups({
        features,
        isAccountAdmin,
        isAdmin,
        fboEnabled: fboMenuEnabled,
        isNavFeatureEnabled,
      })
    );

    const withAnalytics = menuItems.map((item) =>
      item.analyticsMenu ? { ...item, children: analyticsChildren } : item
    );

    const sectionAllowed = (sub) => {
      if (Array.isArray(sub.sectionKeys) && sub.sectionKeys.length) {
        return sub.sectionKeys.some((k) => navAllowed(k));
      }
      return navAllowed(sub.sectionKey);
    };

    const filterChildren = (item) => {
      if (!item.children) return item;
      const children = item.children.filter((sub) => {
        if (sub.profileAdminOnly && (!isProfileAdmin || isAdmin)) return false;
        if (sub.tenantAdminOnly && !isTenantAccountAdmin) return false;
        if (sub.adminOnly && !canManageUsers) return false;
        if (sub.requiresProduction && !productionMenuEnabled) return false;
        if (sub.requiresFbo && !fboMenuEnabled) return false;
        if (sub.requiresChestnyZnak && !chestnyZnakMenuEnabled) return false;
        if (sub.requiresPlanFeature && !planFeatureAllowed(sub.requiresPlanFeature)) return false;
        if (!sectionAllowed(sub)) return false;
        return true;
      });
      return { ...item, children };
    };
    return withAnalytics
      .filter((i) => !i.needsProfile || user?.profileId != null)
      .filter((i) => !i.requiresFbo || fboMenuEnabled)
      .filter((i) => !i.requiresPrivateOrders || privateOrdersMenuEnabled)
      .filter((i) => !i.requiresProduction || productionMenuEnabled)
      .filter((i) => !i.requiresChestnyZnak || chestnyZnakMenuEnabled)
      .filter((i) => !i.requiresPlanFeature || planFeatureAllowed(i.requiresPlanFeature))
      .filter((i) => !i.sectionKey || navAllowed(i.sectionKey) || Array.isArray(i.children))
      .map(filterChildren)
      // Группа без доступных подпунктов (напр. «Аналитика» у сборщика) не показываем.
      .filter((i) => !Array.isArray(i.children) || i.children.length > 0);
  }, [
    canManageUsers,
    isProfileAdmin,
    isAdmin,
    isAccountAdmin,
    isTenantAccountAdmin,
    user?.profileId,
    productionMenuEnabled,
    fboMenuEnabled,
    privateOrdersMenuEnabled,
    chestnyZnakMenuEnabled,
    navAllowed,
    planFeatureAllowed,
    features,
  ]);

  const isActive = (path) => location.pathname === path || (path !== '/' && location.pathname.startsWith(path));

  return (
    <div className="app-sidebar sidebar-shadow">
      <div className="app-header__logo">
        <BrandLogo
          variant={isSidebarClosed ? 'mark' : 'full'}
          className={`app-brand-logo${isSidebarClosed ? ' app-brand-logo--collapsed' : ''}`}
          height={isSidebarClosed ? 28 : 32}
        />
      </div>

      <div className="scrollbar-sidebar">
        <div className="app-sidebar__inner">
          <ul className="vertical-nav-menu">
            {visibleMenu.map((item) => {
              const hasChildren = Array.isArray(item.children) && item.children.length > 0;
              const active = hasChildren
                ? item.children.some((sub) => childMatchesLocation(sub, location, item.children))
                : isActive(item.path);
              const isOpen = hasChildren && openGroup === item.path;

              if (!hasChildren) {
                const showQBadge = item.path === '/questions' && questionsNewCount > 0;
                const showRBadge = item.path === '/reviews' && reviewsNewCount > 0;
                const showTBadge = item.path === '/tasks' && tasksOpenCount > 0;
                const badgeCount = showQBadge
                  ? questionsNewCount
                  : showRBadge
                    ? reviewsNewCount
                    : showTBadge
                      ? tasksOpenCount
                      : 0;
                const badgeText = badgeCount > 99 ? '99+' : String(badgeCount);
                const badgeTitle = showQBadge
                  ? 'Новых вопросов без ответа'
                  : showRBadge
                    ? 'Новых отзывов без ответа'
                    : showTBadge
                      ? 'Моих открытых задач'
                      : '';
                const tourId = tourAttrForMenuItem(item);
                return (
                  <li key={item.path}>
                    <Link
                      to={item.path}
                      className={active ? 'mm-active' : ''}
                      data-tour={tourId}
                      onClick={() => {
                        onNavigate?.();
                      }}
                    >
                      <i className={`metismenu-icon ${item.iconClass}`} />
                      <span className="sidebar-nav-label">{item.label}</span>
                      {showQBadge || showRBadge || showTBadge ? (
                        <span className="sidebar-menu-badge" title={badgeTitle}>
                          {badgeText}
                        </span>
                      ) : null}
                    </Link>
                  </li>
                );
              }

              const groupTourId = tourAttrForMenuItem(item);
              return (
                <li key={item.path} className={isOpen ? 'mm-active' : ''}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setOpenGroup((prev) => (prev === item.path ? NONE : item.path));
                    }}
                    aria-expanded={isOpen ? 'true' : 'false'}
                    className={`metismenu-link metismenu-link--toggle ${active ? 'mm-active' : ''}`}
                    data-tour={groupTourId}
                  >
                    <i className={`metismenu-icon ${item.iconClass}`} />
                    {item.label}
                    <i className="metismenu-state-icon pe-7s-angle-down caret-left" />
                  </button>
                  <ul className={isOpen ? 'mm-show' : ''}>
                    {item.children.map((sub) => {
                      const subActive = childMatchesLocation(sub, location, item.children);
                      const returnsBadgeTotal = returnsWaitingCount + returnsClaimsPendingCount;
                      const showReturnsBadge =
                        sub.warehouseOp === 'return_customer' && returnsBadgeTotal > 0;
                      const returnsBadgeText =
                        returnsBadgeTotal > 99 ? '99+' : String(returnsBadgeTotal);
                      const subTourId = tourAttrForMenuItem(sub);
                      return (
                        <li key={sub.warehouseOp ?? sub.settingsTab ?? sub.path}>
                          <Link
                            to={sub.path}
                            className={subActive ? 'mm-active' : ''}
                            data-tour={subTourId}
                            onClick={() => onNavigate?.()}
                          >
                            <i className={`metismenu-icon ${sub.iconClass || ''}`} />
                            <span className="sidebar-nav-label">{sub.label}</span>
                            {showReturnsBadge ? (
                              <span
                                className="sidebar-menu-badge"
                                title={
                                  returnsClaimsPendingCount > 0
                                    ? `Заявок ждут решения: ${returnsClaimsPendingCount}` +
                                      (returnsWaitingCount > 0
                                        ? `; ждут забора: ${returnsWaitingCount}`
                                        : '')
                                    : 'Возвратов, ждущих забора'
                                }
                              >
                                {returnsBadgeText}
                              </span>
                            ) : null}
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}



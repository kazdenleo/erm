/**
 * Мягкий переезд выделения в главном меню и короткий отклик вкладок.
 */

const GROUP_SELECTOR = '.vertical-nav-menu';

const PANE_GROUP_SELECTOR = [
  '.erp-filter-row',
  '.fbo-detail-tabs',
  '.purchase-receipt-tabs',
  '.admin-tabs',
  '.tabs',
  '.supplier-tabs',
  '.certificates-tabs',
  '.product-enrichment-tabs',
  '.employee-metrics__tabs',
  '.settings-users-tabs',
  '.settings-labels-tabs',
  '.attributes-tabs',
  '.content-settings-tabs',
  '.reviews-templates-tabs',
  '.ads-tabs',
  '.card-work-tabs',
  '.label-constructor-mode-tabs',
  '.fbo-sales-analytics__view-tabs',
  '.procurement-forecast__urgency',
  '.products-bulk-fill-mode',
  '.unit-econ__tabs',
  '.fbo-supplies-subnav',
  '.stock-levels-subnav',
  '.warehouse-ops-tabs',
  '.mp-returns-inner-tabs',
  '.nav-tabs',
  '.fbo-forecast-period-chips',
  '.training-catalog__chips',
].join(',');

const ACTIVE_SELECTOR = [
  '.mm-active',
  '.erp-filter-btn--active',
  '.active',
  '.is-active',
  '.promo-mp-tab--active',
  '.fbo-supplies-subnav__link--active',
  '.analytics-subnav__link--active',
  '.ads-tabs__link--active',
  '.card-work-tabs__link--active',
  '.settings-roles-tab--active',
  '.nav-link.active',
].join(',');

const THUMB_CLASS = 'calm-sel-thumb';
const READY_CLASS = 'calm-sel-ready';

function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
}

function isVisible(el) {
  if (!el || !(el instanceof HTMLElement)) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function findActive(group) {
  const nodes = [...group.querySelectorAll(ACTIVE_SELECTOR)].filter((el) => {
    if (el.classList.contains(THUMB_CLASS)) return false;
    if (!isVisible(el)) return false;
    if (group.classList.contains('vertical-nav-menu')) {
      return el.matches('a, button');
    }
    return el.parentElement === group || group.contains(el);
  });
  if (!nodes.length) return null;
  if (group.classList.contains('vertical-nav-menu')) {
    const leaf = [...nodes].reverse().find((el) => el.matches('a.mm-active'));
    return leaf || nodes.find((el) => el.matches('a, button')) || null;
  }
  return nodes.find((el) => el.parentElement === group) || nodes[0];
}

function ensureThumb(group) {
  let thumb = [...group.children].find((el) => el.classList?.contains(THUMB_CLASS));
  if (!thumb) {
    thumb = document.createElement('span');
    thumb.className = THUMB_CLASS;
    thumb.setAttribute('aria-hidden', 'true');
    group.insertBefore(thumb, group.firstChild);
  }
  return thumb;
}

function placeThumb(group, thumb, active, animate) {
  const groupRect = group.getBoundingClientRect();
  const activeRect = active.getBoundingClientRect();
  const left = activeRect.left - groupRect.left + group.scrollLeft;
  const top = activeRect.top - groupRect.top + group.scrollTop;
  if (!animate || prefersReducedMotion()) {
    thumb.style.transition = 'none';
  } else {
    thumb.style.transition = '';
  }
  thumb.style.width = `${activeRect.width}px`;
  thumb.style.height = `${activeRect.height}px`;
  thumb.style.transform = `translate(${left}px, ${top}px)`;
  thumb.style.opacity = '1';
  if (!animate || prefersReducedMotion()) {
    thumb.getBoundingClientRect();
    thumb.style.transition = '';
  }
}

function syncGroup(group) {
  if (!(group instanceof HTMLElement) || !isVisible(group)) return;
  if (group.querySelector('.promo-mp-tab')) return;
  const active = findActive(group);
  const thumb = ensureThumb(group);
  if (!active) {
    group.classList.remove(READY_CLASS);
    thumb.style.opacity = '0';
    return;
  }
  const hadReady = group.classList.contains(READY_CLASS);
  placeThumb(group, thumb, active, hadReady);
  group.classList.add(READY_CLASS);
}

function syncAll() {
  document.querySelectorAll(GROUP_SELECTOR).forEach(syncGroup);
}

function nextContent(start) {
  let node = start;
  for (let depth = 0; node && depth < 4; depth += 1) {
    let pane = node.nextElementSibling;
    while (pane instanceof HTMLElement) {
      const tall = pane.getBoundingClientRect().height > 80;
      if (!pane.matches(PANE_GROUP_SELECTOR) && tall) return pane;
      pane = pane.nextElementSibling;
    }
    node = node.parentElement;
    if (!node || node.classList.contains('ui-page') || node.classList.contains('app-main__inner')) break;
  }
  return null;
}

function animatePane(group) {
  const pane = nextContent(group);
  if (!(pane instanceof HTMLElement)) return;
  pane.classList.remove('ui-pane-in');
  pane.getBoundingClientRect();
  pane.classList.add('ui-pane-in');
}

function onPaneClick(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const control = target.closest('button, a, [role="tab"]');
  if (!control || control.closest('.vertical-nav-menu')) return;
  const href = control.getAttribute('href');
  if (href && !href.startsWith('#')) return;
  const group = control.closest(PANE_GROUP_SELECTOR);
  if (!group) return;
  animatePane(group);
}

export function installCalmSelectionMotion() {
  if (typeof window === 'undefined' || window.__calmSelectionMotionInstalled) return;
  window.__calmSelectionMotionInstalled = true;

  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      syncAll();
    });
  };

  const start = () => {
    syncAll();
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'aria-selected', 'hidden'],
    });
    window.addEventListener('resize', schedule);
    window.addEventListener('scroll', schedule, true);
    document.addEventListener('click', schedule, true);
    document.addEventListener('click', onPaneClick, true);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}

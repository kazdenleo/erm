/**
 * Аналитика сайта: Яндекс.Метрика + своя воронка (POST /api/analytics/event).
 */

const SESSION_KEY = 'mysell_funnel_sid';

let metrikaId = '';
let metrikaReady = false;

export function getFunnelSessionId() {
  try {
    let sid = sessionStorage.getItem(SESSION_KEY);
    if (!sid) {
      sid = `s_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      sessionStorage.setItem(SESSION_KEY, sid);
    }
    return sid;
  } catch {
    return `s_${Date.now().toString(36)}`;
  }
}

function reachGoal(goal) {
  try {
    const id = Number(metrikaId);
    if (!id || !window.ym) return;
    window.ym(id, 'reachGoal', goal);
  } catch {
    /* ignore */
  }
}

export async function trackSiteEvent(eventName, meta = {}) {
  const name = String(eventName || '').trim();
  if (!name) return;

  const goalMap = {
    landing_view: 'landing_view',
    demo_open: 'demo_open',
    demo_submit: 'demo_submit',
    pricing_view: 'pricing_view',
    checkout_start: 'checkout_start',
    subscription_request: 'subscription_request',
    payment_success: 'payment_success',
  };
  if (goalMap[name]) reachGoal(goalMap[name]);

  // demo_submit / payment_success пишет сервер
  if (name === 'demo_submit' || name === 'payment_success') return;

  try {
    await fetch('/api/analytics/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: name,
        path: window.location.pathname + window.location.search,
        sessionId: getFunnelSessionId(),
        meta,
      }),
      keepalive: true,
    });
  } catch {
    /* ignore */
  }
}

export function initYandexMetrika(counterId) {
  const id = String(counterId || '').trim();
  metrikaId = id;
  if (!id || metrikaReady) return;
  if (typeof window === 'undefined') return;

  metrikaReady = true;
  (function (m, e, t, r, i, k, a) {
    m[i] =
      m[i] ||
      function () {
        (m[i].a = m[i].a || []).push(arguments);
      };
    m[i].l = 1 * new Date();
    for (var j = 0; j < document.scripts.length; j++) {
      if (document.scripts[j].src === r) return;
    }
    k = e.createElement(t);
    a = e.getElementsByTagName(t)[0];
    k.async = 1;
    k.src = r;
    a.parentNode.insertBefore(k, a);
  })(window, document, 'script', 'https://mc.yandex.ru/metrika/tag.js', 'ym');

  window.ym(Number(id), 'init', {
    clickmap: true,
    trackLinks: true,
    accurateTrackBounce: true,
    webvisor: true,
  });
}

export async function bootstrapSiteAnalytics() {
  try {
    const res = await fetch('/api/config');
    const json = await res.json();
    const id = json?.data?.yandexMetrikaId || '';
    if (id) initYandexMetrika(id);
  } catch {
    /* ignore */
  }
}

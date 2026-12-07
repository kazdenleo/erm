import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { integrationsApi } from '../services/integrations.api';

export const NOTIFICATIONS_CHANGED_EVENT = 'erp:notifications-changed';
export const NOTIFICATIONS_POLL_MS = 15000;

function countFromList(list) {
  if (Array.isArray(list)) return list.length;
  if (Array.isArray(list?.data)) return list.data.length;
  return 0;
}

/**
 * @param {number} [count] Если список уже загружен, бейдж берёт это число сразу,
 * без повторного запроса, который может вернуть устаревший ответ.
 */
export function notifyNotificationsChanged(count) {
  try {
    const detail = Number.isFinite(count) ? { count } : null;
    window.dispatchEvent(new CustomEvent(NOTIFICATIONS_CHANGED_EVENT, { detail }));
  } catch {
    /* ignore */
  }
}

export function useNotificationsCount(pollMs = NOTIFICATIONS_POLL_MS) {
  const location = useLocation();
  const [count, setCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let seq = 0;

    const load = async () => {
      const my = ++seq;
      try {
        const list = await integrationsApi.getNotifications({ warn_days: 10 });
        if (!cancelled && my === seq) setCount(countFromList(list));
      } catch {
        if (!cancelled && my === seq) setCount(0);
      }
    };

    const onChanged = (event) => {
      const next = event?.detail?.count;
      if (Number.isFinite(next)) {
        seq += 1;
        setCount(next);
        return;
      }
      load();
    };

    const onFocus = () => load();
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };

    load();
    const timer = setInterval(load, pollMs);
    window.addEventListener(NOTIFICATIONS_CHANGED_EVENT, onChanged);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener(NOTIFICATIONS_CHANGED_EVENT, onChanged);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [pollMs]);

  useEffect(() => {
    if (!location.pathname.startsWith('/notifications')) return undefined;
    notifyNotificationsChanged();
    return undefined;
  }, [location.pathname]);

  return count;
}

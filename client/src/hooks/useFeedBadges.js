/**
 * Счётчики: открытые обращения и непрочитанные новости МП (для бейджей).
 */

import { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { inquiriesApi } from '../services/inquiries.api.js';
import { marketplaceNewsApi } from '../services/marketplaceNews.api.js';

export const FEED_BADGES_CHANGED_EVENT = 'erp:feed-badges-changed';

export function notifyFeedBadgesChanged() {
  try {
    window.dispatchEvent(new Event(FEED_BADGES_CHANGED_EVENT));
  } catch {
    /* ignore */
  }
}

export function useFeedBadges(pollMs = 60000) {
  const location = useLocation();
  const [inquiriesOpen, setInquiriesOpen] = useState(0);
  const [newsUnread, setNewsUnread] = useState(0);

  const load = useCallback(async () => {
    try {
      const [inq, news] = await Promise.all([
        inquiriesApi.summary().catch(() => null),
        marketplaceNewsApi.list({ limit: 1, offset: 0 }).catch(() => null),
      ]);
      setInquiriesOpen(Number(inq?.data?.open) || 0);
      setNewsUnread(Number(news?.data?.unreadCount) || 0);
    } catch {
      setInquiriesOpen(0);
      setNewsUnread(0);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, pollMs);
    const onChanged = () => load();
    window.addEventListener(FEED_BADGES_CHANGED_EVENT, onChanged);
    window.addEventListener('focus', onChanged);
    return () => {
      clearInterval(t);
      window.removeEventListener(FEED_BADGES_CHANGED_EVENT, onChanged);
      window.removeEventListener('focus', onChanged);
    };
  }, [load, pollMs]);

  useEffect(() => {
    if (
      location.pathname.startsWith('/support') ||
      location.pathname.startsWith('/marketplace-news') ||
      location.pathname.startsWith('/platform/inquiries') ||
      location.pathname.startsWith('/platform/news')
    ) {
      load();
    }
  }, [location.pathname, load]);

  return { inquiriesOpen, newsUnread, reload: load };
}

import { query } from '../config/database.js';

const ALLOWED = new Set([
  'landing_view',
  'demo_open',
  'demo_submit',
  'pricing_view',
  'checkout_start',
  'payment_success',
  'subscription_request',
]);

export function isAllowedFunnelEvent(name) {
  return ALLOWED.has(String(name || '').trim());
}

class SiteFunnelRepositoryPG {
  async insert({
    eventName,
    path = null,
    sessionId = null,
    profileId = null,
    meta = {},
    ip = null,
    userAgent = null,
  }) {
    const name = String(eventName || '').trim();
    if (!isAllowedFunnelEvent(name)) return null;
    const result = await query(
      `INSERT INTO site_funnel_events
         (event_name, path, session_id, profile_id, meta, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
       RETURNING id, event_name, created_at`,
      [
        name,
        path ? String(path).slice(0, 500) : null,
        sessionId ? String(sessionId).slice(0, 80) : null,
        profileId != null && Number.isFinite(Number(profileId)) ? Number(profileId) : null,
        JSON.stringify(meta && typeof meta === 'object' ? meta : {}),
        ip ? String(ip).slice(0, 64) : null,
        userAgent ? String(userAgent).slice(0, 1000) : null,
      ]
    );
    return result.rows[0] || null;
  }

  async countByEventSince(sinceIso) {
    const result = await query(
      `SELECT event_name, COUNT(*)::int AS c
         FROM site_funnel_events
        WHERE created_at >= $1::timestamptz
        GROUP BY event_name`,
      [sinceIso]
    );
    const map = {};
    for (const row of result.rows) map[row.event_name] = row.c;
    return map;
  }

  async dailyLandingViews(days = 14) {
    const d = Math.min(90, Math.max(1, Number(days) || 14));
    const result = await query(
      `SELECT to_char(created_at AT TIME ZONE 'Europe/Moscow', 'YYYY-MM-DD') AS day,
              COUNT(*)::int AS c
         FROM site_funnel_events
        WHERE event_name = 'landing_view'
          AND created_at >= NOW() - ($1::text || ' days')::interval
        GROUP BY 1
        ORDER BY 1`,
      [String(d)]
    );
    return result.rows;
  }

  async uniqueSessions(eventName, sinceIso) {
    const result = await query(
      `SELECT COUNT(DISTINCT session_id)::int AS c
         FROM site_funnel_events
        WHERE event_name = $1
          AND created_at >= $2::timestamptz
          AND session_id IS NOT NULL`,
      [eventName, sinceIso]
    );
    return Number(result.rows[0]?.c) || 0;
  }
}

export default new SiteFunnelRepositoryPG();

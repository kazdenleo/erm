-- Миграция: события воронки сайта (заходы / демо / продажи)
BEGIN;

CREATE TABLE IF NOT EXISTS site_funnel_events (
  id BIGSERIAL PRIMARY KEY,
  event_name VARCHAR(64) NOT NULL,
  path VARCHAR(500),
  session_id VARCHAR(80),
  profile_id BIGINT REFERENCES profiles(id) ON DELETE SET NULL,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip VARCHAR(64),
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_site_funnel_events_name_created
  ON site_funnel_events (event_name, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_site_funnel_events_created
  ON site_funnel_events (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_site_funnel_events_session
  ON site_funnel_events (session_id)
  WHERE session_id IS NOT NULL;

COMMENT ON TABLE site_funnel_events IS 'Публичные события воронки MySell: визиты лендинга, демо, тарифы, оплаты';

COMMIT;

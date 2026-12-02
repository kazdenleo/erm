-- Пуш-устройства приложения и настройки, которые переживают обновление.

CREATE TABLE IF NOT EXISTS mobile_user_settings (
  user_id BIGINT PRIMARY KEY,
  settings JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS mobile_push_devices (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  profile_id BIGINT,
  installation_id TEXT NOT NULL,
  push_token TEXT,
  platform TEXT,
  notify_orders BOOLEAN NOT NULL DEFAULT TRUE,
  notify_returns BOOLEAN NOT NULL DEFAULT TRUE,
  notify_questions BOOLEAN NOT NULL DEFAULT TRUE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, installation_id)
);

CREATE INDEX IF NOT EXISTS idx_mobile_push_devices_profile
  ON mobile_push_devices (profile_id);

CREATE TABLE IF NOT EXISTS mobile_push_state (
  profile_id BIGINT PRIMARY KEY,
  orders_cursor TIMESTAMPTZ,
  questions_cursor TIMESTAMPTZ,
  seen_return_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  returns_seeded BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Личное фото и свои настройки уведомлений пользователя

BEGIN;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS avatar_path TEXT,
  ADD COLUMN IF NOT EXISTS notification_prefs JSONB NOT NULL DEFAULT '{}'::jsonb;

COMMENT ON COLUMN users.avatar_path IS 'Имя файла в uploads/avatars (публичное фото профиля)';
COMMENT ON COLUMN users.notification_prefs IS 'Личные вкл/выкл каналов уведомлений: { channels: { key: boolean } }';

COMMIT;

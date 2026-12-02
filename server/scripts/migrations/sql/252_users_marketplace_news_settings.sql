-- Персональные настройки ленты новостей МП (какие источники показывать).

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS marketplace_news_settings jsonb;

COMMENT ON COLUMN users.marketplace_news_settings IS
  'Лента новостей МП: { enabled: bool, sources: { ozon, wildberries, yandex } }. NULL — все включено.';

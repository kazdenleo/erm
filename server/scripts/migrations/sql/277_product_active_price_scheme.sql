-- Рабочая схема мин. цены товара на маркетплейсе: fbs или fbo.
-- NULL — как в настройках отправки цен аккаунта (если включены обе, берётся максимум).

ALTER TABLE product_marketplace_prices
  ADD COLUMN IF NOT EXISTS active_price_scheme text;

ALTER TABLE product_marketplace_prices
  DROP CONSTRAINT IF EXISTS product_marketplace_prices_active_price_scheme_chk;

ALTER TABLE product_marketplace_prices
  ADD CONSTRAINT product_marketplace_prices_active_price_scheme_chk
  CHECK (active_price_scheme IS NULL OR active_price_scheme IN ('fbs', 'fbo'));

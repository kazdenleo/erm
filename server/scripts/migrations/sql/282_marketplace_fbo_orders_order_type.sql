-- Тип позиции заказа Яндекса из POST /v2/campaigns/{id}/stats/orders (orderType).
-- PERSON, BUSINESS, EXTERNAL_PERSON, EXTERNAL_BUSINESS, EXPROPRIATION.
ALTER TABLE marketplace_fbo_orders
  ADD COLUMN IF NOT EXISTS order_type VARCHAR(32);

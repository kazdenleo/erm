-- Быстрый поиск резерва/отгрузки по ключу заказа в meta (orders.id или номер на МП).
-- Закрытие поставки FBS иначе на каждый заказ делает seq scan stock_movements.

BEGIN;

CREATE INDEX IF NOT EXISTS idx_stock_movements_order_key_reserve
  ON stock_movements (
    (COALESCE(NULLIF(TRIM(meta->>'order_id'), ''), NULLIF(TRIM(meta->>'orderId'), '')))
  )
  WHERE type IN ('reserve', 'unreserve');

CREATE INDEX IF NOT EXISTS idx_stock_movements_order_key_shipment
  ON stock_movements (
    (COALESCE(NULLIF(TRIM(meta->>'order_id'), ''), NULLIF(TRIM(meta->>'orderId'), '')))
  )
  WHERE type = 'shipment';

COMMIT;

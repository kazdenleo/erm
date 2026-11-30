-- Антидубль отправки заказа МП поставщику.
-- Переживает смену/очистку закупки: один (profile, marketplace, order_id, product_id) → не больше одной успешной отправки.
BEGIN;

CREATE TABLE IF NOT EXISTS supplier_order_submissions (
  id BIGSERIAL PRIMARY KEY,
  profile_id BIGINT NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
  marketplace VARCHAR(20) NOT NULL,
  order_id VARCHAR(255) NOT NULL,
  product_id BIGINT NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  purchase_id BIGINT NULL REFERENCES purchases (id) ON DELETE SET NULL,
  basket_item_id TEXT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  submitted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_supplier_order_submissions_key
    UNIQUE (profile_id, marketplace, order_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_supplier_order_submissions_purchase
  ON supplier_order_submissions (purchase_id)
  WHERE purchase_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_supplier_order_submissions_claimed
  ON supplier_order_submissions (claimed_at)
  WHERE submitted_at IS NULL;

COMMENT ON TABLE supplier_order_submissions IS
  'Идемпотентность Basket_Add: claim до API, submitted_at после успеха; не даёт повторно отправить тот же заказ МП+товар';

-- Бэкап уже отмеченных отправок из source_orders (best-effort).
INSERT INTO supplier_order_submissions (
  profile_id, marketplace, order_id, product_id, purchase_id, basket_item_id, claimed_at, submitted_at
)
SELECT
  p.profile_id,
  CASE
    WHEN LOWER(TRIM(COALESCE(elem->>'marketplace', ''))) IN ('wb', 'wildberries') THEN 'wb'
    WHEN LOWER(TRIM(COALESCE(elem->>'marketplace', ''))) IN ('ym', 'yandex', 'yandexmarket') THEN 'ym'
    WHEN LOWER(TRIM(COALESCE(elem->>'marketplace', ''))) = 'manual' THEN 'manual'
    ELSE 'ozon'
  END AS marketplace,
  TRIM(COALESCE(elem->>'orderId', elem->>'order_id', '')) AS order_id,
  pi.product_id,
  p.id AS purchase_id,
  NULLIF(TRIM(COALESCE(elem->>'supplierBasketItemId', elem->>'supplier_basket_item_id', '')), '') AS basket_item_id,
  COALESCE(
    NULLIF(TRIM(COALESCE(elem->>'supplierSubmittedAt', elem->>'supplier_submitted_at', '')), '')::timestamptz,
    p.supplier_submitted_at,
    pi.created_at,
    CURRENT_TIMESTAMP
  ) AS claimed_at,
  COALESCE(
    NULLIF(TRIM(COALESCE(elem->>'supplierSubmittedAt', elem->>'supplier_submitted_at', '')), '')::timestamptz,
    p.supplier_submitted_at,
    CURRENT_TIMESTAMP
  ) AS submitted_at
FROM purchase_items pi
JOIN purchases p ON p.id = pi.purchase_id
CROSS JOIN LATERAL jsonb_array_elements(COALESCE(pi.source_orders, '[]'::jsonb)) AS elem
WHERE p.profile_id IS NOT NULL
  AND pi.product_id IS NOT NULL
  AND TRIM(COALESCE(elem->>'orderId', elem->>'order_id', '')) <> ''
  AND (
    NULLIF(TRIM(COALESCE(elem->>'supplierSubmittedAt', elem->>'supplier_submitted_at', '')), '') IS NOT NULL
    OR NULLIF(TRIM(COALESCE(elem->>'supplierBasketItemId', elem->>'supplier_basket_item_id', '')), '') IS NOT NULL
  )
ON CONFLICT (profile_id, marketplace, order_id, product_id) DO NOTHING;

COMMIT;

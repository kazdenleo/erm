-- Склад остатков фиксируется при создании расчёта закупки FBO.

BEGIN;

ALTER TABLE fbo_purchase_calc_sessions
    ADD COLUMN IF NOT EXISTS warehouse_id BIGINT REFERENCES warehouses(id) ON DELETE SET NULL;

COMMENT ON COLUMN fbo_purchase_calc_sessions.warehouse_id IS
    'Склад, по которому считаются остатки и закупки в пути. Выбирается до создания расчёта.';

COMMIT;

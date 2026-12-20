-- Migration: 284_fbo_purchase_calc_unbought_qty.sql
-- Сколько из потребности строки расчёта FBO не отправили в закупку: потом правят поставки.

BEGIN;

ALTER TABLE fbo_purchase_calc_row_state
    ADD COLUMN IF NOT EXISTS unbought_qty INTEGER NOT NULL DEFAULT 0;

ALTER TABLE fbo_purchase_calc_row_state
    DROP CONSTRAINT IF EXISTS fbo_purchase_calc_row_state_unbought_qty_check;

ALTER TABLE fbo_purchase_calc_row_state
    ADD CONSTRAINT fbo_purchase_calc_row_state_unbought_qty_check
    CHECK (unbought_qty >= 0);

COMMENT ON COLUMN fbo_purchase_calc_row_state.unbought_qty IS
    'Сколько из потребности строки не купили в предпросмотре: поставки ещё нужно поправить';

COMMIT;

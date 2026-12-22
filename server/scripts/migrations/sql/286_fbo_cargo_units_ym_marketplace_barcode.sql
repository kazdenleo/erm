-- Migration: 286_fbo_cargo_units_ym_marketplace_barcode.sql
-- Description: Официальный штрихкод грузоместа Маркета рядом с внутренней этикеткой

BEGIN;

ALTER TABLE fbo_supply_cargo_units
  ADD COLUMN IF NOT EXISTS ym_marketplace_barcode VARCHAR(128) NULL;

COMMENT ON COLUMN fbo_supply_cargo_units.ym_marketplace_barcode IS
  'Штрихкод грузоместа из ярлыка Яндекс.Маркета; внутренний ШК остаётся в barcode';

CREATE UNIQUE INDEX IF NOT EXISTS idx_fbo_supply_cargo_units_ym_mp_barcode
  ON fbo_supply_cargo_units (fbo_supply_id, ym_marketplace_barcode)
  WHERE ym_marketplace_barcode IS NOT NULL;

COMMIT;

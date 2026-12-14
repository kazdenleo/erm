-- Migration: 280_fbo_cargo_units_label_assigned_at.sql
-- Description: Когда на возврате FBO грузоместу присвоили новую этикетку

BEGIN;

ALTER TABLE fbo_supply_cargo_units
  ADD COLUMN IF NOT EXISTS label_assigned_at TIMESTAMPTZ NULL;

COMMENT ON COLUMN fbo_supply_cargo_units.label_assigned_at IS
  'Когда на вкладке «Возврат» присвоили новую этикетку; NULL — этикетку не меняли';

CREATE INDEX IF NOT EXISTS idx_fbo_supply_cargo_units_label_assigned
  ON fbo_supply_cargo_units (fbo_supply_id)
  WHERE label_assigned_at IS NOT NULL;

COMMIT;

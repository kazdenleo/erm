-- Масштаб плана склада: сколько миллиметров в одной клетке.
-- Размеры стеллажа хранятся в items (widthMm, depthMm, heightMm).

BEGIN;

ALTER TABLE warehouse_layouts
  ADD COLUMN IF NOT EXISTS cell_mm INTEGER NOT NULL DEFAULT 500;

ALTER TABLE warehouse_layouts
  DROP CONSTRAINT IF EXISTS warehouse_layouts_cell_mm_check;

ALTER TABLE warehouse_layouts
  ADD CONSTRAINT warehouse_layouts_cell_mm_check
  CHECK (cell_mm >= 50 AND cell_mm <= 5000);

COMMENT ON COLUMN warehouse_layouts.cell_mm IS 'Сколько миллиметров в одной клетке плана склада';

COMMIT;

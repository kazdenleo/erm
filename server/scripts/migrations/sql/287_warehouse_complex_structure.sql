-- Сложный склад: этажи плана, тип хранения ячейки, расширенные типы мест.

BEGIN;

ALTER TABLE warehouse_layouts
  ADD COLUMN IF NOT EXISTS floors JSONB NOT NULL DEFAULT '[{"id":"1","label":"1 этаж","elevationMm":0}]'::jsonb;

COMMENT ON COLUMN warehouse_layouts.floors IS 'Этажи плана склада: id, подпись, высота пола от нуля здания';

ALTER TABLE storage_locations
  ADD COLUMN IF NOT EXISTS storage_kind VARCHAR(16) NOT NULL DEFAULT 'shelf';

ALTER TABLE storage_locations
  DROP CONSTRAINT IF EXISTS chk_storage_locations_type;

ALTER TABLE storage_locations
  ALTER COLUMN location_type TYPE VARCHAR(24);

ALTER TABLE storage_locations
  ADD CONSTRAINT chk_storage_locations_type CHECK (
    location_type IN (
      'storage', 'picking', 'receiving', 'shipping', 'defect', 'returns',
      'quarantine', 'buffer', 'pack', 'crossdock'
    )
  );

ALTER TABLE storage_locations
  DROP CONSTRAINT IF EXISTS chk_storage_locations_storage_kind;

ALTER TABLE storage_locations
  ADD CONSTRAINT chk_storage_locations_storage_kind CHECK (
    storage_kind IN ('shelf', 'pallet', 'floor', 'mezzanine')
  );

COMMENT ON COLUMN storage_locations.storage_kind IS 'Тип места: полка, паллет, пол, мезонин';

COMMIT;

-- Перевозки, перевозчики и учёт электронных транспортных накладных (без отправки в ГИС ЭПД).

BEGIN;

CREATE TABLE IF NOT EXISTS carriers (
  id BIGSERIAL PRIMARY KEY,
  profile_id BIGINT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name VARCHAR(255) NOT NULL,
  inn VARCHAR(12) NOT NULL DEFAULT '',
  kpp VARCHAR(9) NOT NULL DEFAULT '',
  phone VARCHAR(50) NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_carriers_profile_name
  ON carriers (profile_id, LOWER(name));

CREATE TABLE IF NOT EXISTS transport_trips (
  id BIGSERIAL PRIMARY KEY,
  profile_id BIGINT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  organization_id BIGINT REFERENCES organizations(id) ON DELETE SET NULL,
  number VARCHAR(32) NOT NULL,
  direction VARCHAR(16) NOT NULL DEFAULT 'outbound',
  delivery_method VARCHAR(32) NOT NULL DEFAULT 'hired_carrier',
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  carrier_id BIGINT REFERENCES carriers(id) ON DELETE SET NULL,
  driver_name VARCHAR(255) NOT NULL DEFAULT '',
  driver_phone VARCHAR(50) NOT NULL DEFAULT '',
  vehicle_plate VARCHAR(32) NOT NULL DEFAULT '',
  shipper_name TEXT NOT NULL DEFAULT '',
  shipper_inn VARCHAR(12) NOT NULL DEFAULT '',
  shipper_address TEXT NOT NULL DEFAULT '',
  consignee_name TEXT NOT NULL DEFAULT '',
  consignee_inn VARCHAR(12) NOT NULL DEFAULT '',
  consignee_kpp VARCHAR(9) NOT NULL DEFAULT '',
  consignee_phone VARCHAR(50) NOT NULL DEFAULT '',
  consignee_address TEXT NOT NULL DEFAULT '',
  loading_address TEXT NOT NULL DEFAULT '',
  unloading_address TEXT NOT NULL DEFAULT '',
  cargo_places INTEGER,
  cargo_weight_kg NUMERIC(12, 3),
  cargo_description TEXT NOT NULL DEFAULT '',
  planned_at TIMESTAMPTZ,
  etrn_uid VARCHAR(128) NOT NULL DEFAULT '',
  etrn_operator VARCHAR(20) NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_transport_trips_profile_number UNIQUE (profile_id, number),
  CONSTRAINT chk_transport_trips_direction CHECK (direction IN ('outbound', 'inbound')),
  CONSTRAINT chk_transport_trips_method CHECK (delivery_method IN (
    'hired_carrier', 'forwarder', 'own_transport', 'self_delivery', 'marketplace_pickup'
  )),
  CONSTRAINT chk_transport_trips_status CHECK (status IN (
    'draft', 'prepared', 'uid_recorded', 'in_transit', 'delivered', 'cancelled'
  )),
  CONSTRAINT chk_transport_trips_operator CHECK (etrn_operator IN (
    '', 'diadoc', 'sbis', 'taxcom', 'astral', 'other'
  ))
);

CREATE INDEX IF NOT EXISTS idx_transport_trips_profile_created
  ON transport_trips (profile_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_transport_trips_org
  ON transport_trips (profile_id, organization_id, created_at DESC);

CREATE TABLE IF NOT EXISTS transport_trip_sources (
  id BIGSERIAL PRIMARY KEY,
  trip_id BIGINT NOT NULL REFERENCES transport_trips(id) ON DELETE CASCADE,
  source_type VARCHAR(32) NOT NULL,
  source_id VARCHAR(64) NOT NULL,
  source_label TEXT NOT NULL DEFAULT '',
  CONSTRAINT uq_transport_trip_sources UNIQUE (trip_id, source_type, source_id),
  CONSTRAINT chk_transport_trip_sources_type CHECK (source_type IN (
    'shipment', 'fbo_supply', 'purchase', 'return_supplier', 'transfer', 'warehouse_receipt'
  ))
);

CREATE INDEX IF NOT EXISTS idx_transport_trip_sources_lookup
  ON transport_trip_sources (source_type, source_id);

COMMENT ON TABLE carriers IS 'Перевозчики аккаунта для карточек перевозок';
COMMENT ON TABLE transport_trips IS 'Перевозки: отгрузки клиентам, поставки, возвраты, перемещения и входящие поставки';
COMMENT ON COLUMN transport_trips.etrn_uid IS 'УИД электронной транспортной накладной, оформленной у оператора ЭДО';
COMMENT ON TABLE transport_trip_sources IS 'Документы-основания перевозки';

COMMIT;

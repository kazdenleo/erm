-- Замеры склада WB и скрытие строки «Размеры», пока цифры не изменились.

CREATE TABLE IF NOT EXISTS product_mp_dimension_facts (
  profile_id BIGINT NOT NULL,
  product_id BIGINT,
  marketplace TEXT NOT NULL,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  nm_id TEXT,
  length_mm INTEGER,
  width_mm INTEGER,
  height_mm INTEGER,
  volume_l NUMERIC(12, 3),
  seller_length_mm INTEGER,
  seller_width_mm INTEGER,
  seller_height_mm INTEGER,
  seller_volume_l NUMERIC(12, 3),
  prc_over NUMERIC(10, 2),
  penalty_amount NUMERIC(14, 2),
  photo_urls JSONB NOT NULL DEFAULT '[]'::jsonb,
  measured_at TIMESTAMPTZ,
  is_valid BOOLEAN,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (profile_id, marketplace, source, external_id)
);

CREATE INDEX IF NOT EXISTS idx_mp_dim_facts_product
  ON product_mp_dimension_facts (profile_id, product_id, marketplace, measured_at DESC);

CREATE TABLE IF NOT EXISTS wb_dimension_sync_state (
  profile_id BIGINT NOT NULL,
  token_hash TEXT NOT NULL,
  source TEXT NOT NULL,
  next_offset INTEGER NOT NULL DEFAULT 0,
  window_from TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (profile_id, token_hash, source)
);

CREATE TABLE IF NOT EXISTS product_dimension_dismissals (
  profile_id BIGINT NOT NULL,
  product_id BIGINT NOT NULL,
  marketplace TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (profile_id, product_id, marketplace)
);

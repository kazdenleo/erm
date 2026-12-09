-- Входящие документы операторов ЭДО и ИНН поставщика для сопоставления УПД.

BEGIN;

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS inn VARCHAR(12),
  ADD COLUMN IF NOT EXISTS kpp VARCHAR(9);

CREATE INDEX IF NOT EXISTS idx_suppliers_profile_inn
  ON suppliers (profile_id, inn)
  WHERE inn IS NOT NULL AND inn <> '';

CREATE TABLE IF NOT EXISTS edo_documents (
  id BIGSERIAL PRIMARY KEY,
  profile_id BIGINT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  organization_id BIGINT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  operator VARCHAR(20) NOT NULL,
  external_id TEXT NOT NULL,
  doc_type VARCHAR(20) NOT NULL DEFAULT 'other',
  doc_number VARCHAR(120),
  doc_date DATE,
  total_sum NUMERIC(14, 2),
  vat_sum NUMERIC(14, 2),
  counterparty_name TEXT,
  counterparty_inn VARCHAR(12),
  counterparty_kpp VARCHAR(9),
  status VARCHAR(20) NOT NULL DEFAULT 'new',
  supplier_id BIGINT REFERENCES suppliers(id) ON DELETE SET NULL,
  purchase_id BIGINT REFERENCES purchases(id) ON DELETE SET NULL,
  xml_path TEXT,
  pdf_path TEXT,
  cis_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_edo_documents_external UNIQUE (profile_id, organization_id, operator, external_id),
  CONSTRAINT chk_edo_documents_operator CHECK (operator IN ('diadoc', 'sbis', 'taxcom', 'astral')),
  CONSTRAINT chk_edo_documents_type CHECK (doc_type IN ('upd', 'ukd', 'invoice', 'act', 'other')),
  CONSTRAINT chk_edo_documents_status CHECK (status IN ('new', 'viewed', 'linked'))
);

CREATE INDEX IF NOT EXISTS idx_edo_documents_org_date
  ON edo_documents (profile_id, organization_id, doc_date DESC NULLS LAST, id DESC);

CREATE TABLE IF NOT EXISTS edo_document_lines (
  id BIGSERIAL PRIMARY KEY,
  document_id BIGINT NOT NULL REFERENCES edo_documents(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  name TEXT,
  article VARCHAR(255),
  quantity NUMERIC(14, 3),
  price NUMERIC(14, 2),
  vat_rate VARCHAR(20),
  gtin VARCHAR(14),
  product_id BIGINT REFERENCES products(id) ON DELETE SET NULL,
  cis_codes JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_edo_document_lines_document
  ON edo_document_lines (document_id, line_no);

COMMENT ON TABLE edo_documents IS 'Входящие документы ЭДО (Диадок, СБИС, Такском, Астрал)';
COMMENT ON COLUMN suppliers.inn IS 'ИНН поставщика для сопоставления входящего УПД';
COMMENT ON COLUMN suppliers.kpp IS 'КПП поставщика';

COMMIT;

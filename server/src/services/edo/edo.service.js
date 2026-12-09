/**
 * Подключения ЭДО, журнал входящих, привязка к поставщику и черновик закупки.
 * Черновик пишет purchase_items и не двигает остаток и «в пути».
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { query, transaction } from '../../config/database.js';
import repositoryFactory from '../../config/repository-factory.js';
import logger from '../../utils/logger.js';
import { extractGtinFromCis } from '../../utils/chestnyZnak.js';
import {
  EDO_OPERATORS,
  assertEdoCredentials,
  assertOperatorId,
  digitsOnly,
  edoError,
  mergeEdoConfig,
  normalizeDocType,
  toIsoDate,
  toMoney,
  toPublicEdoConfig,
} from '../../utils/edo.js';
import { parseUpdXml } from './parseUpdXml.js';

const uploadsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../uploads/edo');

function scope(profileId, organizationId) {
  const pid = Number(profileId);
  const oid = Number(organizationId);
  if (!Number.isFinite(pid) || pid < 1) throw edoError('Нет привязки к аккаунту', 403);
  if (!Number.isFinite(oid) || oid < 1) throw edoError('Выберите организацию', 400);
  return { profileId: pid, organizationId: oid };
}

async function assertOrg(profileId, organizationId) {
  const r = await query(
    `SELECT id, name, inn FROM organizations WHERE id = $1 AND profile_id = $2`,
    [organizationId, profileId]
  );
  if (!r.rows[0]) throw edoError('Организация не найдена', 404);
  return r.rows[0];
}

function safeToken(value) {
  return String(value || 'doc').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80);
}

async function writeEdoFile(profileId, fileName, data) {
  const dir = path.join(uploadsRoot, String(profileId));
  await fs.mkdir(dir, { recursive: true });
  const full = path.resolve(dir, fileName);
  if (!full.startsWith(path.resolve(dir))) throw edoError('Некорректное имя файла');
  await fs.writeFile(full, data);
  return full;
}

function repo() {
  return repositoryFactory.getIntegrationsRepository();
}

export async function getConnection(operatorCode, { profileId, organizationId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const operatorId = assertOperatorId(operatorCode);
  const meta = EDO_OPERATORS[operatorId];
  const row = await repo().findByCode(meta.code, pid, oid);
  return toPublicEdoConfig(operatorId, row?.config || {});
}

export async function saveConnection(operatorCode, body, { profileId, organizationId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  await assertOrg(pid, oid);
  const operatorId = assertOperatorId(operatorCode);
  const meta = EDO_OPERATORS[operatorId];
  const existing = await repo().findByCode(meta.code, pid, oid);
  const prev = existing?.config || {};
  const next = mergeEdoConfig(prev, body || {});
  const credKeys = ['login', 'password', 'api_key', 'api_client_id', 'client_secret', 'integrator_id', 'app_client_id', 'api_url'];
  const credsChanged = credKeys.some((key) => String(prev[key] || '') !== String(next[key] || ''));
  if (credsChanged) next.last_test_ok = false;
  const isActive = next.is_active !== false;
  next.is_active = isActive;
  if (existing) {
    await repo().update(existing.id, {
      config: next,
      is_active: isActive,
      name: meta.name,
    });
  } else {
    await repo().create({
      profile_id: pid,
      organization_id: oid,
      type: 'other',
      name: meta.name,
      code: meta.code,
      config: next,
      is_active: isActive,
    });
  }
  return getConnection(operatorId, { profileId: pid, organizationId: oid });
}

export async function loadConnectionRow(operatorId, profileId, organizationId) {
  const meta = EDO_OPERATORS[operatorId];
  const row = await repo().findByCode(meta.code, profileId, organizationId);
  if (!row) throw edoError(`Сначала сохраните подключение ${meta.name}`);
  return row;
}

export async function persistConnectionConfig(row, patch) {
  const next = { ...(row.config || {}), ...patch };
  await repo().update(row.id, {
    config: next,
    is_active: next.is_active !== false,
  });
  return next;
}

function gtinLookupVariants(gtin) {
  const d = String(gtin || '').replace(/\D/g, '');
  if (!d) return [];
  const variants = new Set([d]);
  if (d.length === 14) variants.add(d.replace(/^0+/, '') || d);
  if (d.length === 13) variants.add(d.padStart(14, '0'));
  if (d.length === 14 && d.startsWith('0')) variants.add(d.slice(1));
  return [...variants].filter(Boolean);
}

async function matchProductId(profileId, { article, gtin }) {
  const sku = String(article || '').trim();
  const variants = gtinLookupVariants(gtin);
  if (!sku && !variants.length) return null;
  const r = await query(
    `SELECT p.id
     FROM products p
     LEFT JOIN barcodes b ON b.product_id = p.id
     WHERE p.profile_id = $1
       AND (
         ($2 <> '' AND LOWER(TRIM(p.sku)) = LOWER($2))
         OR (
           CARDINALITY($3::text[]) > 0
           AND (
             TRIM(COALESCE(b.barcode, '')) = ANY($3::text[])
             OR TRIM(COALESCE(p.box_barcode, '')) = ANY($3::text[])
           )
         )
       )
     LIMIT 1`,
    [profileId, sku, variants]
  );
  return r.rows[0]?.id != null ? Number(r.rows[0].id) : null;
}

async function matchSupplierId(profileId, inn) {
  const digits = digitsOnly(inn, 12);
  if (!digits) return null;
  const r = await query(
    `SELECT id FROM suppliers
     WHERE profile_id = $1 AND regexp_replace(COALESCE(inn, ''), '\\D', '', 'g') = $2
     ORDER BY id
     LIMIT 1`,
    [profileId, digits]
  );
  return r.rows[0]?.id != null ? Number(r.rows[0].id) : null;
}

export async function saveIncomingDocument({
  profileId,
  organizationId,
  operatorId,
  doc,
  xmlText = '',
  pdfBuffer = null,
  parseError = null,
}) {
  const parsed = xmlText && xmlText.includes('<') ? parseUpdXml(xmlText) : { parsed: false };
  const docType = parsed.parsed ? parsed.docType : normalizeDocType(doc.docType);
  const inn = digitsOnly(parsed.counterpartyInn || doc.counterpartyInn, 12);
  const kpp = digitsOnly(parsed.counterpartyKpp || doc.counterpartyKpp, 9);
  const supplierId = await matchSupplierId(profileId, inn);
  const lines = parsed.parsed ? (parsed.lines || []) : [];
  const matchedLines = [];
  for (const line of lines) {
    const productId = await matchProductId(profileId, line);
    matchedLines.push({ ...line, productId });
  }
  const cisCodes = parsed.parsed ? (parsed.cisCodes || []) : [];
  const fileBase = `${operatorId}-${safeToken(doc.externalId)}`;

  return transaction(async (client) => {
    const ins = await client.query(
      `INSERT INTO edo_documents (
         profile_id, organization_id, operator, external_id, doc_type, doc_number, doc_date,
         total_sum, vat_sum, counterparty_name, counterparty_inn, counterparty_kpp,
         status, supplier_id, cis_codes, raw_meta, error_message, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,$11,$12,'new',$13,$14::jsonb,$15::jsonb,$16,NOW()
       )
       ON CONFLICT (profile_id, organization_id, operator, external_id) DO NOTHING
       RETURNING id`,
      [
        profileId,
        organizationId,
        operatorId,
        String(doc.externalId),
        docType,
        parsed.docNumber || doc.docNumber || null,
        toIsoDate(parsed.docDate || doc.docDate),
        toMoney(parsed.totalSum ?? doc.totalSum),
        toMoney(parsed.vatSum ?? doc.vatSum),
        parsed.counterpartyName || doc.counterpartyName || null,
        inn || null,
        kpp || null,
        supplierId,
        JSON.stringify(cisCodes),
        JSON.stringify(doc.rawMeta || {}),
        parseError || null,
      ]
    );
    if (!ins.rows[0]) return { inserted: false, id: null };
    const id = Number(ins.rows[0].id);
    let xmlPath = null;
    let pdfPath = null;
    if (xmlText) xmlPath = await writeEdoFile(profileId, `${fileBase}.xml`, xmlText);
    if (pdfBuffer && pdfBuffer.length) pdfPath = await writeEdoFile(profileId, `${fileBase}.pdf`, pdfBuffer);
    if (xmlPath || pdfPath) {
      await client.query(
        `UPDATE edo_documents SET xml_path = $2, pdf_path = $3, updated_at = NOW() WHERE id = $1`,
        [id, xmlPath, pdfPath]
      );
    }
    for (const line of matchedLines) {
      await client.query(
        `INSERT INTO edo_document_lines (
           document_id, line_no, name, article, quantity, price, vat_rate, gtin, product_id, cis_codes
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
        [
          id,
          line.lineNo,
          line.name,
          line.article,
          line.quantity,
          line.price,
          line.vatRate,
          line.gtin,
          line.productId,
          JSON.stringify(line.cisCodes || []),
        ]
      );
    }
    return { inserted: true, id, lines: matchedLines.length };
  });
}

function mapDocRow(row, lines) {
  return {
    id: Number(row.id),
    operator: row.operator,
    externalId: row.external_id,
    docType: row.doc_type,
    docNumber: row.doc_number,
    docDate: row.doc_date,
    totalSum: row.total_sum != null ? Number(row.total_sum) : null,
    vatSum: row.vat_sum != null ? Number(row.vat_sum) : null,
    counterpartyName: row.counterparty_name,
    counterpartyInn: row.counterparty_inn,
    counterpartyKpp: row.counterparty_kpp,
    status: row.status,
    supplierId: row.supplier_id != null ? Number(row.supplier_id) : null,
    supplierName: row.supplier_name || null,
    purchaseId: row.purchase_id != null ? Number(row.purchase_id) : null,
    hasXml: Boolean(row.xml_path),
    hasPdf: Boolean(row.pdf_path),
    cisCodes: Array.isArray(row.cis_codes) ? row.cis_codes : [],
    errorMessage: row.error_message,
    createdAt: row.created_at,
    lines: lines || undefined,
  };
}

export async function listDocuments({ profileId, organizationId, operator, status, limit = 200 } = {}) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const params = [pid, oid];
  const where = ['d.profile_id = $1', 'd.organization_id = $2'];
  if (operator) {
    params.push(assertOperatorId(operator));
    where.push(`d.operator = $${params.length}`);
  }
  if (status) {
    params.push(String(status));
    where.push(`d.status = $${params.length}`);
  }
  params.push(Math.min(Math.max(Number(limit) || 200, 1), 300));
  const r = await query(
    `SELECT d.*, s.name AS supplier_name
     FROM edo_documents d
     LEFT JOIN suppliers s ON s.id = d.supplier_id
     WHERE ${where.join(' AND ')}
     ORDER BY d.doc_date DESC NULLS LAST, d.id DESC
     LIMIT $${params.length}`,
    params
  );
  return { items: r.rows.map((row) => mapDocRow(row)) };
}

async function loadDocument(id, profileId, organizationId) {
  const r = await query(
    `SELECT d.*, s.name AS supplier_name
     FROM edo_documents d
     LEFT JOIN suppliers s ON s.id = d.supplier_id
     WHERE d.id = $1 AND d.profile_id = $2 AND d.organization_id = $3`,
    [id, profileId, organizationId]
  );
  if (!r.rows[0]) throw edoError('Документ не найден', 404);
  return r.rows[0];
}

export async function getDocument(id, { profileId, organizationId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const docId = Number(id);
  if (!Number.isFinite(docId)) throw edoError('Некорректный документ');
  const row = await loadDocument(docId, pid, oid);
  if (row.status === 'new') {
    await query(
      `UPDATE edo_documents SET status = 'viewed', updated_at = NOW() WHERE id = $1 AND status = 'new'`,
      [docId]
    );
    row.status = 'viewed';
  }
  const lines = await query(
    `SELECT l.*, p.sku AS product_sku, p.name AS product_name
     FROM edo_document_lines l
     LEFT JOIN products p ON p.id = l.product_id
     WHERE l.document_id = $1
     ORDER BY l.line_no`,
    [docId]
  );
  const mapped = mapDocRow(row, lines.rows.map((line) => ({
    id: Number(line.id),
    lineNo: line.line_no,
    name: line.name,
    article: line.article,
    quantity: line.quantity != null ? Number(line.quantity) : null,
    price: line.price != null ? Number(line.price) : null,
    vatRate: line.vat_rate,
    gtin: line.gtin,
    productId: line.product_id != null ? Number(line.product_id) : null,
    productSku: line.product_sku || null,
    productName: line.product_name || null,
    cisCodes: Array.isArray(line.cis_codes) ? line.cis_codes : [],
  })));
  return mapped;
}

export async function readDocumentFile(id, kind, { profileId, organizationId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const row = await loadDocument(Number(id), pid, oid);
  const filePath = kind === 'pdf' ? row.pdf_path : row.xml_path;
  if (!filePath) throw edoError(kind === 'pdf' ? 'PDF нет' : 'XML нет', 404);
  const resolved = path.resolve(filePath);
  const allowed = path.resolve(uploadsRoot, String(pid));
  if (!resolved.startsWith(allowed)) throw edoError('Файл недоступен', 403);
  const buf = await fs.readFile(resolved);
  const ext = kind === 'pdf' ? 'pdf' : 'xml';
  const filename = `${row.operator}-${row.doc_number || row.id}.${ext}`.replace(/[^\w.\-]+/g, '_');
  return {
    buffer: buf,
    filename,
    contentType: kind === 'pdf' ? 'application/pdf' : 'application/xml',
  };
}

async function assertSupplier(profileId, supplierId) {
  const r = await query(
    `SELECT id, name, inn FROM suppliers WHERE id = $1 AND profile_id = $2`,
    [supplierId, profileId]
  );
  if (!r.rows[0]) throw edoError('Поставщик не найден', 404);
  return r.rows[0];
}

export async function linkSupplier(id, body, { profileId, organizationId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const row = await loadDocument(Number(id), pid, oid);
  let supplierId = Number(body?.supplierId);
  if (body?.create) {
    const name = String(body.name || row.counterparty_name || '').trim();
    const inn = digitsOnly(body.inn || row.counterparty_inn, 12);
    const kpp = digitsOnly(body.kpp || row.counterparty_kpp, 9);
    if (!name) throw edoError('Укажите название поставщика');
    if (inn) {
      const existing = await matchSupplierId(pid, inn);
      if (existing) supplierId = existing;
    }
    if (!Number.isFinite(supplierId) || supplierId < 1) {
      const codeBase = inn ? `edo-${inn}` : `edo-${row.id}`;
      try {
        const created = await query(
          `INSERT INTO suppliers (name, code, api_config, is_active, profile_id, inn, kpp)
           VALUES ($1, $2, '{}'::jsonb, true, $3, $4, $5)
           RETURNING id`,
          [name.slice(0, 255), codeBase.slice(0, 100), pid, inn || null, kpp || null]
        );
        supplierId = Number(created.rows[0].id);
      } catch (err) {
        if (err?.code !== '23505') throw err;
        const existing = await query(
          `SELECT id FROM suppliers
           WHERE profile_id = $1
             AND (LOWER(TRIM(name)) = LOWER(TRIM($2)) OR LOWER(TRIM(code)) = LOWER(TRIM($3)))
           ORDER BY id
           LIMIT 1`,
          [pid, name, codeBase]
        );
        if (!existing.rows[0]) throw edoError('Поставщик с таким названием уже есть');
        supplierId = Number(existing.rows[0].id);
        if (inn) {
          await query(
            `UPDATE suppliers
             SET inn = COALESCE(NULLIF(inn, ''), $2),
                 kpp = COALESCE(NULLIF(kpp, ''), $3),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [supplierId, inn, kpp || null]
          );
        }
      }
    }
  }
  if (!Number.isFinite(supplierId) || supplierId < 1) throw edoError('Выберите поставщика');
  await assertSupplier(pid, supplierId);
  const nextStatus = row.purchase_id ? 'linked' : (row.status === 'new' ? 'viewed' : row.status);
  await query(
    `UPDATE edo_documents
     SET supplier_id = $2, status = $3, updated_at = NOW()
     WHERE id = $1`,
    [row.id, supplierId, nextStatus]
  );
  return getDocument(row.id, { profileId: pid, organizationId: oid });
}

export async function listOpenPurchases({ profileId, organizationId, supplierId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const sid = Number(supplierId);
  const params = [pid, oid];
  let supplierSql = '';
  if (Number.isFinite(sid) && sid > 0) {
    params.push(sid);
    supplierSql = ` AND supplier_id = $${params.length}`;
  }
  const r = await query(
    `SELECT id, supplier_id, note, created_at
     FROM purchases
     WHERE profile_id = $1 AND organization_id = $2 AND status = 'open' ${supplierSql}
     ORDER BY id DESC
     LIMIT 50`,
    params
  );
  return {
    items: r.rows.map((row) => ({
      id: Number(row.id),
      supplierId: row.supplier_id != null ? Number(row.supplier_id) : null,
      note: row.note,
      createdAt: row.created_at,
    })),
  };
}

export async function linkPurchase(id, purchaseId, { profileId, organizationId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const row = await loadDocument(Number(id), pid, oid);
  const purId = Number(purchaseId);
  if (!Number.isFinite(purId) || purId < 1) throw edoError('Выберите закупку');
  const pur = await query(
    `SELECT id, supplier_id, status FROM purchases
     WHERE id = $1 AND profile_id = $2 AND organization_id = $3`,
    [purId, pid, oid]
  );
  if (!pur.rows[0]) throw edoError('Закупка не найдена', 404);
  if (pur.rows[0].status !== 'open') throw edoError('Можно привязать только открытую закупку');
  const supplierFromPurchase = pur.rows[0].supplier_id != null ? Number(pur.rows[0].supplier_id) : null;
  if (row.supplier_id && supplierFromPurchase && Number(row.supplier_id) !== supplierFromPurchase) {
    throw edoError('У закупки другой поставщик');
  }
  await query(
    `UPDATE edo_documents
     SET purchase_id = $2,
         supplier_id = COALESCE(supplier_id, $3),
         status = 'linked',
         updated_at = NOW()
     WHERE id = $1`,
    [row.id, purId, supplierFromPurchase]
  );
  return getDocument(row.id, { profileId: pid, organizationId: oid });
}

export async function createDraftPurchase(id, { warehouseId, userId } = {}, { profileId, organizationId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const row = await loadDocument(Number(id), pid, oid);
  if (row.purchase_id) throw edoError('Документ уже привязан к закупке');
  if (!row.supplier_id) throw edoError('Сначала укажите поставщика');
  const wid = Number(warehouseId);
  if (!Number.isFinite(wid) || wid < 1) throw edoError('Выберите склад назначения');
  const wh = await query(
    `SELECT w.id
     FROM warehouses w
     JOIN organizations o ON o.id = w.organization_id
     WHERE w.id = $1 AND w.organization_id = $2 AND o.profile_id = $3`,
    [wid, oid, pid]
  );
  if (!wh.rows[0]) throw edoError('Склад не найден у этой организации', 404);

  const lines = await query(
    `SELECT product_id, quantity, price
     FROM edo_document_lines
     WHERE document_id = $1 AND product_id IS NOT NULL
     ORDER BY line_no`,
    [row.id]
  );
  const byProduct = new Map();
  for (const line of lines.rows) {
    const productId = Number(line.product_id);
    const qty = Math.max(1, Math.round(Number(line.quantity) || 1));
    const prev = byProduct.get(productId) || { qty: 0, price: null };
    prev.qty += qty;
    if (prev.price == null && line.price != null) prev.price = Number(line.price);
    byProduct.set(productId, prev);
  }
  if (!byProduct.size) {
    throw edoError('Нет строк с найденным товаром. Артикул или GTIN в УПД не совпали с карточками.');
  }
  const unmatched = await query(
    `SELECT COUNT(*)::int AS c FROM edo_document_lines WHERE document_id = $1 AND product_id IS NULL`,
    [row.id]
  );
  const note = [
    `Черновик из ЭДО ${row.operator}`,
    row.doc_number ? `№${row.doc_number}` : '',
    row.doc_date ? `от ${row.doc_date}` : '',
    'Остаток и «в пути» не менялись. Приёмку по этой закупке не проводите, пока ожидание не начислено обычной закупкой.',
  ].filter(Boolean).join(' ');

  const created = await transaction(async (client) => {
    const ins = await client.query(
      `INSERT INTO purchases (
         supplier_id, organization_id, warehouse_id, profile_id, created_by_user_id,
         status, note
       ) VALUES ($1,$2,$3,$4,$5,'open',$6)
       RETURNING id`,
      [row.supplier_id, oid, wid, pid, userId || null, note]
    );
    const purchaseId = Number(ins.rows[0].id);
    for (const [productId, item] of byProduct.entries()) {
      await client.query(
        `INSERT INTO purchase_items (purchase_id, product_id, expected_quantity, purchase_price)
         VALUES ($1,$2,$3,$4)`,
        [purchaseId, productId, item.qty, Number.isFinite(item.price) ? item.price : null]
      );
    }
    await client.query(
      `UPDATE edo_documents
       SET purchase_id = $2, status = 'linked', updated_at = NOW()
       WHERE id = $1`,
      [row.id, purchaseId]
    );
    return purchaseId;
  });
  logger.info('[EDO] draft purchase without stock movement', {
    documentId: row.id,
    purchaseId: created,
    lines: byProduct.size,
  });
  const doc = await getDocument(row.id, { profileId: pid, organizationId: oid });
  return {
    document: doc,
    purchaseId: created,
    matchedLines: byProduct.size,
    unmatchedLines: Number(unmatched.rows[0]?.c || 0),
    warning: 'Черновик не меняет остаток и «в пути». Приёмку по нему не запускайте.',
  };
}

export async function importCisCodes(id, { profileId, organizationId }) {
  const { profileId: pid, organizationId: oid } = scope(profileId, organizationId);
  const row = await loadDocument(Number(id), pid, oid);
  const enabled = await query(
    `SELECT id FROM integrations
     WHERE profile_id = $1 AND organization_id = $2 AND code = 'chestny_znak'
       AND COALESCE(is_active, true) = true
     LIMIT 1`,
    [pid, oid]
  );
  if (!enabled.rows[0]) throw edoError('Честный знак не включён для этой организации');
  const codes = Array.isArray(row.cis_codes) ? row.cis_codes : [];
  const unique = [...new Set(codes.map((c) => String(c || '').trim()).filter(Boolean))];
  if (!unique.length) throw edoError('В документе нет кодов маркировки');
  let inserted = 0;
  for (const cis of unique) {
    const gtin = extractGtinFromCis(cis);
    const r = await query(
      `INSERT INTO chestny_znak_cis (
         profile_id, organization_id, cis, gtin, status, source_type, source_id, updated_at
       ) VALUES ($1,$2,$3,$4,'scanned','edo',$5, NOW())
       ON CONFLICT (profile_id, organization_id, cis) DO NOTHING`,
      [pid, oid, cis, gtin, row.id]
    );
    inserted += r.rowCount || 0;
  }
  return { total: unique.length, inserted, skipped: unique.length - inserted };
}

export { assertEdoCredentials };

export default {
  getConnection,
  saveConnection,
  listDocuments,
  getDocument,
  readDocumentFile,
  linkSupplier,
  listOpenPurchases,
  linkPurchase,
  createDraftPurchase,
  importCisCodes,
};

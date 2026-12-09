/**
 * Опрос операторов ЭДО и запись новых входящих.
 * Повтор того же external_id не создаёт второй документ (уникальный ключ и applyIncomingBatch).
 */

import { query } from '../../config/database.js';
import { decryptConfigSecrets } from '../../utils/secretsCrypto.js';
import logger from '../../utils/logger.js';
import {
  EDO_OPERATORS,
  EDO_OPERATOR_CODES,
  assertEdoCredentials,
  assertOperatorId,
} from '../../utils/edo.js';
import { getEdoAdapter } from './operators/index.js';
import { documentKey } from './edoIngest.js';
import {
  loadConnectionRow,
  persistConnectionConfig,
  saveIncomingDocument,
} from './edo.service.js';

let running = false;

function hydrate(row) {
  if (!row) return row;
  let cfg = row.config;
  if (typeof cfg === 'string') {
    try {
      cfg = JSON.parse(cfg);
    } catch {
      cfg = {};
    }
  }
  return { ...row, config: decryptConfigSecrets(cfg || {}) };
}

export async function listActiveConnections() {
  const r = await query(
    `SELECT * FROM integrations
     WHERE type = 'other'
       AND code = ANY($1::text[])
       AND COALESCE(is_active, true) = true`,
    [EDO_OPERATOR_CODES]
  );
  return (r.rows || []).map(hydrate).filter((row) => row.config?.is_active !== false);
}

async function existingKeys(profileId, organizationId, operatorId) {
  const r = await query(
    `SELECT external_id FROM edo_documents
     WHERE profile_id = $1 AND organization_id = $2 AND operator = $3`,
    [profileId, organizationId, operatorId]
  );
  return new Set(r.rows.map((row) => documentKey({ operator: operatorId, externalId: row.external_id })));
}

export async function syncConnectionRow(row) {
  const operatorId = assertOperatorId(row.code);
  const cfg = { ...(row.config || {}) };
  assertEdoCredentials(operatorId, cfg);
  const adapter = getEdoAdapter(operatorId);
  const profileId = Number(row.profile_id);
  const organizationId = Number(row.organization_id);
  const batch = await adapter.fetchIncoming(cfg, cfg.sync_cursor || null);
  if (batch.boxId && !cfg.box_id) cfg.box_id = batch.boxId;
  const known = await existingKeys(profileId, organizationId, operatorId);
  let inserted = 0;
  let skipped = 0;
  const errors = [];
  for (const doc of batch.documents || []) {
    const key = documentKey({ ...doc, operator: operatorId });
    if (!key || known.has(key)) {
      skipped += 1;
      continue;
    }
    known.add(key);
    try {
      let xmlText = doc.xmlText || '';
      let pdfBuffer = doc.pdfBuffer || null;
      if (!xmlText && !pdfBuffer && adapter.downloadContent) {
        const file = await adapter.downloadContent({ ...cfg, box_id: cfg.box_id }, doc);
        xmlText = file?.xmlText || '';
        pdfBuffer = file?.pdfBuffer || null;
      }
      let enriched = doc;
      if (!doc.counterpartyInn && adapter.resolveCounterparty) {
        const party = await adapter.resolveCounterparty({ ...cfg, box_id: cfg.box_id }, doc);
        if (party) enriched = { ...doc, ...party };
      }
      const saved = await saveIncomingDocument({
        profileId,
        organizationId,
        operatorId,
        doc: enriched,
        xmlText,
        pdfBuffer,
      });
      if (saved.inserted) inserted += 1;
      else skipped += 1;
    } catch (err) {
      errors.push(`${doc.externalId}: ${err.message}`);
      logger.warn('[EDO] document skipped', {
        operator: operatorId,
        externalId: doc.externalId,
        message: err.message,
      });
    }
  }
  const lastError = errors.length ? errors.slice(0, 3).join('; ') : null;
  await persistConnectionConfig(row, {
    ...cfg,
    sync_cursor: batch.nextCursor || cfg.sync_cursor || null,
    last_sync_at: new Date().toISOString(),
    last_error: lastError,
    box_id: cfg.box_id || null,
  });
  return {
    operator: operatorId,
    inserted,
    skipped,
    fetched: (batch.documents || []).length,
    error: lastError,
  };
}

export async function syncOrganization(profileId, organizationId, operatorCode = null) {
  const ids = operatorCode
    ? [assertOperatorId(operatorCode)]
    : Object.keys(EDO_OPERATORS);
  const results = [];
  for (const operatorId of ids) {
    try {
      const row = await loadConnectionRow(operatorId, profileId, organizationId);
      if (row.is_active === false || row.config?.is_active === false) {
        results.push({ operator: operatorId, inserted: 0, skipped: 0, error: 'Подключение выключено' });
        continue;
      }
      results.push(await syncConnectionRow(row));
    } catch (err) {
      results.push({ operator: operatorId, inserted: 0, skipped: 0, error: err.message });
    }
  }
  return { results };
}

export async function testOrganizationConnection(operatorCode, { profileId, organizationId }) {
  const operatorId = assertOperatorId(operatorCode);
  const row = await loadConnectionRow(operatorId, profileId, organizationId);
  const cfg = { ...(row.config || {}) };
  assertEdoCredentials(operatorId, cfg);
  const adapter = getEdoAdapter(operatorId);
  try {
    const result = await adapter.testConnection(cfg);
    const patch = {
      last_test_at: new Date().toISOString(),
      last_test_ok: true,
      last_test_message: result.message || 'Подключение установлено',
      last_error: null,
    };
    if (result.boxId && !cfg.box_id) patch.box_id = result.boxId;
    await persistConnectionConfig(row, patch);
    return { ok: true, message: patch.last_test_message, boxId: result.boxId || cfg.box_id || null };
  } catch (err) {
    await persistConnectionConfig(row, {
      last_test_at: new Date().toISOString(),
      last_test_ok: false,
      last_test_message: err.message,
      last_error: err.message,
    });
    return { ok: false, message: err.message };
  }
}

export async function syncAllEdoConnections() {
  if (running) return { skipped: true, reason: 'previous run still active' };
  running = true;
  const summary = [];
  try {
    const rows = await listActiveConnections();
    for (const row of rows) {
      try {
        summary.push({
          profileId: row.profile_id,
          organizationId: row.organization_id,
          ...(await syncConnectionRow(row)),
        });
      } catch (err) {
        logger.warn('[EDO] connection sync failed', {
          id: row.id,
          code: row.code,
          message: err.message,
        });
        try {
          await persistConnectionConfig(row, {
            last_sync_at: new Date().toISOString(),
            last_error: err.message,
          });
        } catch (saveErr) {
          logger.warn('[EDO] failed to store sync error', { message: saveErr.message });
        }
        summary.push({
          profileId: row.profile_id,
          organizationId: row.organization_id,
          operator: assertOperatorId(row.code),
          inserted: 0,
          error: err.message,
        });
      }
    }
    return { skipped: false, connections: summary.length, summary };
  } finally {
    running = false;
  }
}

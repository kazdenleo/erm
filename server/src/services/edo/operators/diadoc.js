import {
  dotNetTicksDaysAgo,
  edoError,
  normalizeDocType,
  toIsoDate,
  toMoney,
  trimBaseUrl,
} from '../../../utils/edo.js';
import { decodeXmlBuffer } from '../parseUpdXml.js';
import { asArray, edoRequest, failBody, pick } from './http.js';

const TYPE_MAP = {
  UniversalTransferDocument: 'upd',
  UniversalTransferDocumentRevision: 'upd',
  UniversalCorrectionDocument: 'ukd',
  UniversalCorrectionDocumentRevision: 'ukd',
  Invoice: 'invoice',
  InvoiceRevision: 'invoice',
  XmlAcceptanceCertificate: 'act',
  AcceptanceCertificate: 'act',
  XmlTorg12: 'act',
  Torg12: 'act',
  ProformaInvoice: 'invoice',
};

const tokenCache = new Map();

function baseUrl(cfg) {
  return trimBaseUrl(cfg?.api_url, 'https://diadoc-api.kontur.ru');
}

function diadocApiClientId(cfg) {
  return String(cfg?.client_secret || cfg?.api_client_id || '').trim();
}

function authHeader(clientId, token) {
  const id = String(clientId || '').trim();
  if (!token) return `DiadocAuth ddauth_api_client_id=${id}`;
  // Токен — base64 с «+/=». Кодировать его нельзя: Диадок отвечает Invalid auth token.
  return `DiadocAuth ddauth_api_client_id=${id},ddauth_token=${String(token).trim()}`;
}

async function authenticate(cfg) {
  const apiClientId = diadocApiClientId(cfg);
  const key = `${apiClientId}:${cfg.login}`;
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.token;
  const url = `${baseUrl(cfg)}/V3/Authenticate?type=password`;
  const res = await edoRequest(url, {
    method: 'POST',
    headers: {
      Authorization: authHeader(apiClientId),
      'Content-Type': 'application/json',
    },
    body: { login: cfg.login, password: cfg.password },
  });
  if (!res.ok) {
    throw edoError(`Диадок отклонил вход: ${failBody(res, 'проверьте ключ интегратора, логин и пароль')}`);
  }
  let token = String(res.text || '').trim();
  if (token.startsWith('"') && token.endsWith('"')) {
    try {
      token = JSON.parse(token);
    } catch {
      token = token.slice(1, -1);
    }
  }
  if (!token || token.startsWith('<') || token.startsWith('{')) {
    throw edoError('Диадок не вернул токен. Если кабинет пускает только по сертификату, вход по паролю недоступен.');
  }
  tokenCache.set(key, { token, exp: Date.now() + 20 * 60 * 1000 });
  return token;
}

async function authorized(cfg, method, path, extra = {}) {
  const token = await authenticate(cfg);
  const url = path.startsWith('http') ? path : `${baseUrl(cfg)}${path}`;
  const res = await edoRequest(url, {
    method,
    headers: {
      Accept: 'application/json',
      Authorization: authHeader(diadocApiClientId(cfg), token),
      ...(extra.headers || {}),
    },
    body: extra.body,
  });
  return res;
}

function mapDocument(row) {
  const messageId = String(pick(row, 'MessageId', 'messageId') || '');
  const entityId = String(pick(row, 'EntityId', 'entityId') || '');
  const typeName = String(pick(row, 'DocumentType', 'documentType') || '');
  const meta = row.UniversalTransferDocumentMetadata
    || row.UniversalCorrectionDocumentMetadata
    || row.InvoiceMetadata
    || {};
  const ticks = pick(row, 'DeliveryTimestampTicks', 'CreationTimestampTicks', 'LastModificationTimestampTicks');
  return {
    operator: 'diadoc',
    externalId: messageId && entityId ? `${messageId}:${entityId}` : (messageId || entityId),
    docType: normalizeDocType(TYPE_MAP[typeName] || 'other'),
    docNumber: pick(row, 'DocumentNumber', 'documentNumber') || pick(meta, 'DocumentNumber', 'OriginalDocumentNumber') || null,
    docDate: toIsoDate(pick(row, 'DocumentDate', 'documentDate') || pick(meta, 'DocumentDate')),
    totalSum: toMoney(pick(meta, 'Total', 'total') || pick(row, 'Total')),
    vatSum: toMoney(pick(meta, 'Vat', 'vat')),
    counterpartyName: null,
    counterpartyInn: null,
    counterpartyKpp: null,
    rawMeta: {
      documentType: typeName,
      messageId,
      entityId,
      counteragentBoxId: pick(row, 'CounteragentBoxId', 'counteragentBoxId') || null,
      indexKey: pick(row, 'IndexKey', 'indexKey') || null,
      ticks: ticks != null ? String(ticks) : null,
      title: pick(row, 'Title', 'title') || null,
    },
  };
}

async function loadOrganizations(cfg) {
  const res = await authorized(cfg, 'GET', '/GetMyOrganizations');
  if (!res.ok) throw edoError(`Диадок не отдал организации: ${failBody(res)}`);
  const orgs = asArray(res.json?.Organizations || res.json?.organizations);
  if (!orgs.length) throw edoError('В Диадоке нет организаций у этого логина');
  return orgs;
}

function firstBox(org) {
  const boxes = asArray(org?.Boxes || org?.boxes);
  return boxes[0] || null;
}

function resolveBoxId(cfg, orgs) {
  const wanted = String(cfg.box_id || '').trim();
  if (wanted) return { boxId: wanted, org: orgs[0] };
  const org = orgs[0];
  const box = firstBox(org);
  const boxId = pick(box, 'BoxId', 'boxId');
  if (!boxId) throw edoError('У организации Диадок нет ящика');
  return { boxId: String(boxId), org };
}

function parseCursor(cursor) {
  const s = String(cursor || '').trim();
  if (s.startsWith('idx:')) return { afterIndexKey: s.slice(4), ticks: null };
  if (s.startsWith('ticks:')) return { afterIndexKey: null, ticks: s.slice(6) };
  if (/^\d{10,}$/.test(s)) return { afterIndexKey: null, ticks: s };
  return { afterIndexKey: null, ticks: dotNetTicksDaysAgo(30) };
}

export const diadocOperator = {
  id: 'diadoc',

  async testConnection(cfg) {
    const orgs = await loadOrganizations(cfg);
    const { boxId, org } = resolveBoxId(cfg, orgs);
    const name = pick(org, 'ShortName', 'FullName', 'shortName', 'fullName') || 'Диадок';
    const inn = String(pick(org, 'Inn', 'inn') || '').replace(/\D/g, '').slice(0, 12);
    return {
      ok: true,
      message: `Диадок: ${name}${inn ? `, ИНН ${inn}` : ''}`,
      boxId,
      inn: inn || null,
      title: name,
    };
  },

  async fetchIncoming(cfg, cursor) {
    const orgs = await loadOrganizations(cfg);
    const { boxId } = resolveBoxId(cfg, orgs);
    const parsed = parseCursor(cursor);
    const params = new URLSearchParams({
      boxId: String(boxId),
      filterCategory: 'Any.Inbound',
      count: '100',
      sortDirection: 'Ascending',
    });
    if (parsed.afterIndexKey) params.set('afterIndexKey', parsed.afterIndexKey);
    else if (parsed.ticks) params.set('timestampFromTicks', parsed.ticks);

    const res = await authorized(cfg, 'GET', `/V3/GetDocuments?${params.toString()}`);
    if (!res.ok) throw edoError(`Диадок не отдал список документов: ${failBody(res)}`);
    const rows = asArray(res.json?.Documents || res.json?.documents);
    const documents = rows.map(mapDocument).filter((d) => d.externalId).map((doc) => ({
      ...doc,
      rawMeta: { ...doc.rawMeta, boxId: String(boxId) },
    }));
    const last = rows[rows.length - 1];
    let nextCursor = cursor || `ticks:${parsed.ticks || dotNetTicksDaysAgo(30)}`;
    const indexKey = last ? pick(last, 'IndexKey', 'indexKey') : null;
    const ticks = last ? pick(last, 'DeliveryTimestampTicks', 'CreationTimestampTicks') : null;
    if (res.json?.HasMoreResults && indexKey) nextCursor = `idx:${indexKey}`;
    else if (ticks) nextCursor = `ticks:${ticks}`;
    else if (!cursor) nextCursor = `ticks:${dotNetTicksDaysAgo(0)}`;
    return { documents, nextCursor, boxId };
  },

  async downloadContent(cfg, doc) {
    const boxId = String(cfg.box_id || doc?.rawMeta?.boxId || '').trim();
    const messageId = doc?.rawMeta?.messageId;
    const entityId = doc?.rawMeta?.entityId;
    if (!boxId || !messageId || !entityId) {
      return { xmlText: '', pdfBuffer: null };
    }
    const params = new URLSearchParams({
      boxId,
      messageId: String(messageId),
      entityId: String(entityId),
    });
    const res = await authorized(cfg, 'GET', `/V4/GetEntityContent?${params.toString()}`, {
      headers: { Accept: '*/*' },
    });
    if (!res.ok) {
      throw edoError(`Диадок не отдал файл документа: ${failBody(res)}`);
    }
    return splitContent(res);
  },

  async resolveCounterparty(cfg, doc) {
    const counteragentBoxId = doc?.rawMeta?.counteragentBoxId;
    const boxId = String(cfg.box_id || '').trim();
    if (!counteragentBoxId || !boxId) return null;
    const params = new URLSearchParams({
      myBoxId: boxId,
      counteragentBoxId: String(counteragentBoxId),
    });
    const res = await authorized(cfg, 'GET', `/V3/GetCounteragent?${params.toString()}`);
    if (!res.ok) return null;
    const org = res.json?.Organization || res.json?.organization || res.json || {};
    const inn = String(pick(org, 'Inn', 'inn') || '').replace(/\D/g, '').slice(0, 12);
    const kpp = String(pick(org, 'Kpp', 'kpp') || '').replace(/\D/g, '').slice(0, 9);
    const name = pick(org, 'FullName', 'ShortName', 'fullName', 'shortName') || null;
    if (!inn && !name) return null;
    return {
      counterpartyInn: inn || null,
      counterpartyKpp: kpp || null,
      counterpartyName: name,
    };
  },
};

function splitContent(res) {
  const buf = res.buffer || Buffer.alloc(0);
  const ct = String(res.contentType || '').toLowerCase();
  if (ct.includes('pdf') || buf.slice(0, 5).toString('utf8') === '%PDF-') {
    return { xmlText: '', pdfBuffer: buf };
  }
  const xmlText = decodeXmlBuffer(buf);
  if (xmlText.includes('<')) return { xmlText, pdfBuffer: null };
  return { xmlText: '', pdfBuffer: buf.length ? buf : null };
}

import {
  daysAgoIso,
  edoError,
  normalizeDocType,
  toIsoDate,
  toMoney,
  trimBaseUrl,
} from '../../../utils/edo.js';
import { decodeXmlBuffer } from '../parseUpdXml.js';
import { edoRequest, failBody, findArray, pick } from './http.js';

const tokenCache = new Map();

function base(cfg) {
  return trimBaseUrl(cfg?.api_url, 'https://api.astral.ru');
}

function mapType(value) {
  const s = String(value || '').toLowerCase();
  if (s.includes('ukd') || s.includes('укд')) return 'ukd';
  if (s.includes('invoice') || s.includes('счет')) return 'invoice';
  if (s.includes('act') || s.includes('акт')) return 'act';
  if (s.includes('upd') || s.includes('упд')) return 'upd';
  return 'other';
}

async function accessToken(cfg) {
  if (String(cfg.api_key || '').trim()) return String(cfg.api_key).trim();
  const key = `${base(cfg)}:${cfg.login}`;
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.token;
  const paths = [
    `${base(cfg)}/api/v1/auth/login`,
    `${base(cfg)}/api/auth/login`,
  ];
  let last = 'метод входа не найден';
  for (const url of paths) {
    const res = await edoRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { login: cfg.login, password: cfg.password, username: cfg.login },
    });
    if (res.status === 404) {
      last = failBody(res, last);
      continue;
    }
    if (!res.ok) {
      throw edoError(`Астрал отклонил вход: ${failBody(res, 'проверьте адрес API, логин и пароль. Кабинет только по сертификату сюда не подключается.')}`);
    }
    const token = pick(res.json || {}, 'token', 'accessToken', 'access_token', 'sessionToken')
      || pick(res.json?.result || {}, 'token', 'accessToken');
    if (!token) throw edoError('Астрал ответил без токена. Укажите API-ключ из кабинета или другой адрес API.');
    tokenCache.set(key, { token: String(token), exp: Date.now() + 20 * 60 * 1000 });
    return String(token);
  }
  throw edoError(`Астрал: ${last}. Укажите адрес API из кабинета Астрал.ЭДО.`);
}

function headers(token) {
  return { Authorization: `Bearer ${token}` };
}

function mapDocument(row) {
  const id = String(pick(row, 'id', 'Id', 'documentId', 'uuid', 'externalId') || '');
  const party = row.sender || row.counterparty || row.contractor || row.Контрагент || {};
  const inn = String(pick(party, 'inn', 'Inn', 'ИНН') || pick(row, 'senderInn', 'inn') || '').replace(/\D/g, '').slice(0, 12);
  const kpp = String(pick(party, 'kpp', 'Kpp', 'КПП') || '').replace(/\D/g, '').slice(0, 9);
  return {
    operator: 'astral',
    externalId: id,
    docType: normalizeDocType(mapType(pick(row, 'type', 'documentType', 'docType', 'Тип'))),
    docNumber: pick(row, 'number', 'docNumber', 'Номер') || null,
    docDate: toIsoDate(pick(row, 'date', 'docDate', 'Дата')),
    totalSum: toMoney(pick(row, 'total', 'sum', 'amount', 'Сумма')),
    vatSum: toMoney(pick(row, 'vat')),
    counterpartyName: pick(party, 'name', 'fullName', 'Название') || pick(row, 'senderName', 'counterpartyName') || null,
    counterpartyInn: inn || null,
    counterpartyKpp: kpp || null,
    rawMeta: {
      xmlUrl: pick(row, 'xmlUrl', 'contentUrl', 'fileUrl') || null,
      pdfUrl: pick(row, 'pdfUrl') || null,
    },
  };
}

async function fetchList(cfg, token, from) {
  const paths = [
    `${base(cfg)}/api/v1/edo/documents?direction=inbox&modifiedFrom=${encodeURIComponent(from)}`,
    `${base(cfg)}/api/edo/documents/incoming?dateFrom=${encodeURIComponent(from)}`,
    `${base(cfg)}/api/v1/documents?direction=in&updatedFrom=${encodeURIComponent(from)}`,
  ];
  let last = null;
  for (const url of paths) {
    const res = await edoRequest(url, { headers: headers(token) });
    if (res.status === 404) {
      last = res;
      continue;
    }
    if (!res.ok) throw edoError(`Астрал не отдал входящие: ${failBody(res)}`);
    return res.json || {};
  }
  throw edoError(`Астрал не нашёл метод списка документов: ${failBody(last, 'укажите адрес API из кабинета')}`);
}

export const astralOperator = {
  id: 'astral',

  async testConnection(cfg) {
    const token = await accessToken(cfg);
    try {
      await fetchList(cfg, token, daysAgoIso(7));
    } catch (err) {
      if (String(cfg.api_key || '').trim() && /не нашёл метод/i.test(err.message)) throw err;
      if (/не нашёл метод/i.test(err.message)) throw err;
      throw err;
    }
    return { ok: true, message: 'Астрал.ЭДО отвечает' };
  },

  async fetchIncoming(cfg, cursor) {
    const token = await accessToken(cfg);
    const from = String(cursor || '').startsWith('date:')
      ? cursor.slice(5, 15)
      : daysAgoIso(30);
    const payload = await fetchList(cfg, token, from);
    const rows = findArray(payload, ['documents', 'items', 'data', 'result', 'Documents']);
    const documents = rows.map(mapDocument).filter((d) => d.externalId);
    return { documents, nextCursor: `date:${daysAgoIso(1)}` };
  },

  async downloadContent(cfg, doc) {
    const token = await accessToken(cfg);
    const id = doc?.externalId;
    const urls = [
      doc?.rawMeta?.xmlUrl,
      doc?.rawMeta?.pdfUrl,
      id ? `${base(cfg)}/api/v1/edo/documents/${encodeURIComponent(id)}` : null,
      id ? `${base(cfg)}/api/edo/documents/${encodeURIComponent(id)}/content` : null,
    ].filter(Boolean);
    let lastError = '';
    for (const url of urls) {
      const res = await edoRequest(String(url), { headers: headers(token) });
      if (!res.ok) {
        lastError = failBody(res);
        continue;
      }
      const split = splitPayload(res);
      if (split.xmlText || split.pdfBuffer) return split;
    }
    if (lastError) throw edoError(`Астрал не отдал файл: ${lastError}`);
    return { xmlText: '', pdfBuffer: null };
  },
};

function splitPayload(res) {
  const json = res.json;
  if (json && typeof json === 'object') {
    const b64 = pick(json, 'content', 'xml', 'file', 'data', 'body');
    if (typeof b64 === 'string' && b64.includes('<')) return { xmlText: b64, pdfBuffer: null };
    if (typeof b64 === 'string' && b64.length > 40) {
      const buf = Buffer.from(b64, 'base64');
      if (buf.slice(0, 5).toString('utf8') === '%PDF-') return { xmlText: '', pdfBuffer: buf };
      const text = decodeXmlBuffer(buf);
      if (text.includes('<')) return { xmlText: text, pdfBuffer: null };
    }
    const nested = json.document || json.data;
    if (nested && nested !== json) {
      const again = splitPayload({ json: nested, buffer: Buffer.alloc(0) });
      if (again.xmlText || again.pdfBuffer) return again;
    }
  }
  const buf = res.buffer || Buffer.alloc(0);
  if (buf.slice(0, 5).toString('utf8') === '%PDF-') return { xmlText: '', pdfBuffer: buf };
  const text = decodeXmlBuffer(buf);
  if (text.includes('<')) return { xmlText: text, pdfBuffer: null };
  return { xmlText: '', pdfBuffer: null };
}

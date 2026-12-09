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
  return trimBaseUrl(cfg?.api_url, 'https://api-invoice.taxcom.ru');
}

function mapType(value) {
  const s = String(value || '').toLowerCase();
  if (s.includes('ukd') || s.includes('укд') || s.includes('коррект')) return 'ukd';
  if (s.includes('invoice') || s.includes('счет')) return 'invoice';
  if (s.includes('act') || s.includes('акт')) return 'act';
  if (s.includes('upd') || s.includes('упд') || s.includes('torg') || s.includes('наклад')) return 'upd';
  return 'other';
}

async function login(cfg) {
  const key = `${cfg.integrator_id}:${cfg.login}:${base(cfg)}`;
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.token;
  const paths = [`${base(cfg)}/v1.3/API/Login`, `${base(cfg)}/API/Login`];
  let last = 'Такском не открыл сессию';
  for (const url of paths) {
    const res = await edoRequest(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        login: cfg.login,
        password: cfg.password,
        integratorId: cfg.integrator_id,
        Login: cfg.login,
        Password: cfg.password,
        IntegratorId: cfg.integrator_id,
      },
    });
    if (res.status === 404) {
      last = failBody(res, 'метод входа не найден');
      continue;
    }
    if (!res.ok) {
      throw edoError(`Такском отклонил вход: ${failBody(res, 'проверьте идентификатор интегратора, логин и пароль. Кабинет только по сертификату сюда не подключается.')}`);
    }
    const token = pick(res.json || {}, 'sessionToken', 'token', 'SessionToken', 'Token', 'accessToken')
      || (typeof res.json?.result === 'string' ? res.json.result : '');
    if (!token) {
      throw edoError('Такском ответил без токена сессии. Если кабинет пускает только по сертификату, вход по паролю недоступен.');
    }
    tokenCache.set(key, { token: String(token), exp: Date.now() + 20 * 60 * 1000 });
    return String(token);
  }
  throw edoError(`Такском: ${last}. Проверьте адрес API в кабинете интегратора.`);
}

function authHeaders(token) {
  return { Authorization: `Bearer ${token}` };
}

function mapDocument(row) {
  const id = String(pick(row, 'id', 'Id', 'messageId', 'MessageId', 'externalId', 'Идентификатор') || '');
  const party = row.sender || row.Sender || row.counterparty || row.Counterparty || row.Контрагент || {};
  const inn = String(pick(party, 'inn', 'Inn', 'ИНН') || pick(row, 'senderInn', 'inn') || '').replace(/\D/g, '').slice(0, 12);
  const kpp = String(pick(party, 'kpp', 'Kpp', 'КПП') || '').replace(/\D/g, '').slice(0, 9);
  return {
    operator: 'taxcom',
    externalId: id,
    docType: normalizeDocType(mapType(pick(row, 'documentType', 'type', 'Type', 'Тип', 'regulation'))),
    docNumber: pick(row, 'number', 'Number', 'docNumber', 'Номер') || null,
    docDate: toIsoDate(pick(row, 'date', 'Date', 'docDate', 'Дата')),
    totalSum: toMoney(pick(row, 'total', 'sum', 'Total', 'Sum', 'Сумма')),
    vatSum: toMoney(pick(row, 'vat', 'Vat')),
    counterpartyName: pick(party, 'name', 'Name', 'Название', 'fullName') || pick(row, 'senderName') || null,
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
    `${base(cfg)}/v1.3/API/GetMessageList?direction=Incoming&dateFrom=${encodeURIComponent(from)}`,
    `${base(cfg)}/API/GetList?direction=1&minDate=${encodeURIComponent(from)}`,
  ];
  let last = null;
  for (const url of paths) {
    const res = await edoRequest(url, { headers: authHeaders(token) });
    if (res.status === 404) {
      last = res;
      continue;
    }
    if (!res.ok) throw edoError(`Такском не отдал входящие: ${failBody(res)}`);
    return res.json || {};
  }
  throw edoError(`Такском не нашёл метод списка документов: ${failBody(last, 'укажите адрес API из кабинета')}`);
}

export const taxcomOperator = {
  id: 'taxcom',

  async testConnection(cfg) {
    await login(cfg);
    return { ok: true, message: 'Сессия Такском открыта' };
  },

  async fetchIncoming(cfg, cursor) {
    const token = await login(cfg);
    const from = String(cursor || '').startsWith('date:')
      ? cursor.slice(5, 15)
      : (cursor && /^\d{4}-\d{2}-\d{2}/.test(String(cursor)) ? String(cursor).slice(0, 10) : daysAgoIso(30));
    const payload = await fetchList(cfg, token, from);
    const rows = findArray(payload, ['documents', 'Documents', 'messages', 'Messages', 'items', 'Items', 'Документ']);
    const documents = rows.map(mapDocument).filter((d) => d.externalId);
    return { documents, nextCursor: `date:${daysAgoIso(1)}` };
  },

  async downloadContent(cfg, doc) {
    const token = await login(cfg);
    const id = doc?.externalId;
    const direct = doc?.rawMeta?.xmlUrl || doc?.rawMeta?.pdfUrl;
    const urls = [
      direct,
      id ? `${base(cfg)}/v1.3/API/GetMessage?messageId=${encodeURIComponent(id)}` : null,
      id ? `${base(cfg)}/API/GetMessage?messageId=${encodeURIComponent(id)}` : null,
    ].filter(Boolean);
    let lastError = '';
    for (const url of urls) {
      const res = await edoRequest(String(url), { headers: authHeaders(token) });
      if (!res.ok) {
        lastError = failBody(res);
        continue;
      }
      const split = splitPayload(res);
      if (split.xmlText || split.pdfBuffer) return split;
    }
    if (lastError) throw edoError(`Такском не отдал файл: ${lastError}`);
    return { xmlText: '', pdfBuffer: null };
  },
};

function splitPayload(res) {
  const json = res.json;
  if (json && typeof json === 'object') {
    const b64 = pick(json, 'content', 'xml', 'file', 'data', 'Content', 'Xml');
    const pdfB64 = pick(json, 'pdf', 'pdfContent');
    if (typeof b64 === 'string' && b64.length > 40 && !b64.trim().startsWith('<')) {
      const buf = Buffer.from(b64, 'base64');
      const text = decodeXmlBuffer(buf);
      if (text.includes('<')) return { xmlText: text, pdfBuffer: pdfB64 ? Buffer.from(String(pdfB64), 'base64') : null };
    }
    if (typeof b64 === 'string' && b64.includes('<')) {
      return { xmlText: b64, pdfBuffer: pdfB64 ? Buffer.from(String(pdfB64), 'base64') : null };
    }
  }
  const buf = res.buffer || Buffer.alloc(0);
  if (buf.slice(0, 5).toString('utf8') === '%PDF-') return { xmlText: '', pdfBuffer: buf };
  const text = decodeXmlBuffer(buf);
  if (text.includes('<')) return { xmlText: text, pdfBuffer: null };
  return { xmlText: '', pdfBuffer: null };
}

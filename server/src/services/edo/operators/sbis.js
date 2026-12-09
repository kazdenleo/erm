import {
  daysAgoIso,
  edoError,
  formatRuDate,
  normalizeDocType,
  toIsoDate,
  toMoney,
  trimBaseUrl,
} from '../../../utils/edo.js';
import { decodeXmlBuffer } from '../parseUpdXml.js';
import { asArray, edoRequest, failBody, pick } from './http.js';

const sessionCache = new Map();

function roots(cfg) {
  const base = trimBaseUrl(cfg?.api_url, 'https://online.sbis.ru');
  return {
    auth: `${base}/auth/service/`,
    service: `${base}/service/?srv=1`,
  };
}

function mapType(value) {
  const s = String(value || '').toLowerCase();
  if (s.includes('укд') || s.includes('корр') || s.includes('ukd')) return 'ukd';
  if (s.includes('счет') && !s.includes('фактур')) return 'invoice';
  if (s.includes('акт')) return 'act';
  if (s.includes('упд') || s.includes('счф') || s.includes('наклад') || s.includes('отгр') || s.includes('фактур')) {
    return 'upd';
  }
  return 'other';
}

function isIncoming(doc) {
  const dir = String(pick(doc, 'Направление', 'Direction') || '').toLowerCase();
  if (!dir) return true;
  return dir.includes('вход');
}

async function authenticate(cfg) {
  const key = `${cfg.login}:${cfg.app_client_id || ''}`;
  const hit = sessionCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.session;
  const param = { Логин: cfg.login, Пароль: cfg.password };
  if (cfg.app_client_id) param.ИдентификаторПриложения = cfg.app_client_id;
  const { auth } = roots(cfg);
  const res = await edoRequest(auth, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: {
      jsonrpc: '2.0',
      method: 'СБИС.Аутентифицировать',
      params: { Параметр: param },
      id: 1,
    },
  });
  if (!res.ok) throw edoError(`СБИС не ответил на вход: ${failBody(res)}`);
  if (res.json?.error) {
    const msg = res.json.error.message || res.json.error.details || 'ошибка входа';
    throw edoError(`СБИС отклонил вход: ${msg}`);
  }
  const session = typeof res.json?.result === 'string' ? res.json.result : '';
  if (!session) {
    throw edoError('СБИС не открыл сессию. Если кабинет требует сертификат или идентификатор приложения, укажите его или войдите по паролю.');
  }
  sessionCache.set(key, { session, exp: Date.now() + 20 * 60 * 1000 });
  return session;
}

async function rpc(cfg, method, params) {
  const session = await authenticate(cfg);
  const { service } = roots(cfg);
  const res = await edoRequest(service, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-SBISSessionID': session,
    },
    body: { jsonrpc: '2.0', method, params, id: 1 },
  });
  if (!res.ok) throw edoError(`СБИС: ${failBody(res)}`);
  if (res.json?.error) {
    const msg = res.json.error.message || 'ошибка метода';
    throw edoError(`СБИС ${method}: ${msg}`);
  }
  return res.json?.result;
}

function counterpartyOf(doc) {
  const cp = doc?.Контрагент || doc?.Counterparty || {};
  const inn = String(pick(cp, 'ИНН', 'Inn', 'inn') || doc?.ИНН || '').replace(/\D/g, '').slice(0, 12);
  const kpp = String(pick(cp, 'КПП', 'Kpp', 'kpp') || '').replace(/\D/g, '').slice(0, 9);
  const name = pick(cp, 'Название', 'СвЮЛ', 'НаимОрг', 'Name') || pick(doc, 'КонтрагентНазвание') || null;
  const legalName = name && typeof name === 'object'
    ? (name.НаимОрг || name.Название || null)
    : name;
  return {
    counterpartyInn: inn || null,
    counterpartyKpp: kpp || null,
    counterpartyName: legalName ? String(legalName) : null,
  };
}

function mapDocument(doc) {
  const id = String(pick(doc, 'Идентификатор', 'ИдентификаторДокумента', 'Id') || '');
  const events = asArray(doc?.Событие || doc?.События);
  const eventId = events.map((ev) => pick(ev, 'Идентификатор', 'Id')).filter(Boolean).pop() || null;
  const party = counterpartyOf(doc);
  return {
    operator: 'sbis',
    externalId: id,
    docType: normalizeDocType(mapType(pick(doc, 'Тип', 'Название', 'Type'))),
    docNumber: pick(doc, 'Номер', 'Number') || null,
    docDate: toIsoDate(pick(doc, 'Дата', 'Date')),
    totalSum: toMoney(pick(doc, 'Сумма', 'Sum')),
    vatSum: null,
    ...party,
    rawMeta: {
      type: pick(doc, 'Тип', 'Type') || null,
      eventId: eventId ? String(eventId) : null,
      direction: pick(doc, 'Направление') || null,
    },
  };
}

function sbisDateTime(isoDate) {
  const ru = formatRuDate(isoDate || daysAgoIso(30));
  return `${ru} 00.00.00`;
}

export const sbisOperator = {
  id: 'sbis',

  async testConnection(cfg) {
    await authenticate(cfg);
    return { ok: true, message: 'Сессия СБИС открыта' };
  },

  async fetchIncoming(cfg, cursor) {
    const raw = String(cursor || '');
    const filter = {
      Навигация: { РазмерСтраницы: '50' },
    };
    if (raw.startsWith('evt:') && raw.length > 4) {
      filter.ИдентификаторСобытия = raw.slice(4);
    } else {
      const date = raw.startsWith('date:') ? raw.slice(5, 15) : daysAgoIso(30);
      filter.ДатаВремяС = sbisDateTime(date);
    }
    let result;
    try {
      result = await rpc(cfg, 'СБИС.СписокИзменений', { Фильтр: filter });
    } catch (err) {
      const date = daysAgoIso(30);
      result = await rpc(cfg, 'СБИС.СписокДокументов', {
        Фильтр: {
          ДатаС: formatRuDate(date),
          ДатаПо: formatRuDate(daysAgoIso(0)),
          Направление: 'Входящий',
          Навигация: { РазмерСтраницы: '50', Страница: '0' },
        },
      });
      if (!result) throw err;
    }
    const rows = asArray(result?.Документ || result?.Документы || result);
    const documents = rows.filter(isIncoming).map(mapDocument).filter((d) => d.externalId);
    const navEvent = pick(result?.Навигация || {}, 'ИдентификаторСобытия');
    const lastEvent = [...documents].reverse().map((d) => d.rawMeta?.eventId).find(Boolean) || navEvent;
    const nextCursor = lastEvent ? `evt:${lastEvent}` : `date:${daysAgoIso(0)}`;
    return { documents, nextCursor };
  },

  async downloadContent(cfg, doc) {
    const id = doc?.externalId;
    if (!id) return { xmlText: '', pdfBuffer: null };
    const result = await rpc(cfg, 'СБИС.ПрочитатьДокумент', {
      Документ: { Идентификатор: id },
    });
    const full = result?.Документ || result || {};
    const attachments = asArray(full.Вложение || full.Вложения);
    let xmlText = '';
    let pdfBuffer = null;
    for (const att of attachments) {
      const file = att?.Файл || att || {};
      const name = String(pick(file, 'Имя', 'Name') || pick(att, 'Название', 'Тип') || '');
      const b64 = pick(file, 'ДвоичныеДанные', 'ДвоичныеДанныеBase64', 'Base64');
      const link = pick(file, 'Ссылка', 'Link');
      let buf = null;
      if (b64) {
        buf = Buffer.from(String(b64), 'base64');
      } else if (link) {
        const session = await authenticate(cfg);
        const res = await edoRequest(String(link), {
          headers: { 'X-SBISSessionID': session },
        });
        if (res.ok) buf = res.buffer;
      }
      if (!buf || !buf.length) continue;
      const lower = name.toLowerCase();
      const head = buf.slice(0, 5).toString('utf8');
      if (lower.endsWith('.pdf') || head === '%PDF-') {
        pdfBuffer = buf;
      } else if (lower.endsWith('.xml') || buf.slice(0, 200).toString('utf8').includes('<')) {
        xmlText = decodeXmlBuffer(buf);
      } else if (!xmlText) {
        const text = decodeXmlBuffer(buf);
        if (text.includes('<Файл') || text.includes('<Документ')) xmlText = text;
      }
    }
    return { xmlText, pdfBuffer };
  },
};

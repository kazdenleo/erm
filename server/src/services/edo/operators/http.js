import fetch from 'node-fetch';
import { edoError } from '../../../utils/edo.js';

const DEFAULT_TIMEOUT_MS = 30000;

export async function edoRequest(url, {
  method = 'GET',
  headers = {},
  body,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json, application/xml, text/xml, */*',
        ...headers,
      },
      body: body == null
        ? undefined
        : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)),
      signal: ctrl.signal,
    });
    const buffer = Buffer.from(await res.arrayBuffer());
    const text = buffer.toString('utf8');
    let json = null;
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        json = JSON.parse(trimmed);
      } catch {
        json = null;
      }
    }
    return {
      ok: res.ok,
      status: res.status,
      buffer,
      text,
      json,
      contentType: res.headers.get('content-type') || '',
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw edoError('Оператор ЭДО не ответил вовремя', 504);
    }
    throw edoError(err?.message || 'Нет связи с оператором ЭДО', 502);
  } finally {
    clearTimeout(timer);
  }
}

export function failBody(res, fallback) {
  const msg = res?.json?.message
    || res?.json?.Message
    || res?.json?.error
    || res?.json?.Error?.Message
    || res?.json?.error?.message
    || String(res?.text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return msg || fallback || `HTTP ${res?.status || 0}`;
}

export function pick(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of keys) {
    if (obj[key] != null && obj[key] !== '') return obj[key];
  }
  return null;
}

export function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value == null || value === '') return [];
  return [value];
}

export function findArray(payload, keys) {
  if (!payload || typeof payload !== 'object') return [];
  for (const key of keys) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  if (payload.result && typeof payload.result === 'object') {
    return findArray(payload.result, keys);
  }
  if (payload.data && typeof payload.data === 'object') {
    return findArray(payload.data, keys);
  }
  return [];
}

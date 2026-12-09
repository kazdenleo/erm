/**
 * Операторы ЭДО: коды интеграций, публичный конфиг без секретов, даты и суммы.
 */

export const EDO_OPERATORS = Object.freeze({
  diadoc: {
    id: 'diadoc',
    code: 'edo_diadoc',
    name: 'Диадок',
    defaultUrl: 'https://diadoc-api.kontur.ru',
  },
  sbis: {
    id: 'sbis',
    code: 'edo_sbis',
    name: 'СБИС',
    defaultUrl: 'https://online.sbis.ru',
  },
  taxcom: {
    id: 'taxcom',
    code: 'edo_taxcom',
    name: 'Такском',
    defaultUrl: 'https://api-invoice.taxcom.ru',
  },
  astral: {
    id: 'astral',
    code: 'edo_astral',
    name: 'Калуга Астрал',
    defaultUrl: 'https://api.astral.ru',
  },
});

export const EDO_OPERATOR_CODES = Object.freeze(
  Object.values(EDO_OPERATORS).map((op) => op.code)
);

const DOC_TYPES = new Set(['upd', 'ukd', 'invoice', 'act', 'other']);

export function edoError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function operatorIdFromCode(code) {
  const raw = String(code || '').trim().toLowerCase();
  if (EDO_OPERATORS[raw]) return raw;
  if (raw.startsWith('edo_')) {
    const id = raw.slice(4);
    if (EDO_OPERATORS[id]) return id;
  }
  return '';
}

export function assertOperatorId(code) {
  const id = operatorIdFromCode(code);
  if (!id) throw edoError('Неизвестный оператор ЭДО');
  return id;
}

export function normalizeDocType(value) {
  const v = String(value || '').trim().toLowerCase();
  return DOC_TYPES.has(v) ? v : 'other';
}

export function digitsOnly(value, maxLen) {
  const d = String(value || '').replace(/\D/g, '');
  return maxLen ? d.slice(0, maxLen) : d;
}

export function isSecretPlaceholder(value) {
  if (value == null) return true;
  const s = String(value).trim();
  if (!s) return true;
  return s.includes('••••') || s.startsWith('•') || s.startsWith('***MASKED***');
}

export function maskTail(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '••••••••';
  return `••••••••${s.slice(-4)}`;
}

export function toMoney(value) {
  if (value == null || value === '') return null;
  const n = Number(String(value).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
}

export function toIsoDate(value) {
  if (value == null || value === '') return null;
  const s = String(value).trim();
  const ru = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (ru) return `${ru[3]}-${ru[2]}-${ru[1]}`;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const n = Number(s);
  if (Number.isFinite(n) && n > 1e15) {
    const ms = n / 10000 - 62135596800000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

export function daysAgoIso(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - Math.max(0, Number(days) || 0));
  return d.toISOString().slice(0, 10);
}

export function formatRuDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  return `${m[3]}.${m[2]}.${m[1]}`;
}

export function dotNetTicksDaysAgo(days) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - Math.max(0, Number(days) || 0));
  return String(BigInt(d.getTime()) * 10000n + 621355968000000000n);
}

export function trimBaseUrl(value, fallback) {
  const raw = String(value || '').trim() || String(fallback || '').trim();
  return raw.replace(/\/+$/, '');
}

export function edoCredentialsComplete(operatorId, cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const login = String(c.login || '').trim();
  const password = String(c.password || '').trim();
  const apiKey = String(c.api_key || '').trim();
  const apiClientId = String(c.api_client_id || '').trim();
  const integratorId = String(c.integrator_id || '').trim();
  if (operatorId === 'diadoc') return Boolean(String(c.client_secret || '').trim() && login && password);
  if (operatorId === 'sbis') return Boolean(login && password);
  if (operatorId === 'taxcom') return Boolean(integratorId && login && password);
  if (operatorId === 'astral') return Boolean(apiKey || (login && password));
  return false;
}

export function toPublicEdoConfig(operatorCode, config) {
  const id = operatorIdFromCode(operatorCode);
  const meta = EDO_OPERATORS[id] || null;
  const cfg = config && typeof config === 'object' ? config : {};
  const login = String(cfg.login || '').trim();
  const password = String(cfg.password || '').trim();
  const apiKey = String(cfg.api_key || '').trim();
  const apiClientId = String(cfg.api_client_id || '').trim();
  const integratorId = String(cfg.integrator_id || '').trim();
  const appClientId = String(cfg.app_client_id || '').trim();
  const clientSecret = String(cfg.client_secret || '').trim();
  const credentialsComplete = edoCredentialsComplete(id, cfg);
  const configured = credentialsComplete && cfg.last_test_ok === true;
  return {
    operator: id || null,
    name: meta?.name || '',
    code: meta?.code || '',
    configured,
    credentials_complete: credentialsComplete,
    is_active: cfg.is_active !== false,
    login,
    password_set: Boolean(password),
    password_preview: password ? maskTail(password) : '',
    api_key_set: Boolean(apiKey),
    api_key_preview: apiKey ? maskTail(apiKey) : '',
    api_client_id_set: Boolean(apiClientId),
    api_client_id_preview: apiClientId ? maskTail(apiClientId) : '',
    client_secret_set: Boolean(clientSecret),
    client_secret_preview: clientSecret ? maskTail(clientSecret) : '',
    integrator_id_set: Boolean(integratorId),
    integrator_id_preview: integratorId ? maskTail(integratorId) : '',
    app_client_id_set: Boolean(appClientId),
    app_client_id_preview: appClientId ? maskTail(appClientId) : '',
    api_url: String(cfg.api_url || '').trim(),
    box_id: String(cfg.box_id || '').trim(),
    last_sync_at: cfg.last_sync_at || null,
    last_error: cfg.last_error || null,
    last_test_at: cfg.last_test_at || null,
    last_test_message: cfg.last_test_message || null,
  };
}

export function mergeEdoConfig(existing, incoming) {
  const prev = existing && typeof existing === 'object' ? existing : {};
  const next = incoming && typeof incoming === 'object' ? incoming : {};
  const out = { ...prev };

  const plainKeys = ['login', 'api_url', 'box_id'];
  for (const key of plainKeys) {
    if (next[key] !== undefined) out[key] = String(next[key] || '').trim();
  }
  if (next.is_active !== undefined) {
    out.is_active = next.is_active !== false && next.is_active !== 'false';
  }

  const secretKeys = ['password', 'api_key', 'api_client_id', 'client_secret', 'integrator_id', 'app_client_id'];
  for (const key of secretKeys) {
    if (next[key] === undefined) continue;
    if (isSecretPlaceholder(next[key])) continue;
    out[key] = String(next[key]).trim();
  }

  if (out.is_active === undefined) out.is_active = true;
  return out;
}

export function assertEdoCredentials(operatorId, cfg) {
  const c = cfg || {};
  const need = (key, label) => {
    if (!String(c[key] || '').trim()) throw edoError(`Укажите ${label}`);
  };
  if (operatorId === 'diadoc') {
    need('client_secret', 'Client Secret Диадок');
    need('login', 'логин');
    need('password', 'пароль');
  } else if (operatorId === 'sbis') {
    need('login', 'логин');
    need('password', 'пароль');
  } else if (operatorId === 'taxcom') {
    need('integrator_id', 'идентификатор интегратора Такском');
    need('login', 'логин');
    need('password', 'пароль');
  } else if (operatorId === 'astral') {
    const hasKey = String(c.api_key || '').trim();
    const hasLogin = String(c.login || '').trim() && String(c.password || '').trim();
    if (!hasKey && !hasLogin) {
      throw edoError('Укажите API-ключ Астрал или логин и пароль');
    }
  }
}

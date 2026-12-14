/** Форматирование объёма и массы для сборки FBO. */

/**
 * QR короба WB: `$Ts;…;TAS`.
 * Номер из ЛК (напр. 15655909) — в техкоде: base64 → u24 BE.
 * Пример: `$Ts;DJU;m5mZ;1;7uPlJPl;TAS` → `15655909`
 */

const WB_QR_RE = /\$?Ts;[^\s$]+(?:;[^\s$]+)*;TAS/i;

/** Если сканер продублировал QR — берём первый полный `$Ts;…;TAS`. */
export function normalizeWbCargoQrPayload(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(WB_QR_RE);
  if (!m) return s;
  return m[0].replace(/^ts;/i, '$Ts;').replace(/^Ts;/, '$Ts;');
}

export function isWbCargoQrPayload(raw) {
  const s = normalizeWbCargoQrPayload(raw);
  if (!/^\$?Ts;/i.test(s)) return false;
  const parts = s.split(';').map((p) => p.trim()).filter(Boolean);
  return parts.length >= 5;
}

/** Похоже на товарный EAN, а не QR короба. */
export function looksLikeProductBarcodeNotWbCargo(raw) {
  const s = String(raw || '').trim();
  if (!s || isWbCargoQrPayload(s)) return false;
  return /^\d{8,14}$/.test(s);
}

function decodeBase64Bytes(enc) {
  const raw = String(enc || '').trim();
  if (!raw) return null;
  try {
    let t = raw.replace(/-/g, '+').replace(/_/g, '/');
    while (t.length % 4) t += '=';
    if (typeof atob === 'function') {
      const bin = atob(t);
      return Uint8Array.from(bin, (c) => c.charCodeAt(0));
    }
    if (typeof Buffer !== 'undefined') {
      return new Uint8Array(Buffer.from(t, 'base64'));
    }
  } catch {
    /* ignore */
  }
  return null;
}

function u24Be(bytes, offset = 0) {
  if (!bytes || bytes.length < offset + 3) return null;
  return ((bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2]) >>> 0;
}

function splitWbCargoQrParts(raw) {
  if (!isWbCargoQrPayload(raw)) return null;
  const parts = normalizeWbCargoQrPayload(raw)
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  if (/^TAS$/i.test(parts[parts.length - 1])) parts.pop();
  if (parts.length < 5) return null;
  return parts;
}

export function decodeWbCargoTechCode(raw) {
  const parts = splitWbCargoQrParts(raw);
  if (!parts) return null;
  const tech = parts[parts.length - 1];
  return tech && !/^\$?Ts$/i.test(tech) ? tech : null;
}

const WB_BOX_NO_MIN = 1_000_000;
const WB_BOX_NO_MAX = 99_999_999;

/**
 * Старые этикетки: номер в первых 3 байтах техкода.
 * Новые (6 байт, версия 0x04/0x05): 25 бит номера с бита 5 (BZn/68H1 → 23494650).
 */
function readBitsBe(bytes, bitOffset, bitLen) {
  let n = 0;
  for (let i = 0; i < bitLen; i++) {
    const bitPos = bitOffset + i;
    const byte = bytes[bitPos >> 3];
    const bit = (byte >> (7 - (bitPos & 7))) & 1;
    n = (n * 2 + bit) >>> 0;
  }
  return n;
}

function boxNumberFromTechCode(tech, min = WB_BOX_NO_MIN, max = WB_BOX_NO_MAX) {
  const bytes = decodeBase64Bytes(tech);
  if (!bytes || bytes.length < 3) return null;
  const inRange = (n) => n != null && n >= min && n <= max;
  const direct = u24Be(bytes, 0);
  if (inRange(direct)) return String(direct);
  if (bytes.length >= 6 && (bytes[0] === 0x04 || bytes[0] === 0x05)) {
    const prefixed = readBitsBe(bytes, 5, 25);
    if (inRange(prefixed)) return String(prefixed);
  }
  return null;
}

/** Номер короба как в ЛК WB (список коробов). */
export function decodeWbCargoBoxNumber(raw) {
  const tech = decodeWbCargoTechCode(raw);
  if (!tech) return null;
  return boxNumberFromTechCode(tech);
}

/**
 * Подпись для UI: номер короба как в ЛК WB.
 * Пример: `$Ts;DJU;m5mZ;1;7uPlJPl;TAS` → `15655909`
 */
export function formatCargoBarcodeLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '—';
  const boxNo = decodeWbCargoBoxNumber(s);
  if (boxNo) return boxNo;
  if (!isWbCargoQrPayload(s)) {
    if (/^[A-Za-z0-9+/]{6,12}$/.test(s)) {
      const bare = boxNumberFromTechCode(s, 10_000_000, 33_554_431);
      if (bare) return bare;
    }
    return s;
  }
  return 'QR WB';
}

/** В системных сообщениях подменяет payload на короткую подпись. */
export function humanizeWbCargoQrInText(text) {
  const s = String(text || '');
  if (!/\$?Ts;/i.test(s)) return s;
  return s.replace(/\$?Ts;[^\s;]+(?:;[^\s;]+)*/gi, (m) => formatCargoBarcodeLabel(m));
}

export function fmtVolumeL(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 10) return `${n.toFixed(2)} л`;
  return `${n.toFixed(1)} л`;
}

export function fmtWeightG(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n >= 1000) return `${(n / 1000).toFixed(2)} кг`;
  return `${Math.round(n)} г`;
}

export function fmtWeightKg(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `${n.toFixed(2)} кг`;
}

export function cargoWeightExceededMessage(cargo) {
  if (!cargo?.weightExceeded) return null;
  const kind = cargo.cargoKind === 'pallet' ? 'паллета' : 'короб';
  const tareG = Number(cargo.palletTareWeightG) || 0;
  const tarePart = tareG > 0 ? ` (включая паллету ${fmtWeightG(tareG)})` : '';
  return `Превышен вес грузоместа (${kind}): ${fmtWeightG(cargo.totalWeightG)}${tarePart} при лимите ${fmtWeightKg(cargo.weightLimitKg)}`;
}

export function cargoWeightSummary(cargo) {
  const goods = fmtWeightG(cargo?.goodsWeightG ?? cargo?.totalWeightG);
  const tareG = Number(cargo?.palletTareWeightG) || 0;
  if (cargo?.cargoKind === 'pallet' && tareG > 0) {
    return `${goods} товар + ${fmtWeightG(tareG)} паллета = ${fmtWeightG(cargo.totalWeightG)}`;
  }
  return fmtWeightG(cargo?.totalWeightG);
}

export function fmtExpiryDate(v) {
  if (v == null || v === '') return '—';
  const s = String(v);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const [y, m, d] = s.slice(0, 10).split('-');
    return `${d}.${m}.${y}`;
  }
  const dt = new Date(v);
  if (Number.isNaN(dt.getTime())) return '—';
  return dt.toLocaleDateString('ru-RU');
}

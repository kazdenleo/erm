/**
 * QR короба Wildberries: `$Ts;…;TAS`.
 *
 * Пример: `$Ts;DJU;m5mZ;1;7uPlJPl;TAS`
 * Номер короба в ЛК WB (15655909) — первые 3 байта base64 техкода `7uPlJPl` (u24 BE).
 */

const WB_QR_RE = /\$?Ts;[^\s$]+(?:;[^\s$]+)*;TAS/i;

/** Если сканер продублировал QR — берём первый полный `$Ts;…;TAS`. */
export function normalizeWbCargoQrPayload(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(WB_QR_RE);
  return m ? m[0].replace(/^ts;/i, '$Ts;').replace(/^Ts;/, '$Ts;') : s;
}

export function isWbCargoQrPayload(raw) {
  const s = normalizeWbCargoQrPayload(raw);
  if (!/^\$?Ts;/i.test(s)) return false;
  const parts = s.split(';').map((p) => p.trim()).filter(Boolean);
  return parts.length >= 5;
}

function decodeBase64Bytes(enc) {
  const raw = String(enc || '').trim();
  if (!raw) return null;
  try {
    let t = raw.replace(/-/g, '+').replace(/_/g, '/');
    while (t.length % 4) t += '=';
    return new Uint8Array(Buffer.from(t, 'base64'));
  } catch {
    return null;
  }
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

/** Техкод (последний сегмент перед TAS). */
export function decodeWbCargoTechCode(raw) {
  const parts = splitWbCargoQrParts(raw);
  if (!parts) return null;
  const tech = parts[parts.length - 1];
  return tech && !/^\$?Ts$/i.test(tech) ? tech : null;
}

const WB_BOX_NO_MIN = 1_000_000;
const WB_BOX_NO_MAX = 99_999_999;

/**
 * Номер короба из техкода.
 * Старые этикетки: u24 BE с начала (7uPlJPl → 15655909).
 * Новые (6 байт, версия 0x04/0x05): 25 бит номера с бита 5.
 * Сверено с ЛК: BJmpU3Rp → 19294804, BZn1UrmF → 23493972, BZn/68H1 → 23494650.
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

/**
 * Номер короба как в ЛК WB (цифры в списке «Упаковка и печать ШК»).
 */
export function decodeWbCargoBoxNumber(raw) {
  const tech = decodeWbCargoTechCode(raw);
  if (!tech) return null;
  return boxNumberFromTechCode(tech);
}

/** Похоже на товарный EAN/штрихкод, а не на QR короба WB. */
export function looksLikeProductBarcodeNotWbCargo(raw) {
  const s = String(raw || '').trim();
  if (!s || isWbCargoQrPayload(s)) return false;
  return /^\d{8,14}$/.test(s);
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
    // Голый техкод с этикетки (BZn/68H1), не складской код вроде WB_48506.
    if (/^[A-Za-z0-9+/]{6,12}$/.test(s)) {
      const bare = boxNumberFromTechCode(s, 10_000_000, 33_554_431);
      if (bare) return bare;
    }
    return s;
  }
  return 'QR WB';
}

/** Для Excel: номер короба + полный payload для печати QR. */
export function splitWbCargoBarcodeForExport(raw) {
  const full = normalizeWbCargoQrPayload(raw);
  if (!full) return { boxId: '', printPayload: '' };
  if (!isWbCargoQrPayload(full)) {
    return { boxId: full, printPayload: full };
  }
  const boxId = decodeWbCargoBoxNumber(full) || full;
  return { boxId, printPayload: full };
}

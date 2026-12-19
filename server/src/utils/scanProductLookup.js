/**
 * Поиск id товара по скану: сначала точное совпадение по индексу barcodes/sku,
 * REGEXP по всей таблице — только если точного попадания нет.
 */

import { productLookupCodesFromScan } from './chestnyZnak.js';
import {
  coerceBarcodeString,
  isCorruptBarcodeString,
  shouldUseBarcodeDigitFallback,
} from './productBarcodes.js';

const KIT_SQL = `(
  LOWER(TRIM(COALESCE(p.product_type::text, ''))) = 'kit'
  OR EXISTS (SELECT 1 FROM kit_components kc WHERE kc.kit_product_id = p.id)
)`;

/** Клавиша QWERTY → символ русской раскладки. Сканер шлёт «DT-51552», при русской раскладке приходит «ВЕ-51552». */
const RU_LAYOUT_TO_LATIN = {
  й: 'q', ц: 'w', у: 'e', к: 'r', е: 't', н: 'y', г: 'u', ш: 'i', щ: 'o', з: 'p', х: '[', ъ: ']',
  ф: 'a', ы: 's', в: 'd', а: 'f', п: 'g', р: 'h', о: 'j', л: 'k', д: 'l', ж: ';', э: "'",
  я: 'z', ч: 'x', с: 'c', м: 'v', и: 'b', т: 'n', ь: 'm', б: ',', ю: '.', ё: '`',
};

function cyrillicLayoutToLatin(raw) {
  const s = String(raw || '');
  if (!/[А-Яа-яЁё]/.test(s)) return null;
  let out = '';
  for (const ch of s) {
    const lower = ch.toLowerCase();
    const mapped = RU_LAYOUT_TO_LATIN[lower];
    if (mapped) {
      out += ch === lower ? mapped : mapped.toUpperCase();
    } else {
      out += ch;
    }
  }
  return out !== s ? out : null;
}

function preferProductId(rows) {
  const list = (rows || []).filter((r) => r?.id != null);
  if (!list.length) return null;
  list.sort((a, b) => {
    const ka = a.is_kit ? 0 : 1;
    const kb = b.is_kit ? 0 : 1;
    if (ka !== kb) return ka - kb;
    return Number(a.id) - Number(b.id);
  });
  return Number(list[0].id);
}

function keysForCode(raw) {
  const trimmed = coerceBarcodeString(raw);
  if (!trimmed || isCorruptBarcodeString(trimmed)) return null;
  const allowDigits = shouldUseBarcodeDigitFallback(trimmed);
  const exact = new Set([trimmed]);
  let digits = '';
  if (allowDigits) {
    digits = trimmed.replace(/\D/g, '');
    if (digits) {
      exact.add(digits);
      if (digits.length === 12) exact.add(`0${digits}`);
      if (digits.length === 13 && digits.startsWith('0')) exact.add(digits.slice(1));
      if (digits.length === 14 && digits.startsWith('0')) exact.add(digits.slice(1));
      if (digits.length === 14 && digits.startsWith('00')) exact.add(digits.slice(2));
    }
  }
  const list = [...exact].filter(Boolean);
  const ozonIds = list.filter((k) => /^\d{1,18}$/.test(k));
  return { exact: list, lower: [...new Set(list.map((k) => k.toLowerCase()))], ozonIds, digits: allowDigits ? digits : '' };
}

async function rowsOf(db, sql, params) {
  const r = await db.query(sql, params);
  return r?.rows || [];
}

async function findOneCode(db, raw, profileId) {
  const keys = keysForCode(raw);
  if (!keys) return null;
  const profileSql =
    profileId != null && profileId !== '' ? ' AND p.profile_id = $2' : '';
  const profileParam = profileSql ? [profileId] : [];

  const exactParams = [keys.exact, ...profileParam];
  const byExact = await rowsOf(
    db,
    `SELECT p.id, ${KIT_SQL} AS is_kit
     FROM barcodes b
     JOIN products p ON p.id = b.product_id
     WHERE b.barcode = ANY($1::text[])
       AND COALESCE(p.is_archived, false) = false
       AND b.barcode NOT ILIKE '%[object%'
       ${profileSql}
     UNION ALL
     SELECT p.id, ${KIT_SQL} AS is_kit
     FROM products p
     WHERE p.sku = ANY($1::text[])
       AND COALESCE(p.is_archived, false) = false
       ${profileSql}
     LIMIT 20`,
    exactParams
  );
  const exactId = preferProductId(byExact);
  if (exactId != null) return exactId;

  if (keys.ozonIds.length) {
    const mpParams = [keys.exact, keys.ozonIds, ...profileParam];
    const mpProfile = profileSql ? ' AND p.profile_id = $3' : '';
    try {
      const byMp = await rowsOf(
        db,
        `SELECT p.id, ${KIT_SQL} AS is_kit
         FROM product_skus ps
         JOIN products p ON p.id = ps.product_id
         WHERE COALESCE(p.is_archived, false) = false
           AND (
             ps.sku = ANY($1::text[])
             OR (ps.marketplace = 'ozon' AND ps.marketplace_product_id = ANY($2::bigint[]))
           )
           ${mpProfile}
         LIMIT 20`,
        mpParams
      );
      const mpId = preferProductId(byMp);
      if (mpId != null) return mpId;
    } catch (err) {
      const msg = String(err?.message || '');
      if (!/marketplace_product_id|does not exist/i.test(msg)) throw err;
    }
  }

  const lowerParams = [keys.lower, ...profileParam];
  let lowerRows = [];
  try {
    const [bySkuLower, byBox, byPack] = await Promise.all([
      rowsOf(
        db,
        `SELECT p.id, ${KIT_SQL} AS is_kit
         FROM products p
         WHERE LOWER(TRIM(COALESCE(p.sku, ''))) = ANY($1::text[])
           AND COALESCE(p.is_archived, false) = false
           ${profileSql}
         LIMIT 20`,
        lowerParams
      ),
      rowsOf(
        db,
        `SELECT p.id, ${KIT_SQL} AS is_kit
         FROM products p
         WHERE NULLIF(TRIM(COALESCE(p.box_barcode, '')), '') IS NOT NULL
           AND LOWER(TRIM(p.box_barcode)) = ANY($1::text[])
           AND COALESCE(p.is_archived, false) = false
           ${profileSql}
         LIMIT 20`,
        lowerParams
      ),
      rowsOf(
        db,
        `SELECT p.id, ${KIT_SQL} AS is_kit
         FROM product_box_packagings b
         JOIN products p ON p.id = b.product_id
         WHERE LOWER(TRIM(b.barcode)) = ANY($1::text[])
           AND COALESCE(p.is_archived, false) = false
           ${profileSql}
         LIMIT 20`,
        lowerParams
      ).catch((err) => {
        if (/product_box_packagings/i.test(String(err?.message || ''))) return [];
        throw err;
      }),
    ]);
    lowerRows = [...bySkuLower, ...byBox, ...byPack];
  } catch (err) {
    if (!/box_barcode/i.test(String(err?.message || ''))) throw err;
  }
  const lowerId = preferProductId(lowerRows);
  if (lowerId != null) return lowerId;

  if (!keys.digits || keys.digits.length < 6) return null;
  const digitParams = [keys.digits, ...profileParam];
  const fuzzy = await rowsOf(
    db,
    `SELECT p.id, ${KIT_SQL} AS is_kit
     FROM barcodes b
     JOIN products p ON p.id = b.product_id
     WHERE COALESCE(p.is_archived, false) = false
       AND REGEXP_REPLACE(b.barcode, '\\D', '', 'g') = $1
       ${profileSql}
     LIMIT 20`,
    digitParams
  );
  return preferProductId(fuzzy);
}

/**
 * @param {{ query: Function }} db
 * @param {unknown} raw
 * @param {{ profileId?: number|string|null }} [options]
 * @returns {Promise<number|null>}
 */
export async function findProductIdByScanCode(db, raw, { profileId = null } = {}) {
  const pid =
    profileId != null && profileId !== '' && Number.isFinite(Number(profileId))
      ? Number(profileId)
      : null;
  const codes = productLookupCodesFromScan(raw);
  const list = codes.length ? codes : [coerceBarcodeString(raw)].filter(Boolean);
  const queue = [];
  const seen = new Set();
  for (const code of list) {
    const value = String(code || '').trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    queue.push(value);
    const latin = cyrillicLayoutToLatin(value);
    if (latin && !seen.has(latin)) {
      seen.add(latin);
      queue.push(latin);
    }
  }
  for (const code of queue) {
    const id = await findOneCode(db, code, pid);
    if (id != null) return id;
  }
  return null;
}

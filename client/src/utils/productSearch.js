/**
 * Поиск товаров: штрихкод, артикул (SKU), название — локально и через API.
 */

import { productsApi } from '../services/products.api';
import {
  barcodeStringsFromProduct,
  isCorruptBarcodeString,
  shouldUseBarcodeDigitFallback,
} from './productBarcodes.js';
import { looksLikeCis, productLookupCodesFromScan } from './chestnyZnakCis.js';

export function normalizeProductSearchQuery(value) {
  return String(value || '')
    .replace(/[\r\n]+/g, '')
    .trim();
}

/** Распаковать карточку товара из ответа API (data / data.data / плоский объект). */
export function unwrapProductFromApiResponse(wrap) {
  if (wrap == null) return null;
  if (typeof wrap !== 'object') return null;
  if (wrap.id != null && String(wrap.id).trim() !== '') return wrap;
  const inner = wrap.data;
  if (inner && typeof inner === 'object') {
    if (inner.id != null && String(inner.id).trim() !== '') return inner;
    if (inner.data?.id != null) return inner.data;
  }
  return null;
}

/**
 * Сканер инвентаризации / приёмки: только точный getByBarcode (DT-00229 и EAN).
 * Без fuzzy-поиска по каталогу — он подставлял чужие товары.
 */
export async function fetchProductByScanCode(code) {
  const raw = normalizeProductSearchQuery(code);
  if (!raw) {
    throw new Error('Введите штрихкод / артикул');
  }
  const codes = productLookupCodesFromScan(raw);
  const toTry = codes.length ? codes : [raw];
  let lastCorrupt = false;
  for (const v of toTry) {
    if (isCorruptBarcodeString(v)) {
      lastCorrupt = true;
      continue;
    }
    try {
      const wrap = await productsApi.getByBarcode(v);
      const product = unwrapProductFromApiResponse(wrap);
      if (product?.id) return product;
    } catch (err) {
      if (err?.response?.status === 404) continue;
      const msg = err?.response?.data?.message || err?.message;
      if (msg) throw new Error(msg);
      throw new Error('Не удалось найти товар по штрихкоду');
    }
  }
  if (lastCorrupt && toTry.every((v) => isCorruptBarcodeString(v))) {
    throw new Error(
      'Битый штрихкод (object). Откройте карточку товара, введите правильный код и сохраните.'
    );
  }
  throw new Error(
    looksLikeCis(raw)
      ? 'Товар не найден по GTIN из кода маркировки'
      : `Товар со штрихкодом «${raw}» не найден в базе`
  );
}

/**
 * Обрыв ввода: слишком коротко или хвост «501-» / «DT.».
 * Живой поиск по такому запросу срывает набор артикула вроде 501-24.
 */
export function isIncompleteProductSearchQuery(value) {
  const q = normalizeProductSearchQuery(value);
  if (!q || q.length < 2) return true;
  return /[-./\\]$/.test(q);
}

/** Скорее всего ввод со сканера (цифры, без букв) или Data Matrix КИ. */
/** Адрес ячейки / L{id} с этикетки — тоже считаем сканом, не поиском по названию. */
export function isLikelyLocationScan(raw) {
  const v = normalizeProductSearchQuery(raw);
  if (!v) return false;
  if (/^L\d+$/i.test(v)) return true;
  // 7-3-5, 1.2.3, A-01-02 — не артикул из двух числовых частей (501-24).
  if (!/^[A-Za-z0-9]+([.\-/][A-Za-z0-9]+){1,8}$/.test(v)) return false;
  const parts = v.split(/[.\-/]/).filter(Boolean);
  if (parts.length >= 3) return true;
  if (/^[A-Za-z]/.test(v)) return true;
  return false;
}

export function isLikelyBarcodeScan(raw) {
  const v = normalizeProductSearchQuery(raw);
  if (!v) return false;
  if (looksLikeCis(v)) return true;
  if (isLikelyLocationScan(v)) return true;
  if (/[a-zа-я]/i.test(v)) return false;
  return /^\d{4,}$/.test(v);
}

/**
 * Готовый скан (ШК / ячейка / вендорный код), а не живой поиск по буквам.
 * При ручном наборе не забирает ввод на обрыве «501-» и на артикуле «501-24».
 */
export function isImmediateScanQuery(raw, { manualTypingMode = false } = {}) {
  const v = normalizeProductSearchQuery(raw);
  if (!v) return false;
  if (isIncompleteProductSearchQuery(v)) return false;
  if (looksLikeCis(v)) return true;
  if (isLikelyLocationScan(v)) return true;
  if (/^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9][A-Za-z0-9._-]{1,48}$/.test(v)) return true;
  if (/[a-zа-я]/i.test(v)) return false;
  if (!manualTypingMode) return isLikelyBarcodeScan(v);
  return /^\d{8,}$/.test(v);
}

/** Варианты EAN для сканера (12↔13↔14 цифр, ведущий ноль) — как на сервере. */
export function barcodeDigitVariants(code) {
  const d = String(code || '').replace(/\D/g, '');
  if (!d) return [];
  const out = [d];
  if (d.length === 12) out.push(`0${d}`);
  if (d.length === 13 && d.startsWith('0')) out.push(d.slice(1));
  if (d.length === 14 && d.startsWith('0')) out.push(d.slice(1));
  if (d.length === 14 && d.startsWith('00')) out.push(d.slice(2));
  return [...new Set(out)];
}

/**
 * Совпадение запроса со списком ШК товара: точное, подстрока, КИ→GTIN, варианты ведущего нуля.
 * @param {unknown} query
 * @param {unknown} barcodes
 */
export function barcodesMatchQuery(query, barcodes) {
  const raw = normalizeProductSearchQuery(query);
  if (!raw) return false;
  const lookup = productLookupCodesFromScan(raw);
  const toTry = (lookup.length ? lookup : [raw])
    .map((c) => String(c || '').trim().toLowerCase())
    .filter(Boolean);
  const stored = barcodeStringsFromProduct(barcodes)
    .map((b) => String(b || '').trim().toLowerCase())
    .filter(Boolean);
  if (!stored.length || !toTry.length) return false;

  for (const q of toTry) {
    if (stored.some((b) => b === q || b.includes(q))) return true;
    if (!shouldUseBarcodeDigitFallback(q)) continue;
    const qVars = new Set(barcodeDigitVariants(q));
    if (!qVars.size) continue;
    for (const b of stored) {
      for (const bv of barcodeDigitVariants(b)) {
        if (qVars.has(bv)) return true;
      }
    }
  }
  return false;
}

/**
 * Товар в ячейке/списке: артикул, название или ШК (с нормализацией скана).
 * @param {{ sku?: unknown, name?: unknown, barcodes?: unknown }} product
 * @param {unknown} query
 */
export function locationProductMatchesSearch(product, query) {
  const q = normalizeProductSearchQuery(query).toLowerCase();
  if (!q || !product) return false;
  if (String(product.sku || '').toLowerCase().includes(q)) return true;
  if (String(product.name || '').toLowerCase().includes(q)) return true;
  if (barcodesMatchQuery(q, product.barcodes)) return true;
  const mpSkus = Array.isArray(product.marketplaceSkus) ? product.marketplaceSkus : [];
  if (mpSkus.some((s) => String(s || '').toLowerCase().includes(q))) return true;
  return false;
}

/** Релевантность для сортировки: точный артикул > префикс/хвост > название. */
export function scoreProductSearchMatch(product, query) {
  const q = normalizeProductSearchQuery(query).toLowerCase();
  if (!q || !product) return 0;
  const sku = String(product?.sku || '').trim().toLowerCase();
  const name = String(product?.name || '').toLowerCase();
  const barcodeList = barcodeStringsFromProduct(product.barcodes).map((b) =>
    String(b || '').trim().toLowerCase()
  );
  let score = 0;
  if (sku === q) score += 100;
  if (barcodeList.some((b) => b === q)) score += 90;
  if (sku.startsWith(q)) score += 50;
  if (sku.endsWith(q)) score += 45;
  if (sku.includes(q)) score += 30;
  const skuDigits = sku.replace(/\D/g, '');
  if (/^\d+$/.test(q) && skuDigits === q) score += 40;
  if (skuDigits.includes(q) && /^\d+$/.test(q)) score += 20;
  if (name.includes(q)) score += 10;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const allInNameOrSku = tokens.every((t) => name.includes(t) || sku.includes(t));
    if (allInNameOrSku) score += 25;
  }
  if (shouldUseBarcodeDigitFallback(q) && barcodeList.some((b) => b.includes(q))) score += 15;
  return score;
}

export function matchProductsLocal(products, query, { limit = 30 } = {}) {
  const q = normalizeProductSearchQuery(query).toLowerCase();
  if (!q) return [];
  const list = Array.isArray(products) ? products.filter(Boolean) : [];
  const tokens = q.split(/\s+/).filter(Boolean);

  const exactSku = list.filter((p) => String(p?.sku || '').trim().toLowerCase() === q);
  if (exactSku.length) return exactSku.slice(0, limit);

  const exactBarcode = list.filter((p) =>
    barcodeStringsFromProduct(p.barcodes).some(
      (b) => String(b || '').trim().toLowerCase() === q
    )
  );
  if (exactBarcode.length) return exactBarcode.slice(0, limit);

  const strictBarcode = !shouldUseBarcodeDigitFallback(q);
  const scored = list
    .map((p) => {
      const sku = String(p?.sku || '').toLowerCase();
      const name = String(p?.name || '').toLowerCase();
      const barcodeList = barcodeStringsFromProduct(p.barcodes).map((b) =>
        String(b || '').toLowerCase()
      );
      const hay = `${sku} ${name}`;
      const hitSku = sku.includes(q);
      const hitName = name.includes(q);
      const hitTokens =
        tokens.length > 1 && tokens.every((t) => hay.includes(t) || barcodeList.some((b) => b.includes(t)));
      const hitBarcode = strictBarcode
        ? barcodeList.some((b) => b === q)
        : barcodeList.some((b) => b.includes(q));
      if (!hitSku && !hitName && !hitTokens && !hitBarcode) return null;
      return { p, score: scoreProductSearchMatch(p, q) };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  return scored.map((x) => x.p).slice(0, limit);
}

export function mergeProductLists(...lists) {
  const map = new Map();
  for (const list of lists) {
    for (const p of list || []) {
      if (p?.id == null) continue;
      map.set(String(p.id), p);
    }
  }
  return [...map.values()];
}

export async function searchProductsRemote(
  query,
  { organizationId = null, warehouseId = null, limit = 40 } = {}
) {
  const q = normalizeProductSearchQuery(query);
  if (!q || isIncompleteProductSearchQuery(q)) return [];
  try {
    const wh = warehouseId != null && String(warehouseId).trim() !== '' ? String(warehouseId).trim() : null;
    // typeahead / привязка ШК: только лёгкий listView=stock (без images, цен МП, supplier_stocks).
    // full тянет p.* + цены/остатки поставщиков и заметно тормозит приёмку.
    const res = await productsApi.getAll({
      search: q,
      organizationId: organizationId || undefined,
      warehouseId: wh || undefined,
      limit,
      listView: 'stock',
    });
    return Array.isArray(res?.data) ? res.data.filter(Boolean) : [];
  } catch {
    return [];
  }
}

export async function searchProductsCombined(
  query,
  { products = [], organizationId = null, warehouseId = null, limit = 40 } = {}
) {
  const q = normalizeProductSearchQuery(query);
  if (!q || isIncompleteProductSearchQuery(q)) return [];

  let barcodeHit = null;
  if (isLikelyBarcodeScan(q)) {
    try {
      barcodeHit = await fetchProductByScanCode(q);
    } catch {
      /* не точный ШК — продолжаем поиск по артикулу и названию */
    }
  }

  // Не останавливаемся на одном совпадении по ШК: «2490» должно находить DTSN2490
  // через ILIKE, даже если getByBarcode вернул другой товар (например, по Ozon id).
  const local = matchProductsLocal(products, q, { limit });
  const remote = await searchProductsRemote(q, { organizationId, warehouseId, limit });
  const merged = mergeProductLists(barcodeHit ? [barcodeHit] : [], local, remote);
  return merged
    .map((p) => ({ p, score: scoreProductSearchMatch(p, q) }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.p)
    .slice(0, limit);
}

/**
 * Один товар или null; при нескольких совпадениях — onPickRequired(matches).
 */
export async function resolveProductByQuery(
  query,
  { products = [], organizationId = null, onPickRequired = null } = {}
) {
  const q = normalizeProductSearchQuery(query);
  if (!q) return null;

  const matches = await searchProductsCombined(q, { products, organizationId, limit: 40 });
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    if (typeof onPickRequired === 'function') {
      return onPickRequired(matches);
    }
    return null;
  }
  return null;
}

export function formatProductOptionLabel(p) {
  if (!p) return '—';
  const sku = String(p.sku || '').trim();
  const name = String(p.name || '').trim();
  if (sku && name) return `${sku} — ${name}`;
  return sku || name || `Товар #${p.id}`;
}

/** Строка поставки / закупки: название, артикул, штрихкод. */
export function supplyItemSearchHaystack(it) {
  const name = String(it?.productName || it?.product_name || it?.name || '')
    .trim()
    .toLowerCase();
  const sku = String(it?.sku || it?.productSku || it?.product_sku || '')
    .trim()
    .toLowerCase();
  const barcode = String(it?.barcode || '').trim().toLowerCase();
  const extraBarcodes = barcodeStringsFromProduct(it?.barcodes)
    .map((b) => String(b || '').trim().toLowerCase())
    .filter(Boolean);
  return { name, sku, barcode, extraBarcodes };
}

export function supplyItemMatchesQuery(it, query) {
  const q = normalizeProductSearchQuery(query).toLowerCase();
  if (!q) return true;
  const { name, sku, barcode, extraBarcodes } = supplyItemSearchHaystack(it);
  if (sku === q || barcode === q || extraBarcodes.includes(q)) return true;
  return name.includes(q) || sku.includes(q) || barcode.includes(q) || extraBarcodes.some((b) => b.includes(q));
}

/**
 * @param {object[]} items
 * @param {string} query
 * @param {{ productById?: Map<string, object> }} [opts] — каталог для поиска по ШК, если в строке нет barcodes
 */
export function filterSupplyItemsByQuery(items, query, { productById } = {}) {
  const q = normalizeProductSearchQuery(query);
  if (!q) return Array.isArray(items) ? items : [];
  return (items || []).filter((it) => {
    if (!productById) return supplyItemMatchesQuery(it, q);
    const pid = it?.product_id ?? it?.productId;
    const p = pid != null ? productById.get(String(pid)) : null;
    if (!p) return supplyItemMatchesQuery(it, q);
    return supplyItemMatchesQuery(
      {
        ...it,
        barcodes: it.barcodes || p.barcodes,
        barcode: it.barcode || undefined,
        sku: it.sku || it.productSku || it.product_sku || p.sku,
        productName: it.productName || it.product_name || p.name,
      },
      q
    );
  });
}

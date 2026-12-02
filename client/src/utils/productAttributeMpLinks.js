/**
 * Связь MySell-атрибута с характеристиками Ozon / WB / Яндекс.Маркета.
 * mp_links: { ozon?: [{ id, name }, ...], wb?: [...], ym?: [...] }
 * Старый формат { ozon: { id, name } } читается как массив из одного элемента.
 */

import { attrValuesDiffer, normalizeAttrCompareName } from './productAttrMpDiff.js';
import {
  isOzonManufacturerArticleAttr,
  isOzonSellerCodeAttr,
  OZON_PARTNUMBER_ATTR_ID,
  OZON_SELLER_CODE_ATTR_ID,
} from './ozonManufacturerArticle.js';
import {
  DEDICATED_ADDED_KEYS_FIELD,
  erpAttrLinkFieldKey,
  isMpFieldLinked,
  isMpOfferFieldAttrId,
  normalizeCategoryDedicatedCharcLinks,
  readMpOfferFieldValue,
} from './productMpFieldLinks.js';

export const ATTR_MP_CODES = ['ozon', 'wb', 'ym'];

export function emptyAttrMpLinks() {
  return { ozon: [], wb: [], ym: [] };
}

export function normalizeAttrMpLinkEntry(raw) {
  if (raw == null || raw === '' || raw === false) return null;
  if (raw === true) return { id: '', name: 'Основное' };
  if (Array.isArray(raw)) return normalizeAttrMpLinkEntry(raw[0]);
  if (typeof raw === 'string' || typeof raw === 'number') {
    const s = String(raw).trim();
    if (!s) return null;
    return /^\d+$/.test(s) ? { id: s, name: '' } : { id: '', name: s };
  }
  if (typeof raw !== 'object') return null;
  const id = raw.id != null && raw.id !== '' ? String(raw.id).trim() : '';
  const name = String(raw.name || raw.title || '').trim();
  if (!id && !name) return null;
  return { id, name };
}

export function attrMpLinkKey(entry) {
  const e = normalizeAttrMpLinkEntry(entry);
  if (!e) return '';
  if (e.id) return `id:${e.id}`;
  if (e.name) return `name:${normalizeAttrCompareName(e.name)}`;
  return '';
}

export function normalizeAttrMpLinkList(raw) {
  if (raw == null || raw === '' || raw === false) return [];
  if (raw === true) return [{ id: '', name: 'Основное' }];
  const items = Array.isArray(raw) ? raw : [raw];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const e = normalizeAttrMpLinkEntry(item);
    if (!e) continue;
    const k = attrMpLinkKey(e);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out;
}

export function normalizeAttrMpLinks(raw) {
  const out = emptyAttrMpLinks();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const mp of ATTR_MP_CODES) {
    out[mp] = normalizeAttrMpLinkList(raw[mp]);
  }
  return out;
}

export function attrMpLinksHasAny(raw) {
  const links = normalizeAttrMpLinks(raw);
  return ATTR_MP_CODES.some((mp) => links[mp].length > 0);
}

export function mappedMpsFromAttrLinks(raw) {
  const links = normalizeAttrMpLinks(raw);
  return ATTR_MP_CODES.filter((mp) => links[mp].length > 0);
}

export const MP_CATEGORY_LINK_ICON_TITLE = 'Связано с основным атрибутом в настройках категории';

/** MySell-атрибут категории, сопоставленный с полем/характеристикой МП. */
export function findErpAttrLinkedToMpTarget(categoryAttributes, mp, target, labelMaps = {}) {
  const code = String(mp || '').toLowerCase();
  if (!ATTR_MP_CODES.includes(code) || !target || typeof target !== 'object') return null;
  const wantAttrId = target.kind === 'attr' ? String(target.attrId ?? '') : '';
  const wantOfferId = target.kind === 'offer' ? String(target.offerId ?? '') : '';
  for (const erp of categoryAttributes || []) {
    const links = normalizeAttrMpLinks(erp?.mp_links);
    for (const entry of links[code] || []) {
      const e = normalizeAttrMpLinkEntry(entry);
      if (!e) continue;
      if (target.kind === 'attr' && wantAttrId && e.id && !isMpOfferFieldAttrId(e.id)) {
        if (String(e.id) === wantAttrId) return erp;
      }
      if (target.kind === 'offer' && wantOfferId && e.id) {
        if (String(e.id) === wantOfferId) return erp;
      }
      let resolved;
      try {
        resolved = resolveAttrMpLinkTarget(entry, code, labelMaps);
      } catch {
        resolved = null;
      }
      if (!resolved) continue;
      if (
        target.kind === 'attr' &&
        resolved.kind === 'attr' &&
        wantAttrId &&
        String(resolved.attrId) === wantAttrId
      ) {
        return erp;
      }
      if (
        target.kind === 'offer' &&
        resolved.kind === 'offer' &&
        wantOfferId &&
        String(resolved.offerId) === wantOfferId
      ) {
        return erp;
      }
    }
  }
  return null;
}

export function isMpSchemaAttrLinkedInCategory(
  categoryAttributes,
  mp,
  attrId,
  labelMaps = {},
  attrName = ''
) {
  return !!findErpAttrLinkedToMpTarget(
    categoryAttributes,
    mp,
    { kind: 'attr', attrId: String(attrId ?? ''), attrName: String(attrName || '') },
    labelMaps
  );
}

export function isMpOfferFieldLinkedInCategory(categoryAttributes, mp, offerId, labelMaps = {}) {
  return !!findErpAttrLinkedToMpTarget(
    categoryAttributes,
    mp,
    { kind: 'offer', offerId: String(offerId ?? '') },
    labelMaps
  );
}

/** Ozon: партномер attr ↔ поле оффера __ozon_vendor_code__; код продавца ↔ offer_id. */
function ozonSkuMirrorTargetMeta(target) {
  if (!target || typeof target !== 'object') return null;
  if (target.kind === 'offer') {
    const offerId = String(target.offerId || '');
    if (offerId === '__ozon_vendor_code__') {
      return { id: OZON_PARTNUMBER_ATTR_ID, name: 'Партномер (артикул производителя)', offerId };
    }
    if (offerId === '__ozon_offer_id__') {
      return { id: OZON_SELLER_CODE_ATTR_ID, name: 'Код продавца', offerId };
    }
    return null;
  }
  if (target.kind === 'attr') {
    const meta = { id: target.attrId, name: target.attrName || '' };
    if (isOzonManufacturerArticleAttr(meta)) {
      return { ...meta, offerId: '__ozon_vendor_code__' };
    }
    if (isOzonSellerCodeAttr(meta)) {
      return { ...meta, offerId: '__ozon_offer_id__' };
    }
  }
  return null;
}

function mpDedicatedLinkEntryMatchesTarget(entry, mp, target, labelMaps = {}) {
  const code = String(mp || '').toLowerCase();
  const e = normalizeAttrMpLinkEntry(entry);
  if (!e || !target || typeof target !== 'object') return false;
  if (target.kind === 'offer' && e.id && isMpOfferFieldAttrId(e.id)) {
    if (String(e.id) === String(target.offerId ?? '')) return true;
  }
  if (target.kind === 'attr') {
    const wantAttrId = String(target.attrId ?? '');
    if (wantAttrId && e.id && !isMpOfferFieldAttrId(e.id) && String(e.id) === wantAttrId) return true;
    // Связь сохранена только по имени (без id) — сравнить с подписью колонки
    if (!e.id && e.name && target.attrName) {
      if (normalizeAttrCompareName(e.name) === normalizeAttrCompareName(target.attrName)) return true;
    }
  }
  // Ozon: в категории может быть __ozon_vendor_code__, а в таблице — характеристика 7236 (и наоборот)
  if (code === 'ozon') {
    const mirror = ozonSkuMirrorTargetMeta(target);
    if (mirror) {
      if (e.id && isMpOfferFieldAttrId(e.id) && String(e.id) === String(mirror.offerId)) return true;
      if (e.id && !isMpOfferFieldAttrId(e.id) && String(e.id) === String(mirror.id)) return true;
      const entryMeta = { id: e.id, name: e.name };
      if (mirror.offerId === '__ozon_vendor_code__' && isOzonManufacturerArticleAttr(entryMeta)) return true;
      if (mirror.offerId === '__ozon_offer_id__' && isOzonSellerCodeAttr(entryMeta)) return true;
    }
  }
  let resolved;
  try {
    resolved = resolveAttrMpLinkTarget(e, code, labelMaps);
  } catch {
    resolved = null;
  }
  if (!resolved) return false;
  if (target.kind === 'attr' && resolved.kind === 'attr' && target.attrId) {
    return String(resolved.attrId) === String(target.attrId);
  }
  if (target.kind === 'offer' && resolved.kind === 'offer' && target.offerId) {
    return String(resolved.offerId) === String(target.offerId);
  }
  return false;
}

/** Связь через category.mp_field_links (поля Main: артикул, бренд и т.д.). */
export function isMpTargetLinkedInDedicatedCharcLinks(dedicatedLinks, mp, target, labelMaps = {}) {
  return Boolean(dedicatedMainFieldForMpTarget(dedicatedLinks, mp, target, labelMaps));
}

/**
 * Какое поле вкладки «Основное» сопоставлено с этой характеристикой/полем МП.
 * Если сопоставлено и артикул, и другое поле — возвращаем sku.
 */
export function dedicatedMainFieldForMpTarget(dedicatedLinks, mp, target, labelMaps = {}) {
  const code = String(mp || '').toLowerCase();
  if (!ATTR_MP_CODES.includes(code) || !target || typeof target !== 'object') return '';
  const links = normalizeCategoryDedicatedCharcLinks(dedicatedLinks);
  const matches = [];
  for (const [key, slot] of Object.entries(links)) {
    if (key === DEDICATED_ADDED_KEYS_FIELD) continue;
    for (const entry of normalizeAttrMpLinkList(slot?.[code])) {
      if (mpDedicatedLinkEntryMatchesTarget(entry, mp, target, labelMaps)) {
        matches.push(key);
        break;
      }
    }
  }
  if (!matches.length) return '';
  if (matches.includes('sku')) return 'sku';
  return matches[0];
}

export function dedicatedMainFieldForMpTargetInCategories(
  categories,
  categoryIds,
  mp,
  target,
  labelMaps = {}
) {
  const ids =
    categoryIds instanceof Set
      ? categoryIds
      : new Set((Array.isArray(categoryIds) ? categoryIds : []).map((id) => String(id)));
  let found = '';
  for (const cat of categories || []) {
    const cid = String(cat?.id ?? '');
    if (ids.size && !ids.has(cid)) continue;
    const field = dedicatedMainFieldForMpTarget(cat?.mp_field_links, mp, target, labelMaps);
    if (field === 'sku') return 'sku';
    if (field && !found) found = field;
  }
  return found;
}

/** Есть ли в attribute_mp_links категорий сопоставление с полем/характеристикой МП. */
export function isMpTargetLinkedInCategoryCategories(
  categories,
  categoryIds,
  mp,
  target,
  labelMaps = {}
) {
  const ids =
    categoryIds instanceof Set
      ? categoryIds
      : new Set((Array.isArray(categoryIds) ? categoryIds : []).map((id) => String(id)));
  for (const cat of categories || []) {
    const cid = String(cat?.id ?? '');
    if (ids.size && !ids.has(cid)) continue;
    const am = cat?.attribute_mp_links;
    if (am && typeof am === 'object' && !Array.isArray(am)) {
      for (const raw of Object.values(am)) {
        const pseudo = [{ mp_links: normalizeAttrMpLinks(raw) }];
        if (findErpAttrLinkedToMpTarget(pseudo, mp, target, labelMaps)) return true;
      }
    }
    if (isMpTargetLinkedInDedicatedCharcLinks(cat?.mp_field_links, mp, target, labelMaps)) {
      return true;
    }
  }
  return false;
}

export function dedicatedCharcLinksForMainField(dedicatedLinks, fieldKey) {
  const key = String(fieldKey || '').trim();
  if (!key || !dedicatedLinks || typeof dedicatedLinks !== 'object') return null;
  if (dedicatedLinks[key]) return dedicatedLinks[key];
  if (key === 'country' && dedicatedLinks.country_of_origin) return dedicatedLinks.country_of_origin;
  if (key === 'country_of_origin' && dedicatedLinks.country) return dedicatedLinks.country;
  return null;
}

export function mappedMpsFromDedicatedMainField(dedicatedLinks, fieldKey) {
  return mappedMpsFromAttrLinks(dedicatedCharcLinksForMainField(dedicatedLinks, fieldKey));
}

/**
 * Цель сопоставления MySell-атрибута с полем МП: поле оффера (__ym_shop_sku__) или id характеристики категории.
 * Только по id записи связи; подпись name — для отображения.
 */
export function resolveAttrMpLinkTarget(entry, mp, labelMaps = {}) {
  const e = normalizeAttrMpLinkEntry(entry);
  if (!e) return null;
  const code = String(mp || '').toLowerCase();
  if (!ATTR_MP_CODES.includes(code)) return null;

  if (e.id && isMpOfferFieldAttrId(e.id)) {
    return { kind: 'offer', offerId: String(e.id) };
  }

  if (e.id) {
    return { kind: 'attr', attrId: String(e.id) };
  }

  return null;
}

export function formatAttrMpLinksSummary(raw) {
  const links = normalizeAttrMpLinks(raw);
  const parts = [];
  const fmt = (list) => list.map((e) => e.name || e.id).filter(Boolean).join(', ');
  if (links.ozon.length) parts.push(`OZ: ${fmt(links.ozon)}`);
  if (links.wb.length) parts.push(`WB: ${fmt(links.wb)}`);
  if (links.ym.length) parts.push(`ЯМ: ${fmt(links.ym)}`);
  return parts.length ? parts.join(' · ') : 'не связано';
}

export function addAttrMpLink(links, mp, entry) {
  const current = normalizeAttrMpLinks(links);
  const code = String(mp || '').toLowerCase();
  if (!ATTR_MP_CODES.includes(code)) return current;
  const nextEntry = normalizeAttrMpLinkEntry(entry);
  if (!nextEntry) return current;
  const list = normalizeAttrMpLinkList([...(current[code] || []), nextEntry]);
  return { ...current, [code]: list };
}

export function removeAttrMpLink(links, mp, entry) {
  const current = normalizeAttrMpLinks(links);
  const code = String(mp || '').toLowerCase();
  if (!ATTR_MP_CODES.includes(code)) return current;
  const drop = attrMpLinkKey(entry);
  if (!drop) return current;
  return {
    ...current,
    [code]: (current[code] || []).filter((e) => attrMpLinkKey(e) !== drop),
  };
}

function matchMpAttribute(entry, attributes, getId) {
  const e = normalizeAttrMpLinkEntry(entry);
  if (!e) return null;
  const list = Array.isArray(attributes) ? attributes : [];
  const idOf = typeof getId === 'function' ? getId : (a) => a?.id;
  if (e.id && !isMpOfferFieldAttrId(e.id)) {
    return list.find((a) => String(idOf(a) ?? '') === String(e.id)) || null;
  }
  return null;
}

/** id полей оффера (__wb_vendor_code__ и т.д.) из списка связей категории. */
export function collectAttrMpLinkOfferFieldIds(entries, mp, labelMaps = {}) {
  const out = [];
  const seen = new Set();
  for (const entry of normalizeAttrMpLinkList(entries)) {
    if (isMpOfferFieldAttrId(entry?.id)) {
      const id = String(entry.id);
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
      continue;
    }
    const target = resolveAttrMpLinkTarget(entry, mp, labelMaps);
    if (target?.kind === 'offer' && target.offerId) {
      const id = String(target.offerId);
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/** Значение MySell-атрибута для зеркала в поле/характеристике МП при включённой связи. */
export function resolveLinkedErpAttrMirror(formData, categoryAttributes, mp, target, labelMaps = {}) {
  const code = String(mp || '').toLowerCase();
  let erp = findErpAttrLinkedToMpTarget(categoryAttributes, code, target, labelMaps);
  if (
    !erp?.id &&
    target?.kind === 'attr' &&
    code === 'ozon' &&
    isOzonManufacturerArticleAttr({ id: target.attrId, name: target.attrName })
  ) {
    erp = findErpAttrLinkedToMpTarget(
      categoryAttributes,
      code,
      { kind: 'offer', offerId: '__ozon_vendor_code__' },
      labelMaps
    );
  }
  if (!erp?.id) return null;
  const linkKey = erpAttrLinkFieldKey(erp.id);
  if (!isMpFieldLinked(formData?.mp_field_links, linkKey, code)) return null;
  const val = formData?.attributeValues?.[String(erp.id)];
  if (val == null || String(val).trim() === '') return null;
  return String(val);
}

export function findLinkedMpAttributes(link, attributes, getId, getName, opts = {}) {
  const { labelMaps = {}, mp = '' } = opts && typeof opts === 'object' ? opts : {};
  const entries = normalizeAttrMpLinkList(link);
  const out = [];
  const seen = new Set();
  const list = Array.isArray(attributes) ? attributes : [];
  const idOf = typeof getId === 'function' ? getId : (a) => a?.id;
  for (const entry of entries) {
    if (isMpOfferFieldAttrId(entry?.id)) continue;
    let hit = matchMpAttribute(entry, attributes, getId);
    if (!hit && mp) {
      const target = resolveAttrMpLinkTarget(entry, mp, labelMaps);
      if (target?.kind === 'attr') {
        hit = list.find((a) => String(idOf(a) ?? '') === String(target.attrId)) || null;
      }
    }
    if (!hit) continue;
    const k = String(idOf(hit) ?? '') || attrMpLinkKey(entry);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(hit);
  }
  return out;
}

export function findLinkedMpAttribute(link, attributes, getId, getName) {
  return findLinkedMpAttributes(link, attributes, getId, getName)[0] || null;
}

export function mpAttributeOptionValue(attr, getId, getName) {
  const id = String((typeof getId === 'function' ? getId(attr) : attr?.id) ?? '').trim();
  const name = String((typeof getName === 'function' ? getName(attr) : attr?.name) ?? '').trim();
  return JSON.stringify({ id, name });
}

export function parseMpAttributeOptionValue(raw) {
  if (!raw) return null;
  try {
    return normalizeAttrMpLinkEntry(JSON.parse(raw));
  } catch {
    return normalizeAttrMpLinkEntry(raw);
  }
}

const MP_SHORT = { ozon: 'OZ', wb: 'WB', ym: 'ЯМ' };
const MP_TITLE = { ozon: 'Ozon', wb: 'Wildberries', ym: 'Яндекс.Маркет' };

function displayMpAttrValue(raw, attr, resolveDisplay) {
  if (typeof resolveDisplay === 'function') return resolveDisplay(attr, raw) || '';
  if (raw == null) return '';
  return String(raw).trim();
}

/**
 * Расхождения MySell-атрибута с явно связанными характеристиками МП.
 */
export function getLinkedAttrMpDiffs(attr, mainValue, ctx = {}) {
  const links = normalizeAttrMpLinks(attr?.mp_links);
  const out = [];
  const formLike = ctx.formData || ctx;
  for (const mp of ATTR_MP_CODES) {
    for (const entry of links[mp] || []) {
      const target = resolveAttrMpLinkTarget(entry, mp, ctx.labelMaps || {});
      if (target?.kind !== 'offer') continue;
      const text = readMpOfferFieldValue(formLike, target.offerId);
      if (attrValuesDiffer(mainValue, text)) {
        out.push({
          mp,
          label: MP_SHORT[mp],
          title: `${MP_TITLE[mp]}: «${text}»`,
          value: text,
        });
      }
    }
  }
  for (const ozonHit of findLinkedMpAttributes(links.ozon, ctx.ozonAttributes, undefined, undefined, {
    labelMaps: ctx.labelMaps || {},
    mp: 'ozon',
  })) {
    if (ozonHit?.id == null || isMpOfferFieldAttrId(ozonHit.id)) continue;
    const raw = ctx.ozonAttributeValues?.[String(ozonHit.id)];
    const text = displayMpAttrValue(raw, ozonHit, ctx.resolveOzonDisplay);
    if (attrValuesDiffer(mainValue, text)) {
      out.push({
        mp: 'ozon',
        label: MP_SHORT.ozon,
        title: `${MP_TITLE.ozon}: «${text}»`,
        value: text,
      });
    }
  }
  for (const wbHit of findLinkedMpAttributes(links.wb, ctx.wbAttributes, ctx.wbAttrKey, ctx.wbAttrName, {
    labelMaps: ctx.labelMaps || {},
    mp: 'wb',
  })) {
    if (isMpOfferFieldAttrId(wbHit?.id ?? wbHit?.charcID)) continue;
    const key = ctx.wbAttrKey ? ctx.wbAttrKey(wbHit) : String(wbHit.id ?? '');
    const raw = ctx.wbAttributeValues?.[key];
    const text = raw == null ? '' : String(raw);
    if (attrValuesDiffer(mainValue, text)) {
      out.push({
        mp: 'wb',
        label: MP_SHORT.wb,
        title: `${MP_TITLE.wb}: «${text}»`,
        value: text,
      });
    }
  }
  for (const ymHit of findLinkedMpAttributes(links.ym, ctx.ymAttributes, undefined, undefined, {
    labelMaps: ctx.labelMaps || {},
    mp: 'ym',
  })) {
    if (ymHit?.id == null || isMpOfferFieldAttrId(ymHit.id)) continue;
    const raw = ctx.ymAttributeValues?.[String(ymHit.id)];
    const text = displayMpAttrValue(raw, ymHit, ctx.resolveYmDisplay);
    if (attrValuesDiffer(mainValue, text)) {
      out.push({
        mp: 'ym',
        label: MP_SHORT.ym,
        title: `${MP_TITLE.ym}: «${text}»`,
        value: text,
      });
    }
  }
  return out;
}

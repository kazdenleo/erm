/**
 * Выгрузка данных карточки товара ERP на маркетплейсы (Ozon, WB, Яндекс.Маркет).
 */

import integrationsService from './integrations.service.js';
import productsService from './products.service.js';
import {
  parseUserCategoryMarketplaceMappings,
  extractOzonDescTypeForCache
} from './productsExport.service.js';
import { query } from '../config/database.js';
import logger from '../utils/logger.js';
import { addRuntimeNotification } from '../utils/runtime-notifications.js';
import { getYandexHttpsAgent } from '../utils/yandex-https-agent.js';
import {
  gramsToKg,
  overlayCategoryDedicatedMpLinks,
  isMpFieldLinked,
  mmToCm,
  normalizeMpFieldLinks,
  resolveCardTextForPush,
  resolveDimensionsMmForPush,
  resolveProductDimensionsMmForPush,
  shouldPushDimensions,
  ymParamMatchesOfferField,
} from '../utils/productMpFieldLinks.js';
import {
  getProductImageUrlsForMarketplace,
  getProductImageUrlsForMarketplacePush,
} from './marketplaceProductImages.service.js';
import {
  applyOzonCategoryProductSizeAttrs,
  WB_ITEM_DIM_CHARC,
  WB_PACK_DIM_CHARC,
} from '../utils/marketplaceDimensions.js';
import {
  detectOzonDimensionsLockedFromInfo,
  errorIndicatesOzonVwcLock,
  errorsIndicateOzonVwcLock,
  isOzonPackagingDimensionsLocked,
  withOzonDraftDimensionsLock,
  withOzonDraftDimensionsSent,
} from '../utils/ozonDimensionsLock.js';
import { isOzonRichContentAttrId } from '../utils/marketplaceRichContent.js';
import {
  isOzonVideoCoverAttrId,
  OZON_VIDEO_COVER_ATTR_ID,
  OZON_VIDEO_COVER_COMPLEX_ID,
} from '../utils/videoCoverTemplate.js';
import { absoluteProductImageUrl } from './marketplaceProductImages.service.js';
import {
  applyOzonDescriptionHtml,
  plainTextToMarketplaceHtml,
} from '../utils/marketplaceDescriptionHtml.js';
import {
  OZON_ALTERNATIVE_ARTICLES_ATTR_ID,
  OZON_PARTNUMBER_ATTR_ID,
  collapseOzonNonCollectionAttrValues,
  isOzonFreeTextMpAttr,
  ozonAttrValuesForApi,
} from '../utils/ozonManufacturerArticle.js';
import {
  buildOzonComplexAttributesApiPayload,
  findOzonVehicleGroups,
  normalizeOzonComplexAttributes,
  ozonVehicleAttrIds,
} from '../utils/ozonComplexAttributes.js';
import {
  isTnVedAttributeName,
  leadingTnVedDigits,
  matchOzonTnVedDictEntry,
  normalizeTnVedDigits,
  ozonTnVedApiValuesFromDictEntry,
  ymCommodityCodesWithTnVed,
} from '../utils/tnVedAttribute.js';
import {
  applyErpBarcodesToWbCardSizes,
  buildWbCharacteristics,
} from '../utils/wbPushCharacteristics.js';
import {
  normalizeBarcodeRows,
  mergeBarcodesFromMarketplace,
  barcodeToSendToMarketplace,
  barcodesToSendToMarketplace,
  coerceBarcodeString,
} from '../utils/productBarcodes.js';
import {
  allocateProductBarcode,
  generateWbBarcodeFromApi,
} from './productBarcodeAllocate.service.js';
import { sanitizeWbVendorCode } from '../utils/wbVendorCode.js';
import { SYSTEM_ATTR_KEYS } from '../utils/attributeFormula.js';
import { ozonApiPostWithRetry } from '../utils/ozonSellerApi.js';
import { refreshComputedAttributeValues } from './computedAttributes.service.js';
import { resolveMappedBrand, searchMarketplaceBrands } from './marketplaceBrandDirectory.service.js';
import { pickDirectoryBrandName } from '../utils/marketplaceBrandDirectory.js';

const ALL_MP = ['ozon', 'wb', 'ym'];

function normalizeMp(marketplace) {
  const m = String(marketplace || '').toLowerCase();
  if (m === 'all') return [...ALL_MP];
  if (m === 'wildberries') return ['wb'];
  if (m === 'yandex' || m === 'yandexmarket') return ['ym'];
  if (ALL_MP.includes(m)) return [m];
  const err = new Error('Неизвестный маркетплейс. Допустимо: ozon, wb, ym, all.');
  err.statusCode = 400;
  throw err;
}

function trimOrNull(v) {
  if (v == null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

function parseJsonObject(v) {
  if (v == null) return {};
  if (typeof v === 'object' && !Array.isArray(v)) return { ...v };
  if (typeof v === 'string') {
    try {
      const p = JSON.parse(v);
      return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
    } catch {
      return {};
    }
  }
  return {};
}

async function loadCategoryPushContext(userCategoryId) {
  if (userCategoryId == null || userCategoryId === '') {
    return { mappings: {}, mpFieldLinks: {}, attributeMpLinks: {} };
  }
  const r = await query(
    `SELECT marketplace_mappings, mp_field_links,
            (
              SELECT jsonb_object_agg(ca.attribute_id::text, COALESCE(ca.mp_links, '{}'::jsonb))
              FROM category_attributes ca
              WHERE ca.user_category_id = user_categories.id
            ) AS attribute_mp_links
     FROM user_categories WHERE id = $1`,
    [userCategoryId]
  );
  const row = r.rows[0] || {};
  return {
    mappings: parseUserCategoryMarketplaceMappings(row.marketplace_mappings),
    mpFieldLinks: row.mp_field_links,
    attributeMpLinks:
      row.attribute_mp_links && typeof row.attribute_mp_links === 'object'
        ? row.attribute_mp_links
        : {},
  };
}

/** Автовыгрузка только обновляет существующие карточки и не создаёт новые на МП. */
const UPDATE_ONLY_SKIP_MESSAGE = 'Карточки нет на маркетплейсе — автовыгрузка новые карточки не создаёт';

function isLinkedToMp(product, mp) {
  try {
    assertLinked(product, mp);
    return true;
  } catch {
    return false;
  }
}

function assertLinked(product, mp) {
  if (mp === 'ozon') {
    const offer = trimOrNull(product.sku_ozon);
    const pid = product.ozon_product_id ?? product.marketplace_ozon_product_id;
    if (!offer && (pid == null || pid === '')) {
      const err = new Error('Товар не связан с Ozon: укажите offer_id или product_id.');
      err.statusCode = 400;
      throw err;
    }
  }
  if (mp === 'wb') {
    const nm = trimOrNull(product.sku_wb);
    const vendor =
      sanitizeWbVendorCode(product.mp_wb_vendor_code) ||
      sanitizeWbVendorCode(product.sku) ||
      sanitizeWbVendorCode(product.sku_ozon);
    if (!nm && !vendor) {
      const err = new Error(
        'Для Wildberries укажите nmId существующей карточки или артикул продавца (vendorCode) для создания.'
      );
      err.statusCode = 400;
      throw err;
    }
  }
  if (mp === 'ym') {
    if (!trimOrNull(product.sku_ym)) {
      const err = new Error('Товар не связан с Яндекс.Маркет: укажите offerId.');
      err.statusCode = 400;
      throw err;
    }
  }
}

function ozonRichContentValue(raw) {
  if (raw == null || raw === '') return '';
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return '';
    try {
      const p = JSON.parse(s);
      if (p && typeof p === 'object' && !Array.isArray(p) && (p.content || p.version != null)) {
        return JSON.stringify(p);
      }
    } catch {
      /* already a JSON string or free text */
    }
    return s;
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    if (raw.value != null && typeof raw.value === 'string') return ozonRichContentValue(raw.value);
    if (Array.isArray(raw.content) || raw.version != null) return JSON.stringify(raw);
  }
  return '';
}

function buildOzonAttributesArray(ozonAttrs, schemaList) {
  const obj = parseJsonObject(ozonAttrs);
  const schemaById = new Map();
  for (const a of Array.isArray(schemaList) ? schemaList : []) {
    const id = Number(a?.id ?? a?.attribute_id);
    if (Number.isFinite(id) && id > 0) schemaById.set(id, a);
  }
  const out = [];
  for (const [key, raw] of Object.entries(obj)) {
    const id = Number(key);
    if (!Number.isFinite(id) || id <= 0) continue;
    if (raw == null || raw === '') continue;
    // Видеообложка — только в complex_attributes
    if (isOzonVideoCoverAttrId(id)) continue;
    // Обычное видео (имя/ссылка) тоже не дублируем в плоских attributes
    if (id === 21837 || id === 21841) continue;

    if (isOzonRichContentAttrId(id)) {
      const s = ozonRichContentValue(raw);
      if (!s) continue;
      out.push({ complex_id: 0, id, values: [{ value: s }] });
      continue;
    }

    const values = ozonAttrValuesForApi(id, raw, schemaById.get(id) || { id });
    if (!values) continue;
    out.push({ complex_id: 0, id, values });
  }
  return collapseOzonNonCollectionAttrValues(out);
}

function mergeOzonComplexAttributeBlocks(...blocks) {
  const out = [];
  for (const list of blocks) {
    if (Array.isArray(list) && list.length) out.push(...list);
  }
  return out.length ? out : null;
}

/** Видеообложка Ozon: complex_id 100002, attribute 21845. */
function buildOzonVideoCoverComplexAttributes(ozonAttrs, videoCoverSlides) {
  const obj = parseJsonObject(ozonAttrs);
  let url = String(obj[String(OZON_VIDEO_COVER_ATTR_ID)] ?? obj[OZON_VIDEO_COVER_ATTR_ID] ?? '').trim();
  if (!url && videoCoverSlides?.coverPublicUrl) {
    url = String(videoCoverSlides.coverPublicUrl).trim();
  }
  if (!url && videoCoverSlides?.coverUrl) {
    url = absoluteProductImageUrl(videoCoverSlides.coverUrl);
  }
  if (!url) return null;
  if (!/^https?:\/\//i.test(url)) {
    url = absoluteProductImageUrl(url);
  }
  if (!url || !/^https?:\/\//i.test(url)) return null;
  return [
    {
      attributes: [
        {
          id: OZON_VIDEO_COVER_ATTR_ID,
          complex_id: OZON_VIDEO_COVER_COMPLEX_ID,
          values: [{ dictionary_value_id: 0, value: url }],
        },
      ],
    },
  ];
}

async function applyMappedOzonBrand(item, product) {
  if (!isMpFieldLinked(product?.mp_field_links, 'brand', 'ozon')) return;
  const mapped = await resolveMappedBrand(product, 'ozon');
  if (!mapped?.id && !mapped?.name) return;
  const values =
    mapped.id && /^\d+$/.test(String(mapped.id))
      ? [{ dictionary_value_id: Number(mapped.id) }]
      : mapped.name
        ? [{ value: mapped.name }]
        : null;
  if (!values) return;
  const attrs = Array.isArray(item.attributes) ? [...item.attributes] : [];
  const idx = attrs.findIndex((a) => Number(a.id) === 85);
  const next = { complex_id: 0, id: 85, values };
  if (idx >= 0) attrs[idx] = next;
  else attrs.push(next);
  item.attributes = attrs;
}

const ozonTnVedDictCache = new Map();

function ozonTnVedCacheKey(attrId, descId, typeId, digits) {
  return `${attrId}:${descId}:${typeId}:${digits}`;
}

function tnVedDigitsFromOzonAttrValues(vals) {
  const list = Array.isArray(vals) ? vals : [];
  for (const v of list) {
    const text = String(v?.value ?? '').trim();
    const lead = leadingTnVedDigits(text) || normalizeTnVedDigits(text);
    if (lead) return lead;
  }
  return '';
}

function productTnVedFallbackCode(product) {
  return (
    normalizeTnVedDigits(product?.tn_ved_code) ||
    normalizeTnVedDigits(product?.tnVedCode) ||
    // Fallback на старый код категории (до миграции на поле товара).
    normalizeTnVedDigits(product?.category_tn_ved_code) ||
    ''
  );
}

/**
 * Ozon «ТН ВЭД коды ЕАЭС» — словарная характеристика: голые цифры ('8421310000')
 * дают недочёт. Ищем значение справочника текущей категории (type_id) и шлём dictionary_value_id.
 */
async function resolveOzonTnVedDictionaryAttrs(item, schemaList, descId, typeId, ctx, product) {
  const schema = (Array.isArray(schemaList) ? schemaList : []).filter((a) =>
    isTnVedAttributeName(a?.name ?? a?.attribute_name ?? a?.title ?? '')
  );
  if (!schema.length) return;

  const attrs = Array.isArray(item.attributes) ? [...item.attributes] : [];
  const apiOpts = {
    profileId: ctx.profileId ?? ctx.profile_id ?? null,
    organizationId: ctx.organizationId ?? ctx.organization_id ?? null,
    priority: 'high',
  };
  const fallbackCode = productTnVedFallbackCode(product);

  for (const a of schema) {
    const id = Number(a.id ?? a.attribute_id);
    if (!Number.isFinite(id) || id <= 0) continue;
    const idx = attrs.findIndex((x) => Number(x.id) === id);
    const current = idx >= 0 ? attrs[idx] : null;
    const vals = Array.isArray(current?.values) ? current.values : [];

    const existingDictId = vals
      .map((v) => Number(v?.dictionary_value_id))
      .find((n) => Number.isFinite(n) && n > 0);
    const existingDictStr = existingDictId != null ? String(existingDictId) : '';
    if (existingDictStr && existingDictStr.length !== 10) continue;

    let query = tnVedDigitsFromOzonAttrValues(vals);
    if (query && /^\d+$/.test(query) && query.length !== 10) {
      const next = {
        complex_id: 0,
        id,
        values: [{ dictionary_value_id: Number(query) }],
      };
      if (idx >= 0) attrs[idx] = next;
      else attrs.push(next);
      continue;
    }
    if (!query) query = fallbackCode;
    if (!query) continue;

    const cacheKey = ozonTnVedCacheKey(id, descId, typeId, query);
    let hit = ozonTnVedDictCache.get(cacheKey);
    if (hit === undefined) {
      let found = [];
      try {
        found = await integrationsService.searchOzonAttributeValues(id, descId, typeId, query, apiOpts);
      } catch (e) {
        logger.warn('[CardPush] Ozon TN VED dict search failed', { id, query, err: e?.message || e });
        continue;
      }
      hit = matchOzonTnVedDictEntry(found, query);
      ozonTnVedDictCache.set(cacheKey, hit || null);
      if (ozonTnVedDictCache.size > 800) {
        const first = ozonTnVedDictCache.keys().next().value;
        if (first != null) ozonTnVedDictCache.delete(first);
      }
    }
    const nextVals = ozonTnVedApiValuesFromDictEntry(hit);
    if (!nextVals) {
      logger.warn('[CardPush] Ozon TN VED dict value not found', { id, query, descId, typeId });
      continue;
    }
    const next = { complex_id: 0, id, values: nextVals };
    if (idx >= 0) attrs[idx] = next;
    else attrs.push(next);
  }
  item.attributes = attrs;
}

const OZON_OEM_ATTR_ID = 7324;
const ozonBareDictValueCache = new Map();

function ozonSchemaDictionaryId(a) {
  const n = Number(a?.dictionary_id ?? a?.attribute_dictionary_id ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Словарное поле, сохранённое голым числом без «Подпись->id» (например «972262414» или «2»):
 * Ozon сверяет { value } с подписями справочника и такое отклоняет. Число ищем среди подписей
 * справочника, не нашли — значит это уже dictionary_value_id.
 */
export async function resolveOzonBareDictionaryValues(item, schemaList, descId, typeId, ctx = {}) {
  const dictAttrs = new Set();
  for (const a of Array.isArray(schemaList) ? schemaList : []) {
    const id = Number(a?.id ?? a?.attribute_id);
    if (!Number.isFinite(id) || id <= 0 || id === 85 || ozonSchemaDictionaryId(a) === 0) continue;
    if (id === OZON_OEM_ATTR_ID || id === OZON_PARTNUMBER_ATTR_ID || id === OZON_ALTERNATIVE_ARTICLES_ATTR_ID) continue;
    if (isTnVedAttributeName(a?.name ?? a?.attribute_name ?? '') || isOzonFreeTextMpAttr(a)) continue;
    dictAttrs.add(id);
  }
  if (!dictAttrs.size || !Array.isArray(item?.attributes)) return;

  const apiOpts = {
    profileId: ctx.profileId ?? ctx.profile_id ?? null,
    organizationId: ctx.organizationId ?? ctx.organization_id ?? null,
    priority: 'high',
  };
  const attrs = [...item.attributes];
  for (let i = 0; i < attrs.length; i += 1) {
    const attr = attrs[i];
    const id = Number(attr?.id);
    if (!dictAttrs.has(id) || !Array.isArray(attr.values)) continue;
    let changed = false;
    const values = [];
    for (const v of attr.values) {
      const did = Number(v?.dictionary_value_id);
      const text = String(v?.value ?? '').trim();
      if ((Number.isFinite(did) && did > 0) || !/^\d+$/.test(text)) {
        values.push(v);
        continue;
      }
      const cacheKey = `${id}:${descId}:${typeId}:${text}`;
      let hit = ozonBareDictValueCache.get(cacheKey);
      if (hit === undefined) {
        try {
          // Поиск Ozon принимает от 2 символов; однозначные подписи («2») ищем в первой странице справочника.
          const found =
            text.length < 2
              ? (await integrationsService.getOzonAttributeValues(id, descId, typeId, { ...apiOpts, limit: 100 }))
                  ?.result || []
              : await integrationsService.searchOzonAttributeValues(id, descId, typeId, text, apiOpts);
          const match = (Array.isArray(found) ? found : []).find((x) => String(x?.value ?? '').trim() === text);
          if (match && Number(match.id) > 0) hit = Number(match.id);
          else hit = text.length < 2 ? null : Number(text);
          ozonBareDictValueCache.set(cacheKey, hit);
          if (ozonBareDictValueCache.size > 2000) {
            ozonBareDictValueCache.delete(ozonBareDictValueCache.keys().next().value);
          }
        } catch (e) {
          logger.warn('[CardPush] Ozon dictionary value search failed', { id, text, err: e?.message || e });
          values.push(v);
          continue;
        }
      }
      if (hit == null) {
        values.push(v);
        continue;
      }
      values.push({ dictionary_value_id: hit });
      changed = true;
    }
    if (changed) attrs[i] = { ...attr, values };
  }
  item.attributes = attrs;
}

function isOzonNeedsMarkingCodeAttr(attr) {
  const n = String(attr?.name || attr?.attribute_name || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/\s+/g, ' ')
    .trim();
  if (n.includes('нужен код маркировки')) return true;
  const type = String(attr?.type || attr?.attribute_type || '').toLowerCase();
  return type === 'boolean' && n.includes('маркировк');
}

function ozonAttrHasPushedValue(a) {
  const vals = Array.isArray(a?.values) ? a.values : [];
  return vals.some((v) => {
    if (!v) return false;
    if (v.dictionary_value_id != null && Number(v.dictionary_value_id) > 0) return true;
    return String(v.value || '').trim() !== '';
  });
}

/** Обязательное «Нужен код маркировки»: Boolean без справочника — true/false. */
async function ensureOzonNeedsMarkingAttribute(item, schemaList, descId, typeId, ctx) {
  const schema = (Array.isArray(schemaList) ? schemaList : []).filter(isOzonNeedsMarkingCodeAttr);
  if (!schema.length) return;
  const attrs = Array.isArray(item.attributes) ? [...item.attributes] : [];
  for (const a of schema) {
    const id = Number(a.id ?? a.attribute_id);
    if (!Number.isFinite(id) || id <= 0) continue;
    const idx = attrs.findIndex((x) => Number(x.id) === id);
    if (idx >= 0 && ozonAttrHasPushedValue(attrs[idx])) continue;
    const type = String(a.type || a.attribute_type || '').toLowerCase();
    let values = [{ value: type === 'boolean' ? 'false' : 'Нет' }];
    if (type !== 'boolean') {
      try {
        const dict = await integrationsService.getOzonAttributeValues(id, descId, typeId, {
          profileId: ctx.profileId ?? null,
          organizationId: ctx.organizationId ?? null,
          limit: 100,
        });
        const list = Array.isArray(dict?.result) ? dict.result : [];
        const picked =
          list.find((v) => /^(нет|no)$/i.test(String(v.value || v.name || '').trim())) ||
          list.find((v) => /нет/i.test(String(v.value || v.name || '')));
        const did = Number(picked?.id);
        if (picked && Number.isFinite(did) && did > 0) {
          values = [{ dictionary_value_id: did, value: String(picked.value || 'Нет') }];
        } else if (picked?.value) {
          values = [{ value: String(picked.value) }];
        }
      } catch (e) {
        logger.warn('[CardPush] Ozon marking dictionary failed', {
          id,
          error: e?.message || String(e),
        });
      }
    }
    const next = { complex_id: 0, id, values };
    if (idx >= 0) attrs[idx] = next;
    else attrs.push(next);
  }
  item.attributes = attrs;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Человекочитаемые описания кодов ошибок Ozon (когда API отдаёт только code). */
const OZON_ERROR_CODE_RU = {
  warning_attribute_values_out_of_range:
    'Значение характеристики вне допустимого диапазона. Проверьте числовые атрибуты на вкладке Ozon (габариты, вес, количество и т.п.) — они должны попадать в min/max категории.',
  attribute_values_out_of_range:
    'Значение характеристики вне допустимого диапазона. Исправьте число на вкладке Ozon в пределах, которые задаёт категория.',
  ATTR_VALUE_OUT_OF_RANGE:
    'Значение характеристики вне допустимого диапазона.',
    warning_attribute_values_not_from_dictionary:
    'Значение характеристики не из списка Ozon. Если это OEM / артикул производителя — введите номер текстом, не как значение справочника.',
  attribute_values_not_from_dictionary:
    'Значение характеристики не из списка Ozon. Если это OEM / артикул производителя — введите номер текстом, не как значение справочника.',
  required_attribute_missing:
    'Не заполнен обязательный атрибут. Заполните его на вкладке Ozon.',
  ATTRIBUTE_IS_REQUIRED:
    'Не заполнен обязательный атрибут.',
  price_is_negative:
    'Цена не может быть отрицательной. Проверьте цену товара в кабинете Ozon / выгрузку цен.',
  PRICE_IS_NEGATIVE:
    'Цена не может быть отрицательной.',
  barcode_already_exist_error:
    'Штрихкод уже используется для другого товара. Если это тот же товар — не отправляйте ШК повторно, Ozon уже хранит его на карточке.',
  barcode_already_exists_error:
    'Штрихкод уже используется для другого товара. Если это тот же товар — не отправляйте ШК повторно, Ozon уже хранит его на карточке.',
  min_price_greater_than_price:
    'Минимальная цена должна быть меньше цены продажи. Исправьте min_price или цену в кабинете Ozon.',
  MIN_PRICE_GREATER_THAN_PRICE:
    'Минимальная цена должна быть меньше цены продажи.',
  warning_description_length:
    'Слишком короткое или длинное описание. Проверьте текст описания на вкладке Ozon.',
  warning_name_length:
    'Слишком короткое или длинное название. Проверьте название на вкладке Ozon.',
  SKU_VWC_IS_NOT_EDITABLE:
    'Изменить габариты и вес нельзя: Ozon уже замерил их и закрепил за карточкой. Если замер неверный — напишите в поддержку Ozon.',
};

function translateOzonErrorCode(code) {
  const c = String(code || '').trim();
  if (!c) return null;
  if (OZON_ERROR_CODE_RU[c]) return OZON_ERROR_CODE_RU[c];
  const lower = c.toLowerCase();
  if (OZON_ERROR_CODE_RU[lower]) return OZON_ERROR_CODE_RU[lower];
  if (/out_of_range/i.test(c)) {
    return 'Значение характеристики вне допустимого диапазона (слишком большое или слишком маленькое).';
  }
  if (/dictionary|not_from_list|enum/i.test(c)) {
    return 'Значение характеристики должно быть из списка Ozon, а не произвольный текст.';
  }
  if (/required/i.test(c)) {
    return 'Не заполнен обязательный атрибут.';
  }
  if (/price/i.test(c) && /negativ|min/i.test(c)) {
    return 'Проблема с ценой или минимальной ценой в кабинете Ozon.';
  }
  return null;
}

function extractOzonErrorTexts(err) {
  if (!err || typeof err !== 'object') return {};
  const texts = err.texts || err.human_texts || err.ErrorHumanTexts || null;
  const fromTexts = texts && typeof texts === 'object'
    ? {
        attribute_name: texts.attribute_name,
        description: texts.description || texts.short_description || texts.message,
        message: texts.message,
        hint_code: texts.hint_code,
        params: texts.params,
      }
    : {};
  return {
    attribute_name: err.attribute_name || fromTexts.attribute_name || err.field || null,
    attribute_id: err.attribute_id ?? err.attributeId ?? null,
    description:
      err.description ||
      fromTexts.description ||
      err.message ||
      fromTexts.message ||
      null,
    code: err.code || fromTexts.hint_code || null,
    level: err.level || null,
    params: Array.isArray(err.params)
      ? err.params
      : Array.isArray(fromTexts.params)
        ? fromTexts.params
        : null,
  };
}

/** Текст одной ошибки import/info / product info для показа пользователю. */
function formatOzonImportErrorLine(err) {
  if (err == null) return null;
  if (typeof err === 'string') {
    const t = err.trim();
    if (!t) return null;
    const translated = translateOzonErrorCode(t);
    return translated && translated !== t ? `${translated} (код: ${t})` : t;
  }

  const parsed = extractOzonErrorTexts(err);
  const attrParts = [];
  if (parsed.attribute_name) attrParts.push(String(parsed.attribute_name).trim());
  if (parsed.attribute_id != null && String(parsed.attribute_id).trim() !== '') {
    attrParts.push(`id ${parsed.attribute_id}`);
  }
  const attrLabel = attrParts.filter(Boolean).join(', ');

  let desc = String(parsed.description || '').trim();
  const code = String(parsed.code || '').trim();
  // Если description — это тот же технический code, переводим
  if (!desc || desc === code || /^[a-z0-9_]+$/i.test(desc)) {
    const translated = translateOzonErrorCode(desc || code);
    if (translated) desc = translated;
  } else if (code && translateOzonErrorCode(code) && desc === code) {
    desc = translateOzonErrorCode(code);
  }

  if (Array.isArray(parsed.params) && parsed.params.length) {
    const paramStr = parsed.params
      .map((p) => {
        if (p == null) return null;
        if (typeof p === 'string') return p;
        const n = String(p.name || p.key || '').trim();
        const v = String(p.value ?? p.val ?? '').trim();
        if (n && v) return `${n}=${v}`;
        return v || n || null;
      })
      .filter(Boolean)
      .join(', ');
    if (paramStr) desc = desc ? `${desc} (${paramStr})` : paramStr;
  }

  if (!attrLabel && !desc && !code) return null;
  if (attrLabel && desc) {
    const withCode =
      code && !desc.includes(code) && !/^[а-яё]/i.test(code) ? ` [${code}]` : '';
    return `${attrLabel}: ${desc}${withCode}`;
  }
  if (desc) {
    if (code && desc !== code && !desc.includes(code) && translateOzonErrorCode(code)) {
      return `${desc} [${code}]`;
    }
    return desc;
  }
  const translated = translateOzonErrorCode(code);
  return translated ? `${translated} (код: ${code})` : code;
}

function splitOzonImportErrors(errors) {
  const critical = [];
  const warnings = [];
  if (!Array.isArray(errors)) return { critical, warnings };
  for (const e of errors) {
    const line = formatOzonImportErrorLine(e);
    if (!line) continue;
    const level = String(e?.level || '').toUpperCase();
    if (level.includes('WARNING')) warnings.push(line);
    else critical.push(line);
  }
  return { critical, warnings };
}

/** Ошибки карточки из /v3/product/info/list (то, что видит кабинет продавца). */
function collectOzonProductInfoErrors(infoItem) {
  if (!infoItem || typeof infoItem !== 'object') return [];
  const raw = [];
  if (Array.isArray(infoItem.errors)) raw.push(...infoItem.errors);
  if (Array.isArray(infoItem.statuses)) {
    for (const st of infoItem.statuses) {
      if (Array.isArray(st?.errors)) raw.push(...st.errors);
      const msg = String(
        st?.message || st?.description || st?.status_description || st?.status_tooltip || ''
      ).trim();
      const name = String(st?.status_name || st?.status || st?.name || '').trim();
      const state = String(st?.status_state || st?.state || '').toUpperCase();
      const failed = st?.is_failed === true || st?.failed === true;
      if (
        msg &&
        (failed ||
          state.includes('FAIL') ||
          state.includes('ERROR') ||
          /ошиб|error|fail/i.test(name) ||
          /ошиб|error|отрицательн|минимальн/i.test(msg))
      ) {
        raw.push({
          level: /недоч|warning|контент/i.test(msg) ? 'ERROR_LEVEL_WARNING' : 'ERROR_LEVEL_ERROR',
          message: msg,
          attribute_name: name || null,
        });
      } else if (msg && (state.includes('WARN') || /недоч|warning/i.test(name))) {
        raw.push({ level: 'ERROR_LEVEL_WARNING', message: msg, attribute_name: name || null });
      }
    }
  }
  const statusObj = infoItem.status;
  if (statusObj && typeof statusObj === 'object') {
    const state = String(statusObj.state || statusObj.status || '').toLowerCase();
    const desc = String(statusObj.state_failed || statusObj.moderate_status || '').trim();
    if (desc && (state.includes('fail') || state.includes('error') || /ошиб/i.test(desc))) {
      raw.push({ level: 'ERROR_LEVEL_ERROR', message: desc });
    }
  }
  const vis = infoItem.visibility_details;
  if (vis && typeof vis === 'object') {
    if (vis.has_price === false) {
      raw.push({
        level: 'ERROR_LEVEL_ERROR',
        message: 'У товара не задана цена (visibility: has_price=false)',
      });
    }
  }
  return raw;
}

/** Кабинет ещё не видит цену: /v3/product/import её не записывает, нужен import/prices. */
function isStaleOzonCabinetPriceError(err) {
  const s = [
    err?.code,
    err?.message,
    err?.description,
    formatOzonImportErrorLine(err),
  ]
    .map((x) => String(x || '').toLowerCase())
    .join(' ');
  return (
    s.includes('price_is_negative') ||
    s.includes('has_price=false') ||
    s.includes('цена не может быть отрицательной') ||
    s.includes('не задана цена')
  );
}

function collectOzonInfoBarcodes(info) {
  const out = [];
  const seen = new Set();
  const add = (v) => {
    const s = coerceBarcodeString(v);
    if (!s || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  if (!info || typeof info !== 'object') return out;
  add(info.barcode);
  if (Array.isArray(info.barcodes)) {
    for (const b of info.barcodes) add(b);
  }
  return out;
}

function ozonBarcodesAlreadyOnCard(toSend, info) {
  const have = new Set(collectOzonInfoBarcodes(info));
  if (!have.size) return false;
  const send = (Array.isArray(toSend) ? toSend : []).map((x) => coerceBarcodeString(x)).filter(Boolean);
  if (!send.length) return true;
  return send.every((b) => have.has(b));
}

function barcodeMentionedInOzonError(err) {
  const s = [
    err?.texts?.message,
    err?.texts?.description,
    err?.message,
    err?.description,
    ...(Array.isArray(err?.params) ? err.params.map((p) => (p && typeof p === 'object' ? p.value : p)) : []),
  ]
    .map((x) => String(x || ''))
    .join(' ');
  const m = s.match(/\b(\d{8,14})\b/);
  return m ? m[1] : null;
}

/** Повторная отправка тех же ШК / параллельный import: Ozon пишет barcode_already_exist, хотя ШК уже на этой карточке. */
function isStaleOzonBarcodeAlreadyExistsError(err, info) {
  const code = String(err?.code || '').toLowerCase();
  const textsMsg = String(err?.texts?.message || err?.texts?.description || err?.description || err?.message || '').toLowerCase();
  const joined = `${code} ${textsMsg} ${String(formatOzonImportErrorLine(err) || '').toLowerCase()}`;
  if (!joined.includes('barcode_already_exist')) return false;
  if (textsMsg.includes('is in progress') || textsMsg.includes('another attempt to create barcode')) {
    return true;
  }
  const mentioned = barcodeMentionedInOzonError(err);
  const have = new Set(collectOzonInfoBarcodes(info));
  if (mentioned && have.has(mentioned)) return true;
  return false;
}

function withoutStaleOzonBarcodeErrors(errors, info) {
  if (!Array.isArray(errors) || errors.length === 0) return errors;
  return errors.filter((e) => !isStaleOzonBarcodeAlreadyExistsError(e, info));
}

async function fetchOzonProductInfoItem(offerId, productId, apiOpts) {
  const body =
    productId != null && Number.isFinite(Number(productId)) && Number(productId) > 0
      ? { product_id: [Number(productId)] }
      : { offer_id: [String(offerId)] };
  const data = await integrationsService._ozonApiPost('/v3/product/info/list', body, apiOpts);
  const items = data?.result?.items ?? data?.items ?? [];
  if (!Array.isArray(items) || items.length === 0) return null;
  const wantOffer = offerId != null ? String(offerId).trim() : '';
  const wantPid = productId != null ? String(productId) : '';
  return (
    items.find(
      (it) =>
        (wantOffer && String(it?.offer_id || '').trim() === wantOffer) ||
        (wantPid && String(it?.id ?? it?.product_id ?? '') === wantPid)
    ) || items[0]
  );
}

function toPosPrice(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(',', '.').replace(/\s/g, ''));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function formatMoneyStr(n) {
  return String(Math.round(Number(n) * 100) / 100);
}

/**
 * «Цена до скидки» / «Цена после скидки» из системных атрибутов ERP + мин. цена МП.
 */
async function loadErpCardPrices(productId, marketplace) {
  const out = { before: null, after: null, min: null, cost: null };
  try {
    await refreshComputedAttributeValues(query, productId);
  } catch (e) {
    logger.warn('[CardPush] refresh computed prices failed', e?.message || e);
  }
  try {
    const r = await query(
      `SELECT pa.system_key, pav.value
       FROM product_attributes pa
       LEFT JOIN product_attribute_values pav
         ON pav.attribute_id = pa.id AND pav.product_id = $1
       WHERE pa.system_key IN ($2, $3)`,
      [productId, SYSTEM_ATTR_KEYS.PRICE_BEFORE_DISCOUNT, SYSTEM_ATTR_KEYS.PRICE_AFTER_DISCOUNT]
    );
    for (const row of r.rows || []) {
      const n = toPosPrice(row.value);
      if (n == null) continue;
      if (row.system_key === SYSTEM_ATTR_KEYS.PRICE_BEFORE_DISCOUNT) out.before = n;
      if (row.system_key === SYSTEM_ATTR_KEYS.PRICE_AFTER_DISCOUNT) out.after = n;
    }
  } catch (e) {
    logger.warn('[CardPush] load ERP price attributes failed', e?.message || e);
  }
  try {
    const r = await query(`SELECT cost FROM products WHERE id = $1 LIMIT 1`, [productId]);
    out.cost = toPosPrice(r.rows?.[0]?.cost);
  } catch (e) {
    logger.warn('[CardPush] load ERP cost failed', e?.message || e);
  }
  if (marketplace) {
    try {
      const r = await query(
        `SELECT min_price, selling_price, price_before_discount,
                COALESCE(selling_price_manual, false) AS selling_price_manual,
                pricing_strategy_id
         FROM product_marketplace_prices
         WHERE product_id = $1 AND marketplace = $2`,
        [productId, marketplace]
      );
      const row = r.rows?.[0];
      out.min = toPosPrice(row?.min_price);
      const mpAfter = toPosPrice(row?.selling_price);
      const mpBefore = toPosPrice(row?.price_before_discount);
      const ownSelling =
        row?.selling_price_manual === true ||
        (row?.pricing_strategy_id != null && row.pricing_strategy_id !== '');
      if (ownSelling && mpAfter != null) out.after = mpAfter;
      else if (out.after == null) out.after = mpAfter;
      if (mpBefore != null) out.before = mpBefore;
      else if (out.before == null) out.before = mpBefore;
    } catch (e) {
      if (!String(e?.message || '').includes('min_price') && !String(e?.message || '').includes('selling_price')) {
        logger.warn('[CardPush] load stored marketplace prices failed', e?.message || e);
      }
    }
  }
  return out;
}

function sellingFromErpPrices(erp) {
  return erp?.after ?? erp?.before ?? null;
}

/** YM: value и зачёркнутая цена — целые; скидка только 5–99%. */
function ymPriceObject(erp) {
  const after = sellingFromErpPrices(erp);
  if (after == null) return null;
  const value = Math.max(1, Math.round(after));
  const price = { value, currencyId: 'RUR' };
  const before = erp?.before != null ? Math.round(erp.before) : null;
  if (before != null && before > value) {
    const discountPct = (1 - value / before) * 100;
    if (discountPct >= 5 && discountPct <= 99) price.discountBase = before;
  }
  return price;
}

function applyErpPricesToOzonImportItem(item, erp, existingFields = {}) {
  const after = sellingFromErpPrices(erp);
  if (after != null) {
    item.price = formatMoneyStr(after);
    if (erp.before != null && erp.before > after + 0.009) {
      item.old_price = formatMoneyStr(erp.before);
    } else {
      delete item.old_price;
    }
  } else {
    Object.assign(item, existingFields);
  }
  const priceN = toPosPrice(item.price);
  const min = erp.min ?? toPosPrice(existingFields.min_price);
  if (min != null && priceN != null && min > 0 && min < priceN) {
    item.min_price = formatMoneyStr(min);
  }
}

function wbListPriceAndDiscount(erp) {
  const after = sellingFromErpPrices(erp);
  const before = erp?.before ?? null;
  if (after == null) return null;
  if (before != null && before > after + 0.009) {
    const discount = Math.round((1 - after / before) * 100);
    return {
      price: Math.max(1, Math.round(before)),
      discount: Math.max(1, Math.min(99, discount)),
    };
  }
  return { price: Math.max(1, Math.round(after)), discount: 0 };
}

function pricePushNote(priceRes) {
  if (!priceRes) return '';
  if (priceRes.ok) {
    const bits = [];
    if (priceRes.selling != null) bits.push(`цена ${priceRes.selling}`);
    if (priceRes.before != null && priceRes.before > Number(priceRes.selling || 0)) {
      bits.push(`до скидки ${priceRes.before}`);
    }
    return bits.length ? ` Цены из атрибутов ERP: ${bits.join(', ')}.` : ' Цены из атрибутов ERP отправлены.';
  }
  if (priceRes.skipped) return '';
  if (priceRes.error) return ` Цены: ${priceRes.error}`;
  return '';
}

async function pushOzonPricesFromErp(offerId, productId, erp, apiOpts) {
  const after = sellingFromErpPrices(erp);
  if (after == null) return { skipped: true, reason: 'no_attr_price' };
  const entry = {
    price: formatMoneyStr(after),
    currency_code: 'RUB',
    // auto_action_enabled устарел в import/prices (11.09.2026) — только auto_add_to_ozon_actions_list_enabled
    auto_add_to_ozon_actions_list_enabled: 'DISABLED',
  };
  if (erp.before != null && erp.before > after + 0.009) {
    entry.old_price = formatMoneyStr(erp.before);
  }
  if (erp.min != null && erp.min > 0 && erp.min < after) {
    entry.min_price = formatMoneyStr(erp.min);
  }
  if (erp.cost != null && erp.cost > 0) {
    entry.net_price = formatMoneyStr(erp.cost);
  }
  const pid = productId != null ? Number(productId) : NaN;
  if (Number.isFinite(pid) && pid > 0) entry.product_id = pid;
  else entry.offer_id = offerId;
  try {
    await ozonApiPostWithRetry('/v1/product/import/prices', { prices: [entry] }, apiOpts);
    return { ok: true, selling: after, before: erp.before, cost: erp.cost ?? null };
  } catch (e) {
    return { ok: false, error: `Ozon import/prices: ${e?.message || String(e)}`.substring(0, 220) };
  }
}

async function pushWbPricesFromErp(nmId, erp, ctx) {
  const pack = wbListPriceAndDiscount(erp);
  if (!pack || !nmId) return { skipped: true, reason: 'no_attr_price' };
  const cfg = await integrationsService.getMarketplaceConfig('wildberries', {
    profileId: ctx.profileId ?? null,
    organizationId: ctx.organizationId ?? null,
  });
  const token = integrationsService._normalizeWbToken(cfg?.api_key ?? cfg?.apiKey);
  if (!token) return { skipped: true, reason: 'no_credentials' };
  const fetch = (await import('node-fetch')).default;
  const payload = {
    data: [{ nmID: Number(nmId), price: pack.price, discount: pack.discount }],
  };
  const response = await fetch('https://discounts-prices-api.wildberries.ru/api/v2/upload/task', {
    method: 'POST',
    headers: {
      Authorization: String(token),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    return { ok: false, error: `WB цены ${response.status}: ${String(text).substring(0, 180)}` };
  }
  return { ok: true, selling: erp.after ?? pack.price, before: erp.before ?? pack.price };
}

async function pushYmPricesFromErp(offerId, erp, ctx) {
  const after = sellingFromErpPrices(erp);
  if (after == null || !offerId) return { skipped: true, reason: 'no_attr_price' };
  const cfg = await integrationsService.getMarketplaceConfig('yandex', {
    profileId: ctx.profileId ?? null,
    organizationId: ctx.organizationId ?? null,
  });
  const apiKey = integrationsService._normalizeYandexApiKey(cfg?.api_key ?? cfg?.apiKey);
  const campaignId = String(cfg?.campaign_id ?? cfg?.campaignId ?? '').trim();
  const businessIdRaw = cfg?.business_id ?? cfg?.businessId;
  let businessId =
    businessIdRaw != null && String(businessIdRaw).trim() !== '' ? String(businessIdRaw).trim() : '';
  if (!apiKey || (!campaignId && !businessId)) return { skipped: true, reason: 'no_credentials' };
  const configuredBusinessId = businessId;
  if (!businessId && campaignId) {
    try {
      const meta = await integrationsService._fetchYandexCampaignSnapshot(campaignId, apiKey);
      const resolved = meta?.businessId != null ? String(meta.businessId).trim() : '';
      if (resolved) businessId = resolved;
    } catch (e) {
      logger.warn('[CardPush] YM businessId resolve failed', { message: e?.message || String(e) });
    }
  }
  if (!businessId) return { skipped: true, reason: 'no_business_id' };
  const updatesPath = `/v3/businesses/${encodeURIComponent(businessId)}/offer-prices/update`;
  const price = ymPriceObject(erp);
  if (!price) return { skipped: true, reason: 'no_attr_price' };
  const offerPayload = { offerId, price };
  if (!configuredBusinessId && campaignId) {
    const cid = Number(campaignId);
    if (Number.isFinite(cid) && cid > 0) offerPayload.campaignId = cid;
  }
  const fetch = (await import('node-fetch')).default;
  const agent = getYandexHttpsAgent();
  const response = await fetch(`https://api.partner.market.yandex.ru${updatesPath}`, {
    method: 'POST',
    headers: {
      'Api-Key': apiKey,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ offers: [offerPayload] }),
    ...(agent ? { agent } : {}),
  });
  const text = await response.text().catch(() => '');
  let rejected = '';
  try {
    const data = JSON.parse(text || '{}');
    const list = data?.result?.rejectedOffers || data?.rejectedOffers || [];
    if (Array.isArray(list) && list.length) {
      const first = list[0] || {};
      rejected = String(
        first.reason || first.comment || first.errors?.[0]?.message || JSON.stringify(first)
      ).slice(0, 180);
    }
  } catch {
    rejected = '';
  }
  if (!response.ok || rejected) {
    return {
      ok: false,
      error: `YM цены ${response.status}${rejected ? `: ${rejected}` : `: ${String(text).substring(0, 180)}`}`,
    };
  }
  return { ok: true, selling: after, before: erp.before };
}

function extractOzonPriceFields(infoItem) {
  if (!infoItem || typeof infoItem !== 'object') return {};
  const toPos = (v) => {
    const n = Number(String(v ?? '').replace(',', '.').replace(/[^\d.-]/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const price = toPos(infoItem.price ?? infoItem.marketing_price);
  const oldPrice = toPos(infoItem.old_price);
  const minPrice = toPos(infoItem.min_price ?? infoItem.min_price_for_auto_actions_enabled);
  const out = {};
  if (price != null) out.price = String(Math.round(price * 100) / 100);
  if (oldPrice != null && price != null && oldPrice > price) {
    out.old_price = String(Math.round(oldPrice * 100) / 100);
  }
  // min_price должен быть строго меньше price — иначе Ozon: «Измените минимальную цену»
  if (minPrice != null && price != null && minPrice > 0 && minPrice < price) {
    out.min_price = String(Math.round(minPrice * 100) / 100);
  }
  return out;
}

/**
 * Склеиваем результат import с ошибками карточки из product/info/list.
 * Кабинет показывает их даже когда import/info вернул skipped без errors[].
 */
function mergeOzonCardErrorsIntoResult(result, cardErrors, { taskId } = {}) {
  if (!Array.isArray(cardErrors) || cardErrors.length === 0) return result;
  const { critical, warnings } = splitOzonImportErrors(cardErrors);
  if (!critical.length && !warnings.length) return result;

  const parts = [];
  if (critical.length) parts.push(`Критичные ошибки Ozon (карточка):\n${critical.join('\n')}`);
  if (warnings.length) parts.push(`Некритичные замечания Ozon (карточка):\n${warnings.join('\n')}`);
  const cardText = parts.join('\n\n');

  if (critical.length) {
    const prev = result?.error || result?.message || result?.warnings || '';
    return {
      marketplace: 'ozon',
      ok: false,
      taskId: result?.taskId ?? taskId ?? null,
      status: result?.status || 'failed',
      error: prev ? `${prev}\n\n${cardText}` : cardText,
      errors: cardErrors,
      cardErrors,
    };
  }

  // только warnings
  const prev = result?.message || result?.warnings || '';
  return {
    ...(result || { marketplace: 'ozon', ok: true }),
    ok: true,
    warnings: prev ? `${prev}\n\n${cardText}` : cardText,
    message: prev ? `${prev}\n\n${cardText}` : cardText,
    cardErrors,
  };
}

/**
 * Ждём результат /v1/product/import/info после /v3/product/import.
 * Без опроса кабинет показывает ошибки, а ERP — «успех».
 */
async function pollOzonProductImportInfo(taskId, apiOpts, { offerId, maxAttempts = 12, pollIntervalMs = 1200 } = {}) {
  let lastItem = null;
  const deadline = Date.now() + 45_000;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (Date.now() > deadline) break;
    if (attempt > 0) await sleep(pollIntervalMs);
    let data;
    try {
      data = await integrationsService._ozonApiPost(
        '/v1/product/import/info',
        { task_id: Number(taskId) || taskId },
        apiOpts
      );
    } catch (e) {
      logger.warn('[CardPush] Ozon import/info poll attempt failed', {
        taskId,
        attempt,
        error: e?.message || String(e),
      });
      continue;
    }
    const items = data?.result?.items ?? data?.items ?? [];
    if (!Array.isArray(items) || items.length === 0) continue;
    const want = offerId != null ? String(offerId).trim() : '';
    const item =
      (want ? items.find((it) => String(it?.offer_id || '').trim() === want) : null) || items[0] || null;
    if (!item) continue;
    lastItem = item;
    const status = String(item.status || '').toLowerCase();
    if (status && status !== 'pending') return item;
  }
  return lastItem;
}

function buildOzonImportResult({ offerId, taskId, item }) {
  const status = String(item?.status || 'pending').toLowerCase();
  const { critical, warnings } = splitOzonImportErrors(item?.errors);
  const warnText = warnings.length ? warnings.join('\n') : '';
  const critText = critical.length ? critical.join('\n') : '';

  if (status === 'failed') {
    const parts = [];
    if (critText) parts.push(`Критичные ошибки Ozon:\n${critText}`);
    if (warnText) parts.push(`Некритичные замечания Ozon:\n${warnText}`);
    if (parts.length === 0) {
      parts.push('Ozon отклонил обновление карточки (status: failed). Проверьте кабинет продавца.');
    }
    return {
      marketplace: 'ozon',
      ok: false,
      taskId,
      status,
      error: parts.join('\n\n'),
      errors: item?.errors || [],
    };
  }

  if (status === 'pending' || !item) {
    return {
      marketplace: 'ozon',
      ok: false,
      taskId,
      status: 'pending',
      error:
        `Ozon ещё обрабатывает карточку (task_id: ${taskId}). ` +
        'Статус не успел обновиться — откройте кабинет Ozon или отправьте карточку ещё раз через минуту.',
    };
  }

  // imported / skipped
  if (status === 'skipped') {
    const parts = [
      `Ozon не применил изменений (skipped, task_id: ${taskId}).`,
      'Запрос совпал с карточкой в кабинете или часть полей была проигнорирована.',
      'Проверьте название, описание, габариты упаковки и атрибуты на вкладке Ozon — затем отправьте снова.',
    ];
    if (critText) parts.push(`Критичные ошибки:\n${critText}`);
    if (warnText) parts.push(`Некритичные замечания:\n${warnText}`);
    return {
      marketplace: 'ozon',
      ok: true,
      taskId,
      status: 'skipped',
      warnings: parts.join('\n'),
      message: parts.join('\n'),
      errors: item?.errors || [],
    };
  }

  const base = `Ozon: карточка обновлена (task_id: ${taskId})`;

  if (critText) {
    // Бывает imported с ERROR_LEVEL_* в массиве — всё равно показываем как ошибку.
    return {
      marketplace: 'ozon',
      ok: false,
      taskId,
      status,
      error: `${base}\n\nКритичные ошибки Ozon:\n${critText}${warnText ? `\n\nНекритичные замечания:\n${warnText}` : ''}`,
      errors: item?.errors || [],
    };
  }

  if (warnText) {
    return {
      marketplace: 'ozon',
      ok: true,
      taskId,
      status,
      warnings: warnText,
      message: `${base}\n\nНекритичные замечания Ozon (карточка обновлена, но рейтинг контента может снизиться):\n${warnText}`,
    };
  }

  return {
    marketplace: 'ozon',
    ok: true,
    taskId,
    status,
    message: base,
  };
}

/** Габариты товара (предмет) в characteristics: связь → ERP product_*; иначе draft.productDimensions. */
function mergeWbItemProductDimsIntoAttrs(wbAttrs, product) {
  const dims = resolveProductDimensionsMmForPush(product, 'wb');
  if (!dims) return wbAttrs;
  const next = { ...parseJsonObject(wbAttrs) };
  const setCm = (charcId, mm) => {
    const cm = mmToCm(mm);
    if (cm != null && Number(cm) > 0) next[String(charcId)] = String(cm);
  };
  if (dims.length) setCm(WB_ITEM_DIM_CHARC.length, dims.length);
  if (dims.width) setCm(WB_ITEM_DIM_CHARC.width, dims.width);
  if (dims.height) setCm(WB_ITEM_DIM_CHARC.height, dims.height);
  return next;
}

function wbSchemaCharcId(meta) {
  const id = Number(meta?.charcID ?? meta?.charcId ?? meta?.id);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function buildWbCharcTypeMap(schemaList) {
  const map = new Map();
  for (const c of Array.isArray(schemaList) ? schemaList : []) {
    const id = wbSchemaCharcId(c);
    if (id == null) continue;
    const t = Number(c.charcType ?? c.charc_type);
    if (Number.isFinite(t)) map.set(id, t);
  }
  return map;
}

/**
 * @param {object} product
 * @param {object} categoryMm
 * @param {{ profileId?: number|string|null, organizationId?: number|string|null }} ctx
 */
async function pushOzonCard(product, categoryMm, ctx) {
  const offerId = trimOrNull(product.sku_ozon) || trimOrNull(product.sku);
  if (!offerId) {
    return { marketplace: 'ozon', ok: false, error: 'Нет offer_id для Ozon' };
  }
  const { descId, typeId } = extractOzonDescTypeForCache(categoryMm || {});
  if (descId <= 0 || typeId <= 0) {
    return {
      marketplace: 'ozon',
      ok: false,
      error: 'В ERP-категории товара не задано сопоставление Ozon (description_category_id и type_id)'
    };
  }

  const name =
    resolveCardTextForPush(product, 'ozon', 'name') || offerId;
  const description = resolveCardTextForPush(product, 'ozon', 'description') || '';

  let ozonSchema = [];
  try {
    ozonSchema = await integrationsService.getOzonCategoryAttributes(descId, typeId, {
      profileId: ctx.profileId ?? null,
      organizationId: ctx.organizationId ?? null,
    });
  } catch (e) {
    logger.warn('[CardPush] Ozon category attributes (schema) failed', e?.message || e);
  }

  const vehicleGroups = findOzonVehicleGroups(ozonSchema, []);
  const vehicleIds = ozonVehicleAttrIds(product.ozon_complex_attributes, vehicleGroups);
  const rawOzonAttrs = parseJsonObject(product.ozon_attributes);
  const ozonAttrsSansVehicles = { ...rawOzonAttrs };
  for (const id of vehicleIds) {
    delete ozonAttrsSansVehicles[String(id)];
    delete ozonAttrsSansVehicles[id];
  }
  const ozonAttrsForPush = applyOzonCategoryProductSizeAttrs(
    ozonAttrsSansVehicles,
    resolveProductDimensionsMmForPush(product, 'ozon'),
    ozonSchema
  );
  const item = {
    offer_id: offerId,
    name,
    description_category_id: descId,
    type_id: typeId,
    attributes: buildOzonAttributesArray(ozonAttrsForPush, ozonSchema)
  };
  const videoCoverComplex = buildOzonVideoCoverComplexAttributes(
    ozonAttrsForPush,
    product.video_cover_slides
  );
  const vehicleComplex = buildOzonComplexAttributesApiPayload(
    normalizeOzonComplexAttributes(product.ozon_complex_attributes),
    vehicleGroups
  );
  const mergedComplex = mergeOzonComplexAttributeBlocks(videoCoverComplex, vehicleComplex);
  if (mergedComplex) {
    item.complex_attributes = mergedComplex;
  }
  await applyMappedOzonBrand(item, product);
  applyOzonDescriptionHtml(item, description);
  item.attributes = collapseOzonNonCollectionAttrValues(item.attributes);
  await resolveOzonBareDictionaryValues(item, ozonSchema, descId, typeId, ctx);
  await ensureOzonNeedsMarkingAttribute(item, ozonSchema, descId, typeId, ctx);
  await resolveOzonTnVedDictionaryAttrs(item, ozonSchema, descId, typeId, ctx, product);
  const pid = product.ozon_product_id ?? product.marketplace_ozon_product_id;
  if (pid != null && Number.isFinite(Number(pid))) {
    item.product_id = Number(pid);
  }
  if (shouldPushDimensions(product, 'ozon') && !isOzonPackagingDimensionsLocked(product)) {
    const dims = resolveDimensionsMmForPush(product, 'ozon') || {};
    if (dims.weight != null && Number(dims.weight) > 0) {
      item.weight = Number(dims.weight);
      item.weight_unit = 'g';
    }
    if (dims.length && dims.width && dims.height) {
      item.dimension_unit = 'mm';
      item.depth = Number(dims.length);
      item.width = Number(dims.width);
      item.height = Number(dims.height);
    }
  } else if (!isOzonPackagingDimensionsLocked(product)) {
    // Вес без полного комплекта габаритов — всё равно отправляем
    const dims = resolveDimensionsMmForPush(product, 'ozon') || {};
    if (dims.weight != null && Number(dims.weight) > 0) {
      item.weight = Number(dims.weight);
      item.weight_unit = 'g';
    }
  }

  const ozonOverride = await integrationsService.getMarketplaceConfig('ozon', {
    profileId: ctx.profileId ?? null,
    organizationId: ctx.organizationId ?? null
  });
  if (!integrationsService._hasOzonCredentials(ozonOverride)) {
    return { marketplace: 'ozon', ok: false, error: 'Кабинет Ozon не настроен для организации' };
  }

  // high: не ждём окно синка FBS / хвост stock — иначе «Отправка…» в UI висит минутами.
  const apiOpts = {
    profileId: ctx.profileId ?? null,
    ozonOverride,
    priority: 'high',
  };

  const erpPrices = await loadErpCardPrices(product.id, 'ozon');

  // Цена обязательна в /v3/product/import: без неё кабинет часто пишет
  // «Цена не может быть отрицательной» / проблемы с min_price, а import/info — skipped.
  let ozonInfoBefore = null;
  let ozonExisted = false;
  try {
    ozonInfoBefore = await fetchOzonProductInfoItem(offerId, item.product_id ?? null, apiOpts);
    ozonExisted = !!(ozonInfoBefore && (ozonInfoBefore.id || ozonInfoBefore.offer_id));
    const priceFields = extractOzonPriceFields(ozonInfoBefore);
    if (ozonExisted) {
      // Обновление: не перезаписываем цены кабинета ERP-значениями.
      Object.assign(item, priceFields);
    } else {
      applyErpPricesToOzonImportItem(item, erpPrices, priceFields);
    }
    if (ozonInfoBefore?.id != null && item.product_id == null) {
      const idNum = Number(ozonInfoBefore.id);
      if (Number.isFinite(idNum) && idNum > 0) item.product_id = idNum;
    }
    if (detectOzonDimensionsLockedFromInfo(ozonInfoBefore)) {
      delete item.depth;
      delete item.width;
      delete item.height;
      delete item.dimension_unit;
      delete item.weight;
      delete item.weight_unit;
      if (!isOzonPackagingDimensionsLocked(product)) {
        try {
          const nextDraft = withOzonDraftDimensionsLock(product.ozon_draft, true);
          await productsService.update(product.id, { ozon_draft: nextDraft }, {
            profileId: ctx.profileId ?? null,
          });
          product = { ...product, ozon_draft: nextDraft };
        } catch (e) {
          logger.warn('[CardPush] Failed to persist Ozon dimensionsLocked flag', e?.message || e);
        }
      }
    }
  } catch (e) {
    logger.warn('[CardPush] Ozon product/info/list (pre-import) failed', {
      offerId,
      error: e?.message || String(e),
    });
  }
  if (!ozonExisted && ctx.updateOnly) {
    return { marketplace: 'ozon', ok: false, skipped: true, error: UPDATE_ONLY_SKIP_MESSAGE };
  }
  if (!ozonExisted && item.price == null) {
    applyErpPricesToOzonImportItem(item, erpPrices, {});
  }
  if (!ozonExisted && sellingFromErpPrices(erpPrices) == null && item.price == null) {
    return {
      marketplace: 'ozon',
      ok: false,
      error:
        'Для создания карточки Ozon задайте «Цену после скидки» или «Цену до скидки» в карточке товара',
    };
  }

  // JPEG URL заранее: и в /v3/product/import, и в pictures/import
  let picUrls = [];
  try {
    picUrls = (await getProductImageUrlsForMarketplacePush(product, 'ozon')).slice(0, 15);
  } catch (e) {
    logger.warn('[CardPush] Ozon image URL resolve failed', {
      offerId,
      error: e?.message || String(e),
    });
  }
  if (picUrls.length > 0) {
    item.images = picUrls;
    item.primary_image = picUrls[0];
  }
  const ozonCodes = barcodesToSendToMarketplace(product.barcodes, 'ozon');
  const ozonBarcode = barcodeToSendToMarketplace(product.barcodes, 'ozon') || ozonCodes[0] || null;
  if (!ozonExisted && !ozonBarcode) {
    return {
      marketplace: 'ozon',
      ok: false,
      error: 'Нет штрихкода для новой карточки Ozon — не удалось получить ШК перед отправкой',
    };
  }
  if (ozonCodes.length) {
    if (ozonExisted && ozonBarcodesAlreadyOnCard(ozonCodes, ozonInfoBefore)) {
      logger.info('[CardPush] Ozon barcodes already on card, skip sending', {
        offerId,
        barcodes: ozonCodes,
        product_id: item.product_id ?? ozonInfoBefore?.id ?? null,
      });
    } else {
      item.barcode = ozonBarcode;
      item.barcodes = ozonCodes;
    }
  }
  logger.warn('[CardPush] Ozon pictures prepared', {
    offerId,
    product_id: item.product_id ?? null,
    count: picUrls.length,
    preview: picUrls.slice(0, 3),
    publicBase: String(process.env.PUBLIC_API_BASE_URL || process.env.API_BASE_URL || '').trim() || null,
  });

  try {
    logger.info('[CardPush] Ozon import payload', {
      offerId,
      product_id: item.product_id ?? null,
      attrs: Array.isArray(item.attributes) ? item.attributes.length : 0,
      hasDims: item.depth != null,
      weight: item.weight ?? null,
      price: item.price ?? null,
      old_price: item.old_price ?? null,
      min_price: item.min_price ?? null,
      images: picUrls.length,
      barcode: ozonBarcode || null,
      nameLen: String(item.name || '').length,
    });

    const data = await integrationsService._ozonApiPost(
      '/v3/product/import',
      { items: [item] },
      apiOpts
    );
    const taskId = data?.result?.task_id ?? data?.task_id ?? null;
    if (taskId == null || taskId === '') {
      return {
        marketplace: 'ozon',
        ok: false,
        error: 'Ozon принял запрос, но не вернул task_id — результат обновления неизвестен',
      };
    }

    let itemResult;
    try {
      itemResult = await pollOzonProductImportInfo(taskId, apiOpts, { offerId });
    } catch (pollErr) {
      logger.warn('[CardPush] Ozon import/info poll failed', {
        taskId,
        offerId,
        error: pollErr?.message || String(pollErr),
      });
      return {
        marketplace: 'ozon',
        ok: false,
        taskId,
        error:
          `Задача Ozon создана (task_id: ${taskId}), но не удалось получить статус: ${
            pollErr?.message || String(pollErr)
          }. Проверьте ошибки в кабинете продавца.`,
        barcodeSent: ozonBarcode || undefined,
      };
    }

    let result = buildOzonImportResult({
      offerId,
      taskId,
      item: {
        ...itemResult,
        errors: withoutStaleOzonBarcodeErrors(itemResult?.errors, ozonInfoBefore),
      },
    });

    // Карточка в статусе «не создан» import часто не перезаписывает атрибуты.
    // attributes/update нужен не только при skipped — иначе старые коллекции (br/; ) остаются.
    const status = String(itemResult?.status || result.status || '').toLowerCase();
    const pid = item.product_id ?? ozonInfoBefore?.id;
    if (pid != null && Number(pid) > 0 && Array.isArray(item.attributes) && item.attributes.length > 0) {
      try {
        logger.info('[CardPush] Ozon attributes/update', {
          offerId,
          product_id: Number(pid),
          importStatus: status,
          attrIds: item.attributes.map((a) => a.id),
        });
        const upd = await integrationsService._ozonApiPost(
          '/v1/product/attributes/update',
          {
            items: [
              {
                offer_id: offerId,
                product_id: Number(pid),
                attributes: item.attributes,
              },
            ],
          },
          apiOpts
        );
        const updTaskId = upd?.result?.task_id ?? upd?.task_id ?? null;
        if (updTaskId != null && updTaskId !== '') {
          const updItem = await pollOzonProductImportInfo(updTaskId, apiOpts, { offerId });
          result = buildOzonImportResult({
            offerId,
            taskId: updTaskId,
            item: {
              ...updItem,
              errors: withoutStaleOzonBarcodeErrors(updItem?.errors, ozonInfoBefore),
            },
          });
          if (result.status === 'skipped') {
            result = {
              ...result,
              message:
                `${result.message}\n\nДополнительно отправлены характеристики (attributes/update) — Ozon снова ответил skipped.`,
              warnings: result.warnings || result.message,
            };
          } else if (result.ok) {
            result = {
              ...result,
              message: `Ozon: характеристики обновлены через attributes/update (task_id: ${updTaskId})`,
            };
          }
        } else {
          result = {
            ...result,
            message:
              `${result.message}\n\nДополнительно отправлен запрос attributes/update (без task_id). Проверьте карточку в кабинете.`,
            warnings: result.warnings || result.message,
          };
        }
      } catch (attrErr) {
        logger.warn('[CardPush] Ozon attributes/update failed', {
          offerId,
          error: attrErr?.message || String(attrErr),
        });
        result = {
          marketplace: 'ozon',
          ok: false,
          taskId,
          status: 'skipped',
          error:
            `${result.message || result.warnings || 'Ozon: skipped'}\n\n` +
            `Повторная отправка характеристик не удалась: ${attrErr?.message || String(attrErr)}`,
        };
      }
    }

    // Картинки отдельным методом (на случай skipped у import без применения images)
    let imagesPushed = 0;
    try {
      const productIdForPics = item.product_id ?? ozonInfoBefore?.id ?? null;
      if (productIdForPics != null && Number(productIdForPics) > 0 && picUrls.length > 0) {
        await integrationsService._ozonApiPost(
          '/v1/product/pictures/import',
          { product_id: Number(productIdForPics), images: picUrls },
          apiOpts
        );
        imagesPushed = picUrls.length;
        result = {
          ...result,
          message: `${result.message || 'Ozon: карточка отправлена'}\nИзображения: ${imagesPushed} шт.`,
          imagesPushed,
        };
      } else if (picUrls.length === 0) {
        result = {
          ...result,
          warnings:
            `${result.warnings ? `${result.warnings}\n` : ''}` +
            'Изображения не отправлены: нет фото с включённым бейджем Ozon (или URL не публичные JPEG/PNG).',
        };
      } else if (picUrls.length > 0 && (productIdForPics == null || Number(productIdForPics) <= 0)) {
        result = {
          ...result,
          warnings:
            `${result.warnings ? `${result.warnings}\n` : ''}` +
            'Изображения не отправлены: нет product_id Ozon (сохраните связь и повторите).',
        };
      }
    } catch (e) {
      logger.warn('[CardPush] Ozon pictures/import failed', {
        offerId,
        error: e?.message || String(e),
      });
      result = {
        ...result,
        warnings:
          `${result.warnings ? `${result.warnings}\n` : ''}` +
          `Изображения Ozon: ${e?.message || String(e)}`,
      };
    }

    // Цены на обновлении не трогаем — ими занимается раздел «Цены».
    // Для новой карточки /v3/product/import цену не применяет, нужен import/prices.
    const ozonPidForPrice = Number(item.product_id ?? ozonInfoBefore?.id ?? 0);
    let priceRes = { skipped: true, reason: ozonExisted ? 'content_only' : 'no_attr_price' };
    if (!ozonExisted && sellingFromErpPrices(erpPrices) != null) {
      priceRes = await pushOzonPricesFromErp(offerId, ozonPidForPrice, erpPrices, apiOpts);
    }

    // Ошибки карточки — ПОСЛЕ отправки фото (иначе висим на старом error_card_with_deleted_photos)
    let ozonInfoAfter = null;
    try {
      await sleep(imagesPushed > 0 || priceRes?.ok ? 3500 : 1500);
      ozonInfoAfter = await fetchOzonProductInfoItem(
        offerId,
        item.product_id ?? ozonInfoBefore?.id ?? null,
        apiOpts
      );
      let cardErrors = collectOzonProductInfoErrors(ozonInfoAfter);
      cardErrors = withoutStaleOzonBarcodeErrors(cardErrors, ozonInfoAfter || ozonInfoBefore);
      // Если только что отправили фото — «удалили все фото» ещё может висеть, пока Ozon качает URL
      if (imagesPushed > 0) {
        cardErrors = cardErrors.filter((e) => {
          const code = String(e?.code || e?.message || e?.description || '').toLowerCase();
          return (
            !code.includes('error_card_with_deleted_photos') &&
            !code.includes('image_not_upload') &&
            !/удалили все фото/i.test(code)
          );
        });
      }
      if (priceRes?.ok) {
        cardErrors = cardErrors.filter((e) => !isStaleOzonCabinetPriceError(e));
      }
      result = mergeOzonCardErrorsIntoResult(result, cardErrors, { taskId: result.taskId || taskId });
      if (cardErrors.length) {
        logger.warn('[CardPush] Ozon card errors after import', {
          offerId,
          count: cardErrors.length,
          preview: cardErrors
            .slice(0, 5)
            .map((e) => formatOzonImportErrorLine(e))
            .filter(Boolean),
        });
      }
      const vwcLocked =
        detectOzonDimensionsLockedFromInfo(ozonInfoAfter) ||
        errorsIndicateOzonVwcLock(cardErrors) ||
        errorIndicatesOzonVwcLock(result?.error) ||
        errorIndicatesOzonVwcLock(result?.warnings);
      if (vwcLocked) {
        try {
          const nextDraft = withOzonDraftDimensionsLock(product.ozon_draft, true);
          await productsService.update(product.id, { ozon_draft: nextDraft }, {
            profileId: ctx.profileId ?? null,
          });
        } catch (e) {
          logger.warn('[CardPush] Failed to persist Ozon dimensionsLocked after import', e?.message || e);
        }
      } else if (result?.ok) {
        const sent = {};
        if (item.depth != null && Number(item.depth) > 0) sent.length = Number(item.depth);
        if (item.width != null && Number(item.width) > 0) sent.width = Number(item.width);
        if (item.height != null && Number(item.height) > 0) sent.height = Number(item.height);
        if (item.weight != null && Number(item.weight) > 0) sent.weight = Number(item.weight);
        if (Object.keys(sent).length) {
          sent.at = new Date().toISOString();
          try {
            const nextDraft = withOzonDraftDimensionsSent(product.ozon_draft, sent);
            await productsService.update(product.id, { ozon_draft: nextDraft }, {
              profileId: ctx.profileId ?? null,
            });
          } catch (e) {
            logger.warn('[CardPush] Failed to persist Ozon dimensionsSent', e?.message || e);
          }
        }
      }
    } catch (e) {
      logger.warn('[CardPush] Ozon product/info/list (post-import) failed', {
        offerId,
        error: e?.message || String(e),
      });
    }

    const ozonPid = Number(ozonInfoAfter?.id ?? item.product_id ?? ozonInfoBefore?.id ?? 0);
    if (!ozonExisted && ozonPid > 0) {
      try {
        await persistOzonProductId(product, ozonPid, offerId, ctx);
      } catch (e) {
        logger.warn('[CardPush] persist Ozon product_id failed', e?.message || e);
      }
    }
    if (result.message && /карточка обновлена/i.test(String(result.message))) {
      result = {
        ...result,
        created: !ozonExisted,
        message: ozonExisted
          ? result.message
          : String(result.message).replace(/карточка обновлена/i, 'карточка создана'),
      };
    } else {
      result = { ...result, created: !ozonExisted };
    }
    const note = pricePushNote(priceRes);
    if (note) {
      result = {
        ...result,
        message: `${result.message || ''}${note}`.trim(),
      };
      if (priceRes.ok === false && priceRes.error) {
        result.warnings = result.warnings
          ? `${result.warnings}\n${priceRes.error}`
          : priceRes.error;
      }
    }

    if (!result.ok) {
      logger.warn('[CardPush] Ozon import finished with errors', {
        taskId,
        offerId,
        status: result.status,
        errorPreview: String(result.error || '').slice(0, 500),
      });
    }
    if (ozonBarcode) result = { ...result, barcodeSent: ozonBarcode };
    return result;
  } catch (e) {
    return { marketplace: 'ozon', ok: false, error: e?.message || String(e) };
  }
}

function resolveWbNmId(product) {
  const n = Number(product?.sku_wb);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

function resolveWbVendorCodeForPush(product) {
  return (
    sanitizeWbVendorCode(product?.mp_wb_vendor_code) ||
    sanitizeWbVendorCode(product?.sku) ||
    sanitizeWbVendorCode(product?.sku_ozon) ||
    ''
  );
}

function wbCardNmId(card) {
  const n = Number(card?.nmId ?? card?.nmID ?? card?.nm_id);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

async function persistWbNmId(product, nmId, vendorCode, ctx) {
  if (!product?.id || !nmId) return null;
  const updates = { sku_wb: String(nmId) };
  // Приоритет у vendorCode уже сохранённого в ERP — иначе push откатывал
  // mp_wb_vendor_code на products.sku (связь Main) или старый код с WB.
  const vendor =
    sanitizeWbVendorCode(product?.mp_wb_vendor_code) || sanitizeWbVendorCode(vendorCode) || '';
  if (vendor) updates.mp_wb_vendor_code = vendor;
  try {
    await productsService.update(product.id, updates, { profileId: ctx.profileId ?? null });
    product.sku_wb = String(nmId);
    if (vendor) product.mp_wb_vendor_code = vendor;
    logger.info('[MP Card Push] сохранён nmId WB в карточку ERP', {
      productId: product.id,
      nmId: String(nmId),
    });
    return String(nmId);
  } catch (e) {
    logger.warn('[MP Card Push] не удалось сохранить nmId WB в ERP', {
      productId: product.id,
      nmId,
      error: e?.message || String(e),
    });
    return null;
  }
}

async function persistOzonProductId(product, ozonProductId, offerId, ctx) {
  const pid = Number(ozonProductId);
  if (!product?.id || !Number.isFinite(pid) || pid < 1) return;
  try {
    await productsService.update(
      product.id,
      {
        marketplace_ozon_product_id: pid,
        ...(offerId ? { sku_ozon: String(offerId) } : {}),
      },
      { profileId: ctx.profileId ?? null }
    );
    product.marketplace_ozon_product_id = pid;
    product.ozon_product_id = pid;
  } catch (e) {
    logger.warn('[MP Card Push] не удалось сохранить product_id Ozon в ERP', {
      productId: product.id,
      ozonProductId: pid,
      error: e?.message || String(e),
    });
  }
}

async function findExistingWbCard(product, ctx) {
  const nmId = resolveWbNmId(product);
  const vendor = resolveWbVendorCodeForPush(product);
  const scope = {
    profileId: ctx.profileId,
    organizationId: ctx.organizationId,
    skipCatalogScan: true,
  };

  if (nmId) {
    try {
      const existing = await integrationsService.getWildberriesProductInfo({
        nm_id: nmId,
        vendor_code: vendor || undefined,
        profileId: ctx.profileId,
        organizationId: ctx.organizationId,
      });
      if (existing && wbCardNmId(existing)) return existing;
    } catch (e) {
      logger.warn('[MP Card Push] WB fetch by nmId:', e?.message || e);
    }
  }

  if (vendor) {
    try {
      const byVc = await integrationsService.getWildberriesProductByVendorCode(vendor, scope);
      const foundNm = byVc?.nmId != null ? Number(byVc.nmId) : NaN;
      if (Number.isFinite(foundNm) && foundNm >= 1) {
        try {
          const full = await integrationsService.getWildberriesProductInfo({
            nm_id: foundNm,
            vendor_code: vendor,
            profileId: ctx.profileId,
            organizationId: ctx.organizationId,
          });
          if (full && wbCardNmId(full)) return full;
        } catch {
          /* list card достаточно, чтобы не создавать дубль */
        }
        return { nmId: foundNm, vendorCode: byVc.vendorCode || vendor };
      }
    } catch (e) {
      logger.warn('[MP Card Push] WB fetch by vendorCode:', e?.message || e);
    }
  }
  return null;
}

async function readWbErrorListHit(vendor, ctx, { afterMs = 0 } = {}) {
  const errList = await integrationsService._wbContentApiPost(
    '/content/v2/cards/error/list',
    { cursor: { updatedAt: null, nmID: 0, limit: 50 }, order: { ascending: false } },
    { profileId: ctx.profileId, organizationId: ctx.organizationId }
  );
  const items = Array.isArray(errList?.data?.items) ? errList.data.items : [];
  const code = String(vendor || '').trim();
  const nowMs = Date.now();
  const minUpdated = Number(afterMs) > 0 ? Number(afterMs) - 2000 : nowMs - 5 * 60 * 1000;
  return items.find((it) => {
    const updatedMs = it?.updatedAt ? Date.parse(it.updatedAt) : NaN;
    if (!Number.isFinite(updatedMs) || updatedMs < minUpdated) return false;
    const codes = Array.isArray(it?.vendorCodes) ? it.vendorCodes : [];
    if (code && codes.some((c) => String(c) === code)) return true;
    const errMap = it?.errors && typeof it.errors === 'object' ? it.errors : {};
    return code && Object.prototype.hasOwnProperty.call(errMap, code);
  });
}

function wbErrorIsStaleBrandCasing(hit, vendor, sentBrand) {
  const sent = trimOrNull(sentBrand);
  if (!sent) return false;
  const msg = formatWbErrorListHit(hit, vendor);
  const m = /Бренд «([^»]+)» не найден/i.exec(String(msg || ''));
  if (!m) return false;
  const rejected = String(m[1] || '').trim();
  if (!rejected) return false;
  return rejected !== sent && rejected.toLowerCase() === sent.toLowerCase();
}

function formatWbErrorListHit(hit, vendor) {
  const msgs = hit?.errors?.[vendor];
  return Array.isArray(msgs) ? msgs.join('; ') : String(msgs || 'ошибка обработки карточки');
}

async function generateWbSizeBarcode(ctx) {
  return generateWbBarcodeFromApi(ctx);
}

async function persistProductBarcodes(product, rows, ctx) {
  await productsService.update(product.id, { barcodes: rows }, { profileId: ctx?.profileId ?? null });
  product.barcodes = rows;
}

/** Нет ШК — выделяем код до отправки на МП. Есть ШК — его и отправим, бейдж проставим после пуша. */
async function ensureProductBarcodeForPush(product, ctx) {
  const existing = normalizeBarcodeRows(product.barcodes);
  if (existing.length) return existing;
  if (!product?.id) {
    const err = new Error('Сначала сохраните товар в ERP, затем отправьте на маркетплейс — без ШК карточку не создаём');
    err.statusCode = 400;
    throw err;
  }
  const code = await allocateProductBarcode({
    productId: product.id,
    profileId: ctx?.profileId ?? null,
    organizationId: ctx?.organizationId ?? product.organization_id ?? product.organizationId ?? null,
  });
  const normalized = coerceBarcodeString(code);
  if (!normalized) {
    const err = new Error('Не удалось сгенерировать штрихкод перед отправкой на маркетплейс');
    err.statusCode = 502;
    throw err;
  }
  const next = [{ barcode: normalized, marketplaces: [] }];
  await persistProductBarcodes(product, next, ctx);
  logger.info('[MP Card Push] generated product barcode', { productId: product.id, barcode: normalized });
  return next;
}

async function persistBarcodeSentToMp(product, code, mp, ctx) {
  const s = coerceBarcodeString(code);
  if (!product?.id || !s) return;
  const merged = mergeBarcodesFromMarketplace(product.barcodes || [], [s], mp);
  if (!merged) return;
  try {
    await persistProductBarcodes(product, merged, ctx);
  } catch (e) {
    logger.warn('[MP Card Push] не удалось отметить ШК маркетплейсом', {
      productId: product.id,
      marketplace: mp,
      barcode: s,
      error: e?.message || String(e),
    });
  }
}

function isYmInternalBarcode(code) {
  const d = String(code || '').replace(/\D/g, '');
  return d.startsWith('2') || d.startsWith('02');
}

function collectYmOfferBarcodes(product, ymDraft) {
  const raw = [];
  const fromProduct = normalizeBarcodeRows(product?.barcodes)
    .map((row) => row.barcode)
    .filter(Boolean);
  if (fromProduct.length) {
    raw.push(...fromProduct);
  } else {
    const draftBc = trimOrNull(ymDraft?.barcode);
    if (draftBc) raw.push(draftBc);
  }
  const all = [];
  const offer = [];
  for (const item of raw) {
    const s = coerceBarcodeString(item).replace(/\s+/g, '');
    if (!s || all.includes(s)) continue;
    all.push(s);
    if (!isYmInternalBarcode(s)) offer.push(s);
  }
  return { all, offer };
}

function wbSizesHaveSku(sizes) {
  if (!Array.isArray(sizes)) return false;
  return sizes.some((s) =>
    (Array.isArray(s?.skus) ? s.skus : []).some((x) => coerceBarcodeString(x))
  );
}

function applyErpBarcodeToWbSizes(card, code) {
  if (!code || !card) return false;
  if (Array.isArray(card.sizes) && card.sizes.length > 0) {
    let filled = false;
    card.sizes = card.sizes.map((s) => {
      const skus = (Array.isArray(s?.skus) ? s.skus : []).map((x) => coerceBarcodeString(x)).filter(Boolean);
      if (skus.length) return { ...s, skus };
      filled = true;
      return { ...s, skus: [code] };
    });
    return filled;
  }
  card.sizes = [{ techSize: '0', wbSize: '', skus: [code] }];
  return true;
}

async function lookupWbNmIdByVendorCode(vendor, ctx) {
  const scope = {
    profileId: ctx.profileId,
    organizationId: ctx.organizationId,
  };
  try {
    const recent = await integrationsService.findRecentWildberriesNmIdByVendorCode(vendor, {
      ...scope,
      pages: 1,
      limit: 100,
    });
    if (recent) return recent;
  } catch (e) {
    logger.warn('[MP Card Push] WB recent cards nmId:', e?.message || e);
  }
  try {
    const byVc = await integrationsService.getWildberriesProductByVendorCode(vendor, {
      ...scope,
      skipCatalogScan: true,
    });
    const nm = byVc?.nmId != null ? Number(byVc.nmId) : NaN;
    if (Number.isFinite(nm) && nm >= 1) return nm;
  } catch (e) {
    logger.warn('[MP Card Push] WB wait nmId:', e?.message || e);
  }
  return null;
}

async function waitForWbCardByVendorCode(vendor, ctx, { attempts = 12, delayMs = 2500, afterMs = 0, sentBrand = null } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    if (i > 0) await sleep(delayMs);
    try {
      const hit = await readWbErrorListHit(vendor, ctx, { afterMs });
      if (hit && !wbErrorIsStaleBrandCasing(hit, vendor, sentBrand)) {
        const err = new Error(`WB отклонил карточку: ${formatWbErrorListHit(hit, vendor)}`);
        err.wbRejected = true;
        throw err;
      }
    } catch (e) {
      if (e?.wbRejected) throw e;
      logger.warn('[MP Card Push] WB error/list after create:', e?.message || e);
    }
    const nm = await lookupWbNmIdByVendorCode(vendor, ctx);
    if (nm) return nm;
  }
  return null;
}

function buildWbCardPayload(product, existing, { nmId, vendorCode, title, description, brand, charcTypeById }) {
  const card = {
    ...(nmId ? { nmID: nmId } : {}),
    vendorCode: vendorCode || (nmId ? String(nmId) : ''),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(brand ? { brand } : {}),
  };

  const wbAttrsForChars = mergeWbItemProductDimsIntoAttrs(product.wb_attributes, product);
  const chars = buildWbCharacteristics(wbAttrsForChars, existing?.characteristics, charcTypeById);
  if (chars.length > 0) card.characteristics = chars;

  if (existing?.sizes && Array.isArray(existing.sizes) && existing.sizes.length > 0) {
    card.sizes = applyErpBarcodesToWbCardSizes(existing.sizes, product) || existing.sizes.map((s) => ({
      ...(s?.chrtID != null ? { chrtID: s.chrtID } : {}),
      techSize: s?.techSize ?? s?.tech_size ?? '0',
      wbSize: s?.wbSize ?? s?.wb_size ?? '',
      skus: Array.isArray(s?.skus) ? s.skus : [],
    }));
  }

  if (shouldPushDimensions(product, 'wb')) {
    const dims = resolveDimensionsMmForPush(product, 'wb') || {};
    const L = Number(dims.length);
    const W = Number(dims.width);
    const H = Number(dims.height);
    if (Number.isFinite(L) && L > 0 && Number.isFinite(W) && W > 0 && Number.isFinite(H) && H > 0) {
      const lengthCm = mmToCm(L);
      const widthCm = mmToCm(W);
      const heightCm = mmToCm(H);
      const weightKg = dims.weight != null && Number(dims.weight) > 0 ? gramsToKg(dims.weight) : null;
      card.dimensions = {
        length: lengthCm,
        width: widthCm,
        height: heightCm,
        ...(weightKg != null
          ? { weightBrutto: weightKg }
          : existing?.dimensions?.weightBrutto != null
            ? { weightBrutto: Number(existing.dimensions.weightBrutto) }
            : {}),
      };
      const packIds = new Set(
        [Number(WB_PACK_DIM_CHARC.length), Number(WB_PACK_DIM_CHARC.width), Number(WB_PACK_DIM_CHARC.height)].filter(
          (n) => Number.isFinite(n) && n > 0
        )
      );
      const withoutPack = (Array.isArray(card.characteristics) ? card.characteristics : []).filter(
        (c) => !packIds.has(Number(c?.id ?? c?.charcID))
      );
      card.characteristics = [
        ...withoutPack,
        { id: Number(WB_PACK_DIM_CHARC.length), value: [String(lengthCm)] },
        { id: Number(WB_PACK_DIM_CHARC.width), value: [String(widthCm)] },
        { id: Number(WB_PACK_DIM_CHARC.height), value: [String(heightCm)] },
      ];
    } else if (existing?.dimensions && typeof existing.dimensions === 'object') {
      card.dimensions = existing.dimensions;
    }
  } else if (existing?.dimensions && typeof existing.dimensions === 'object') {
    card.dimensions = existing.dimensions;
  }

  return card;
}

async function pushWbImages(nmId, product, ctx) {
  const picUrls = getProductImageUrlsForMarketplace(product, 'wb');
  if (!nmId || picUrls.length === 0) {
    return { imagesNote: '', imagesPushed: 0 };
  }
  try {
    await integrationsService._wbContentApiPost(
      '/content/v3/media/save',
      { nmId, data: picUrls },
      { profileId: ctx.profileId, organizationId: ctx.organizationId }
    );
    return { imagesNote: `; изображения: ${picUrls.length} шт.`, imagesPushed: picUrls.length };
  } catch (imgErr) {
    logger.warn('[CardPush] WB media/save failed', {
      nmId,
      error: imgErr?.message || String(imgErr),
    });
    return {
      imagesNote: `; изображения: ошибка (${imgErr?.message || String(imgErr)})`,
      imagesPushed: 0,
    };
  }
}

async function resolveWbDirectoryBrand(brand, subjectId, ctx, product) {
  const wanted = trimOrNull(brand);
  const mapped = await resolveMappedBrand(product, 'wb');
  const mappedName = trimOrNull(mapped?.name);
  const seed = mappedName || wanted;
  if (!seed) return { brand: null, unmatched: false };

  const tryPick = (list) => pickDirectoryBrandName(list, seed);

  try {
    const live = await integrationsService.fetchWildberriesBrandsFromApi({
      q: seed,
      subjectId: Number.isFinite(Number(subjectId)) && Number(subjectId) >= 1 ? subjectId : undefined,
      profileId: ctx.profileId ?? null,
      organizationId: ctx.organizationId ?? null,
      skipErpAliases: true,
      tryCaseVariants: true,
    });
    const hit = tryPick(live);
    if (hit) {
      return { brand: hit, unmatched: false, fromMapping: Boolean(mappedName) };
    }
  } catch (e) {
    logger.warn('[MP Card Push] WB live brands:', e?.message || e);
  }

  try {
    const list = await searchMarketplaceBrands({
      marketplace: 'wb',
      q: seed,
      subjectId: Number.isFinite(Number(subjectId)) && Number(subjectId) >= 1 ? subjectId : undefined,
      profileId: ctx.profileId ?? null,
      organizationId: ctx.organizationId ?? null,
    });
    const hit = tryPick(list);
    if (hit) return { brand: hit, unmatched: false, fromMapping: Boolean(mappedName) };
    if (Array.isArray(list) && list.length > 0) {
      return { brand: seed, unmatched: true, fromMapping: Boolean(mappedName) };
    }
  } catch (e) {
    logger.warn('[MP Card Push] WB brands directory:', e?.message || e);
  }
  return { brand: seed, unmatched: false, fromMapping: Boolean(mappedName) };
}

async function pushWildberriesCard(product, categoryMm, ctx) {
  const subjectId = Number(categoryMm?.wb ?? categoryMm?.wb_subject_id ?? 0);
  const hasSubjectMapping = Number.isFinite(subjectId) && subjectId >= 1;
  const vendorCode =
    sanitizeWbVendorCode(resolveCardTextForPush(product, 'wb', 'sku')) ||
    resolveWbVendorCodeForPush(product);

  let existing = null;
  try {
    existing = await findExistingWbCard(product, ctx);
  } catch (e) {
    logger.warn('[MP Card Push] WB lookup before push:', e?.message);
  }

  const existingNm = wbCardNmId(existing);
  const creating = !existingNm;
  if (creating && ctx.updateOnly) {
    return { marketplace: 'wb', ok: false, skipped: true, error: UPDATE_ONLY_SKIP_MESSAGE };
  }

  if (creating) {
    if (!vendorCode) {
      return {
        marketplace: 'wb',
        ok: false,
        error: 'Для создания карточки WB укажите артикул продавца (vendorCode) или артикул ERP',
      };
    }
    if (!hasSubjectMapping) {
      return {
        marketplace: 'wb',
        ok: false,
        error: 'В ERP-категории не задано сопоставление WB (subjectId) — без него нельзя создать карточку',
      };
    }
  }

  const title =
    resolveCardTextForPush(product, 'wb', 'name') ||
    (existing?.title ? String(existing.title) : null);
  const description =
    resolveCardTextForPush(product, 'wb', 'description') ||
    (existing?.description != null ? String(existing.description) : '');
  const brand =
    resolveCardTextForPush(product, 'wb', 'brand') ||
    trimOrNull(existing?.brand);

  let charcTypeById = new Map();
  if (hasSubjectMapping) {
    try {
      const schema = await integrationsService.getWildberriesCategoryAttributes(subjectId, {
        profileId: ctx.profileId ?? null,
        organizationId: ctx.organizationId ?? null,
      });
      charcTypeById = buildWbCharcTypeMap(schema);
    } catch (e) {
      logger.warn('[MP Card Push] WB charcs schema:', e?.message || e);
    }
  }

  let brandForCard = brand;
  let brandNote = '';
  const resolved = await resolveWbDirectoryBrand(brandForCard, subjectId, ctx, product);
  if (resolved.brand) brandForCard = resolved.brand;
  if (resolved.fromMapping && brand && resolved.brand !== brand) {
    brandNote = ` Бренд WB из сопоставления: «${resolved.brand}».`;
  } else if (resolved.unmatched) {
    brandNote = ` Бренд «${brand}» не найден в справочнике WB — отправлен как есть.`;
  }
  logger.info('[MP Card Push] WB brand', {
    productId: product?.id,
    vendor: vendorCode,
    seed: brand,
    sent: brandForCard,
  });

  if (creating && !title) {
    return {
      marketplace: 'wb',
      ok: false,
      error: 'Для создания карточки WB нужно название товара',
    };
  }

  const card = buildWbCardPayload(product, existing, {
    nmId: existingNm,
    vendorCode: vendorCode || trimOrNull(existing?.vendorCode) || (existingNm ? String(existingNm) : ''),
    title,
    description,
    brand: brandForCard,
    charcTypeById,
  });

  let wbBarcodeSent = null;
  const erpWbBarcode = barcodeToSendToMarketplace(product.barcodes, 'wb');
  if (creating) {
    if (!card.dimensions) {
      return {
        marketplace: 'wb',
        ok: false,
        error: 'Для создания карточки WB укажите габариты упаковки (длина, ширина, высота)',
      };
    }
    let sizeSkus = erpWbBarcode ? [erpWbBarcode] : [];
    if (sizeSkus.length === 0) {
      try {
        const generated = await generateWbSizeBarcode(ctx);
        sizeSkus = [generated];
        const rows = normalizeBarcodeRows([
          ...normalizeBarcodeRows(product.barcodes),
          { barcode: generated, marketplaces: [] },
        ]);
        await persistProductBarcodes(product, rows, ctx);
      } catch (e) {
        return {
          marketplace: 'wb',
          ok: false,
          error: e?.message || 'Не удалось получить штрихкод WB для новой карточки',
        };
      }
    }
    card.sizes = [
      {
        techSize: '0',
        wbSize: '',
        skus: sizeSkus.slice(0, 1),
      },
    ];
    wbBarcodeSent = sizeSkus[0] || null;
  } else if (erpWbBarcode && !wbSizesHaveSku(card.sizes) && !wbSizesHaveSku(existing?.sizes)) {
    if (applyErpBarcodeToWbSizes(card, erpWbBarcode)) wbBarcodeSent = erpWbBarcode;
  }

  try {
    const uploadedAt = Date.now();
    if (creating) {
      await integrationsService._wbContentApiPost(
        '/content/v2/cards/upload',
        [{ subjectID: subjectId, variants: [card] }],
        { profileId: ctx.profileId, organizationId: ctx.organizationId }
      );
    } else {
      await integrationsService._wbContentApiPost('/content/v2/cards/update', [card], {
        profileId: ctx.profileId,
        organizationId: ctx.organizationId,
      });
    }

    try {
      await sleep(1500);
      const hit = await readWbErrorListHit(card.vendorCode, ctx, { afterMs: uploadedAt });
      if (hit && !wbErrorIsStaleBrandCasing(hit, card.vendorCode, brandForCard)) {
        return {
          marketplace: 'wb',
          ok: false,
          error: `WB отклонил карточку: ${formatWbErrorListHit(hit, card.vendorCode)}`,
        };
      }
    } catch (e) {
      logger.warn('[MP Card Push] WB error/list check failed:', e?.message || e);
    }

    let nmId = existingNm;
    if (creating) {
      try {
        nmId = await waitForWbCardByVendorCode(card.vendorCode, ctx, {
          afterMs: uploadedAt,
          sentBrand: brandForCard,
        });
      } catch (e) {
        return { marketplace: 'wb', ok: false, error: e?.message || String(e) };
      }
    }
    if (nmId) {
      await persistWbNmId(product, nmId, card.vendorCode, ctx);
    }

    const { imagesNote, imagesPushed } = await pushWbImages(nmId, product, ctx);

    const subjectNote =
      !creating &&
      hasSubjectMapping &&
      existing?.subjectID != null &&
      Number(existing.subjectID) !== subjectId
        ? ` (категория WB subjectId ${existing.subjectID} → ${subjectId} через API не меняется — только контент)`
        : '';

    const erpPrices = await loadErpCardPrices(product.id, 'wb');
    let priceNote = '';
    if (creating && nmId) {
      try {
        const priceRes = await pushWbPricesFromErp(nmId, erpPrices, ctx);
        priceNote = pricePushNote(priceRes);
      } catch (e) {
        priceNote = ` Цены: ${e?.message || String(e)}`;
      }
    }

    if (creating) {
      const nmNote = nmId
        ? `nmId ${nmId}`
        : 'nmId появится в кабинете в течение нескольких минут — обновите карточку с WB';
      return {
        marketplace: 'wb',
        ok: true,
        created: true,
        nmId: nmId || undefined,
        sku_wb: nmId ? String(nmId) : undefined,
        barcodeSent: wbBarcodeSent || undefined,
        message: `Карточка WB создана (${nmNote}, vendorCode «${card.vendorCode}»)${imagesNote}${priceNote}${brandNote}`,
        imagesPushed,
      };
    }

    return {
      marketplace: 'wb',
      ok: true,
      created: false,
      nmId: nmId || undefined,
      sku_wb: nmId ? String(nmId) : undefined,
      message: `Карточка WB (nmId ${nmId}) отправлена на обновление${subjectNote}${imagesNote}${priceNote}${brandNote}`,
      imagesPushed,
      barcodeSent: wbBarcodeSent || undefined,
      subjectIdUnchanged:
        hasSubjectMapping &&
        existing?.subjectID != null &&
        Number(existing.subjectID) !== subjectId,
    };
  } catch (e) {
    return { marketplace: 'wb', ok: false, error: e?.message || String(e) };
  }
}

async function pushYandexCard(product, categoryMm, ctx) {
  const offerId = trimOrNull(product.sku_ym);
  if (!offerId) {
    return { marketplace: 'ym', ok: false, error: 'Нет offerId для Яндекс.Маркет' };
  }

  const cfg = await integrationsService.getMarketplaceConfig('yandex', {
    profileId: ctx.profileId ?? null,
    organizationId: ctx.organizationId ?? null
  });
  const apiKey = integrationsService._normalizeYandexApiKey(cfg?.api_key ?? cfg?.apiKey);
  if (!apiKey) {
    return { marketplace: 'ym', ok: false, error: 'Api-Key Яндекс.Маркета не настроен' };
  }

  let businessId = cfg?.business_id ?? cfg?.businessId ?? null;
  const campaignId = cfg?.campaign_id ?? cfg?.campaignId ?? null;
  if ((businessId == null || businessId === '') && campaignId) {
    try {
      const meta = await integrationsService._fetchYandexCampaignSnapshot(campaignId, apiKey);
      businessId = meta?.businessId ?? businessId;
    } catch (_) {
      /* ignore */
    }
  }
  const bid = businessId != null ? Number(businessId) : NaN;
  if (!Number.isFinite(bid) || bid < 1) {
    return { marketplace: 'ym', ok: false, error: 'Укажите business_id в кабинете Яндекс.Маркета' };
  }

  const name = resolveCardTextForPush(product, 'ym', 'name');
  const description = resolveCardTextForPush(product, 'ym', 'description');

  const offer = { offerId };
  if (name) offer.name = name;
  if (description) offer.description = plainTextToMarketplaceHtml(description);
  const ymDraft = (() => {
    const raw = product.ym_draft;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    if (typeof raw === 'string') {
      try {
        const o = JSON.parse(raw);
        return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
      } catch {
        return {};
      }
    }
    return {};
  })();
  const ymVendorCode = trimOrNull(ymDraft.vendorCode);
  if (ymVendorCode) offer.vendorCode = ymVendorCode;
  const wantedVendor = resolveCardTextForPush(product, 'ym', 'brand');
  const mappedYm = await resolveMappedBrand(product, 'ym');
  const mappedYmName = trimOrNull(mappedYm?.name);
  const vendor = mappedYmName || wantedVendor;
  if (vendor) offer.vendor = vendor;
  const { all: barcodeCodesAll, offer: barcodeCodes } = collectYmOfferBarcodes(product, ymDraft);
  if (barcodeCodes.length) offer.barcodes = barcodeCodes;
  logger.info('[YM push] barcodes', {
    offerId,
    productId: product?.id,
    inCard: barcodeCodesAll,
    sent: barcodeCodes,
  });

  const ymCategoryId = trimOrNull(categoryMm?.ym ?? categoryMm?.yandex);
  if (ymCategoryId && /^\d+$/.test(ymCategoryId)) {
    offer.marketCategoryId = Number(ymCategoryId);
  }

  const ymAttrs = parseJsonObject(product.ym_attributes);
  const parameterById = new Map();
  for (const [paramId, v] of Object.entries(ymAttrs)) {
    if (v == null || String(v).trim() === '') continue;
    const id = Number(paramId);
    if (!Number.isFinite(id) || id < 1) continue;
    parameterById.set(id, { parameterId: id, value: String(v).trim() });
  }
  const manufacturer = trimOrNull(ymDraft.manufacturer);
  const barcodeForParam = barcodeCodes[0] || null;
  const countryForParam = isMpFieldLinked(product.mp_field_links, 'country', 'ym')
    ? trimOrNull(product.country_of_origin)
    : (() => {
        const list = Array.isArray(ymDraft.manufacturerCountries) ? ymDraft.manufacturerCountries : [];
        return list.map((c) => trimOrNull(c)).find(Boolean) || null;
      })();
  if (
    ymCategoryId &&
    /^\d+$/.test(ymCategoryId) &&
    (vendor || manufacturer || barcodeForParam || countryForParam)
  ) {
    try {
      const schema = await integrationsService.getYandexCategoryContentParameters(ymCategoryId, {
        organizationId: ctx.organizationId ?? null,
        profileId: ctx.profileId ?? null,
      });
      const upsert = (field, value) => {
        if (!value) return;
        for (const p of schema || []) {
          if (!ymParamMatchesOfferField(p?.name, field)) continue;
          const id = Number(p.id);
          if (!Number.isFinite(id) || id < 1) continue;
          parameterById.set(id, { parameterId: id, value });
        }
      };
      upsert('vendor', vendor);
      upsert('manufacturer', manufacturer);
      upsert('barcode', barcodeForParam);
      upsert('country', countryForParam);
    } catch (e) {
      logger.warn('[YM push] не удалось дополнить бренд/штрихкод/изготовитель/страну из схемы категории', {
        offerId,
        err: e?.message,
      });
    }
  }
  const parameterValues = [...parameterById.values()];
  if (parameterValues.length > 0) {
    offer.parameterValues = parameterValues;
  }

  // YM Partner API: length/width/height — см, weight — кг
  // Связь или заполненный ym_draft.weightDimensions; иначе габариты из «Основного»
  {
    const dimsMm = resolveDimensionsMmForPush(product, 'ym');
    if (dimsMm && Number(dimsMm.length) > 0 && Number(dimsMm.width) > 0 && Number(dimsMm.height) > 0) {
      const L = mmToCm(dimsMm.length);
      const W = mmToCm(dimsMm.width);
      const H = mmToCm(dimsMm.height);
      const Wt = dimsMm.weight != null ? gramsToKg(dimsMm.weight) : null;
      if (L != null && W != null && H != null) {
        offer.weightDimensions = {
          length: L,
          width: W,
          height: H,
          ...(Wt != null ? { weight: Wt } : {}),
        };
      }
    }
  }

  if (isMpFieldLinked(product.mp_field_links, 'country', 'ym')) {
    const country = String(product.country_of_origin || '').trim();
    if (country) {
      offer.manufacturerCountries = [country];
    }
  } else {
    let draft =
      product.ym_draft && typeof product.ym_draft === 'object' && !Array.isArray(product.ym_draft)
        ? product.ym_draft
        : null;
    if (!draft && typeof product.ym_draft === 'string') {
      try {
        draft = JSON.parse(product.ym_draft);
      } catch {
        draft = null;
      }
    }
    const list = Array.isArray(draft?.manufacturerCountries) ? draft.manufacturerCountries : [];
    const country = list.map((c) => String(c || '').trim()).find(Boolean) || '';
    if (country) {
      offer.manufacturerCountries = [country];
    }
  }

  let picUrls = getProductImageUrlsForMarketplace(product, 'ym');
  try {
    const pushUrls = await getProductImageUrlsForMarketplacePush(product, 'ym');
    if (Array.isArray(pushUrls) && pushUrls.length > 0) picUrls = pushUrls;
  } catch (e) {
    logger.warn('[YM push] image URL resolve failed', { offerId, err: e?.message });
  }
  if (picUrls.length > 0) {
    offer.pictures = picUrls;
  }

  const erpPrices = await loadErpCardPrices(product.id, 'ym');
  let existingYm = null;
  try {
    existingYm = await integrationsService.getYandexOfferByOfferId(offerId, {
      profileId: ctx.profileId ?? null,
      organizationId: ctx.organizationId ?? null,
    });
  } catch (e) {
    logger.warn('[YM push] lookup before update:', e?.message || e);
  }
  const creating = !existingYm;
  if (creating && ctx.updateOnly) {
    return { marketplace: 'ym', ok: false, skipped: true, error: UPDATE_ONLY_SKIP_MESSAGE };
  }
  const commodityCodes = ymCommodityCodesWithTnVed(
    existingYm?.commodityCodes,
    productTnVedFallbackCode(product)
  );
  if (commodityCodes) offer.commodityCodes = commodityCodes;
  const ymBasicPrice = creating ? ymPriceObject(erpPrices) : null;
  if (ymBasicPrice) {
    offer.basicPrice = ymBasicPrice;
    logger.info('[YM push] basicPrice from ERP', { offerId, ...ymBasicPrice });
  }

  if (creating) {
    const missing = [];
    if (!name) missing.push('название');
    if (!offer.marketCategoryId) missing.push('категория Яндекс.Маркета (сопоставление ERP-категории)');
    if (!vendor) missing.push('бренд');
    if (!description) missing.push('описание');
    if (!picUrls.length) {
      const hasLocalImages = Array.isArray(product?.images) && product.images.length > 0;
      missing.push(
        hasLocalImages
          ? 'изображения (в ERP есть, но нет публичного HTTP-URL — проверьте PUBLIC_API_BASE_URL)'
          : 'изображения'
      );
    }
    if (missing.length) {
      return {
        marketplace: 'ym',
        ok: false,
        error: `Нельзя создать карточку на Яндекс.Маркете — не хватает: ${missing.join(', ')}.`,
      };
    }
  }

  const fetch = (await import('node-fetch')).default;
  const agent = getYandexHttpsAgent();
  const url = `https://api.partner.market.yandex.ru/v2/businesses/${encodeURIComponent(String(bid))}/offer-mappings/update`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Api-Key': apiKey
      },
      body: JSON.stringify({ offerMappings: [{ offer }] }),
      ...(agent ? { agent } : {})
    });
    const text = await response.text().catch(() => '');
    let payload = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = {};
    }
    const offerErrors = (Array.isArray(payload?.results) ? payload.results : [])
      .flatMap((r) => (Array.isArray(r?.errors) ? r.errors : []))
      .map((e) => e?.message || e?.type)
      .filter(Boolean);
    if (offerErrors.length) {
      return {
        marketplace: 'ym',
        ok: false,
        error: `Яндекс.Маркет отклонил карточку: ${offerErrors.join('; ')}`,
      };
    }
    if (!response.ok) {
      let msg = `Яндекс.Маркет API ${response.status}`;
      if (payload?.errors?.[0]?.message) msg += `: ${payload.errors[0].message}`;
      else if (payload?.message) msg += `: ${payload.message}`;
      else if (text) msg += `: ${text.substring(0, 200)}`;
      return { marketplace: 'ym', ok: false, error: msg };
    }
    const ymErrors = payload?.errors || payload?.result?.errors;
    if (Array.isArray(ymErrors) && ymErrors.length > 0) {
      const textErr = ymErrors
        .map((e) => e?.message || e?.error || String(e))
        .filter(Boolean)
        .join('; ');
      return {
        marketplace: 'ym',
        ok: false,
        error: `Яндекс.Маркет отклонил карточку: ${textErr || 'ошибка в ответе API'}`,
      };
    }
    const ymStatus = payload?.status || payload?.result?.status;
    if (ymStatus && !/^ok$/i.test(String(ymStatus))) {
      return {
        marketplace: 'ym',
        ok: false,
        error: `Яндекс.Маркет вернул статус «${ymStatus}»`,
      };
    }
    let priceNote = '';
    if (creating) {
      if (ymBasicPrice) {
        const bits = [`цена ${ymBasicPrice.value}`];
        if (ymBasicPrice.discountBase) bits.push(`до скидки ${ymBasicPrice.discountBase}`);
        priceNote = ` Цены из атрибутов ERP: ${bits.join(', ')}.`;
      } else {
        priceNote =
          ' Цены ERP не найдены — задайте «Цену после скидки» или «Цену до скидки» в карточке товара.';
      }
      try {
        const priceRes = await pushYmPricesFromErp(offerId, erpPrices, ctx);
        if (priceRes?.ok === false && priceRes.error) {
          priceNote += ` ${priceRes.error}`;
        }
      } catch (e) {
        priceNote += ` Цены (витрина): ${e?.message || String(e)}`;
      }
    }

    let barcodeSent = barcodeCodes[0] || undefined;
    let barcodeNote = '';
    if (!barcodeCodes.length) {
      if (barcodeCodesAll.length) {
        barcodeNote =
          ' Штрихкод карточки начинается на 2… — Маркет не принимает внутренние коды; запрошена генерация ШК Маркета.';
      }
      try {
        await integrationsService.generateYandexOfferBarcodes([offerId], {
          profileId: ctx.profileId ?? null,
          organizationId: ctx.organizationId ?? null,
          skipIfExists: true,
        });
        await sleep(1000);
        const info = await integrationsService.getYandexProductInfo({
          offer_id: offerId,
          profileId: ctx.profileId ?? null,
          organizationId: ctx.organizationId ?? null,
        });
        const generated = Array.isArray(info?.barcodes)
          ? info.barcodes.map((b) => coerceBarcodeString(b)).filter(Boolean)
          : [];
        if (generated.length) {
          barcodeSent = generated[0];
          barcodeNote = ` Штрихкод Маркета: ${barcodeSent}.`;
        } else if (!barcodeNote) {
          barcodeNote =
            ' Штрихкод на Маркете не появился — укажите GTIN производителя или сгенерируйте ШК в кабинете.';
        }
      } catch (e) {
        barcodeNote += ` ${e?.message || String(e)}`;
      }
    }

    return {
      marketplace: 'ym',
      ok: true,
      created: creating,
      barcodeSent: barcodeSent || undefined,
      message: creating
        ? `Предложение «${offerId}» создано в каталоге Яндекс.Маркета (карточка на витрине появится после обработки кабинетом)${priceNote}${barcodeNote}`
        : `Предложение «${offerId}» отправлено на обновление в Яндекс.Маркет${priceNote}${barcodeNote}`,
    };
  } catch (e) {
    return { marketplace: 'ym', ok: false, error: e?.message || String(e) };
  }
}

async function pushProductToMp(product, mp, opts) {
  assertLinked(product, mp);
  const orgId = product.organization_id ?? product.organizationId ?? opts.organizationId;
  if (orgId == null || orgId === '') {
    const err = new Error('У товара не указана организация.');
    err.statusCode = 400;
    throw err;
  }
  const categoryId = product.user_category_id ?? product.categoryId;
  const { mappings: categoryMm, mpFieldLinks: catLinks, attributeMpLinks } =
    await loadCategoryPushContext(categoryId);
  const productForPush = {
    ...product,
    mp_field_links: overlayCategoryDedicatedMpLinks(product.mp_field_links, catLinks, attributeMpLinks),
  };
  const ctx = {
    profileId: opts.profileId ?? product.profile_id ?? product.profileId ?? null,
    organizationId: orgId,
    updateOnly: opts.updateOnly === true,
  };
  if (mp === 'ozon') return pushOzonCard(productForPush, categoryMm, ctx);
  if (mp === 'wb') return pushWildberriesCard(productForPush, categoryMm, ctx);
  if (mp === 'ym') return pushYandexCard(productForPush, categoryMm, ctx);
  return { marketplace: mp, ok: false, error: 'unsupported' };
}

/**
 * @param {number|string} productId
 * @param {'ozon'|'wb'|'ym'|'all'|string} marketplace
 * @param {{ profileId?: number|string|null, updateOnly?: boolean }} [opts]
 *   updateOnly — только обновить существующие карточки: МП без связи пропускаются,
 *   новые карточки и штрихкоды не создаются.
 */
export async function pushProductCard(productId, marketplace, opts = {}) {
  const product = await productsService.getByIdWithDetails(productId);
  if (!product) {
    const err = new Error('Товар не найден');
    err.statusCode = 404;
    throw err;
  }
  const updateOnly = opts.updateOnly === true;
  const mps = updateOnly
    ? normalizeMp(marketplace).filter((mp) => isLinkedToMp(product, mp))
    : normalizeMp(marketplace);
  const ctx = {
    profileId: opts.profileId ?? product.profile_id ?? product.profileId ?? null,
    organizationId: product.organization_id ?? product.organizationId ?? opts.organizationId ?? null,
  };
  try {
    if (!updateOnly) await ensureProductBarcodeForPush(product, ctx);
  } catch (e) {
    const error = `Не удалось сгенерировать штрихкод перед отправкой: ${e?.message || String(e)}`;
    logger.warn('[MP Card Push] barcode generate failed', {
      productId: product.id,
      error,
    });
    return {
      productId: product.id,
      ok: false,
      results: mps.map((mp) => ({ marketplace: mp, ok: false, error })),
      product,
    };
  }
  const results = [];
  for (const mp of mps) {
    try {
      const res = await pushProductToMp(product, mp, opts);
      if (res?.barcodeSent) {
        await persistBarcodeSentToMp(product, res.barcodeSent, mp, ctx);
      }
      results.push(res);
    } catch (e) {
      results.push({
        marketplace: mp,
        ok: false,
        error: e?.message || String(e)
      });
    }
  }
  const ok = results.every((r) => r.ok);
  let productFresh = product;
  try {
    productFresh = (await productsService.getById(product.id)) || product;
  } catch {
    productFresh = product;
  }
  return { productId: product.id, ok, results, product: productFresh };
}

/**
 * @param {{ productIds: Array<number|string>, marketplaces: string|string[] }} payload
 * @param {{ profileId?: number|string|null }} [opts]
 */
const BULK_PUSH_PER_MP_TIMEOUT_MS = Math.max(
  30_000,
  parseInt(process.env.MARKETPLACE_CARD_PUSH_MP_TIMEOUT_MS || '120000', 10) || 120_000
);

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label}: превышено время ожидания (${Math.round(ms / 1000)} с)`);
      err.code = 'PUSH_TIMEOUT';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function pushProductCardsBulk(payload, opts = {}) {
  const ids = Array.isArray(payload?.productIds) ? payload.productIds : [];
  if (ids.length === 0) {
    const err = new Error('Укажите productIds');
    err.statusCode = 400;
    throw err;
  }
  const mpRaw = payload.marketplaces ?? payload.marketplace ?? 'all';
  const mps = Array.isArray(mpRaw) ? mpRaw.flatMap((m) => normalizeMp(m)) : normalizeMp(mpRaw);
  const uniqueMps = [...new Set(mps)];
  const bulkStarted = Date.now();
  logger.info('[MP Card Push] bulk start', {
    count: ids.length,
    marketplaces: uniqueMps,
    profileId: opts.profileId ?? null,
  });

  const items = [];
  for (let i = 0; i < ids.length; i += 1) {
    const productId = ids[i];
    const productStarted = Date.now();
    try {
      const product = await productsService.getByIdWithDetails(productId);
      if (!product) {
        items.push({
          productId,
          ok: false,
          results: uniqueMps.map((mp) => ({
            marketplace: mp,
            ok: false,
            error: 'Товар не найден'
          }))
        });
        continue;
      }
      const results = [];
      const ctx = {
        profileId: opts.profileId ?? product.profile_id ?? product.profileId ?? null,
        organizationId: product.organization_id ?? product.organizationId ?? opts.organizationId ?? null,
      };
      try {
        await ensureProductBarcodeForPush(product, ctx);
      } catch (e) {
        const error = `Не удалось сгенерировать штрихкод перед отправкой: ${e?.message || String(e)}`;
        logger.warn('[MP Card Push] barcode generate failed', {
          productId: product.id,
          error,
        });
        items.push({
          productId: product.id,
          ok: false,
          results: uniqueMps.map((mp) => ({ marketplace: mp, ok: false, error })),
        });
        continue;
      }
      for (const mp of uniqueMps) {
        const mpStarted = Date.now();
        try {
          const res = await withTimeout(
            pushProductToMp(product, mp, opts),
            BULK_PUSH_PER_MP_TIMEOUT_MS,
            `Отправка на ${mp}`
          );
          if (res?.barcodeSent) {
            await persistBarcodeSentToMp(product, res.barcodeSent, mp, ctx);
          }
          results.push(res);
          logger.info('[MP Card Push] product mp done', {
            productId: product.id,
            sku: product.sku,
            marketplace: mp,
            ok: !!res?.ok,
            ms: Date.now() - mpStarted,
            index: i + 1,
            total: ids.length,
          });
        } catch (e) {
          logger.warn('[MP Card Push] product mp failed', {
            productId: product.id,
            sku: product.sku,
            marketplace: mp,
            error: e?.message || String(e),
            ms: Date.now() - mpStarted,
          });
          results.push({ marketplace: mp, ok: false, error: e?.message || String(e) });
        }
      }
      items.push({ productId: product.id, ok: results.every((r) => r.ok), results });
      logger.info('[MP Card Push] product done', {
        productId: product.id,
        sku: product.sku,
        ok: results.every((r) => r.ok),
        ms: Date.now() - productStarted,
        index: i + 1,
        total: ids.length,
      });
    } catch (e) {
      items.push({
        productId,
        ok: false,
        results: uniqueMps.map((mp) => ({
          marketplace: mp,
          ok: false,
          error: e?.message || String(e)
        }))
      });
    }
  }
  const success = items.filter((i) => i.ok).length;
  logger.info('[MP Card Push] bulk done', {
    total: items.length,
    success,
    failed: items.length - success,
    ms: Date.now() - bulkStarted,
  });
  return {
    total: items.length,
    success,
    failed: items.length - success,
    items
  };
}

/** Выкл: MARKETPLACE_CARD_AUTO_PUSH_ENABLED=0 */
export function isCardAutoPushEnabled() {
  const v = process.env.MARKETPLACE_CARD_AUTO_PUSH_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

const _cardPushTimers = new Map();
const _categoryPushTimers = new Map();

/**
 * Отложенный пуш карточки товара на МП (debounce).
 * @param {number|string} productId
 * @param {{ marketplaces?: string|string[], reason?: string, delayMs?: number, profileId?: number|string|null }} [opts]
 */
export function schedulePushProductCard(productId, opts = {}) {
  if (!isCardAutoPushEnabled()) return;
  const id = Number(productId);
  if (!Number.isFinite(id) || id < 1) return;
  const mps = opts.marketplaces ?? 'all';
  const key = `${id}|${Array.isArray(mps) ? mps.join(',') : String(mps)}`;
  const prev = _cardPushTimers.get(key);
  if (prev) clearTimeout(prev);
  const delayMs = Math.max(500, Number(opts.delayMs) || 2500);
  const t = setTimeout(() => {
    _cardPushTimers.delete(key);
    pushProductCard(id, mps, { profileId: opts.profileId ?? null })
      .then((out) => {
        logger.info('[MP Card Push] auto push done', {
          productId: id,
          reason: opts.reason || null,
          ok: out?.ok,
          results: (out?.results || []).map((r) => ({
            marketplace: r.marketplace,
            ok: r.ok,
            error: r.error || null,
          })),
        });
      })
      .catch((e) => {
        logger.warn('[MP Card Push] schedulePushProductCard failed', {
          productId: id,
          reason: opts.reason || null,
          message: e?.message || String(e),
        });
      });
  }, delayMs);
  _cardPushTimers.set(key, t);
}

/**
 * После смены сопоставления ERP-категории — отправить карточки всех товаров этой категории.
 * @param {number|string} userCategoryId
 * @param {{ marketplaces?: string|string[], reason?: string, delayMs?: number, profileId?: number|string|null }} [opts]
 */
export function schedulePushCardsForCategory(userCategoryId, opts = {}) {
  if (!isCardAutoPushEnabled()) return;
  const catId = Number(userCategoryId);
  if (!Number.isFinite(catId) || catId < 1) return;
  const prev = _categoryPushTimers.get(catId);
  if (prev) clearTimeout(prev);
  const delayMs = Math.max(800, Number(opts.delayMs) || 3000);
  const t = setTimeout(() => {
    _categoryPushTimers.delete(catId);
    (async () => {
      const r = await query(
        `SELECT id FROM products
         WHERE user_category_id = $1
         ORDER BY id ASC
         LIMIT 500`,
        [catId]
      );
      const ids = (r.rows || [])
        .map((row) => Number(row.id))
        .filter((n) => Number.isFinite(n) && n > 0);
      if (!ids.length) {
        logger.info('[MP Card Push] category mapping changed, no products', { userCategoryId: catId });
        return;
      }
      logger.info('[MP Card Push] category mapping → push products', {
        userCategoryId: catId,
        count: ids.length,
        reason: opts.reason || 'category_mapping_changed',
      });
      for (const productId of ids) {
        schedulePushProductCard(productId, {
          marketplaces: opts.marketplaces ?? 'all',
          reason: opts.reason || 'category_mapping_changed',
          delayMs: 400 + (productId % 7) * 150,
          profileId: opts.profileId ?? null,
        });
      }
    })().catch((e) => {
      logger.warn('[MP Card Push] schedulePushCardsForCategory failed', {
        userCategoryId: catId,
        message: e?.message || String(e),
      });
    });
  }, delayMs);
  _categoryPushTimers.set(catId, t);
}

const MP_TITLES = { ozon: 'Ozon', wb: 'WB', ym: 'Я.Маркет' };
const CATEGORY_CODE_PUSH_KINDS = {
  tn_ved: {
    label: 'ТН ВЭД',
    log: 'TN VED',
    type: 'tn_ved_card_push',
    title: 'ТН ВЭД выгружен на маркетплейсы',
  },
  okpd2: {
    label: 'ОКПД2',
    log: 'OKPD2',
    type: 'okpd2_card_push',
    title: 'ОКПД2 выгружен на маркетплейсы',
  },
};
const _categoryCodePushPending = new Map();
const _categoryCodePushRunning = new Map();
const CATEGORY_CODE_PUSH_CONCURRENCY = 3;

/**
 * @returns {'scheduled'|'running'|'disabled'|'empty'}
 *   running — по этой категории уже идёт отправка, повторный запуск не ставится.
 */
function scheduleCategoryCodePush(kind, userCategoryId, productIds, opts = {}) {
  if (!opts.force && !isCardAutoPushEnabled()) return 'disabled';
  const catId = Number(userCategoryId);
  const ids = (Array.isArray(productIds) ? productIds : [])
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!Number.isFinite(catId) || catId < 1 || ids.length === 0) return 'empty';

  const pendingKey = `${kind}:${catId}`;
  if (opts.force && _categoryCodePushRunning.has(pendingKey)) return 'running';
  const pending = _categoryCodePushPending.get(pendingKey) || { ids: new Set(), timer: null };
  ids.forEach((id) => pending.ids.add(id));
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = setTimeout(() => {
    _categoryCodePushPending.delete(pendingKey);
    const run = runCategoryCodeCardPush(kind, catId, [...pending.ids].sort((a, b) => a - b), opts)
      .catch((e) => {
        logger.warn(`[MP Card Push] ${CATEGORY_CODE_PUSH_KINDS[kind].log} auto push failed`, {
          userCategoryId: catId,
          message: e?.message || String(e),
        });
      })
      .finally(() => {
        if (_categoryCodePushRunning.get(pendingKey) === run) _categoryCodePushRunning.delete(pendingKey);
      });
    _categoryCodePushRunning.set(pendingKey, run);
  }, Math.max(1000, Number(opts.delayMs) || 5000));
  pending.timer.unref?.();
  _categoryCodePushPending.set(pendingKey, pending);
  return 'scheduled';
}

export function isCategoryCodePushRunning(kind, userCategoryId) {
  return _categoryCodePushRunning.has(`${kind}:${Number(userCategoryId)}`);
}

/**
 * После заполнения ТН ВЭД из категории — обновить на МП карточки затронутых товаров.
 * Только существующие карточки и только МП, с которыми товар связан; итог — runtime-уведомлением.
 * @param {number|string} userCategoryId
 * @param {Array<number|string>} productIds
 * @param {{ profileId?: number|string|null, code?: string, delayMs?: number, force?: boolean }} [opts]
 *   force — ручной запуск: игнорирует MARKETPLACE_CARD_AUTO_PUSH_ENABLED.
 */
export function schedulePushCardsAfterTnVed(userCategoryId, productIds, opts = {}) {
  return scheduleCategoryCodePush('tn_ved', userCategoryId, productIds, opts);
}

/** То же для ОКПД2 категории (параметры как у schedulePushCardsAfterTnVed). */
export function schedulePushCardsAfterOkpd2(userCategoryId, productIds, opts = {}) {
  return scheduleCategoryCodePush('okpd2', userCategoryId, productIds, opts);
}

async function runCategoryCodeCardPush(kind, catId, ids, opts) {
  const meta = CATEGORY_CODE_PUSH_KINDS[kind];
  const cat = await query('SELECT name, profile_id FROM user_categories WHERE id = $1', [catId]);
  const catName = cat.rows[0]?.name || `#${catId}`;
  const profileIdRaw = opts.profileId ?? cat.rows[0]?.profile_id ?? null;
  const profileId =
    profileIdRaw != null && profileIdRaw !== '' && Number.isFinite(Number(profileIdRaw))
      ? Number(profileIdRaw)
      : null;

  logger.info(`[MP Card Push] ${meta.log} → push cards`, { userCategoryId: catId, count: ids.length });
  if (opts.force) {
    await addRuntimeNotification({
      type: meta.type,
      severity: 'info',
      source: meta.type,
      title: `Отправка ${meta.label} на маркетплейсы`,
      message: `Категория «${catName}»${opts.code ? `, код ${opts.code}` : ''}: отправляем карточки (${ids.length}). Займёт несколько минут, итог придёт отдельным уведомлением.`,
      profileId,
      meta: { user_category_id: catId },
    }).catch(() => {});
  }
  const okByMp = { ozon: 0, wb: 0, ym: 0 };
  let skipped = 0;
  const errors = [];
  const queue = [...ids];
  const worker = async () => {
    while (queue.length) {
      const productId = queue.shift();
      try {
        const out = await pushProductCard(productId, 'all', { profileId, updateOnly: true });
        const sku = out?.product?.sku || `#${productId}`;
        for (const r of out?.results || []) {
          if (r.ok) okByMp[r.marketplace] = (okByMp[r.marketplace] || 0) + 1;
          else if (r.skipped) skipped += 1;
          else {
            errors.push(`${sku} (${MP_TITLES[r.marketplace] || r.marketplace}): ${r.error || 'ошибка'}`);
            logger.warn(`[MP Card Push] ${meta.log} card push error`, {
              userCategoryId: catId,
              productId,
              marketplace: r.marketplace,
              error: r.error || null,
            });
          }
        }
      } catch (e) {
        errors.push(`#${productId}: ${e?.message || String(e)}`);
        logger.warn(`[MP Card Push] ${meta.log} card push error`, {
          userCategoryId: catId,
          productId,
          error: e?.message || String(e),
        });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(CATEGORY_CODE_PUSH_CONCURRENCY, ids.length) }, () => worker())
  );

  const sent = Object.entries(okByMp)
    .filter(([, n]) => n > 0)
    .map(([mp, n]) => `${MP_TITLES[mp]} — ${n}`);
  const parts = [
    `Категория «${catName}»${opts.code ? `, код ${opts.code}` : ''}: товаров с ${opts.force ? 'этим' : 'новым'} ${meta.label} — ${ids.length}.`,
    sent.length ? `Карточки обновлены: ${sent.join(', ')}.` : 'Ни одна карточка не обновлена.',
  ];
  if (skipped > 0) parts.push(`Пропущено (карточки нет на МП): ${skipped}.`);
  if (errors.length > 0) {
    parts.push(`Ошибок: ${errors.length}. ${errors.slice(0, 5).join('; ')}`);
  }
  logger.info(`[MP Card Push] ${meta.log} auto push done`, {
    userCategoryId: catId,
    okByMp,
    skipped,
    errors: errors.length,
  });
  await addRuntimeNotification({
    type: meta.type,
    severity: errors.length > 0 ? 'warn' : 'info',
    source: meta.type,
    title: meta.title,
    message: parts.join(' '),
    profileId,
    meta: { user_category_id: catId, product_ids: ids.slice(0, 200) },
  });
}

export default {
  pushProductCard,
  pushProductCardsBulk,
  schedulePushProductCard,
  schedulePushCardsForCategory,
  schedulePushCardsAfterTnVed,
  schedulePushCardsAfterOkpd2,
  isCardAutoPushEnabled,
};

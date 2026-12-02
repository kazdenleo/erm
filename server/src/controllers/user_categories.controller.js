/**
 * User Categories Controller
 * HTTP контроллер для пользовательских категорий
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { query, transaction } from '../config/database.js';
import logger from '../utils/logger.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import integrationsService from '../services/integrations.service.js';
import categoryMarketplaceCommissionsService from '../services/categoryMarketplaceCommissions.service.js';
import { resolveOzonDescTypePair } from '../services/productsExport.service.js';
import { tenantListProfileId, TENANT_LIST_EMPTY } from '../utils/tenantListProfileId.js';
import { productAttributeListFilter } from '../utils/productAttributeTenant.js';
import { normalizeMpLinks, normalizeAttributeMpLinksMap } from '../utils/attributeMpLinks.js';
import {
  DEDICATED_MAIN_MAP_KEYS,
  listAddedDedicatedMainKeys,
  normalizeCategoryDedicatedCharcLinks,
  serializeCategoryDedicatedCharcLinks,
} from '../utils/productMpFieldLinks.js';
import tnVedProductApplyService from '../services/tnVedProductApply.service.js';
import tnVedDirectoryService from '../services/tnVedDirectory.service.js';
import okpd2ProductApplyService from '../services/okpd2ProductApply.service.js';
import okpd2DirectoryService from '../services/okpd2Directory.service.js';
import {
  isCategoryCodePushRunning,
  schedulePushCardsAfterOkpd2,
  schedulePushCardsAfterTnVed,
} from '../services/marketplaceProductCardPush.service.js';
import { normalizeTnVedDigits } from '../utils/tnVedAttribute.js';
import { isValidTnVedCodeFormat } from '../constants/tnVedCodes.js';
import { normalizeOkpd2Code, OKPD2_FORMAT_HINT } from '../utils/okpd2.js';

/** Нормализация JSONB marketplace_mappings (иногда приходит строкой). */
function parseMarketplaceMappings(raw) {
  let mm = raw;
  if (mm == null) return {};
  if (typeof mm === 'string') {
    try {
      mm = JSON.parse(mm || '{}');
    } catch (_) {
      mm = {};
    }
  }
  if (typeof mm !== 'object' || Array.isArray(mm)) return {};
  return mm;
}

function normalizeSkipMarketplaceStockSync(body) {
  if (!body || typeof body !== 'object') return undefined;
  if (body.skip_marketplace_stock_sync === undefined && body.skipMarketplaceStockSync === undefined) {
    return undefined;
  }
  const v = body.skip_marketplace_stock_sync ?? body.skipMarketplaceStockSync;
  return v === true || v === 'true' || v === 1 || v === '1';
}

async function filterUsableAttributeIds(ids, profileId) {
  const nums = (Array.isArray(ids) ? ids : [])
    .map((aid) => (typeof aid === 'number' ? aid : parseInt(aid, 10)))
    .filter((n) => n && !Number.isNaN(n));
  if (!nums.length) return [];
  const filter = productAttributeListFilter(profileId, 2);
  const r = await query(
    `SELECT id FROM product_attributes WHERE id = ANY($1::bigint[]) AND ${filter.sql}`,
    [nums, ...filter.params]
  );
  const ok = new Set((r.rows || []).map((row) => Number(row.id)));
  return nums.filter((id) => ok.has(id));
}

const TN_VED_FORMAT_HINT = 'Код ТН ВЭД — 10 цифр: выберите из списка или введите код полностью';

/** undefined — поле не передано; '' — очистить; null — неверный формат. */
function readTnVedCodeFromBody(body) {
  if (!body || typeof body !== 'object') return undefined;
  if (body.tn_ved_code === undefined && body.tnVedCode === undefined) return undefined;
  const raw = body.tn_ved_code ?? body.tnVedCode;
  if (raw == null || String(raw).trim() === '') return '';
  const digits = normalizeTnVedDigits(raw);
  if (!isValidTnVedCodeFormat(digits)) return null;
  return digits;
}

/** Товары категории, связанные с офферами Я.Маркета (артикул ЯМ хранится в product_skus). */
async function listYmLinkedCategoryProductIds(categoryId) {
  const r = await query(
    `SELECT DISTINCT p.id
       FROM products p
       INNER JOIN product_skus ps
         ON ps.product_id = p.id
        AND ps.marketplace = 'ym'
        AND COALESCE(TRIM(ps.sku), '') <> ''
      WHERE p.user_category_id = $1
        AND COALESCE(p.is_archived, false) = false`,
    [categoryId]
  );
  return r.rows.map((row) => Number(row.id)).filter((n) => Number.isFinite(n) && n > 0);
}

async function applyTnVedToCategoryProductsSafe(categoryId, code, profileId, previousCode = null) {
  if (!code) return;
  try {
    const result = await tnVedProductApplyService.applyToCategoryProducts(categoryId, code, {
      profileId,
      previousCode,
    });
    const productIds = new Set(result?.productIds || []);
    const changed =
      previousCode != null && normalizeTnVedDigits(code) !== normalizeTnVedDigits(previousCode);
    if (changed) {
      // На Я.Маркет ТН ВЭД уходит полем оффера, а не характеристикой.
      (await listYmLinkedCategoryProductIds(categoryId)).forEach((pid) => productIds.add(pid));
    }
    if (productIds.size) {
      const pid = profileId != null && profileId !== '' && Number.isFinite(Number(profileId)) ? Number(profileId) : null;
      schedulePushCardsAfterTnVed(categoryId, [...productIds], { profileId: pid, code });
    }
  } catch (e) {
    logger.warn('[User Categories] TN VED apply to products failed', {
      categoryId,
      err: e?.message,
    });
  }
}

/** undefined — поле не передано; '' — очистить; null — неверный формат. */
function readOkpd2CodeFromBody(body) {
  if (!body || typeof body !== 'object') return undefined;
  if (body.okpd2_code === undefined && body.okpd2Code === undefined) return undefined;
  return normalizeOkpd2Code(body.okpd2_code ?? body.okpd2Code);
}

async function applyOkpd2ToCategoryProductsSafe(categoryId, code, profileId, opts = {}) {
  if (!code) return;
  try {
    const result = await okpd2ProductApplyService.applyToCategoryProducts(categoryId, code, {
      profileId,
      previousCode: opts.previousCode ?? null,
    });
    if (result?.productIds?.length) {
      const pid = profileId != null && profileId !== '' && Number.isFinite(Number(profileId)) ? Number(profileId) : null;
      schedulePushCardsAfterOkpd2(categoryId, result.productIds, {
        profileId: pid,
        code,
        delayMs: 1000,
        force: opts.force === true,
      });
    }
  } catch (e) {
    logger.warn('[User Categories] OKPD2 apply to products failed', {
      categoryId,
      err: e?.message,
    });
  }
}

function parseJsonObject(raw) {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  return {};
}

async function loadCategoryAttributeMeta(categoryId) {
  const attrResult = await query(
    `SELECT attribute_id, COALESCE(mp_links, '{}'::jsonb) AS mp_links
     FROM category_attributes WHERE user_category_id = $1`,
    [categoryId]
  );
  const ids = [];
  const map = {};
  for (const row of attrResult.rows || []) {
    ids.push(row.attribute_id);
    map[String(row.attribute_id)] = parseJsonObject(row.mp_links);
  }
  return { ids, map };
}

function attachParsedAttributeMeta(row) {
  let ids = row.attribute_ids;
  if (ids == null) ids = [];
  if (typeof ids === 'string') {
    try {
      ids = JSON.parse(ids);
    } catch {
      ids = [];
    }
  }
  if (!Array.isArray(ids)) ids = [];
  const { attribute_ids, attribute_mp_links, ...rest } = row;
  return {
    ...rest,
    attribute_ids: ids,
    attribute_mp_links: parseJsonObject(attribute_mp_links),
    mp_field_links: normalizeCategoryDedicatedCharcLinks(rest.mp_field_links),
  };
}

async function upsertCategoryAttributeLinks(categoryId, attributeId, mpLinks) {
  const links = normalizeMpLinks(mpLinks);
  await query(
    `INSERT INTO category_attributes (user_category_id, attribute_id, mp_links)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (user_category_id, attribute_id)
     DO UPDATE SET mp_links = EXCLUDED.mp_links`,
    [categoryId, attributeId, JSON.stringify(links)]
  );
}

class UserCategoriesController {
  async getAll(req, res, next) {
    try {
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(200).json({ ok: true, data: [] });
      }
      const params = [];
      let profileFilter = '';
      if (tid != null) {
        profileFilter = `WHERE uc.profile_id = $1::bigint`;
        params.push(tid);
      }
      const result = await query(
        `SELECT uc.*,
         COALESCE(
           (SELECT json_agg(ca.attribute_id) FROM category_attributes ca WHERE ca.user_category_id = uc.id),
           '[]'::json
         ) AS attribute_ids,
         COALESCE(
           (SELECT jsonb_object_agg(ca.attribute_id::text, COALESCE(ca.mp_links, '{}'::jsonb))
            FROM category_attributes ca WHERE ca.user_category_id = uc.id),
           '{}'::jsonb
         ) AS attribute_mp_links
         FROM user_categories uc ${profileFilter} ORDER BY uc.name`,
        params
      );
      const rows = (result.rows || []).map((row) => attachParsedAttributeMeta(row));
      return res.status(200).json({ ok: true, data: rows });
    } catch (error) {
      next(error);
    }
  }

  async getById(req, res, next) {
    try {
      const { id } = req.params;
      const result = await query(
        'SELECT * FROM user_categories WHERE id = $1',
        [id]
      );
      
      if (result.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      
      const category = result.rows[0];
      const attrMeta = await loadCategoryAttributeMeta(id);
      category.attribute_ids = attrMeta.ids;
      category.attribute_mp_links = attrMeta.map;
      category.mp_field_links = normalizeCategoryDedicatedCharcLinks(category.mp_field_links);

      const mm = parseMarketplaceMappings(category.marketplace_mappings);
      category.marketplace_mappings = mm;

      // Обогащение Ozon: если сохранён только уровень категории (ozon без "_"), но есть ozon_display —
      // ищем в таблице categories тип товара по пути и подставляем description_category_id + type_id,
      // чтобы в карточке товара подтягивались атрибуты Ozon.
      if (mm.ozon != null && String(mm.ozon).indexOf('_') === -1 && mm.ozon_display) {
        const pathNorm = String(mm.ozon_display).replace(/\s*[›>]\s*/g, ' > ').replace(/\s+/g, ' ').trim();
        if (pathNorm) {
          try {
            const typeRow = await query(
              `SELECT marketplace_category_id AS id FROM categories
               WHERE marketplace = 'ozon'
                 AND marketplace_category_id::text LIKE '%\_%'
                 AND TRIM(REPLACE(REPLACE(REPLACE(COALESCE(path,''), ' › ', ' > '), '›', ' > '), '  ', ' ')) = $1
               LIMIT 1`,
              [pathNorm]
            );
            if (typeRow?.rows?.length > 0) {
              const compositeId = String(typeRow.rows[0].id);
              const idx = compositeId.indexOf('_');
              if (idx > 0) {
                const descId = compositeId.slice(0, idx).trim();
                const typeId = compositeId.slice(idx + 1).trim();
                mm.ozon = compositeId;
                mm.ozon_description_category_id = descId ? Number(descId) || descId : null;
                mm.ozon_type_id = typeId ? Number(typeId) || null : null;
                logger.debug('[User Categories] Enriched Ozon type from path', { categoryId: id, path: pathNorm, compositeId, ozon_type_id: mm.ozon_type_id });
              }
            }
          } catch (err) {
            logger.debug('[User Categories] Ozon type lookup by path failed', { categoryId: id, path: pathNorm, message: err?.message });
          }
        }
      }

      return res.status(200).json({ ok: true, data: category });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /api/user-categories/:id/marketplace-attributes
   * Вернуть атрибуты маркетплейса по сопоставлению из user_categories.marketplace_mappings
   * Query:
   * - marketplace: 'ozon'|'wb'|'ym' (обязательно)
   * - force_refresh=1|true (опционально)
   */
  async getMarketplaceAttributes(req, res, next) {
    try {
      const { id } = req.params;
      const marketplace = String(req.query.marketplace || '').trim().toLowerCase();
      const forceRefresh = req.query.force_refresh === '1' || req.query.force_refresh === 'true' || req.query.force === '1' || req.query.force === 'true';

      if (!marketplace || !['ozon', 'wb', 'ym'].includes(marketplace)) {
        return res.status(400).json({ ok: false, error: 'Укажите marketplace: ozon|wb|ym' });
      }

      const result = await query('SELECT id, marketplace_mappings FROM user_categories WHERE id = $1', [id]);
      if (result.rows.length === 0) {
        return res.status(404).json({ ok: false, error: 'Категория не найдена' });
      }

      const mm = parseMarketplaceMappings(result.rows[0].marketplace_mappings);

      if (marketplace === 'ozon') {
        // Поддерживаем форматы:
        // - mm.ozon = "descId_typeId"
        // - mm.ozon_description_category_id + mm.ozon_type_id
        // - mm.ozonDescriptionCategoryId + mm.ozonTypeId (исторические/фронтовые ключи)
        const composite = mm.ozon != null ? String(mm.ozon).trim() : '';
        const descIdFromFields =
          mm.ozon_description_category_id ??
          mm.ozonDescriptionCategoryId ??
          mm.ozon_descriptionCategoryId ??
          null;
        const typeIdFromFields =
          mm.ozon_type_id ??
          mm.ozonTypeId ??
          mm.ozon_typeId ??
          null;

        let descId = descIdFromFields != null ? Number(descIdFromFields) : 0;
        let typeId = typeIdFromFields != null ? Number(typeIdFromFields) : 0;

        if ((!descId || !typeId) && composite && composite.includes('_')) {
          const [a, b] = composite.split('_');
          const d = Number(String(a || '').trim());
          const t = Number(String(b || '').trim());
          if (Number.isFinite(d) && d > 0) descId = d;
          if (Number.isFinite(t) && t > 0) typeId = t;
        }

        if (!descId || !typeId) {
          let flatOzon = [];
          try {
            flatOzon = await integrationsService.getOzonCategories({ dbOnly: true });
            if (!flatOzon.length) {
              flatOzon = await integrationsService.getOzonCategories({ forceRefresh: false });
            }
          } catch (e) {
            logger.warn('[User Categories] marketplace-attributes: flat Ozon categories', e?.message);
          }
          const pair = resolveOzonDescTypePair(mm, flatOzon);
          if (pair.descId > 0) descId = pair.descId;
          if (pair.typeId > 0) typeId = pair.typeId;
        }

        if (!descId || !typeId) {
          return res.status(400).json({
            ok: false,
            error: 'Для Ozon не задан тип товара. В сопоставлении категории сохраните Ozon как "descId_typeId" (тип товара).'
          });
        }

        const list = await integrationsService.getOzonCategoryAttributes(descId, typeId, { forceRefresh });
        return res.status(200).json({
          ok: true,
          data: Array.isArray(list) ? list : [],
          ozon_pair: { description_category_id: descId, type_id: typeId }
        });
      }

      if (marketplace === 'wb') {
        const subjectOverrideRaw = req.query.subject_id ?? req.query.subjectId ?? null;
        const subjectOverride = subjectOverrideRaw != null ? Number(subjectOverrideRaw) : 0;
        const subjectIdRaw =
          subjectOverride > 0
            ? subjectOverride
            : (mm?.wb ?? mm?.wb_subject_id ?? mm?.wbSubjectId ?? null);
        const subjectId = subjectIdRaw != null ? Number(subjectIdRaw) : 0;
        if (!subjectId || subjectId <= 0) {
          return res.status(400).json({
            ok: false,
            error: 'Для WB не задан subjectId. Укажите сопоставление в категории ERP или загрузите карточку с WB (subjectID).'
          });
        }
        const organizationId = req.query.organization_id ?? req.query.organizationId ?? null;
        try {
          const list = await integrationsService.getWildberriesCategoryAttributes(subjectId, {
            forceRefresh,
            organizationId
          });
          return res.status(200).json({ ok: true, data: Array.isArray(list) ? list : [] });
        } catch (e) {
          logger.warn('[User Categories] WB category attributes failed', {
            userCategoryId: id,
            subjectId,
            organizationId,
            err: e?.message
          });
          return res.status(e?.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 502).json({
            ok: false,
            error: e?.message || 'Не удалось загрузить характеристики категории Wildberries.'
          });
        }
      }

      if (marketplace === 'ym') {
        const ymIdRaw = mm?.ym ?? mm?.yandex ?? null;
        const ymCategoryIdStr = ymIdRaw != null ? String(ymIdRaw).trim().replace(/\s+/g, '') : '';
        if (!ymCategoryIdStr || !/^\d+$/.test(ymCategoryIdStr)) {
          return res.status(400).json({
            ok: false,
            error: 'Для Яндекс.Маркета не задан id категории в сопоставлении (marketplace_mappings.ym). Выберите листовую категорию Маркета в настройках категории ERP.'
          });
        }
        try {
          const organizationId = req.query.organization_id ?? req.query.organizationId ?? null;
          const list = await integrationsService.getYandexCategoryContentParameters(ymCategoryIdStr, {
            forceRefresh,
            organizationId,
          });
          return res.status(200).json({ ok: true, data: Array.isArray(list) ? list : [] });
        } catch (e) {
          logger.warn('[User Categories] Yandex category parameters failed', { userCategoryId: id, ymCategoryId: ymCategoryIdStr, err: e?.message });
          return res.status(502).json({
            ok: false,
            error: e?.message || 'Не удалось загрузить характеристики категории Яндекс.Маркета.'
          });
        }
      }

      const mappedId = mm?.[marketplace] ?? null;
      logger.debug('[User Categories] marketplace-attributes unknown marketplace', { userCategoryId: id, marketplace, mappedId });
      return res.status(400).json({ ok: false, error: `Неизвестный marketplace: ${marketplace}` });
    } catch (error) {
      next(error);
    }
  }

  async create(req, res, next) {
    try {
      const { name, description, parent_id, attribute_ids, attribute_mp_links, mp_field_links, certificate_number, certificate_valid_from, certificate_valid_to } = req.body;
      const skipMpStock = normalizeSkipMarketplaceStockSync(req.body);
      const tnVedCode = readTnVedCodeFromBody(req.body);
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      
      if (!name) {
        return res.status(400).json({ ok: false, message: 'Название категории обязательно' });
      }
      const okpd2Code = readOkpd2CodeFromBody(req.body);
      if (okpd2Code === null) {
        return res.status(400).json({ ok: false, message: OKPD2_FORMAT_HINT });
      }
      await okpd2DirectoryService.assertKnownCode(okpd2Code);
      if (tnVedCode === null) {
        return res.status(400).json({ ok: false, message: TN_VED_FORMAT_HINT });
      }
      await tnVedDirectoryService.assertActiveCode(tnVedCode || null);
      
      const result = await query(
        `INSERT INTO user_categories (profile_id, name, description, parent_id, certificate_number, certificate_valid_from, certificate_valid_to, skip_marketplace_stock_sync, mp_field_links, tn_ved_code, okpd2_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
         RETURNING *`,
        [
          tid,
          name,
          description || null,
          parent_id || null,
          certificate_number || null,
          certificate_valid_from || null,
          certificate_valid_to || null,
          skipMpStock === true,
          JSON.stringify(serializeCategoryDedicatedCharcLinks(mp_field_links)),
          tnVedCode || null,
          okpd2Code || null,
        ]
      );
      
      const category = result.rows[0];
      const ids = await filterUsableAttributeIds(attribute_ids, tid);
      const incomingLinks = normalizeAttributeMpLinksMap(attribute_mp_links);
      const savedIds = [];
      for (const numId of ids) {
        await upsertCategoryAttributeLinks(category.id, numId, incomingLinks[String(numId)] || {});
        savedIds.push(numId);
      }
      category.attribute_ids = savedIds;
      category.attribute_mp_links = incomingLinks;
      category.mp_field_links = normalizeCategoryDedicatedCharcLinks(category.mp_field_links);

      void applyOkpd2ToCategoryProductsSafe(category.id, okpd2Code, tid, { force: true });
      void applyTnVedToCategoryProductsSafe(category.id, tnVedCode, tid, null);
      
      return res.status(201).json({ ok: true, data: category });
    } catch (error) {
      next(error);
    }
  }

  async update(req, res, next) {
    try {
      const { id } = req.params;
      const { name, description, parent_id, marketplace_mappings, attribute_ids, attribute_mp_links, mp_field_links, certificate_number, certificate_valid_from, certificate_valid_to } = req.body;
      const skipMpStock = normalizeSkipMarketplaceStockSync(req.body);
      const tnVedCode = readTnVedCodeFromBody(req.body);
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const okpd2Code = readOkpd2CodeFromBody(req.body);
      if (okpd2Code === null) {
        return res.status(400).json({ ok: false, message: OKPD2_FORMAT_HINT });
      }
      const owner = await query(
        'SELECT profile_id, tn_ved_code, okpd2_code FROM user_categories WHERE id = $1',
        [id]
      );
      if (owner.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      if (Number(owner.rows[0].profile_id) !== Number(tid)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const prevOkpd2Code = normalizeOkpd2Code(owner.rows[0].okpd2_code) || null;
      const prevTnVedCode = normalizeTnVedDigits(owner.rows[0].tn_ved_code) || null;
      await okpd2DirectoryService.assertKnownCode(okpd2Code, { allowCode: prevOkpd2Code });
      if (tnVedCode === null) {
        return res.status(400).json({ ok: false, message: TN_VED_FORMAT_HINT });
      }
      await tnVedDirectoryService.assertActiveCode(tnVedCode || null, { allowCode: prevTnVedCode });
      
      const updateFields = [];
      const params = [];
      let paramIndex = 1;
      
      if (name !== undefined) {
        updateFields.push(`name = $${paramIndex++}`);
        params.push(name);
      }
      
      if (description !== undefined) {
        updateFields.push(`description = $${paramIndex++}`);
        params.push(description);
      }
      
      if (parent_id !== undefined) {
        updateFields.push(`parent_id = $${paramIndex++}`);
        params.push(parent_id);
      }
      
      if (marketplace_mappings !== undefined) {
        const mm = typeof marketplace_mappings === 'object' && marketplace_mappings !== null ? marketplace_mappings : {};
        const normalized = {
          ...mm,
          wb: mm.wb != null ? mm.wb : null,
          ozon: mm.ozon != null ? String(mm.ozon) : null,
          ym: mm.ym != null ? mm.ym : null,
          ...(mm.ozon_display != null ? { ozon_display: mm.ozon_display } : {}),
          ...(mm.ozon_description_category_id != null ? { ozon_description_category_id: mm.ozon_description_category_id } : {}),
          ...(mm.ozon_type_id != null ? { ozon_type_id: mm.ozon_type_id } : {})
        };
        updateFields.push(`marketplace_mappings = $${paramIndex++}::jsonb`);
        params.push(JSON.stringify(normalized));
      }

      if (certificate_number !== undefined) {
        updateFields.push(`certificate_number = $${paramIndex++}`);
        params.push(certificate_number || null);
      }

      if (certificate_valid_from !== undefined) {
        updateFields.push(`certificate_valid_from = $${paramIndex++}`);
        params.push(certificate_valid_from || null);
      }

      if (certificate_valid_to !== undefined) {
        updateFields.push(`certificate_valid_to = $${paramIndex++}`);
        params.push(certificate_valid_to || null);
      }

      if (skipMpStock !== undefined) {
        updateFields.push(`skip_marketplace_stock_sync = $${paramIndex++}`);
        params.push(skipMpStock === true);
      }

      if (mp_field_links !== undefined) {
        updateFields.push(`mp_field_links = $${paramIndex++}::jsonb`);
        params.push(JSON.stringify(serializeCategoryDedicatedCharcLinks(mp_field_links)));
      }

      if (tnVedCode !== undefined) {
        updateFields.push(`tn_ved_code = $${paramIndex++}`);
        params.push(tnVedCode || null);
      }

      if (okpd2Code !== undefined) {
        updateFields.push(`okpd2_code = $${paramIndex++}`);
        params.push(okpd2Code || null);
      }
      
      if (updateFields.length === 0 && attribute_ids === undefined && attribute_mp_links === undefined && mp_field_links === undefined) {
        return res.status(400).json({ ok: false, message: 'Нет полей для обновления' });
      }
      
      if (updateFields.length > 0) {
        updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
        params.push(id);
        const result = await query(
          `UPDATE user_categories SET ${updateFields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
          params
        );
        if (result.rows.length === 0) {
          return res.status(404).json({ ok: false, message: 'Категория не найдена' });
        }
      }
      
      if (attribute_ids !== undefined) {
        const existing = await query(
          'SELECT attribute_id, mp_links FROM category_attributes WHERE user_category_id = $1',
          [id]
        );
        const prev = new Map(
          (existing.rows || []).map((row) => [String(row.attribute_id), parseJsonObject(row.mp_links)])
        );
        const incomingLinks = normalizeAttributeMpLinksMap(attribute_mp_links);
        await query('DELETE FROM category_attributes WHERE user_category_id = $1', [id]);
        const ids = await filterUsableAttributeIds(attribute_ids, tid);
        for (const numId of ids) {
          const links = Object.prototype.hasOwnProperty.call(incomingLinks, String(numId))
            ? incomingLinks[String(numId)]
            : (prev.get(String(numId)) || {});
          await upsertCategoryAttributeLinks(id, numId, links);
        }
      } else if (attribute_mp_links !== undefined) {
        const incomingLinks = normalizeAttributeMpLinksMap(attribute_mp_links);
        for (const [aid, links] of Object.entries(incomingLinks)) {
          const numId = parseInt(aid, 10);
          if (numId && !isNaN(numId)) {
            await upsertCategoryAttributeLinks(id, numId, links);
          }
        }
      }
      
      const catResult = await query('SELECT * FROM user_categories WHERE id = $1', [id]);
      if (catResult.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      const category = catResult.rows[0];
      const attrMeta = await loadCategoryAttributeMeta(id);
      category.attribute_ids = attrMeta.ids;
      category.attribute_mp_links = attrMeta.map;
      category.mp_field_links = normalizeCategoryDedicatedCharcLinks(category.mp_field_links);

      const okpd2ToApply = normalizeOkpd2Code(category.okpd2_code) || '';
      if (okpd2ToApply) {
        const okpd2Changed = okpd2ToApply !== (prevOkpd2Code || '');
        void applyOkpd2ToCategoryProductsSafe(id, okpd2ToApply, tid, {
          previousCode: okpd2Changed ? prevOkpd2Code : null,
          force: okpd2Changed,
        });
      }
      const tnVedToApply = normalizeTnVedDigits(category.tn_ved_code) || '';
      if (tnVedToApply) {
        const tnVedChanged = tnVedToApply !== (prevTnVedCode || '');
        void applyTnVedToCategoryProductsSafe(id, tnVedToApply, tid, tnVedChanged ? prevTnVedCode : null);
      }
      
      return res.status(200).json({ ok: true, data: category });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/user-categories/:id/tn-ved/push
   * Отправить на МП карточки товаров категории, у которых стоит её код ТН ВЭД.
   */
  async pushTnVed(req, res, next) {
    try {
      const { id } = req.params;
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const r = await query('SELECT profile_id, tn_ved_code FROM user_categories WHERE id = $1', [id]);
      if (r.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      if (Number(r.rows[0].profile_id) !== Number(tid)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const code = normalizeTnVedDigits(r.rows[0].tn_ved_code);
      if (!code) {
        return res.status(400).json({ ok: false, message: 'У категории не указан код ТН ВЭД' });
      }
      if (isCategoryCodePushRunning('tn_ved', id)) {
        return res.status(200).json({ ok: true, data: { code, products: 0, running: true } });
      }
      await tnVedProductApplyService.applyToCategoryProducts(id, code, { profileId: tid });
      const withCode = await tnVedProductApplyService.listCategoryProductIdsWithCode(id, code, {
        profileId: tid,
      });
      // На Я.Маркет ТН ВЭД уходит полем оффера, а не характеристикой — добавляем товары, связанные с ЯМ.
      const ymLinked = await listYmLinkedCategoryProductIds(id);
      const productIds = [...new Set([...withCode, ...ymLinked])].filter(
        (n) => Number.isFinite(n) && n > 0
      );
      const status = productIds.length
        ? schedulePushCardsAfterTnVed(id, productIds, {
            profileId: Number(tid),
            code,
            delayMs: 1000,
            force: true,
          })
        : 'empty';
      return res.status(200).json({
        ok: true,
        data: { code, products: status === 'scheduled' ? productIds.length : 0, running: status === 'running' },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/user-categories/:id/okpd2/push
   * Отправить на МП карточки товаров категории, у которых стоит её код ОКПД2.
   */
  async pushOkpd2(req, res, next) {
    try {
      const { id } = req.params;
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const r = await query('SELECT profile_id, okpd2_code FROM user_categories WHERE id = $1', [id]);
      if (r.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      if (Number(r.rows[0].profile_id) !== Number(tid)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const code = normalizeOkpd2Code(r.rows[0].okpd2_code);
      if (!code) {
        return res.status(400).json({ ok: false, message: 'У категории не указан код ОКПД2' });
      }
      await okpd2ProductApplyService.applyToCategoryProducts(id, code, { profileId: tid });
      const productIds = await okpd2ProductApplyService.listCategoryProductIdsWithCode(id, code);
      if (productIds.length) {
        schedulePushCardsAfterOkpd2(id, productIds, {
          profileId: Number(tid),
          code,
          delayMs: 1000,
          force: true,
        });
      }
      return res.status(200).json({ ok: true, data: { code, products: productIds.length } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /api/user-categories/attributes/:attributeId/mp-links
   * Связь ERP-атрибута с характеристиками МП: все категории аккаунта или выбранные.
   */
  async updateAttributeMpLinksBulk(req, res, next) {
    try {
      const { attributeId } = req.params;
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const numAttrId = parseInt(attributeId, 10);
      if (!numAttrId || Number.isNaN(numAttrId)) {
        return res.status(400).json({ ok: false, message: 'Некорректный атрибут' });
      }
      const allowed = await filterUsableAttributeIds([numAttrId], tid);
      if (!allowed.length) {
        return res.status(404).json({ ok: false, message: 'Атрибут не найден' });
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const links = normalizeMpLinks(body.mp_links !== undefined ? body.mp_links : body);
      const scope = String(body.scope || '').toLowerCase() === 'selected' ? 'selected' : 'all';
      let catIds = [];
      if (scope === 'all') {
        const cats = await query('SELECT id FROM user_categories WHERE profile_id = $1', [tid]);
        catIds = (cats.rows || []).map((row) => row.id);
      } else {
        const requested = [...new Set(
          (Array.isArray(body.category_ids) ? body.category_ids : [])
            .map((id) => parseInt(id, 10))
            .filter((n) => n && !Number.isNaN(n))
        )];
        if (!requested.length) {
          return res.status(400).json({ ok: false, message: 'Выберите хотя бы одну категорию' });
        }
        const cats = await query(
          'SELECT id FROM user_categories WHERE profile_id = $1 AND id = ANY($2::bigint[])',
          [tid, requested]
        );
        catIds = (cats.rows || []).map((row) => row.id);
        if (!catIds.length) {
          return res.status(404).json({ ok: false, message: 'Категории не найдены' });
        }
      }
      await transaction(async (client) => {
        for (const categoryId of catIds) {
          await client.query(
            `INSERT INTO category_attributes (user_category_id, attribute_id, mp_links)
             VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (user_category_id, attribute_id)
             DO UPDATE SET mp_links = EXCLUDED.mp_links`,
            [categoryId, numAttrId, JSON.stringify(links)]
          );
        }
      });
      return res.status(200).json({
        ok: true,
        data: {
          updated: catIds.length,
          mp_links: links,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /api/user-categories/dedicated-mp-links/:fieldKey
   * Связь системного поля «Основное» с характеристиками МП: все категории или выбранные.
   */
  async updateDedicatedMpLinksBulk(req, res, next) {
    try {
      const fieldKey = String(req.params.fieldKey || '').trim();
      if (!DEDICATED_MAIN_MAP_KEYS.includes(fieldKey)) {
        return res.status(400).json({ ok: false, message: 'Неизвестное поле карточки' });
      }
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const links = normalizeMpLinks(body.mp_links !== undefined ? body.mp_links : body);
      const slot = {
        ozon: links.ozon || [],
        wb: links.wb || [],
        ym: links.ym || [],
      };
      const hasLinks = ['ozon', 'wb', 'ym'].some((mp) => slot[mp].length > 0);
      const scope = String(body.scope || '').toLowerCase() === 'selected' ? 'selected' : 'all';
      let catRows = [];
      if (scope === 'all') {
        const cats = await query(
          'SELECT id, mp_field_links FROM user_categories WHERE profile_id = $1',
          [tid]
        );
        catRows = cats.rows || [];
      } else {
        const requested = [...new Set(
          (Array.isArray(body.category_ids) ? body.category_ids : [])
            .map((id) => parseInt(id, 10))
            .filter((n) => n && !Number.isNaN(n))
        )];
        if (!requested.length) {
          return res.status(400).json({ ok: false, message: 'Выберите хотя бы одну категорию' });
        }
        const cats = await query(
          'SELECT id, mp_field_links FROM user_categories WHERE profile_id = $1 AND id = ANY($2::bigint[])',
          [tid, requested]
        );
        catRows = cats.rows || [];
        if (!catRows.length) {
          return res.status(404).json({ ok: false, message: 'Категории не найдены' });
        }
      }
      await transaction(async (client) => {
        for (const row of catRows) {
          const current = normalizeCategoryDedicatedCharcLinks(row.mp_field_links);
          const added = listAddedDedicatedMainKeys(row.mp_field_links);
          const nextAdded = hasLinks
            ? (added.includes(fieldKey) ? added : [...added, fieldKey])
            : added.filter((key) => key !== fieldKey);
          current[fieldKey] = slot;
          const serialized = serializeCategoryDedicatedCharcLinks(current, nextAdded);
          await client.query(
            `UPDATE user_categories
             SET mp_field_links = $1::jsonb, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2`,
            [JSON.stringify(serialized), row.id]
          );
        }
      });
      return res.status(200).json({
        ok: true,
        data: {
          updated: catRows.length,
          field_key: fieldKey,
          mp_links: slot,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PUT /api/user-categories/:id/attributes/:attributeId/mp-links
   * Связь ERP-атрибута с характеристиками МП в рамках категории.
   */
  async updateAttributeMpLinks(req, res, next) {
    try {
      const { id, attributeId } = req.params;
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const owner = await query('SELECT profile_id FROM user_categories WHERE id = $1', [id]);
      if (owner.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      if (Number(owner.rows[0].profile_id) !== Number(tid)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const numAttrId = parseInt(attributeId, 10);
      if (!numAttrId || Number.isNaN(numAttrId)) {
        return res.status(400).json({ ok: false, message: 'Некорректный атрибут' });
      }
      const allowed = await filterUsableAttributeIds([numAttrId], tid);
      if (!allowed.length) {
        return res.status(404).json({ ok: false, message: 'Атрибут не найден' });
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const links = normalizeMpLinks(body.mp_links !== undefined ? body.mp_links : body);
      await upsertCategoryAttributeLinks(id, numAttrId, links);
      const attrMeta = await loadCategoryAttributeMeta(id);
      return res.status(200).json({
        ok: true,
        data: {
          mp_links: links,
          attribute_mp_links: attrMeta.map,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async previewMarketplaceCommissions(req, res, next) {
    try {
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
      const organizationId =
        orgHeader != null && String(orgHeader).trim() !== '' ? String(orgHeader).trim() : null;
      const scope = { profileId: tid, organizationId };
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const dbOnly =
        req.query?.db_only === '1' ||
        req.query?.dbOnly === '1' ||
        body.dbOnly === true ||
        body.db_only === true;
      const data = await categoryMarketplaceCommissionsService.getPreview(
        {
          ozon: body.ozon,
          ym: body.ym,
        },
        scope,
        { dbOnly, source: dbOnly ? 'db' : 'live' }
      );
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async refreshMarketplaceCommissions(req, res, next) {
    try {
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
      const organizationId =
        orgHeader != null && String(orgHeader).trim() !== '' ? String(orgHeader).trim() : null;
      const scope = { profileId: tid, organizationId };
      const result = await categoryMarketplaceCommissionsService.refreshAllCommissions(scope, 'manual');
      return res.status(200).json({ ok: true, data: result });
    } catch (error) {
      next(error);
    }
  }

  async uploadImage(req, res, next) {
    try {
      const { id } = req.params;
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const owner = await query('SELECT id, profile_id, image_url FROM user_categories WHERE id = $1', [id]);
      if (!owner.rows.length) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      if (Number(owner.rows[0].profile_id) !== Number(tid)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const file = req.file;
      if (!file?.filename) {
        return res.status(400).json({ ok: false, message: 'Файл изображения не передан' });
      }
      const rel = `/uploads/categories/${String(id)}/${file.filename}`;
      const prev = owner.rows[0].image_url;
      if (prev && String(prev).startsWith('/uploads/categories/')) {
        const prevPath = path.resolve(__dirname, '../..', String(prev).replace(/^\//, ''));
        try {
          if (fs.existsSync(prevPath)) fs.unlinkSync(prevPath);
        } catch {
          /* ignore */
        }
      }
      const result = await query(
        `UPDATE user_categories
         SET image_url = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2
         RETURNING *`,
        [rel, id]
      );
      return res.status(200).json({ ok: true, data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  }

  async deleteImage(req, res, next) {
    try {
      const { id } = req.params;
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const owner = await query('SELECT id, profile_id, image_url FROM user_categories WHERE id = $1', [id]);
      if (!owner.rows.length) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      if (Number(owner.rows[0].profile_id) !== Number(tid)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const prev = owner.rows[0].image_url;
      if (prev && String(prev).startsWith('/uploads/categories/')) {
        const prevPath = path.resolve(__dirname, '../..', String(prev).replace(/^\//, ''));
        try {
          if (fs.existsSync(prevPath)) fs.unlinkSync(prevPath);
        } catch {
          /* ignore */
        }
      }
      const result = await query(
        `UPDATE user_categories
         SET image_url = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1
         RETURNING *`,
        [id]
      );
      return res.status(200).json({ ok: true, data: result.rows[0] });
    } catch (error) {
      next(error);
    }
  }

  async delete(req, res, next) {
    try {
      const { id } = req.params;
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
      }
      const owner = await query('SELECT profile_id FROM user_categories WHERE id = $1', [id]);
      if (owner.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      if (Number(owner.rows[0].profile_id) !== Number(tid)) {
        return res.status(403).json({ ok: false, message: 'Нет доступа' });
      }
      const result = await query(
        'DELETE FROM user_categories WHERE id = $1 RETURNING id',
        [id]
      );
      
      if (result.rows.length === 0) {
        return res.status(404).json({ ok: false, message: 'Категория не найдена' });
      }
      
      return res.status(200).json({ ok: true, message: 'Категория удалена' });
    } catch (error) {
      next(error);
    }
  }
}

export default new UserCategoriesController();


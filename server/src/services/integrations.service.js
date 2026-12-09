/**
 * Integrations Service
 * Бизнес-логика для работы с настройками интеграций
 */

import repositoryFactory from '../config/repository-factory.js';
import { isProfileSupplierSyncEnabled } from '../utils/profileSupplierSync.js';
import { readData, writeData } from '../utils/storage.js';
import logger from '../utils/logger.js';
import { query, transaction } from '../config/database.js';
import { getYandexHttpsAgent, formatYandexNetworkError } from '../utils/yandex-https-agent.js';
import { addRuntimeNotification } from '../utils/runtime-notifications.js';
import { findAll as findAllMarketplaceCabinets } from '../repositories/marketplace_cabinets.repository.pg.js';
import { extractWbWarehouseList, hasWbTariffsWarehouseList } from '../utils/wbTariffs.js';
import { normWbVendorCode, sanitizeWbVendorCode } from '../utils/wbVendorCode.js';
import { coerceBarcodeString } from '../utils/productBarcodes.js';
import { dedupeYmCategoryParamsByName } from '../utils/productMpFieldLinks.js';
import {
  isOzonBlockAutoPromotionsEnabled,
  pickOzonCredentials,
} from '../utils/ozonAutoPromotions.js';
import {
  portalCredentialsFromConfig,
  looksLikeMoskvorechiePortalApiKey,
  looksLikeMoskvorechieV1ApiKey,
} from './supplierOrderAdapters/moskvorechie.adapter.js';
import { resolveMoskvorechieV1Credentials } from './supplierOrderAdapters/moskvorechie.v1.js';
import { MOSKVORECHIE_API_BASE } from './supplierOrderAdapters/shared.js';
import fetch from 'node-fetch';
import {
  normalizeDirectoryBrandEntries as normalizeWbBrandEntries,
  rankDirectoryBrands as rankWbBrands,
} from '../utils/marketplaceBrandDirectory.js';
import { toPublicChestnyZnakConfig } from '../utils/chestnyZnak.js';
import { operatorIdFromCode, toPublicEdoConfig } from '../utils/edo.js';
import { toPublicAiSettings } from '../utils/aiSettings.js';
import {
  decryptConfigSecrets,
  prepareConfigForStorage,
} from '../utils/secretsCrypto.js';
import {
  isNotificationVisibleToUser,
  userAllowsNotificationType,
  parseNotificationSettings,
} from '../utils/notificationSettings.js';
import {
  CERT_EXPIRY_WARN_DAYS,
  certificateDateOnly,
  certificateExpiryPhaseLabel,
  certificateNotifyPeriodKey,
  daysUntilDate,
} from '../utils/certificateExpiryNotify.js';

export { extractWbWarehouseList, hasWbTariffsWarehouseList };
export { isOzonBlockAutoPromotionsEnabled };

function normalizeIntegrationOfferBarcodes(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const b of raw) {
    const s = coerceBarcodeString(b);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

class IntegrationsService {
  /** Ленивая инициализация — иначе цикл stockMovements/kitStock → integrations при загрузке repository-factory. */
  get repository() {
    return repositoryFactory.getIntegrationsRepository();
  }

  get usePostgreSQL() {
    return repositoryFactory.isUsingPostgreSQL();
  }

  get cacheRepository() {
    return this.usePostgreSQL ? repositoryFactory.getCacheEntriesRepository() : null;
  }
  
  async _getOldRepository() {
    if (this.usePostgreSQL) return null;
    const module = await import('../repositories/integrations.repository.js');
    return module.default;
  }

  _isTruthy(v) {
    return v === true || v === 'true' || v === '1' || v === 1;
  }

  /** Справочник Ozon в ответе attribute: поле может называться по-разному. */
  _ozonEffectiveDictionaryId(a) {
    if (!a || typeof a !== 'object') return 0;
    const keys = ['dictionary_id', 'attribute_dictionary_id', 'dictionaryId', 'dictionaryID'];
    for (const k of keys) {
      const v = a[k];
      if (v == null || v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    }
    const raw = a.dictionary_id;
    if (raw != null && raw !== '') {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  }

  _safeParseJsonMaybe(value) {
    if (value == null) return null;
    if (typeof value === 'object') return value; // jsonb обычно уже объект
    const s = String(value).trim();
    if (!s) return null;
    try { return JSON.parse(s); } catch (_) { return null; }
  }

  _dateFromNowMs(ms) {
    const d = new Date(Date.now() + ms);
    return d.toISOString();
  }

  async _cacheGet({ cache_type, cache_key }) {
    if (!this.cacheRepository) return null;
    const entry = await this.cacheRepository.findByTypeAndKey(cache_type, cache_key);
    if (!entry) return null;
    // если expires_at <= now — считаем промахом
    if (entry.expires_at) {
      const exp = new Date(entry.expires_at);
      if (!Number.isNaN(exp.getTime()) && exp.getTime() <= Date.now()) return null;
    }
    return this._safeParseJsonMaybe(entry.cache_value);
  }

  async _cacheSet({ cache_type, cache_key, cache_value, ttl_ms }) {
    if (!this.cacheRepository) return null;
    const expires_at = ttl_ms != null ? this._dateFromNowMs(ttl_ms) : null;
    return await this.cacheRepository.upsert({ cache_type, cache_key, cache_value, expires_at });
  }

  _normalizeIntegrationScope(opts = {}) {
    const organizationId = opts.organizationId ?? opts.organization_id ?? null;
    const profileId = opts.profileId ?? opts.profile_id ?? null;
    return {
      organizationId:
        organizationId != null && String(organizationId).trim() !== ''
          ? String(organizationId).trim()
          : null,
      profileId:
        profileId != null && String(profileId).trim() !== '' ? profileId : null
    };
  }

  _integrationCacheKey(base, scope = {}) {
    const oid = scope.organizationId ? `org:${scope.organizationId}` : 'global';
    return `${base}:${oid}`;
  }

  /**
   * Получить настройки маркетплейса
   */
  async getMarketplaceConfig(type, { profileId = null, organizationId = null } = {}) {
    if (!['ozon', 'wildberries', 'yandex'].includes(type)) {
      const err = new Error('Неизвестный тип маркетплейса');
      err.statusCode = 400;
      throw err;
    }

    const unlock = (cfg) => decryptConfigSecrets(cfg || {});

    if (repositoryFactory.isUsingPostgreSQL()) {
      if (organizationId != null && organizationId !== '') {
        try {
          // Основной источник ключей для МП — marketplace_cabinets конкретной организации.
          const list = await findAllMarketplaceCabinets(String(organizationId), { marketplaceType: type });
          const active = (list || []).filter((r) => r && (r.is_active ?? r.isActive) !== false);
          for (const row of active.length ? active : list || []) {
            const raw = row?.config;
            const parsed =
              this._safeParseJsonMaybe(raw) ?? (raw && typeof raw === 'object' ? raw : null);
            if (parsed && this._hasCredentialsForBalance(type, unlock(parsed))) {
              return unlock(parsed);
            }
          }
        } catch (e) {
          logger.warn('[Integrations Service] marketplace_cabinets config lookup:', e?.message || e);
        }
      }
      const integration = await this.repository.findByCode(type, profileId, organizationId);
      if (integration?.config && this._hasCredentialsForBalance(type, unlock(integration.config))) {
        return unlock(integration.config);
      }
      if (profileId != null && profileId !== '') {
        const cabinetRow = await this._getFirstCabinetBalanceRow(type, profileId);
        if (cabinetRow?.config && this._hasCredentialsForBalance(type, unlock(cabinetRow.config))) {
          return unlock(cabinetRow.config);
        }
        const anyForProfile = await this.repository.findFirstMarketplaceByCode(type, profileId);
        if (anyForProfile?.config && this._hasCredentialsForBalance(type, unlock(anyForProfile.config))) {
          return unlock(anyForProfile.config);
        }
      }
      const anyConfig = await this._findAnyMarketplaceConfig(type, { profileId });
      if (anyConfig) return unlock(anyConfig);
      return {};
    } else {
      // Старое хранилище
      return unlock((await readData(type)) || {});
    }
  }

  _parseMaybeDate(value) {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  _computeExpiry(expiresAt) {
    const d = this._parseMaybeDate(expiresAt);
    if (!d) return { expires_at: null, days_left: null, expired: null };
    const msLeft = d.getTime() - Date.now();
    const daysLeft = Math.floor(msLeft / (1000 * 60 * 60 * 24));
    return {
      expires_at: d.toISOString(),
      days_left: daysLeft,
      expired: msLeft < 0
    };
  }

  /** Нормализация токена WB: убрать только пробелы и BOM, не трогать символы токена (JWT/base64: буквы, цифры, . - _ + / =). */
  _normalizeWbToken(apiKey) {
    if (apiKey == null) return '';
    return String(apiKey).replace(/\s+/g, '').replace(/\uFEFF/g, '').trim();
  }

  /**
   * Дата окончания из ISO-строки (например Ozon POST /v1/roles → expires_at).
   * @returns {string|null} YYYY-MM-DD
   */
  _extractIsoExpiryYmd(value) {
    const d = this._parseMaybeDate(value);
    return d ? d.toISOString().slice(0, 10) : null;
  }

  /**
   * Дата окончания из JWT payload.exp (WB API-токены).
   * @returns {string|null} YYYY-MM-DD
   */
  _extractJwtExpiryYmd(token) {
    const normalized = this._normalizeWbToken(token);
    const parts = normalized.split('.');
    if (parts.length < 2) return null;
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const pad = '='.repeat((4 - (b64.length % 4)) % 4);
      const json = Buffer.from(b64 + pad, 'base64').toString('utf8');
      const obj = JSON.parse(json);
      const exp = Number(obj?.exp);
      if (!Number.isFinite(exp) || exp <= 0) return null;
      return new Date(exp * 1000).toISOString().slice(0, 10);
    } catch (_) {
      return null;
    }
  }

  _safeTokenMeta(token) {
    const t = token == null ? '' : String(token);
    const normalized = this._normalizeWbToken(t);
    const dotCount = (normalized.match(/\./g) || []).length;
    const looksJwt = dotCount >= 2;
    let jwtHeaderOk = null;
    let jwtAlg = null;
    if (looksJwt) {
      const headerPart = normalized.split('.')[0] || '';
      try {
        const b64 = headerPart.replace(/-/g, '+').replace(/_/g, '/');
        const pad = '='.repeat((4 - (b64.length % 4)) % 4);
        const json = Buffer.from(b64 + pad, 'base64').toString('utf8');
        const obj = JSON.parse(json);
        jwtHeaderOk = true;
        jwtAlg = obj?.alg || null;
      } catch (_) {
        jwtHeaderOk = false;
      }
    }
    const jwtExpiresYmd = looksJwt ? this._extractJwtExpiryYmd(normalized) : null;
    return {
      length: normalized.length,
      dot_count: dotCount,
      looks_jwt: looksJwt,
      jwt_header_decodable: jwtHeaderOk,
      jwt_alg: jwtAlg,
      jwt_expires_at: jwtExpiresYmd,
    };
  }

  _tokenStatusCacheKey(profileId) {
    return String(profileId ?? 'default');
  }

  /** Последняя сохранённая проверка: byProfile[profileId][type] или legacy плоский cache[type]. */
  _readTokenStatusFromCache(cache, profileId, type) {
    const k = this._tokenStatusCacheKey(profileId);
    const row = cache?.byProfile?.[k]?.[type];
    if (row) return row;
    if (cache?.[type] && (profileId == null || k === 'default')) return cache[type];
    return null;
  }

  _writeTokenStatusToCache(cache, profileId, type, status) {
    cache.byProfile = cache.byProfile || {};
    const k = this._tokenStatusCacheKey(profileId);
    cache.byProfile[k] = cache.byProfile[k] || {};
    cache.byProfile[k][type] = status;
  }

  /**
   * Проверка токена маркетплейса (валидность + срок, если задан в настройках).
   * Возвращает объект статуса и сохраняет его в кэш для уведомлений.
   * @param {'ozon'|'wildberries'|'yandex'} type
   * @param {{ profileId?: number|string|null }} [opts] — аккаунт (multi-tenant)
   */
  async getMarketplaceTokenStatus(type, { profileId = null, organizationId = null } = {}) {
    if (!['ozon', 'wildberries', 'yandex'].includes(type)) {
      const err = new Error('Неизвестный тип маркетплейса');
      err.statusCode = 400;
      throw err;
    }

    const checkedAt = new Date().toISOString();
    const cfg = await this.getMarketplaceConfig(type, { profileId, organizationId });
    const expiresAt = cfg.token_expires_at || cfg.api_key_expires_at || cfg.expires_at || null;
    let expiry = this._computeExpiry(expiresAt);
    let detectedExpiresAt = null;
    if (!expiresAt && type === 'wildberries') {
      detectedExpiresAt = this._extractJwtExpiryYmd(cfg.api_key || cfg.apiKey);
    }

    let valid = false;
    let message = '';
    const checks = [];
    try {
      if (type === 'ozon') {
        // Срок ключа Seller API (с 03.09.2026 — до 3 мес.): POST /v1/roles → expires_at.
        try {
          const roles = await this._ozonApiPost('/v1/roles', {}, {
            profileId,
            ozonOverride: cfg,
            __ozonRaw: true,
            timeoutMs: 8000,
          });
          detectedExpiresAt = this._extractIsoExpiryYmd(roles?.expires_at);
          checks.push({
            scope: 'ozon_v1_roles',
            valid: true,
            message: detectedExpiresAt
              ? `Ozon: /v1/roles OK (ключ до ${detectedExpiresAt})`
              : 'Ozon: /v1/roles OK',
          });
        } catch (e) {
          const m = String(e?.message || '');
          const deactivated = m.toLowerCase().includes('api-key is deactivated');
          checks.push({
            scope: 'ozon_v1_roles',
            valid: false,
            message: deactivated
              ? 'Ozon: API ключ деактивирован (/v1/roles)'
              : `Ozon: /v1/roles failed: ${m.slice(0, 140)}`,
          });
          if (deactivated) {
            valid = false;
            message = 'Ozon: API ключ деактивирован';
            await addRuntimeNotification({
              type: 'marketplace_api_error',
              severity: 'error',
              source: 'integrations.token-status',
              marketplace: 'ozon',
              title: 'Ozon: API ключ деактивирован',
              message:
                'Ozon Seller API вернул "Api-key is deactivated" при проверке /v1/roles. Перевыпустите ключ в ЛК Ozon (срок новых ключей — 3 месяца).',
              meta: profileId != null ? { profile_id: profileId } : undefined,
            });
          }
        }

        // лёгкий запрос, который проверяет Client-Id/Api-Key
        // Без очереди/retry: проверка токена не должна блокировать старт scheduler на минуты.
        await this._ozonApiPost('/v1/description-category/tree', { language: 'DEFAULT' }, {
          profileId,
          ozonOverride: cfg,
          __ozonRaw: true,
        });
        checks.push({ scope: 'ozon_v1', valid: true, message: 'Ozon: v1 OK (categories)' });

        // Важно: часть ключей может быть "валидной" для справочников/цен, но отключена для Seller Posting API,
        // из-за чего падают этикетки (/v3/posting/fbs/get, v3 package-label/create + v2 get).
        // Поэтому делаем отдельную проверку контура постингов.
        try {
          const now = new Date();
          const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(); // 7 дней назад
          const to = now.toISOString();
          await this._ozonApiPost(
            '/v4/posting/fbs/list',
            {
              dir: 'ASC',
              cursor: '',
              limit: 1,
              filter: { since, to },
              with: { analytics_data: false, financial_data: false, barcodes: false },
              translit: false,
            },
            { profileId, ozonOverride: cfg, __ozonRaw: true }
          );
          checks.push({ scope: 'ozon_v4_postings', valid: true, message: 'Ozon: v4 OK (postings)' });
        } catch (e) {
          const m = String(e?.message || '');
          const deactivated = m.toLowerCase().includes('api-key is deactivated');
          checks.push({
            scope: 'ozon_v4_postings',
            valid: false,
            message: deactivated
              ? 'Ozon: API ключ деактивирован (v4 postings)'
              : `Ozon: v4 postings check failed: ${m.slice(0, 140)}`
          });
          if (deactivated) {
            valid = false;
            message = 'Ozon: API ключ деактивирован';
            await addRuntimeNotification({
              type: 'marketplace_api_error',
              severity: 'error',
              source: 'integrations.token-status',
              marketplace: 'ozon',
              title: 'Ozon: API ключ деактивирован',
              message:
                'Ozon Seller API вернул "Api-key is deactivated" при проверке /v4/posting/fbs/list. Этикетки и сборка постингов будут недоступны, пока не выпустите новый ключ.',
              meta: profileId != null ? { profile_id: profileId } : undefined
            });
          }
        }

        // Доп. проверка боевого эндпоинта цен (v5) — он нужен для комиссий/мин. цен.
        // Берём любой offer_id из БД (если есть), чтобы проверить именно рабочий контур.
        let probeOfferId = null;
        try {
          if (repositoryFactory.isUsingPostgreSQL()) {
            const r = await query(
              `SELECT TRIM(ps.sku) AS offer_id
               FROM product_skus ps
               INNER JOIN products p ON p.id = ps.product_id
               WHERE ps.marketplace = 'ozon' AND ps.sku IS NOT NULL AND TRIM(ps.sku) <> ''
                 AND ($1::bigint IS NULL OR p.profile_id = $1)
               ORDER BY ps.product_id ASC
               LIMIT 1`,
              [profileId]
            );
            probeOfferId = r.rows?.[0]?.offer_id ? String(r.rows[0].offer_id).trim() : null;
          } else {
            const r = await query(
              `SELECT TRIM(sku) AS offer_id
               FROM product_skus
               WHERE marketplace = 'ozon' AND sku IS NOT NULL AND TRIM(sku) <> ''
               ORDER BY product_id ASC
               LIMIT 1`
            );
            probeOfferId = r.rows?.[0]?.offer_id ? String(r.rows[0].offer_id).trim() : null;
          }
        } catch (_) {
          // таблицы может не быть — не считаем это проблемой токена
        }

        if (probeOfferId) {
          try {
            await this._ozonApiPost('/v5/product/info/prices', {
              cursor: '',
              filter: { offer_id: [probeOfferId], visibility: 'ALL' },
              limit: 1
            }, { profileId, ozonOverride: cfg, __ozonRaw: true });
            checks.push({ scope: 'ozon_v5_prices', valid: true, message: 'Ozon: v5 OK (prices)' });
            valid = true;
            message = 'Ozon: ключ валиден';
          } catch (e) {
            const m = String(e?.message || '');
            const deactivated = m.toLowerCase().includes('api-key is deactivated');
            checks.push({
              scope: 'ozon_v5_prices',
              valid: false,
              message: deactivated
                ? 'Ozon: API ключ деактивирован (v5 prices)'
                : `Ozon: v5 prices check failed: ${m.slice(0, 140)}`
            });
            valid = false;
            message = deactivated ? 'Ozon: API ключ деактивирован' : 'Ozon: ключ не проходит проверку (v5 prices)';

            if (deactivated) {
              await addRuntimeNotification({
                type: 'marketplace_api_error',
                severity: 'error',
                source: 'integrations.token-status',
                marketplace: 'ozon',
                title: 'Ozon: API ключ деактивирован',
                message:
                  'Ozon Seller API вернул "Api-key is deactivated" при проверке v5/product/info/prices. Комиссии и минимальные цены могут считаться по старым данным/кэшу.',
                meta: profileId != null ? { profile_id: profileId } : undefined
              });
            }
          }
        } else {
          checks.push({ scope: 'ozon_v5_prices', valid: true, message: 'Ozon: v5 prices probe skipped (no offer_id to test)' });
          valid = true;
          message = 'Ozon: ключ валиден';
        }
      } else if (type === 'wildberries') {
        const fetchWithTimeout = async (url, init, timeoutMs = 8000) => {
          const controller = new AbortController();
          const t = setTimeout(() => controller.abort(), timeoutMs);
          try {
            return await fetch(url, { ...(init || {}), signal: controller.signal });
          } finally {
            clearTimeout(t);
          }
        };

        // WB: официальная проверка токена через GET /ping для каждого сервиса
        // (проверяет доставку запроса, валидность токена и совпадение категории токена с сервисом)
        const cfgWb = await this.getMarketplaceConfig('wildberries', { profileId, organizationId });
        // UI/legacy могли сохранить токен как apiKey (camelCase)
        const apiKey = this._normalizeWbToken(cfgWb?.api_key ?? cfgWb?.apiKey);
        const token_meta = this._safeTokenMeta(apiKey);
        // WB: токен добавляется в заголовок Authorization. Для /ping есть строгий лимит (3 запроса / 30 секунд на домен),
        // поэтому не делаем ретраи с разными форматами заголовка — отправляем один запрос с Bearer.
        const authHeader = apiKey ? `Bearer ${apiKey}` : '';

        const pingServices = [
          { scope: 'content', label: 'Контент', url: 'https://content-api.wildberries.ru/ping' },
          { scope: 'marketplace', label: 'Маркетплейс', url: 'https://marketplace-api.wildberries.ru/ping' },
          { scope: 'statistics', label: 'Статистика', url: 'https://statistics-api.wildberries.ru/ping' },
          { scope: 'common', label: 'Тарифы/Общее', url: 'https://common-api.wildberries.ru/ping' }
        ];

        for (const svc of pingServices) {
          const check = { scope: svc.scope, valid: false, message: '' };
          try {
            const response = await fetchWithTimeout(svc.url, {
              method: 'GET',
              headers: { 'Accept': 'application/json', 'Authorization': authHeader }
            });
            if (response?.ok) {
              const text = await response.text().catch(() => '');
              let body = {};
              try { body = text ? JSON.parse(text) : {}; } catch (_) {}
              const statusOk = body?.Status === 'OK' || body?.status === 'OK';
              check.valid = true;
              check.message = statusOk ? `${svc.label}: OK` : `${svc.label}: 200`;
            } else {
              const text = await response.text().catch(() => '');
              let detail = '';
              try {
                const j = text ? JSON.parse(text) : {};
                detail = String(j?.detail || j?.message || '').toLowerCase();
              } catch (_) {}
              if (response?.status === 429) {
                check.message = 'Лимит /ping: слишком много запросов (429). Подождите ~30 секунд и повторите проверку.';
              } else if (response?.status === 401 && detail.includes('token scope not allowed')) {
                check.message = 'Токен принят, но нет прав на эту категорию API (token scope not allowed). Перевыпустите токен в ЛК WB с нужными категориями (например: Контент / Маркетплейс / Статистика / Финансы и т.д.).';
              } else if (response?.status === 401 && (detail.includes('malformed') || detail.includes('base64'))) {
                const formatOk = token_meta?.looks_jwt && token_meta?.jwt_header_decodable;
                check.message = formatOk
                  ? 'Токен в формате JWT (ES256), структура корректна. WB возвращает ошибку — возможно, проверка подписи/срока на стороне WB.'
                  : 'Токен не принят (ошибка формата). Скопируйте ключ целиком из ЛК WB: Профиль → Настройки → Доступ к API.';
              } else {
                check.message = `HTTP ${response?.status || '?'}${text ? ': ' + text.substring(0, 150) : ''}`;
              }
            }
          } catch (e) {
            check.message = e?.name === 'AbortError'
              ? 'таймаут'
              : (e?.message || 'ошибка').substring(0, 120);
          }
          checks.push(check);
        }

        // Если все /ping вернули 401 (формат), пробуем реальный запрос к API тарифов — он может принять токен, который /ping не принимает
        const allPingFailed = checks.length > 0 && checks.every((c) => !c.valid);
        if (allPingFailed && apiKey) {
          const fallbackCheck = { scope: 'tariffs', valid: false, message: '' };
          try {
            const date = new Date().toISOString().split('T')[0];
            const url = `https://common-api.wildberries.ru/api/v1/tariffs/box?date=${date}`;
            const res = await fetchWithTimeout(url, {
              method: 'GET',
              headers: { 'Accept': 'application/json', 'Authorization': authHeader }
            });
            if (res.ok) {
              fallbackCheck.valid = true;
              fallbackCheck.message = 'Тарифы API: OK (токен принят)';
            } else if (res.status === 429) {
              fallbackCheck.message = 'Лимит WB API (429). Подождите и повторите.';
            } else {
              fallbackCheck.message = 'Тарифы API: недоступен с этим токеном';
            }
          } catch (e) {
            fallbackCheck.message = e?.name === 'AbortError' ? 'таймаут' : (e?.message || 'ошибка').substring(0, 80);
          }
          checks.push(fallbackCheck);
        }

        const anyValid = checks.some((c) => c.valid === true);
        valid = anyValid;
        const allValid = checks.every((c) => c.valid === true);
        const tariffsOk = checks.some((c) => c.scope === 'tariffs' && c.valid);
        const malformedHint = checks.some((c) => c.message && (c.message.includes('Токен не принят') || c.message.includes('ошибка формата')));
        const scopeNotAllowedHint = checks.some((c) => (c.message || '').includes('token scope not allowed'));
        if (valid) {
          message = allValid
            ? 'Wildberries: токен валиден (все проверенные сервисы)'
            : (tariffsOk ? 'Wildberries: /ping не принимает этот токен, но тарифы доступны — ключ рабочий.' : 'Wildberries: токен валиден (см. детали — часть методов доступна)');
        } else {
          const formatOk = token_meta?.looks_jwt && token_meta?.jwt_header_decodable;
          message = scopeNotAllowedHint
            ? 'Wildberries: токен без нужных прав (token scope not allowed). Перевыпустите токен в ЛК WB и выберите требуемые категории API.'
            : malformedHint
            ? (formatOk
              ? 'Wildberries: токен в формате JWT (ES256) корректен, но WB его не принимает. Возможно, проверка подписи или срока на стороне WB. Попробуйте новый токен в ЛК WB или поддержку WB.'
              : 'Wildberries: токен не принят. Проверьте ключ в ЛК WB: Профиль → Настройки → Доступ к API, вставьте целиком.')
            : 'Wildberries: токен не проходит проверку (см. детали)';
        }
      } else if (type === 'yandex') {
        // проверка токена через POST /v2/auth/token (только Api-Key, без доступа к категориям)
        const yandexCheck = await this._validateYandexToken(cfg?.api_key ?? cfg?.apiKey);
        valid = yandexCheck.valid;
        message = yandexCheck.message;
        if (yandexCheck.scopes?.length) {
          checks.push({ scope: 'yandex', valid: true, message: `Доступы: ${yandexCheck.scopes.join(', ')}` });
        } else {
          checks.push({ scope: 'yandex', valid, message });
        }
      }
    } catch (e) {
      valid = false;
      message = e?.message || 'Токен невалиден';
    }

    // Ozon/WB: если в настройках даты нет, берём detected (roles / JWT) для UI и уведомлений.
    if ((!expiry.expires_at || expiresAt == null) && detectedExpiresAt) {
      expiry = this._computeExpiry(detectedExpiresAt);
    }

    const status = {
      marketplace: type,
      profile_id: profileId != null && profileId !== '' ? Number(profileId) : null,
      valid,
      checked_at: checkedAt,
      message,
      checks,
      detected_expires_at: detectedExpiresAt,
      ...expiry
    };

    try {
      const cache = (await readData('tokenStatusCache')) || {};
      this._writeTokenStatusToCache(cache, profileId, type, status);
      await writeData('tokenStatusCache', cache);
    } catch (cacheErr) {
      logger.warn('[Integrations Service] Failed to write tokenStatusCache:', cacheErr?.message);
    }

    return status;
  }

  /**
   * Уведомления по токенам маркетплейсов (невалиден / истёк / скоро истечёт).
   * Использует кэш последней проверки + даты окончания из настроек.
   */
  async getTokenNotifications(options = {}) {
    const warnDays = Number(options.warn_days ?? 10);
    const profileId = options.profileId ?? null;
    const userId = options.userId != null && options.userId !== '' ? Number(options.userId) : null;
    const cache = (await readData('tokenStatusCache')) || {};
    const integrations = await this.getAll(
      repositoryFactory.isUsingPostgreSQL() && profileId != null && profileId !== ''
        ? { profileId }
        : {}
    );
    const byCode = new Map(integrations.map((i) => [i.code, i]));
    const marketplaces = ['ozon', 'wildberries', 'yandex'];
    const out = [];

    for (const code of marketplaces) {
      const integration = byCode.get(code);
      const cfg = integration?.config || {};
      const last = this._readTokenStatusFromCache(cache, profileId, code);
      const expiresAt =
        cfg.token_expires_at ||
        cfg.api_key_expires_at ||
        cfg.expires_at ||
        last?.detected_expires_at ||
        null;
      const expiry = this._computeExpiry(expiresAt);

      const idSuffix = profileId != null && profileId !== '' ? `_${profileId}` : '';
      if (expiry.expires_at && expiry.expired) {
        out.push({
          id: `token_expired_${code}${idSuffix}`,
          type: 'token_expired',
          marketplace: code,
          severity: 'error',
          title: 'Истёк токен маркетплейса',
          message: `${code}: токен истёк (${expiry.expires_at}).`,
          expires_at: expiry.expires_at,
          days_left: expiry.days_left,
          checked_at: last?.checked_at || null,
          valid: last?.valid ?? null
        });
      } else if (expiry.expires_at && expiry.days_left != null && expiry.days_left <= warnDays) {
        out.push({
          id: `token_expires_soon_${code}${idSuffix}`,
          type: 'token_expires_soon',
          marketplace: code,
          severity: 'warn',
          title: 'Скоро истечёт токен маркетплейса',
          message: `${code}: токен истечёт через ${expiry.days_left} дн. (${expiry.expires_at}).`,
          expires_at: expiry.expires_at,
          days_left: expiry.days_left,
          checked_at: last?.checked_at || null,
          valid: last?.valid ?? null
        });
      }

      if (last && last.valid === false) {
        out.push({
          id: `token_invalid_${code}${idSuffix}`,
          type: 'token_invalid',
          marketplace: code,
          severity: 'error',
          title: 'Токен маркетплейса не проходит проверку',
          message: last.message || `${code}: токен невалиден`,
          checked_at: last.checked_at || null,
          valid: false
        });
      }
    }

    // Сертификаты: за 6 мес. — раз в месяц; последний месяц и после истечения — каждый день.
    // Id с ключом периода: после dismiss следующее уведомление появится в новом дне/месяце.
    try {
      const now = new Date();

      const considerCert = (row) => {
        const certId = row.id;
        if (certId == null) return;
        const dt = certificateDateOnly(row.valid_to);
        if (!dt) return;
        const daysLeft = daysUntilDate(dt, now);
        if (daysLeft == null || daysLeft > CERT_EXPIRY_WARN_DAYS) return;
        const periodKey = certificateNotifyPeriodKey(daysLeft, now);
        if (!periodKey) return;

        const expired = daysLeft < 0;
        const title = expired ? 'Истёк сертификат' : 'Скоро истечёт сертификат';
        const severity = expired || daysLeft <= 30 ? 'error' : 'warn';
        const scope = [row.brand_name, row.products_hint].filter(Boolean).join(' · ');
        const phase = certificateExpiryPhaseLabel(daysLeft);
        out.push({
          id: `certificate_${certId}_${periodKey}`,
          type: expired ? 'certificate_expired' : 'certificate_expires_soon',
          severity,
          title,
          message: `${row.certificate_number}${scope ? ` (${scope})` : ''}: срок до ${dt}${
            phase ? ` — ${phase}` : ''
          }`.replace(/\.?$/, '.'),
          expires_at: dt,
          days_left: daysLeft,
          certificate_id: certId,
        });
      };

      if (repositoryFactory.isUsingPostgreSQL()) {
        let r;
        try {
          r = await query(
            `SELECT c.id, c.certificate_number, c.valid_to, c.valid_from,
                    b.name AS brand_name,
                    (
                      SELECT string_agg(x.sku, ', ' ORDER BY x.sku)
                      FROM (
                        SELECT p.sku
                        FROM certificate_products cp
                        JOIN products p ON p.id = cp.product_id
                        WHERE cp.certificate_id = c.id
                          AND p.sku IS NOT NULL AND TRIM(p.sku) <> ''
                        ORDER BY p.sku
                        LIMIT 5
                      ) x
                    ) AS products_hint
             FROM certificates c
             LEFT JOIN brands b ON b.id = c.brand_id
             WHERE c.valid_to IS NOT NULL
               AND c.valid_to::date <= (CURRENT_DATE + ($1::int * INTERVAL '1 day'))
               AND ($2::bigint IS NULL OR c.profile_id = $2::bigint)
               -- документ заменён: все его товары покрыты более поздним или бессрочным
               AND NOT (
                 EXISTS (SELECT 1 FROM certificate_products cp WHERE cp.certificate_id = c.id)
                 AND NOT EXISTS (
                   SELECT 1
                   FROM certificate_products cp
                   WHERE cp.certificate_id = c.id
                     AND NOT EXISTS (
                       SELECT 1
                       FROM certificate_products cp2
                       JOIN certificates c2 ON c2.id = cp2.certificate_id
                       WHERE cp2.product_id = cp.product_id
                         AND c2.id <> c.id
                         AND (c2.valid_to IS NULL OR c2.valid_to > c.valid_to)
                     )
                 )
               )
             ORDER BY c.valid_to ASC`,
            [CERT_EXPIRY_WARN_DAYS, profileId]
          );
        } catch (qe) {
          // fallback без certificate_products (миграция 214 ещё не применена)
          if (!/certificate_products/i.test(String(qe?.message || ''))) throw qe;
          r = await query(
            `SELECT c.id, c.certificate_number, c.valid_to, c.valid_from,
                    b.name AS brand_name,
                    string_agg(DISTINCT uc.name, ', ' ORDER BY uc.name) AS products_hint
             FROM certificates c
             LEFT JOIN brands b ON b.id = c.brand_id
             LEFT JOIN certificate_user_categories cuc ON cuc.certificate_id = c.id
             LEFT JOIN user_categories uc ON uc.id = cuc.user_category_id
             WHERE c.valid_to IS NOT NULL
               AND c.valid_to::date <= (CURRENT_DATE + ($1::int * INTERVAL '1 day'))
               AND ($2::bigint IS NULL OR c.profile_id = $2::bigint)
             GROUP BY c.id, c.certificate_number, c.valid_to, c.valid_from, b.name
             ORDER BY c.valid_to ASC`,
            [CERT_EXPIRY_WARN_DAYS, profileId]
          );
        }
        for (const row of r.rows || []) considerCert(row);
      } else {
        const list = await readData('certificates');
        const arr = Array.isArray(list) ? list : [];
        for (const c of arr) {
          if (profileId != null && profileId !== '') {
            const certPid = c?.profile_id ?? c?.profileId;
            if (Number(certPid) !== Number(profileId)) continue;
          }
          considerCert({
            id: c.id,
            certificate_number: c.certificate_number,
            valid_to: c.valid_to,
            brand_name: c.brand_name || null,
            products_hint: null,
          });
        }
      }
    } catch (e) {
      // ignore certificates notifications errors
    }

    // Runtime notifications (фоновые задачи, ошибки интеграций и т.д.)
    try {
      const { getRuntimeNotifications, isRuntimeNotificationForProfile } = await import(
        '../utils/runtime-notifications.js'
      );
      const runtime = await getRuntimeNotifications();
      if (Array.isArray(runtime) && runtime.length) {
        // Не показываем "залипшие" старые ошибки по маркетплейсам, если последняя проверка токена успешна.
        // Иначе после обновления ключа/токена пользователь будет видеть исторические ошибки как будто они актуальны.
        const isMarketplaceRecovered = (code) => {
          const last = cache?.[code];
          return !!(last && last.valid === true);
        };
        const shouldHideAsStale = (n) => {
          if (!n || n.type !== 'marketplace_api_error') return false;
          const mp = n.marketplace;
          if (!mp) return false;
          if (!isMarketplaceRecovered(mp)) return false;
          const title = String(n.title || '');
          // WB: access token expired — если токен уже валиден, считаем уведомление историческим.
          if (mp === 'wildberries' && title.toLowerCase().includes('access token expired')) return true;
          // Ozon: Api-key is deactivated — если ключ уже валиден, считаем уведомление историческим.
          if (mp === 'ozon' && title.toLowerCase().includes('api ключ деактивирован')) return true;
          return false;
        };
        const isForThisUser = (n) => {
          if (!isRuntimeNotificationForProfile(n, profileId)) return false;
          const target = n?.meta?.target_user_id ?? n?.meta?.targetUserId ?? null;
          if (target == null || target === '') return true;
          if (userId == null || Number.isNaN(userId)) return false;
          return Number(target) === userId;
        };
        out.push(...runtime.filter((n) => !shouldHideAsStale(n) && isForThisUser(n)));
      }
    } catch (_) {}

    // Фильтр по настройкам каналов аккаунта (кому какие типы показывать)
    let notificationSettings = parseNotificationSettings(null);
    try {
      if (
        repositoryFactory.isUsingPostgreSQL() &&
        profileId != null &&
        profileId !== ''
      ) {
        const nsRes = await query(
          `SELECT notification_settings FROM profiles WHERE id = $1 LIMIT 1`,
          [profileId]
        );
        notificationSettings = parseNotificationSettings(
          nsRes.rows?.[0]?.notification_settings
        );
      }
    } catch (_) {}

    let userNotificationPrefs = null;
    try {
      if (userId != null && !Number.isNaN(userId) && repositoryFactory.isUsingPostgreSQL()) {
        const prefRes = await query(`SELECT notification_prefs FROM users WHERE id = $1 LIMIT 1`, [
          userId,
        ]);
        userNotificationPrefs = prefRes.rows?.[0]?.notification_prefs ?? null;
      }
    } catch (_) {}

    const filtered = out.filter(
      (n) =>
        isNotificationVisibleToUser(notificationSettings, n?.type, userId) &&
        userAllowsNotificationType(userNotificationPrefs, n?.type)
    );

    let dismissed = new Set();
    try {
      if (userId != null && !Number.isNaN(userId)) {
        const { getDismissedNotificationIds } = await import(
          '../utils/dismissedNotifications.js'
        );
        dismissed = await getDismissedNotificationIds(userId);
      }
    } catch (_) {}

    const visible = filtered.filter((n) => {
      const id = String(n?.id || '').trim();
      if (!id) return true;
      return !dismissed.has(id);
    });

    // сортировка: error выше warn
    const prio = { error: 0, warn: 1, info: 2 };
    visible.sort((a, b) => {
      const sa = (prio[a.severity] ?? 9) - (prio[b.severity] ?? 9);
      if (sa !== 0) return sa;
      const ta = Date.parse(a.created_at || a.checked_at || a.expires_at || '') || 0;
      const tb = Date.parse(b.created_at || b.checked_at || b.expires_at || '') || 0;
      return tb - ta;
    });
    return visible;
  }

  /**
   * Сохранить настройки маркетплейса.
   * Дата окончания токена опциональна: пусто = бессрочный ключ (уведомлений о сроке не будет).
   */
  async saveMarketplaceConfig(type, config, { profileId = null, organizationId = null } = {}) {
    if (!['ozon', 'wildberries', 'yandex'].includes(type)) {
      const err = new Error('Неизвестный тип маркетплейса');
      err.statusCode = 400;
      throw err;
    }

    // Нормализуем схему: UI исторически мог присылать camelCase.
    // В БД и внутренних сервисах ожидаем snake_case.
    config = { ...config };
    if (type === 'ozon') {
      if (config.client_id == null || String(config.client_id).trim() === '') {
        if (config.clientId != null && String(config.clientId).trim() !== '') {
          config.client_id = config.clientId;
        }
      }
      if (config.api_key == null || String(config.api_key).trim() === '') {
        if (config.apiKey != null && String(config.apiKey).trim() !== '') {
          config.api_key = config.apiKey;
        }
      }
      if (config.performance_client_id == null && config.performanceClientId != null) {
        config.performance_client_id = config.performanceClientId;
      }
      if (config.performance_client_secret == null && config.performanceClientSecret != null) {
        config.performance_client_secret = config.performanceClientSecret;
      }
      if (config.ozon_ads_percent == null && config.ozonAdsPercent != null) {
        config.ozon_ads_percent = config.ozonAdsPercent;
      }
      if (config.ozon_ads_percent != null && config.ozon_ads_percent !== '') {
        const n = Number(config.ozon_ads_percent);
        config.ozon_ads_percent = Number.isFinite(n) ? n : null;
      }
      if (config.acquiring_percent != null && config.acquiring_percent !== '') {
        const n = Number(config.acquiring_percent);
        config.acquiring_percent = Number.isFinite(n) ? n : null;
      } else if (config.acquiring_percent === '') {
        config.acquiring_percent = null;
      }
    }
    if (type === 'wildberries') {
      if (config.api_key == null || String(config.api_key).trim() === '') {
        if (config.apiKey != null && String(config.apiKey).trim() !== '') {
          config.api_key = config.apiKey;
        }
      }
      if (config.advert_api_key == null && config.advertApiKey != null) {
        config.advert_api_key = config.advertApiKey;
      }
      if (config.advert_api_key != null) {
        config.advert_api_key = String(config.advert_api_key).trim() || null;
      }
      if (config.wb_ads_percent == null && config.wbAdsPercent != null) {
        config.wb_ads_percent = config.wbAdsPercent;
      }
      if (config.wb_ads_percent != null && config.wb_ads_percent !== '') {
        const n = Number(config.wb_ads_percent);
        config.wb_ads_percent = Number.isFinite(n) ? n : null;
      } else if (config.wb_ads_percent === '') {
        config.wb_ads_percent = null;
      }
      if (config.acquiring_percent != null && config.acquiring_percent !== '') {
        const n = Number(config.acquiring_percent);
        config.acquiring_percent = Number.isFinite(n) ? n : null;
      } else if (config.acquiring_percent === '') {
        config.acquiring_percent = null;
      }
      if (config.gem_services_percent != null && config.gem_services_percent !== '') {
        const n = Number(config.gem_services_percent);
        config.gem_services_percent = Number.isFinite(n) ? n : null;
      } else if (config.gem_services_percent === '') {
        config.gem_services_percent = null;
      }
      if (config.localization_index == null && config.localizationIndex != null) {
        config.localization_index = config.localizationIndex;
      }
      if (config.localization_index != null && config.localization_index !== '') {
        const n = Number(config.localization_index);
        config.localization_index = Number.isFinite(n) && n > 0 ? n : null;
      } else if (config.localization_index === '') {
        config.localization_index = null;
      }
    }
    // СПП по умолчанию — для всех МП (налоги от цены продажи после СПП)
    if (type === 'ozon' || type === 'wildberries' || type === 'yandex') {
      if (config.spp_percent == null && config.sppPercent != null) {
        config.spp_percent = config.sppPercent;
      }
      if (config.spp_percent != null && config.spp_percent !== '') {
        const n = Number(config.spp_percent);
        config.spp_percent = Number.isFinite(n) && n >= 0 && n < 100 ? n : null;
      } else if (config.spp_percent === '') {
        config.spp_percent = null;
      }
    }
    if (type === 'yandex') {
      if (config.api_key == null || String(config.api_key).trim() === '') {
        if (config.apiKey != null && String(config.apiKey).trim() !== '') {
          config.api_key = config.apiKey;
        }
      }
      if (config.campaign_id == null || String(config.campaign_id).trim() === '') {
        if (config.campaignId != null && String(config.campaignId).trim() !== '') {
          config.campaign_id = config.campaignId;
        }
      }
      if (config.ads_token == null && config.adsToken != null) {
        config.ads_token = config.adsToken;
      }
      if (config.ads_token != null) {
        config.ads_token = String(config.ads_token).trim() || null;
      }
      if (config.ads_campaign_ids == null && config.adsCampaignIds != null) {
        config.ads_campaign_ids = config.adsCampaignIds;
      }
      if (config.ads_campaign_ids != null) {
        config.ads_campaign_ids = String(config.ads_campaign_ids).trim() || null;
      }
      if (config.ym_ads_percent == null && config.ymAdsPercent != null) {
        config.ym_ads_percent = config.ymAdsPercent;
      }
      if (config.ym_ads_percent != null && config.ym_ads_percent !== '') {
        const n = Number(config.ym_ads_percent);
        config.ym_ads_percent = Number.isFinite(n) ? n : null;
      } else if (config.ym_ads_percent === '') {
        config.ym_ads_percent = null;
      }
      if (config.payment_transfer_percent == null && config.paymentTransferPercent != null) {
        config.payment_transfer_percent = config.paymentTransferPercent;
      }
      if (config.payment_transfer_percent != null && config.payment_transfer_percent !== '') {
        const n = Number(config.payment_transfer_percent);
        config.payment_transfer_percent = Number.isFinite(n) && n >= 0 ? n : null;
      } else if (config.payment_transfer_percent === '') {
        config.payment_transfer_percent = null;
      }
      if (config.early_shipment_discount_pp == null && config.earlyShipmentDiscountPp != null) {
        config.early_shipment_discount_pp = config.earlyShipmentDiscountPp;
      }
      if (config.early_shipment_discount_pp != null && config.early_shipment_discount_pp !== '') {
        const n = Number(config.early_shipment_discount_pp);
        // 0 = скидка выключена (как null), чтобы UI/оверлей и пост-сейв refresh вели себя одинаково
        config.early_shipment_discount_pp = Number.isFinite(n) && n > 0 ? n : null;
      } else if (config.early_shipment_discount_pp === '') {
        config.early_shipment_discount_pp = null;
      }
    }

    let prevEarlyShipmentPp = undefined;
    let prevCfg = {};
    let integration = null;
    if (repositoryFactory.isUsingPostgreSQL()) {
      try {
        integration = await this.repository.findByCode(type, profileId, organizationId);
        prevCfg = this._parseIntegrationConfig(integration?.config);
        if (type === 'yandex') {
          const prevRaw = prevCfg?.early_shipment_discount_pp ?? prevCfg?.earlyShipmentDiscountPp;
          prevEarlyShipmentPp = prevRaw != null && prevRaw !== '' ? Number(prevRaw) : null;
          if (!Number.isFinite(prevEarlyShipmentPp) || prevEarlyShipmentPp <= 0) prevEarlyShipmentPp = null;
        }
      } catch (e) {
        logger.warn('[Integrations] Could not read previous marketplace config:', e.message);
      }
    }

    // Merge masked secrets → plaintext; репозиторий шифрует at rest при записи.
    config = prepareConfigForStorage(config, prevCfg).plain;

    if (type === 'wildberries' && config.api_key != null) {
      config.api_key = this._normalizeWbToken(config.api_key) || config.api_key;
    }

    // Дата окончания: пустая строка → null (бессрочный ключ). Больше не подставляем 180 дней.
    for (const key of ['token_expires_at', 'api_key_expires_at', 'expires_at']) {
      if (config[key] === '' || config[key] == null) {
        config[key] = null;
      } else if (typeof config[key] === 'string') {
        const ymd = config[key].trim().slice(0, 10);
        config[key] = /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? ymd : null;
      }
    }

    // Валидация обязательных полей
    if (type === 'ozon') {
      if (!config.client_id || !config.api_key) {
        const err = new Error('Для Ozon требуется client_id и api_key');
        err.statusCode = 400;
        throw err;
      }
    } else if (type === 'wildberries') {
      if (!config.api_key) {
        const err = new Error('Для Wildberries требуется api_key');
        err.statusCode = 400;
        throw err;
      }
    } else if (type === 'yandex') {
      if (!config.api_key || !config.campaign_id) {
        const err = new Error('Для Yandex Market требуется api_key и campaign_id');
        err.statusCode = 400;
        throw err;
      }
    }

    if (repositoryFactory.isUsingPostgreSQL()) {
      if (integration) {
        if (config.field_limits === undefined && prevCfg?.field_limits !== undefined) {
          config.field_limits = prevCfg.field_limits;
        }
        await this.repository.updateConfig(integration.id, config);
      } else {
        await this.repository.create({
          profile_id: profileId,
          organization_id: organizationId,
          type: 'marketplace',
          name: type === 'ozon' ? 'Ozon' : type === 'wildberries' ? 'Wildberries' : 'Yandex Market',
          code: type,
          config,
          is_active: true
        });
      }

      if (type === 'yandex' && prevEarlyShipmentPp !== undefined) {
        const nextRaw = config.early_shipment_discount_pp;
        const nextEarly =
          nextRaw != null && nextRaw !== '' && Number.isFinite(Number(nextRaw)) && Number(nextRaw) > 0
            ? Number(nextRaw)
            : null;
        const earlyChanged = (prevEarlyShipmentPp ?? null) !== (nextEarly ?? null);
        if (earlyChanged) {
          setImmediate(() => {
            this._afterYmEarlyShipmentSettingChanged({ profileId, organizationId }).catch((err) => {
              logger.error('[Integrations] after YM early_shipment change failed:', err);
            });
          });
        }
      }

      return { success: true, type, config };
    } else {
      const { encryptConfigSecrets } = await import('../utils/secretsCrypto.js');
      await writeData(type, encryptConfigSecrets(config));
      return { success: true, type, config };
    }
  }

  /**
   * После смены «скидка за раннюю отгрузку» в YM: снять запечённый оверлей из кэша
   * калькулятора и пересчитать мин. цены из кэша (с актуальными настройками).
   */
  async _afterYmEarlyShipmentSettingChanged({ profileId = null, organizationId = null } = {}) {
    try {
      const { default: pricesService } = await import('./prices.service.js');
      const stripped = await pricesService.stripYmEarlyShipmentFromCalculatorCache();
      logger.info('[Integrations] YM early_shipment: stripped calculator cache', stripped);
      const recalc = await pricesService.recalculateAndSaveAllFromCache({});
      logger.info('[Integrations] YM early_shipment: min prices recalculated from cache', recalc);
    } catch (err) {
      logger.error('[Integrations] YM early_shipment post-save refresh failed:', err);
      throw err;
    }
  }

  _parseIntegrationConfig(config) {
    if (!config) return {};
    if (typeof config === 'string') {
      try {
        return JSON.parse(config);
      } catch {
        return {};
      }
    }
    return config;
  }

  /**
   * Получить настройки поставщика
   * @param {string} type — mikado | moskvorechie
   * @param {{ profileId?: number|string|null, organizationId?: number|string|null }} [options]
   */
  async getSupplierConfig(type, { profileId = null, organizationId = null } = {}) {
    if (!['mikado', 'moskvorechie'].includes(type)) {
      const err = new Error('Неизвестный тип поставщика');
      err.statusCode = 400;
      throw err;
    }

    if (profileId != null && profileId !== '' && repositoryFactory.isUsingPostgreSQL()) {
      const prof = await repositoryFactory.getProfilesRepository().findById(profileId);
      if (!isProfileSupplierSyncEnabled(prof)) {
        return {};
      }
    }

    if (repositoryFactory.isUsingPostgreSQL()) {
      let integration = null;
      if (profileId != null && profileId !== '') {
        integration = await this.repository.findByCode(type, profileId, organizationId);
      }
      if (!integration) {
        integration = await this.repository.findFirstActiveSupplierByCode(type);
      }
      const fromFile = (await readData(type)) || {};
      if (integration) {
        const fromDb = this._parseIntegrationConfig(integration.config);
        const merged = {
          ...fromFile,
          ...fromDb,
          user_id: fromDb.user_id || fromFile.user_id,
          password: fromDb.password || fromFile.password,
          apiKey: fromDb.apiKey || fromFile.apiKey,
          warehouses:
            Array.isArray(fromDb.warehouses) && fromDb.warehouses.length > 0
              ? fromDb.warehouses
              : fromFile.warehouses
        };
        return type === 'moskvorechie' ? this._normalizeMoskvorechieConfig(merged) : merged;
      }
      return fromFile;
    }
    return (await readData(type)) || {};
  }

  /**
   * Нормализовать конфиг Москворечья: portal.api и «Клиентский API» v1 — разные ключи.
   */
  _normalizeMoskvorechieConfig(config) {
    if (!config || typeof config !== 'object') return {};

    let v1Key = String(config.apiKey || config.v1ApiKey || config.v1_api_key || '').trim();
    let portalKey = String(config.portalApiKey || config.portal_api_key || '').trim();
    const legacyPassword = String(config.password || '').trim();

    if (!portalKey && legacyPassword) {
      if (looksLikeMoskvorechiePortalApiKey(legacyPassword) && legacyPassword !== v1Key) {
        portalKey = legacyPassword;
      } else if (!v1Key && looksLikeMoskvorechieV1ApiKey(legacyPassword)) {
        v1Key = legacyPassword;
      } else if (!v1Key && !portalKey) {
        portalKey = legacyPassword;
      }
    }

    // Раньше один portal-ключ дублировали в apiKey — не считаем его v1.
    if (v1Key && portalKey && v1Key === portalKey && looksLikeMoskvorechiePortalApiKey(v1Key)) {
      v1Key = '';
    }
    if (v1Key && !portalKey && looksLikeMoskvorechiePortalApiKey(v1Key) && !looksLikeMoskvorechieV1ApiKey(v1Key)) {
      portalKey = v1Key;
      v1Key = '';
    }

    const out = {
      ...config,
      user_id: String(config.user_id || '').trim(),
    };
    if (portalKey) {
      out.portalApiKey = portalKey;
      out.portal_api_key = portalKey;
      out.password = portalKey;
    }
    if (v1Key) {
      out.apiKey = v1Key;
      out.v1ApiKey = v1Key;
      out.v1_api_key = v1Key;
    } else {
      delete out.apiKey;
      delete out.v1ApiKey;
      delete out.v1_api_key;
    }
    if (config.agreementId || config.agreement_id) {
      out.agreementId = String(config.agreementId || config.agreement_id).trim();
      out.agreement_id = out.agreementId;
    }
    if (config.filialId || config.filial_id) {
      out.filialId = String(config.filialId || config.filial_id).trim();
      out.filial_id = out.filialId;
    }
    if (config.deliveryTerm || config.delivery_term) {
      out.deliveryTerm = String(config.deliveryTerm || config.delivery_term).trim();
      out.delivery_term = out.deliveryTerm;
    }
    return out;
  }

  /**
   * Проверить настройки поставщика (portal остатки + v1 заказы).
   */
  async testSupplierConfig(type, { profileId = null } = {}) {
    if (!['mikado', 'moskvorechie'].includes(type)) {
      const err = new Error('Неизвестный тип поставщика');
      err.statusCode = 400;
      throw err;
    }

    const config = await this.getSupplierConfig(type, { profileId });
    if (type === 'mikado') {
      if (!config?.user_id || !config?.password) {
        return { ok: false, message: 'Укажите user_id и password' };
      }
      return { ok: true, message: 'Mikado: учётные данные заданы' };
    }

    const portal = portalCredentialsFromConfig(config);
    const results = { portal: null, v1: null };

    if (portal.userId && portal.hasPortalKey) {
      try {
        const url =
          `${MOSKVORECHIE_API_BASE}?l=${encodeURIComponent(portal.userId)}` +
          `&p=${encodeURIComponent(portal.apiKey)}&act=price_by_nr_firm&v=1&nr=E500108&f=&cs=utf8&avail&extstor`;
        const response = await fetch(url, { method: 'GET' });
        const text = await response.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
        const msg = String(data?.result?.msg || data?.error || '').trim();
        const ok = response.ok && !/логин|авториза|bad_token|неверн/i.test(msg);
        results.portal = {
          ok,
          message: ok ? 'Portal API: подключение OK' : msg || `HTTP ${response.status}`,
        };
      } catch (e) {
        results.portal = { ok: false, message: e?.message || 'Portal API: ошибка сети' };
      }
    } else {
      results.portal = {
        ok: false,
        message: 'Portal API: укажите User ID и Portal API Key (остатки)',
      };
    }

    const v1Key = String(config.apiKey || config.v1ApiKey || '').trim();
    if (v1Key) {
      const resolved = await resolveMoskvorechieV1Credentials(config, {});
      if (resolved.ok) {
        const ctx = resolved.config || {};
        results.v1 = {
          ok: true,
          message:
            `Клиентский API v1: OK` +
            (ctx.agreementId ? `, Agreement ${ctx.agreementId.slice(0, 8)}…` : '') +
            (ctx.filialId ? `, Filial ${ctx.filialId.slice(0, 8)}…` : ''),
          agreementId: ctx.agreementId || null,
          filialId: ctx.filialId || null,
          deliveryTerm: ctx.deliveryTerm || ctx.delivery_term || null,
        };
      } else {
        results.v1 = { ok: false, message: resolved.message || 'Клиентский API v1: ошибка' };
      }
    } else {
      results.v1 = {
        ok: false,
        message:
          'Клиентский API v1: ключ не задан (нужен для POST /orders — заказы поставщику)',
      };
    }

    const ok = Boolean(results.portal?.ok && results.v1?.ok);
    return {
      ok,
      message: [results.portal?.message, results.v1?.message].filter(Boolean).join('\n'),
      details: results,
    };
  }

  /**
   * Сохранить настройки поставщика
   */
  async saveSupplierConfig(type, config, { profileId = null } = {}) {
    if (!['mikado', 'moskvorechie'].includes(type)) {
      const err = new Error('Неизвестный тип поставщика');
      err.statusCode = 400;
      throw err;
    }

    if (profileId != null && profileId !== '' && repositoryFactory.isUsingPostgreSQL()) {
      const prof = await repositoryFactory.getProfilesRepository().findById(profileId);
      if (!isProfileSupplierSyncEnabled(prof)) {
        const err = new Error('Синхронизация поставщиков отключена для этого аккаунта');
        err.statusCode = 403;
        throw err;
      }
    }

    let payload = { ...(config || {}) };

    if (repositoryFactory.isUsingPostgreSQL()) {
      let integration = null;
      if (profileId != null && profileId !== '') {
        integration = await this.repository.findFirstSupplierByCodeForProfile(type, profileId);
      }
      if (!integration) {
        integration = await this.repository.findFirstActiveSupplierByCode(type);
      }

      const existing = integration ? this._parseIntegrationConfig(integration.config) : {};
      payload = prepareConfigForStorage(payload, existing).plain;

      if (type === 'mikado') {
        if (!String(payload.user_id ?? '').trim() && existing.user_id) {
          payload.user_id = existing.user_id;
        }
      } else if (type === 'moskvorechie') {
        if (!String(payload.user_id ?? '').trim() && existing.user_id) {
          payload.user_id = existing.user_id;
        }
        // portal key historically mirrored into password
        if (payload.portalApiKey && !payload.password) {
          payload.password = payload.portalApiKey;
        } else if (payload.password && !payload.portalApiKey) {
          payload.portalApiKey = payload.password;
        }
        if (payload.apiKey && !payload.v1ApiKey) payload.v1ApiKey = payload.apiKey;
        if (payload.v1ApiKey && !payload.apiKey) payload.apiKey = payload.v1ApiKey;
      }
    }

    // Валидация обязательных полей
    if (type === 'mikado') {
      if (!payload.user_id || !payload.password) {
        const err = new Error('Для Mikado требуется user_id и password');
        err.statusCode = 400;
        throw err;
      }
    } else if (type === 'moskvorechie') {
      const portalKey = String(
        payload.portalApiKey || payload.portal_api_key || payload.password || ''
      ).trim();
      const v1Key = String(payload.apiKey || payload.v1ApiKey || '').trim();
      if (!payload.user_id) {
        const err = new Error('Для Moskvorechie требуется User ID (логин portal)');
        err.statusCode = 400;
        throw err;
      }
      if (!portalKey && !v1Key) {
        const err = new Error(
          'Укажите Portal API Key (остатки) и/или API Key «Клиентский API» (заказы v1)'
        );
        err.statusCode = 400;
        throw err;
      }
    }

    if (type === 'moskvorechie') {
      payload = this._normalizeMoskvorechieConfig(payload);
    }

    if (repositoryFactory.isUsingPostgreSQL()) {
      let integration = null;
      if (profileId != null && profileId !== '') {
        integration = await this.repository.findFirstSupplierByCodeForProfile(type, profileId);
      }
      if (!integration) {
        integration = await this.repository.findFirstActiveSupplierByCode(type);
      }

      if (integration) {
        await this.repository.updateConfig(integration.id, payload);
      } else {
        if (profileId == null || profileId === '') {
          const err = new Error('Нет привязки к аккаунту для сохранения настроек поставщика');
          err.statusCode = 400;
          throw err;
        }
        await this.repository.create({
          profile_id: profileId,
          type: 'supplier',
          name: type === 'mikado' ? 'Mikado' : 'Moskvorechie',
          code: type,
          config: payload,
          is_active: true
        });
      }
      return { success: true, type };
    } else {
      // Старое хранилище
      await writeData(type, payload);
      return { success: true, type };
    }
  }

  /**
   * Получить все интеграции (полный список с метаданными)
   * @param {{ profileId?: number|string|null }} [options] — при PostgreSQL: только интеграции аккаунта
   */
  async getAll({ profileId = null, organizationId = null } = {}) {
    if (repositoryFactory.isUsingPostgreSQL()) {
      const opts = {};
      if (profileId != null && profileId !== '') opts.profileId = profileId;
      if (organizationId != null && organizationId !== '') opts.organizationId = organizationId;
      return await this.repository.findAll(opts);
    } else {
      // Старое хранилище - возвращаем структурированные данные
      const [ozon, wb, ym, mikado, moskvorechie] = await Promise.all([
        readData('ozon'),
        readData('wildberries'),
        readData('yandex'),
        readData('mikado'),
        readData('moskvorechie')
      ]);
      
      return [
        { id: 1, type: 'marketplace', name: 'Ozon', code: 'ozon', config: ozon || {}, is_active: true },
        { id: 2, type: 'marketplace', name: 'Wildberries', code: 'wildberries', config: wb || {}, is_active: true },
        { id: 3, type: 'marketplace', name: 'Yandex Market', code: 'yandex', config: ym || {}, is_active: true },
        { id: 4, type: 'supplier', name: 'Mikado', code: 'mikado', config: mikado || {}, is_active: true },
        { id: 5, type: 'supplier', name: 'Moskvorechie', code: 'moskvorechie', config: moskvorechie || {}, is_active: true }
      ];
    }
  }

  /**
   * Получить все настройки интеграций (только конфигурации)
   */
  async getAllConfigs({ profileId = null, organizationId = null, onlyActive = false } = {}) {
    if (repositoryFactory.isUsingPostgreSQL()) {
      const orgScoped = organizationId != null && String(organizationId).trim() !== '';
      const integrations = await this.repository.findAll({
        profileId,
        ...(orgScoped ? { organizationId } : {}),
        ...(onlyActive ? { isActive: true } : {}),
      });
      const marketplaces = {};
      let suppliers = {};

      /** При нескольких строках с одним code (разные organization_id) импорт заказов брал «последнюю» в произвольном порядке — ловили чужой кабинет. Берём запись с большим updated_at, иначе с большим id. */
      const pickNewerIntegration = (a, b) => {
        if (!a) return b;
        if (!b) return a;
        const ta = a.updated_at ? new Date(a.updated_at).getTime() : 0;
        const tb = b.updated_at ? new Date(b.updated_at).getTime() : 0;
        if (tb !== ta) return tb > ta ? b : a;
        const ida = a.id != null ? Number(a.id) : 0;
        const idb = b.id != null ? Number(b.id) : 0;
        return idb >= ida ? b : a;
      };

      if (orgScoped) {
        // Ключи МП для организации — из marketplace_cabinets (как в разделе «Интеграции»), не только integrations.
        for (const code of ['ozon', 'wildberries', 'yandex']) {
          marketplaces[code] = (await this.getMarketplaceConfig(code, { profileId, organizationId })) || {};
        }
      }

      const mpByCode = new Map();
      const supByCode = new Map();
      const otherByCode = new Map();
      for (const integration of integrations) {
        if (integration.type === 'marketplace' && integration.code) {
          mpByCode.set(integration.code, pickNewerIntegration(mpByCode.get(integration.code), integration));
        } else if (integration.type === 'supplier' && integration.code) {
          supByCode.set(integration.code, pickNewerIntegration(supByCode.get(integration.code), integration));
        } else if (integration.type === 'other' && integration.code) {
          otherByCode.set(integration.code, pickNewerIntegration(otherByCode.get(integration.code), integration));
        }
      }
      if (!orgScoped) {
        mpByCode.forEach((row, code) => {
          marketplaces[code] = row.config || {};
        });
      } else {
        for (const code of ['ozon', 'wildberries', 'yandex']) {
          const fromCab = marketplaces[code];
          const hasCabCreds =
            fromCab &&
            typeof fromCab === 'object' &&
            (fromCab.api_key || fromCab.apiKey || fromCab.client_id);
          if (!hasCabCreds && mpByCode.has(code)) {
            marketplaces[code] = mpByCode.get(code).config || {};
          }
        }
      }
      supByCode.forEach((row, code) => {
        suppliers[code] = row.config || {};
      });
      const other = {};
      otherByCode.forEach((row, code) => {
        if (operatorIdFromCode(code)) {
          other[code] = toPublicEdoConfig(code, row.config || {});
          return;
        }
        other[code] = {
          ...toPublicChestnyZnakConfig(row.config || {}),
          configured: true,
        };
      });

      if (profileId != null && profileId !== '') {
        const prof = await repositoryFactory.getProfilesRepository().findById(profileId);
        if (!isProfileSupplierSyncEnabled(prof)) {
          suppliers = { mikado: {}, moskvorechie: {} };
        }
        other.gigachat = toPublicAiSettings(prof?.ai_settings ?? prof?.aiSettings);
      }

      return { marketplaces, suppliers, other };
    } else {
      // Старое хранилище
      const [ozon, wb, ym, mikado, moskvorechie] = await Promise.all([
        readData('ozon'),
        readData('wildberries'),
        readData('yandex'),
        readData('mikado'),
        readData('moskvorechie')
      ]);
      return {
        marketplaces: { ozon: ozon || {}, wildberries: wb || {}, yandex: ym || {} },
        suppliers: { mikado: mikado || {}, moskvorechie: moskvorechie || {} },
        other: {}
      };
    }
  }

  /**
   * Профили, у которых есть активные интеграции маркетплейсов.
   * Нужны для фоновой синхронизации, чтобы не импортировать заказы в пустые аккаунты.
   */
  async getProfileIdsWithActiveMarketplaceIntegrations() {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      return [];
    }
    const result = await query(
      `SELECT DISTINCT profile_id
       FROM integrations
       WHERE profile_id IS NOT NULL
         AND type = 'marketplace'
         AND is_active = true
       ORDER BY profile_id ASC`
    );
    return (result.rows || [])
      .map((row) => (row?.profile_id != null ? Number(row.profile_id) : null))
      .filter((id) => Number.isFinite(id) && id > 0);
  }

  /**
   * Организации профиля с настроенными кабинетами МП (marketplace_cabinets или integrations).
   * Фоновый импорт заказов идёт отдельно по каждой организации — свои ключи API.
   */
  async getOrganizationIdsWithMarketplaceIntegrations(profileId) {
    if (!repositoryFactory.isUsingPostgreSQL()) {
      return [];
    }
    const pid =
      profileId != null && profileId !== '' ? Number(profileId) : NaN;
    if (!Number.isFinite(pid) || pid < 1) return [];

    const result = await query(
      `SELECT DISTINCT o.id AS organization_id
       FROM organizations o
       WHERE o.profile_id = $1
         AND (
           EXISTS (
             SELECT 1 FROM marketplace_cabinets mc
             WHERE mc.organization_id = o.id
               AND COALESCE(mc.is_active, true) = true
               AND mc.config IS NOT NULL
               AND mc.config::text NOT IN ('{}', 'null')
           )
           OR EXISTS (
             SELECT 1 FROM integrations i
             WHERE i.organization_id = o.id
               AND i.type = 'marketplace'
               AND COALESCE(i.is_active, true) = true
               AND i.config IS NOT NULL
               AND i.config::text NOT IN ('{}', 'null')
           )
         )
       ORDER BY o.id ASC`,
      [pid]
    );

    const orgIds = [];
    for (const row of result.rows || []) {
      const oid = row?.organization_id != null ? Number(row.organization_id) : NaN;
      if (!Number.isFinite(oid) || oid < 1) continue;
      let hasCreds = false;
      for (const mp of ['ozon', 'wildberries', 'yandex']) {
        try {
          const cfg = await this.getMarketplaceConfig(mp, { profileId: pid, organizationId: oid });
          if (mp === 'ozon' && cfg?.client_id && cfg?.api_key) {
            hasCreds = true;
            break;
          }
          if ((mp === 'wildberries' || mp === 'yandex') && (cfg?.api_key || cfg?.apiKey)) {
            hasCreds = true;
            break;
          }
        } catch {
          /* skip */
        }
      }
      if (hasCreds) orgIds.push(oid);
    }
    return orgIds;
  }

  /**
   * Получить тарифы на логистику Wildberries
   * Сначала проверяет кэш, если данных нет или они устарели - загружает из API
   */
  async getWildberriesTariffs(date = null, opts = {}) {
    const scope = this._normalizeIntegrationScope(opts);

    const loadAndMaybeCache = async () => {
      const data = await this._fetchWildberriesTariffsFromAPI(date, scope);
      if (hasWbTariffsWarehouseList(data)) {
        await writeData('wbTariffsCache', {
          data,
          lastUpdate: new Date().toISOString(),
          profileId: scope.profileId ?? null,
        });
      } else {
        logger.warn('[Integrations Service] WB tariffs API returned no warehouseList', {
          topKeys: data && typeof data === 'object' ? Object.keys(data) : [],
        });
      }
      return data;
    };

    try {
      const cachedData = await readData('wbTariffsCache');
      const scopePid =
        scope.profileId != null && scope.profileId !== '' ? String(scope.profileId) : null;
      const cachePid =
        cachedData?.profileId != null && cachedData.profileId !== ''
          ? String(cachedData.profileId)
          : null;
      const profileCacheOk =
        scopePid == null || cachePid == null || scopePid === cachePid;

      if (
        cachedData?.data &&
        cachedData.lastUpdate &&
        hasWbTariffsWarehouseList(cachedData.data) &&
        profileCacheOk
      ) {
        const hoursSinceUpdate =
          (Date.now() - new Date(cachedData.lastUpdate).getTime()) / (1000 * 60 * 60);
        if (hoursSinceUpdate < 24) {
          logger.info('[Integrations Service] Returning WB tariffs from cache');
          return cachedData.data;
        }
      } else if (cachedData?.data && !profileCacheOk) {
        logger.warn('[Integrations Service] WB tariffs cache profile mismatch, refetching', {
          scopePid,
          cachePid,
        });
      } else if (cachedData?.data) {
        logger.warn('[Integrations Service] WB tariffs cache invalid (empty warehouseList), refetching');
      }

      logger.info('[Integrations Service] Loading WB tariffs from API');
      return await loadAndMaybeCache();
    } catch (error) {
      logger.error('[Integrations Service] Error getting WB tariffs:', error);
      return await loadAndMaybeCache();
    }
  }

  /** Тарифы WB с принудительным обновлением, если кэш пустой или битый. */
  async ensureWildberriesTariffs(opts = {}) {
    let data = await this.getWildberriesTariffs(null, opts);
    if (hasWbTariffsWarehouseList(data)) return data;

    logger.warn('[Integrations Service] ensureWildberriesTariffs: empty data, forcing update');
    await this.updateWildberriesTariffs(opts);
    data = await this.getWildberriesTariffs(null, opts);
    return data;
  }

  /**
   * Тарифы возвратов WB (GET /api/v1/tariffs/return) — отдельно от box.
   * Мин. цена берёт доставку возврата на ПВЗ (deliveryDumpSupOffice*), не плоский returnExpr.
   */
  async getWildberriesReturnTariffs(date = null, opts = {}) {
    const scope = this._normalizeIntegrationScope(opts);

    const loadAndMaybeCache = async () => {
      const data = await this._fetchWildberriesReturnTariffsFromAPI(date, scope);
      if (hasWbTariffsWarehouseList(data)) {
        await writeData('wbReturnTariffsCache', {
          data,
          lastUpdate: new Date().toISOString(),
          profileId: scope.profileId ?? null,
        });
      }
      return data;
    };

    try {
      const cachedData = await readData('wbReturnTariffsCache');
      const scopePid =
        scope.profileId != null && scope.profileId !== '' ? String(scope.profileId) : null;
      const cachePid =
        cachedData?.profileId != null && cachedData.profileId !== ''
          ? String(cachedData.profileId)
          : null;
      const profileCacheOk =
        scopePid == null || cachePid == null || scopePid === cachePid;

      if (
        cachedData?.data &&
        cachedData.lastUpdate &&
        hasWbTariffsWarehouseList(cachedData.data) &&
        profileCacheOk
      ) {
        const hoursSinceUpdate =
          (Date.now() - new Date(cachedData.lastUpdate).getTime()) / (1000 * 60 * 60);
        if (hoursSinceUpdate < 24) {
          return cachedData.data;
        }
      }

      return await loadAndMaybeCache();
    } catch (error) {
      logger.error('[Integrations Service] Error getting WB return tariffs:', error);
      try {
        return await loadAndMaybeCache();
      } catch {
        return null;
      }
    }
  }

  async ensureWildberriesReturnTariffs(opts = {}) {
    let data = await this.getWildberriesReturnTariffs(null, opts);
    if (hasWbTariffsWarehouseList(data)) return data;
    data = await this.getWildberriesReturnTariffs(null, opts);
    return data;
  }

  async _fetchWildberriesReturnTariffsFromAPI(date = null, scope = {}) {
    const config = await this.getMarketplaceConfig('wildberries', scope);
    if (!config || !config.api_key) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }
    const apiKey = this._normalizeWbToken(config.api_key);
    if (!apiKey) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }

    const targetDate = date || new Date().toISOString().split('T')[0];
    const url = `https://common-api.wildberries.ru/api/v1/tariffs/return?date=${targetDate}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Unknown error');
      const err = new Error(`Ошибка API Wildberries return tariffs: ${response.status} - ${errorText}`);
      err.statusCode = response.status;
      throw err;
    }

    return response.json();
  }

  /**
   * Загрузить тарифы из API Wildberries
   * @private
   */
  async _fetchWildberriesTariffsFromAPI(date = null, scope = {}) {
    const config = await this.getMarketplaceConfig('wildberries', scope);
    if (!config || !config.api_key) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }
    const apiKey = this._normalizeWbToken(config.api_key);
    if (!apiKey) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }

    const targetDate = date || new Date().toISOString().split('T')[0];
    const url = `https://common-api.wildberries.ru/api/v1/tariffs/box?date=${targetDate}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${apiKey}` }
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Unknown error');
      const err = new Error(`Ошибка API Wildberries: ${response.status} - ${errorText}`);
      err.statusCode = response.status;
      throw err;
    }

    const data = await response.json();
    return data;
  }

  /**
   * Ozon: список складов продавца (для сопоставления с фактическим складом).
   * @returns {Promise<object>} сырой ответ API Ozon
   */
  async getOzonWarehouses(opts = {}) {
    const scope = this._normalizeIntegrationScope(opts);
    const config = await this.getMarketplaceConfig('ozon', scope);
    const clientId = config?.client_id ?? config?.clientId;
    const apiKey = config?.api_key ?? config?.apiKey;
    if (!clientId || !apiKey) {
      const err = new Error('Ozon не настроен (client_id/api_key)');
      err.statusCode = 400;
      throw err;
    }

    // кэш на 6 часов
    const cached = await this._cacheGet({
      cache_type: 'ozon',
      cache_key: this._integrationCacheKey('warehouses', scope)
    });
    if (cached) return cached;

    // v1/warehouse/list выключен (ошибка: "obsolete method cannot be used"), используем v2.
    const response = await fetch('https://api-seller.ozon.ru/v2/warehouse/list', {
      method: 'POST',
      headers: {
        'Client-Id': String(clientId),
        'Api-Key': String(apiKey),
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({}),
    });
    if (!response.ok) {
      const t = await response.text().catch(() => '');
      const err = new Error(`Ошибка API Ozon warehouses: ${response.status} ${t.substring(0, 300)}`);
      // 401 от Ozon не должен разлогинивать пользователя ERM (axios interceptor).
      err.statusCode = response.status === 401 || response.status === 403 ? 400 : response.status;
      throw err;
    }
    const data = await response.json();
    await this._cacheSet({
      cache_type: 'ozon',
      cache_key: this._integrationCacheKey('warehouses', scope),
      cache_value: data,
      ttl_ms: 6 * 60 * 60 * 1000
    });
    return data;
  }

  /**
   * Wildberries: список офисов (складов WB) для FBS, которые требуют пропуск.
   * Это именно те "офисы", которые приходят в заказах FBS в поле offices[].
   */
  async getWildberriesOfficesForPass(opts = {}) {
    const scope = this._normalizeIntegrationScope(opts);
    const config = await this.getMarketplaceConfig('wildberries', scope);
    const apiKey = this._normalizeWbToken(config?.api_key);
    if (!apiKey) {
      const err = new Error('Wildberries не настроен (api_key)');
      err.statusCode = 400;
      throw err;
    }

    const cached = await this._cacheGet({
      cache_type: 'wb',
      cache_key: this._integrationCacheKey('pass_offices', scope)
    });
    if (cached) return cached;

    const response = await fetch('https://marketplace-api.wildberries.ru/api/v3/passes/offices', {
      method: 'GET',
      headers: { Authorization: String(apiKey), Accept: 'application/json' },
    });
    if (!response.ok) {
      const t = await response.text().catch(() => '');
      const err = new Error(`Ошибка API WB offices: ${response.status} ${t.substring(0, 300)}`);
      err.statusCode = response.status;
      throw err;
    }
    const data = await response.json();
    await this._cacheSet({
      cache_type: 'wb',
      cache_key: this._integrationCacheKey('pass_offices', scope),
      cache_value: data,
      ttl_ms: 6 * 60 * 60 * 1000
    });
    return data;
  }

  /**
   * Wildberries: список складов продавца (FBS).
   * Док: GET /api/v3/warehouses (Marketplace API).
   */
  async getWildberriesSellerWarehouses(opts = {}) {
    const scope = this._normalizeIntegrationScope(opts);
    const config = await this.getMarketplaceConfig('wildberries', scope);
    const apiKey = this._normalizeWbToken(config?.api_key);
    if (!apiKey) {
      const err = new Error('Wildberries не настроен (api_key)');
      err.statusCode = 400;
      throw err;
    }

    const cached = await this._cacheGet({
      cache_type: 'wb',
      cache_key: this._integrationCacheKey('seller_warehouses', scope)
    });
    if (cached) return cached;

    const response = await fetch('https://marketplace-api.wildberries.ru/api/v3/warehouses', {
      method: 'GET',
      headers: { Authorization: String(apiKey), Accept: 'application/json' },
    });
    if (!response.ok) {
      const t = await response.text().catch(() => '');
      const err = new Error(
        response.status === 401 || response.status === 403
          ? `Wildberries: не удалось загрузить склады продавца (токен API отклонён). Проверьте ключ WB в «Интеграциях». ${t.substring(0, 200)}`
          : `Ошибка API WB seller warehouses: ${response.status} ${t.substring(0, 300)}`
      );
      // 401 от WB не должен разлогинивать пользователя ERM (axios interceptor).
      err.statusCode = response.status === 401 || response.status === 403 ? 400 : response.status;
      throw err;
    }
    const data = await response.json();
    await this._cacheSet({
      cache_type: 'wb',
      cache_key: this._integrationCacheKey('seller_warehouses', scope),
      cache_value: data,
      ttl_ms: 6 * 60 * 60 * 1000
    });
    return data;
  }

  /**
   * Yandex Market: список кампаний (campaignId для заказов/резерва).
   * ⚠️ campaignId ≠ «ID магазина» в экране складов кабинета — это разные числа у Яндекса.
   */
  async getYandexCampaigns(opts = {}) {
    const scope = this._normalizeIntegrationScope(opts);
    const config = await this.getMarketplaceConfig('yandex', scope);
    const apiKey = this._normalizeYandexApiKey(config?.api_key);
    if (!apiKey) {
      const err = new Error('Yandex Market не настроен (api_key)');
      err.statusCode = 400;
      throw err;
    }

    const cached = await this._cacheGet({
      cache_type: 'yandex',
      cache_key: this._integrationCacheKey('campaigns', scope)
    });
    if (cached) return cached;

    const agent = getYandexHttpsAgent();
    const response = await fetch('https://api.partner.market.yandex.ru/v2/campaigns', {
      method: 'GET',
      // Как в orders.sync.service: заголовок Api-Key
      headers: { 'Api-Key': apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
      agent,
    });
    if (!response.ok) {
      const t = await response.text().catch(() => '');
      const err = new Error(`Ошибка API Yandex campaigns: ${response.status} ${t.substring(0, 300)}`);
      err.statusCode = response.status === 401 || response.status === 403 ? 400 : response.status;
      throw err;
    }
    const data = await response.json();
    await this._cacheSet({
      cache_type: 'yandex',
      cache_key: this._integrationCacheKey('campaigns', scope),
      cache_value: data,
      ttl_ms: 6 * 60 * 60 * 1000
    });
    return data;
  }

  /**
   * Yandex Market: FBS-склады кабинета (POST /v2/businesses/{businessId}/warehouses).
   * id здесь совпадает с «ID склада» в личном кабинете (не с campaignId и не с «ID магазина»).
   */
  async getYandexWarehouses(opts = {}) {
    const scope = this._normalizeIntegrationScope(opts);
    const config = await this.getMarketplaceConfig('yandex', scope);
    const apiKey = this._normalizeYandexApiKey(config?.api_key);
    if (!apiKey) {
      const err = new Error('Yandex Market не настроен (api_key)');
      err.statusCode = 400;
      throw err;
    }

    const cached = await this._cacheGet({
      cache_type: 'yandex',
      cache_key: this._integrationCacheKey('warehouses_fbs', scope)
    });
    if (cached) return cached;

    const campaignsData = await this.getYandexCampaigns(scope);
    const campaigns = Array.isArray(campaignsData?.campaigns)
      ? campaignsData.campaigns
      : Array.isArray(campaignsData?.result?.campaigns)
        ? campaignsData.result.campaigns
        : [];
    const campaignIds = campaigns
      .map((c) => Number(c.id ?? c.campaignId))
      .filter((n) => Number.isFinite(n) && n > 0);
    const businessIds = [
      ...new Set(
        campaigns
          .map((c) => Number(c.business?.id ?? c.businessId))
          .filter((n) => Number.isFinite(n) && n > 0)
      ),
    ];
    if (businessIds.length === 0) {
      const fallbackBiz = Number(config?.business_id ?? config?.businessId);
      if (Number.isFinite(fallbackBiz) && fallbackBiz > 0) businessIds.push(fallbackBiz);
    }

    const agent = getYandexHttpsAgent();
    const warehouses = [];
    const seen = new Set();
    for (const businessId of businessIds) {
      const response = await fetch(
        `https://api.partner.market.yandex.ru/v2/businesses/${encodeURIComponent(businessId)}/warehouses`,
        {
          method: 'POST',
          headers: {
            'Api-Key': apiKey,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(campaignIds.length ? { campaignIds } : {}),
          agent,
        }
      );
      if (!response.ok) {
        const t = await response.text().catch(() => '');
        const err = new Error(`Ошибка API Yandex warehouses: ${response.status} ${t.substring(0, 300)}`);
        err.statusCode = response.status === 401 || response.status === 403 ? 400 : response.status;
        throw err;
      }
      const data = await response.json().catch(() => ({}));
      const list = data?.result?.warehouses ?? data?.warehouses ?? [];
      for (const w of Array.isArray(list) ? list : []) {
        const id = w?.id != null ? String(w.id).trim() : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        warehouses.push({
          id,
          name: String(w.name ?? '').trim(),
          campaignId:
            w.campaignId != null || w.campaign_id != null
              ? String(w.campaignId ?? w.campaign_id).trim()
              : '',
          express: Boolean(w.express),
        });
      }
    }

    const out = { warehouses };
    await this._cacheSet({
      cache_type: 'yandex',
      cache_key: this._integrationCacheKey('warehouses_fbs', scope),
      cache_value: out,
      ttl_ms: 6 * 60 * 60 * 1000
    });
    return out;
  }

  /**
   * WB Content API: POST запрос с Authorization.
   * @private
   * @param {string} path
   * @param {object} body
   * @param {{ profileId?: number|string|null }} [opts] — интеграция WB по аккаунту (multi-tenant)
   */
  async _wbContentApiPost(path, body, opts = {}) {
    const profileId = opts.profileId ?? opts.profile_id ?? null;
    const organizationId = opts.organizationId ?? opts.organization_id ?? null;
    const config =
      opts.wbOverride && typeof opts.wbOverride === 'object'
        ? opts.wbOverride
        : await this.getMarketplaceConfig('wildberries', {
            ...(profileId != null && profileId !== '' ? { profileId } : {}),
            ...(organizationId != null && organizationId !== '' ? { organizationId } : {})
          });
    if (!config || !config.api_key) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }
    const apiKey = this._normalizeWbToken(config.api_key);
    if (!apiKey) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }
    const url = path.startsWith('http') ? path : `https://content-api.wildberries.ru${path.startsWith('/') ? path : '/' + path}`;
    let response;
    try {
      // Content API на первом запросе часто холодный; 8s давало ложный «товар не найден»
      const fetchWithTimeout = async (init, timeoutMs = 25000) => {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), timeoutMs);
        try {
          return await fetch(url, { ...(init || {}), signal: controller.signal });
        } finally {
          clearTimeout(t);
        }
      };
      response = await fetchWithTimeout({
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(body)
      });
    } catch (e) {
      if (e?.name === 'AbortError') {
        throw new Error('Wildberries Content API: таймаут (проверьте сеть/доступ к API).');
      }
      throw new Error('Не удалось связаться с API Wildberries. Проверьте интернет и настройки интеграции.');
    }
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      // Важно: 401 от WB (истёк access token) НЕ должен разлогинивать пользователя в нашем приложении.
      // Поэтому возвращаем прикладную ошибку 400 с понятным сообщением.
      if (response.status === 401) {
        let detail = '';
        let requestId = '';
        let origin = '';
        let title = '';
        try {
          const j = JSON.parse(errorText);
          detail = j?.detail || j?.message || '';
          requestId = j?.requestId || j?.request_id || '';
          origin = j?.origin || '';
          title = j?.title || '';
        } catch (_) {
          detail = errorText || '';
        }
        const diag = [
          title ? `title=${title}` : '',
          origin ? `origin=${origin}` : '',
          requestId ? `requestId=${requestId}` : '',
        ].filter(Boolean).join(', ');
        const msg = (detail && String(detail).toLowerCase().includes('access token expired'))
          ? `Wildberries: API не принимает токен (в ответе: access token expired). ${diag ? `(${diag}) ` : ''}Проверьте, что это токен нужного типа и для нужного кабинета, и вставлен без пробелов. При необходимости перевыпустите токен в ЛК WB → Доступ к API.`
          : `Wildberries: не авторизовано (проверьте токен API в настройках интеграции). ${diag ? `(${diag})` : ''}`.trim();
        const expired = detail && String(detail).toLowerCase().includes('access token expired');
        await addRuntimeNotification({
          type: 'marketplace_api_error',
          severity: 'error',
          source: 'wb.content-api',
          marketplace: 'wildberries',
          title: expired ? 'WB: токен истёк (access token expired)' : 'WB: ошибка авторизации (401)',
          message: expired
            ? `Wildberries вернул "access token expired". Перевыпустите токен в ЛК WB → Доступ к API. ${diag ? `Диагностика: ${diag}` : ''}`.trim()
            : `Wildberries вернул 401 Unauthorized. Проверьте токен API WB в интеграции. ${diag ? `Диагностика: ${diag}` : ''}`.trim()
        });
        const err = new Error(msg);
        err.statusCode = 400;
        throw err;
      }
      const err = new Error(`Ошибка API Wildberries: ${response.status}${errorText ? ' - ' + errorText.substring(0, 300) : ''}`);
      err.statusCode = response.status >= 400 && response.status < 600 ? 502 : 500;
      throw err;
    }
    return response.json();
  }

  /**
   * WB Content API: GET запрос с Authorization.
   * @private
   * @param {string} path
   * @param {{ profileId?: number|string|null, organizationId?: number|string|null, wbOverride?: object }} [opts]
   */
  async _wbContentApiGet(path, opts = {}) {
    const profileId = opts.profileId ?? opts.profile_id ?? null;
    const organizationId = opts.organizationId ?? opts.organization_id ?? null;
    const config =
      opts.wbOverride && typeof opts.wbOverride === 'object'
        ? opts.wbOverride
        : await this.getMarketplaceConfig('wildberries', {
            ...(profileId != null && profileId !== '' ? { profileId } : {}),
            ...(organizationId != null && organizationId !== '' ? { organizationId } : {})
          });
    if (!config || !config.api_key) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }
    const apiKey = this._normalizeWbToken(config.api_key);
    if (!apiKey) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }
    const url = path.startsWith('http') ? path : `https://content-api.wildberries.ru${path.startsWith('/') ? path : '/' + path}`;
    let response;
    try {
      const fetchWithTimeout = async (init, timeoutMs = 25000) => {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), timeoutMs);
        try {
          return await fetch(url, { ...(init || {}), signal: controller.signal });
        } finally {
          clearTimeout(t);
        }
      };
      response = await fetchWithTimeout({
        method: 'GET',
        headers: {
          'Accept': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        }
      }, opts.timeoutMs || 25000);
    } catch (e) {
      if (e?.name === 'AbortError') {
        throw new Error('Wildberries Content API: таймаут (проверьте сеть/доступ к API).');
      }
      throw new Error('Не удалось связаться с API Wildberries. Проверьте интернет и настройки интеграции.');
    }
    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      if (response.status === 401) {
        const detail = String(errorText || '');
        const expired = detail.toLowerCase().includes('access token expired');
        await addRuntimeNotification({
          type: 'marketplace_api_error',
          severity: 'error',
          source: 'wb.content-api',
          marketplace: 'wildberries',
          title: expired ? 'WB: токен истёк (access token expired)' : 'WB: ошибка авторизации (401)',
          message: expired
            ? 'Wildberries вернул "access token expired". Перевыпустите токен в ЛК WB → Доступ к API.'
            : 'Wildberries вернул 401 Unauthorized. Проверьте токен API WB в интеграции.'
        });
        const err = new Error('Wildberries: не авторизовано (проверьте токен API в настройках интеграции).');
        err.statusCode = 400;
        throw err;
      }
      const err = new Error(`Ошибка API Wildberries: ${response.status}${errorText ? ' - ' + errorText.substring(0, 300) : ''}`);
      err.statusCode = response.status === 404 ? 404 : (response.status >= 400 && response.status < 600 ? 502 : 500);
      throw err;
    }
    return response.json();
  }

  /**
   * Характеристики категории WB (атрибуты для заполнения карточки).
   * Используем кэш в cache_entries.
   * Endpoint WB: GET /content/v2/object/charcs/{subjectId} (контент API, subjectId в path)
   * @param {string|number} subject_id
   * @param {{ forceRefresh?: boolean }} [opts]
   */
  async getWildberriesCategoryAttributes(subject_id, opts = {}) {
    const subjectIdNum = Number(subject_id) || 0;
    if (subjectIdNum <= 0) {
      const err = new Error('Укажите subject_id (ID категории WB / subjectID).');
      err.statusCode = 400;
      throw err;
    }

    const forceRefresh = this._isTruthy(opts.forceRefresh || opts.force_refresh || opts.force);
    const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 дней
    const cache_type = 'mp_attributes';
    const cache_key = `wb:${subjectIdNum}`;

    if (!forceRefresh) {
      const cached = await this._cacheGet({ cache_type, cache_key });
      if (Array.isArray(cached)) return cached;
    }

    let data;
    try {
      data = await this._wbContentApiGet(`/content/v2/object/charcs/${subjectIdNum}`, opts);
    } catch (e) {
      if (e?.statusCode === 404) {
        logger.debug('[Integrations Service] WB charcs 404 for subjectId, returning empty list', { subjectId: subjectIdNum });
        const empty = [];
        await this._cacheSet({ cache_type, cache_key, cache_value: empty, ttl_ms: CACHE_TTL_MS }).catch(() => {});
        return empty;
      }
      throw e;
    }
    // Форматы:
    // - { data: [...] }
    // - [...]
    const list = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.result) ? data.result : []));
    const normalized = Array.isArray(list) ? list : [];

    await this._cacheSet({ cache_type, cache_key, cache_value: normalized, ttl_ms: CACHE_TTL_MS }).catch((e) => {
      logger.warn('[Integrations Service] Failed to cache WB category attributes', { cache_key, err: e?.message });
    });

    return normalized;
  }

  async _findErpWbBrandAliases(q) {
    const s = String(q || '').trim();
    if (s.length < 1) return [];
    try {
      const r = await query(
        `SELECT name FROM (
           SELECT TRIM(bmm.mp_brand_name) AS name
           FROM brand_marketplace_mappings bmm
           WHERE bmm.marketplace = 'wb'
             AND bmm.mp_brand_name IS NOT NULL
             AND LOWER(TRIM(bmm.mp_brand_name)) LIKE LOWER($1)
           UNION
           SELECT TRIM(bmm.mp_brand_name)
           FROM brands b
           JOIN brand_marketplace_mappings bmm
             ON bmm.brand_id = b.id AND bmm.marketplace = 'wb'
           WHERE LOWER(TRIM(b.name)) = LOWER($2)
             AND bmm.mp_brand_name IS NOT NULL
           UNION
           SELECT TRIM(p.mp_wb_brand)
           FROM products p
           WHERE p.mp_wb_brand IS NOT NULL
             AND LOWER(TRIM(p.mp_wb_brand)) = LOWER($2)
         ) t
         WHERE name IS NOT NULL AND name <> ''
         LIMIT 40`,
        [`%${s.replace(/%/g, '')}%`, s]
      );
      return (r.rows || []).map((row) => ({ name: String(row.name).trim(), id: null }));
    } catch (e) {
      logger.debug('[WB brands] ERP aliases failed', e?.message);
      return [];
    }
  }

  /**
   * Коды ТН ВЭД, разрешённые WB для предмета.
   * GET /content/v2/directory/tnved?subjectID=&search=
   * @returns {Promise<Array<{ tnved: string, isKiz: boolean }>>}
   */
  async getWildberriesTnVedCodes(subjectId, search = '', opts = {}) {
    const subjectIdNum = Number(subjectId) || 0;
    if (subjectIdNum <= 0) throw new Error('Для запроса ТН ВЭД WB нужен subjectID предмета');
    const qs = new URLSearchParams({ subjectID: String(subjectIdNum), locale: 'ru' });
    const s = String(search || '').replace(/\D/g, '');
    if (s) qs.set('search', s);
    const data = await this._wbContentApiGet(`/content/v2/directory/tnved?${qs.toString()}`, opts);
    const list = Array.isArray(data?.data) ? data.data : [];
    return list
      .map((x) => ({ tnved: String(x?.tnved ?? '').replace(/\D/g, ''), isKiz: x?.isKiz === true }))
      .filter((x) => x.tnved);
  }

  /**
   * Живой поиск в API справочника WB (без локального кэша).
   * @returns {Promise<Array<{ name: string, id: string|null }>>}
   */
  async fetchWildberriesBrandsFromApi(opts = {}) {
    const q = String(opts.q ?? opts.pattern ?? opts.name ?? '').trim();
    const subjectId = Number(opts.subjectId ?? opts.subject_id ?? 0) || 0;
    const merged = [];
    const pushAll = (items) => {
      for (const b of items || []) {
        if (b?.name) merged.push(b);
      }
    };

    const queries = [];
    if (q.length >= 1) queries.push(q);
    if (opts.tryCaseVariants && q.length >= 1 && q.toUpperCase() !== q) {
      queries.push(q.toUpperCase());
    }

    for (const queryText of queries) {
      for (const param of ['pattern', 'name']) {
        try {
          const data = await this._wbContentApiGet(
            `/content/v2/directory/brands?${param}=${encodeURIComponent(queryText)}`,
            opts
          );
          pushAll(normalizeWbBrandEntries(data));
        } catch (e) {
          logger.debug('[WB brands] directory search failed', { param, err: e?.message });
        }
      }
    }
    if (q.length >= 1 && opts.skipErpAliases !== true) {
      pushAll(await this._findErpWbBrandAliases(q));
    }

    if (subjectId > 0 && merged.length < 3) {
      try {
        const qs = new URLSearchParams({ subjectId: String(subjectId) });
        const data = await this._wbContentApiGet(`/api/content/v1/brands?${qs.toString()}`, opts);
        pushAll(normalizeWbBrandEntries(data));
      } catch (e) {
        logger.debug('[WB brands] subject list failed', e?.message);
      }
    }

    return rankWbBrands(normalizeWbBrandEntries(merged), q);
  }

  /**
   * Справочник брендов WB: локальная копия + живой API (Miles → MILES).
   */
  async getWildberriesBrands(opts = {}) {
    const { searchMarketplaceBrands } = await import('./marketplaceBrandDirectory.service.js');
    return searchMarketplaceBrands({ marketplace: 'wb', ...opts });
  }

  _normalizeWbListCard(card, nmIdFallback = null) {
    if (!card || typeof card !== 'object') return null;
    const nm = card.nmID ?? card.nmId ?? nmIdFallback;
    return {
      ...card,
      nmId: nm,
      vendorCode: card.vendorCode ?? card.vendor_code ?? null,
      title: card.title ?? card.name ?? card.object ?? null,
      brand: card.brand ?? null,
      description: card.description ?? card.descriptionRu ?? null,
      raw: card
    };
  }

  /**
   * Карточка из list API (textSearch / обход каталога), когда filter nmID отдаёт пусто или чужие nmId.
   */
  async _wbFindListCardByNmId(nmId, scope = {}) {
    const wantNm = Number(nmId);
    const wantStr = String(nmId);
    const match = (c) => {
      const n = c?.nmID ?? c?.nmId;
      if (n == null) return false;
      return Number(n) === wantNm || String(n) === wantStr;
    };

    let cursor = { limit: 100 };
    for (let page = 0; page < 3; page += 1) {
      const body = {
        settings: {
          sort: { ascending: true },
          cursor,
          filter: { withPhoto: -1, textSearch: wantStr }
        }
      };
      try {
        const data = await this._wbContentApiPost('/content/v2/get/cards/list', body, scope);
        const cards = data?.cards ?? data?.data?.cards ?? data?.result?.cards ?? [];
        const hit = Array.isArray(cards) ? cards.find(match) : null;
        if (hit) return hit;
        const next = data?.cursor;
        if (!next?.updatedAt || next?.nmID == null || !Array.isArray(cards) || cards.length < cursor.limit) {
          break;
        }
        cursor = { limit: cursor.limit, updatedAt: next.updatedAt, nmID: next.nmID };
      } catch {
        break;
      }
    }

    cursor = { limit: 100 };
    let scanned = 0;
    const maxScan = 800;
    while (scanned < maxScan) {
      const body = {
        settings: {
          sort: { ascending: true },
          cursor,
          filter: { withPhoto: -1 }
        }
      };
      let data;
      try {
        data = await this._wbContentApiPost('/content/v2/get/cards/list', body, scope);
      } catch {
        break;
      }
      const cards = data?.cards ?? data?.data?.cards ?? data?.result?.cards ?? [];
      if (!Array.isArray(cards) || cards.length === 0) break;
      for (const c of cards) {
        const n = c?.nmID ?? c?.nmId;
        if (n == null) continue;
        scanned += 1;
        if (match(c)) return c;
      }
      const next = data?.cursor;
      if (!next?.updatedAt || next?.nmID == null) break;
      if (cards.length < cursor.limit) break;
      cursor = { limit: cursor.limit, updatedAt: next.updatedAt, nmID: next.nmID };
    }
    return null;
  }

  /**
   * Получить карточку товара Wildberries по nmId (номенклатура).
   * WB Content API: POST /content/v2/get/cards/list
   * @param {{ nm_id: number|string, vendor_code?: string, profileId?: number|string|null }} params
   * @returns {Promise<object|null>}
   */
  async getWildberriesProductInfo(params = {}) {
    const nmId = params.nm_id != null ? Number(params.nm_id) : null;
    const profileId = params.profileId ?? params.profile_id ?? null;
    const organizationId = params.organizationId ?? params.organization_id ?? null;
    if (!nmId || nmId <= 0) {
      const err = new Error('Укажите nm_id (ID номенклатуры Wildberries).');
      err.statusCode = 400;
      throw err;
    }
    let wbOverride = params.wbOverride ?? null;
    if (
      (!wbOverride || typeof wbOverride !== 'object' || !(wbOverride.api_key || wbOverride.apiKey)) &&
      organizationId != null &&
      organizationId !== ''
    ) {
      wbOverride = await this.getMarketplaceConfig('wildberries', {
        organizationId,
        profileId
      });
    }
    const scope = { profileId, organizationId, wbOverride };
    const wantNm = Number(nmId);
    let first = null;
    try {
      const body = {
        settings: {
          cursor: { limit: 100 },
          filter: { withPhoto: -1, nmID: [nmId] }
        }
      };
      const data = await this._wbContentApiPost('/content/v2/get/cards/list', body, scope);
      const cards = data?.cards ?? data?.data?.cards ?? data?.result?.cards ?? [];
      if (Array.isArray(cards) && cards.length > 0) {
        first =
          cards.find((c) => Number(c?.nmID ?? c?.nmId) === wantNm) ||
          cards.find((c) => String(c?.nmID ?? c?.nmId) === String(nmId)) ||
          null;
      }
    } catch {
      first = null;
    }
    // Фильтр nmID у WB часто пустой. Если есть vendorCode — ищем по нему сразу,
    // не сканируя весь каталог (иначе первый клик «связи» ловит таймаут/404).
    if (!first) {
      const vc = params.vendor_code ?? params.vendorCode;
      if (vc != null && String(vc).trim() !== '') {
        const byVc = await this.getWildberriesProductByVendorCode(String(vc).trim(), {
          ...scope,
          // Без полного скана: textSearch обычно достаточно; иначе ниже будет nm-scan
          skipCatalogScan: true,
        });
        if (byVc?.nmId != null && Number(byVc.nmId) === wantNm) {
          return this._normalizeWbListCard(
            { nmID: byVc.nmId, nmId: byVc.nmId, vendorCode: byVc.vendorCode },
            nmId
          );
        }
      }
    }
    if (!first) {
      first = await this._wbFindListCardByNmId(nmId, scope);
    }
    if (!first) {
      const vc = params.vendor_code ?? params.vendorCode;
      if (vc != null && String(vc).trim() !== '') {
        const byVc = await this.getWildberriesProductByVendorCode(String(vc).trim(), scope);
        if (byVc?.nmId != null && Number(byVc.nmId) === wantNm) {
          first = { nmID: byVc.nmId, nmId: byVc.nmId, vendorCode: byVc.vendorCode };
        }
      }
    }
    return this._normalizeWbListCard(first, nmId);
  }

  /**
   * Артикулы продавца (vendorCode) по списку nmId — обход каталога Content API.
   * Фильтр nmID в list API часто отдаёт чужие карточки, поэтому ищем по пагинации и textSearch.
   * @param {(number|string)[]} nmIds
   * @param {number|string|null|{ profileId?: number|string|null, organizationId?: number|string|null }} profileIdOrScope
   * @param {number|string|null} [organizationId]
   * @returns {Promise<Map<string, string>>} ключ — nmId строкой, значение — vendorCode
   */
  async getWildberriesVendorCodeMapByNmIds(nmIds, profileIdOrScope = null, organizationId = null) {
    const map = new Map();
    const scope =
      profileIdOrScope != null && typeof profileIdOrScope === 'object'
        ? {
            profileId: profileIdOrScope.profileId ?? profileIdOrScope.profile_id ?? null,
            organizationId: profileIdOrScope.organizationId ?? profileIdOrScope.organization_id ?? null,
          }
        : { profileId: profileIdOrScope, organizationId };
    const needed = new Set(
      (nmIds || [])
        .map((x) => (x != null ? String(x).trim() : ''))
        .filter((s) => s !== '' && /^\d+$/.test(s))
    );
    if (needed.size === 0) return map;

    const putVendor = (nmRaw, card) => {
      const nm = nmRaw != null ? String(nmRaw).trim() : '';
      if (!nm || !needed.has(nm) || map.has(nm)) return;
      const codes = this._wbCardVendorCodes(card);
      const vc = codes[0] ?? card?.vendorCode ?? card?.vendor_code ?? null;
      if (vc != null && String(vc).trim() !== '') {
        map.set(nm, String(vc).trim());
      }
    };

    let cursor = { limit: 100 };
    for (let page = 0; page < 40 && map.size < needed.size; page += 1) {
      const body = {
        settings: {
          sort: { ascending: true },
          cursor,
          filter: { withPhoto: -1 },
        },
      };
      try {
        const data = await this._wbContentApiPost('/content/v2/get/cards/list', body, scope);
        const cards = data?.cards ?? data?.data?.cards ?? data?.result?.cards ?? [];
        if (!Array.isArray(cards) || cards.length === 0) break;
        for (const c of cards) {
          putVendor(c?.nmID ?? c?.nmId, c);
        }
        const next = data?.cursor;
        if (!next?.updatedAt || next?.nmID == null || cards.length < cursor.limit) break;
        cursor = { limit: cursor.limit, updatedAt: next.updatedAt, nmID: next.nmID };
      } catch (e) {
        logger.warn('[Integrations Service] WB vendorCode catalog scan failed:', e?.message || e);
        break;
      }
    }

    const stillMissing = [...needed].filter((n) => !map.has(n));
    for (const nm of stillMissing.slice(0, 40)) {
      try {
        const card = await this._wbFindListCardByNmId(nm, scope);
        if (card) putVendor(nm, card);
      } catch (e) {
        logger.warn(`[Integrations Service] WB vendorCode by nmId ${nm}:`, e?.message || e);
      }
    }

    return map;
  }

  /**
   * Все vendorCode из карточки WB (корень и variants).
   * @param {object} card
   * @returns {string[]}
   */
  _wbCardVendorCodes(card) {
    const out = [];
    const push = (v) => {
      const s = v != null ? String(v).trim() : '';
      if (s) out.push(s);
    };
    if (!card || typeof card !== 'object') return out;
    push(card.vendorCode);
    push(card.vendor_code);
    if (Array.isArray(card.variants)) {
      for (const v of card.variants) {
        push(v?.vendorCode);
        push(v?.vendor_code);
      }
    }
    return out;
  }

  _wbNormVendor(s) {
    return normWbVendorCode(s);
  }

  _sanitizeWbVendorCode(s) {
    return sanitizeWbVendorCode(s);
  }

  /**
   * Карточка WB по артикулу продавца (vendorCode) через textSearch в Content API.
   * @param {string} vendorCode
   * @param {{ profileId?: number|string|null, organizationId?: number|string|null, wbOverride?: object }} [opts]
   */
  async getWildberriesProductByVendorCode(vendorCode, opts = {}) {
    const vc = sanitizeWbVendorCode(vendorCode);
    if (!vc) {
      const err = new Error('Укажите артикул продавца (vendorCode).');
      err.statusCode = 400;
      throw err;
    }
    const want = this._wbNormVendor(vc);
    const scope = {
      profileId: opts.profileId ?? opts.profile_id ?? null,
      organizationId: opts.organizationId ?? opts.organization_id ?? null,
      wbOverride: opts.wbOverride
    };

    const searchTexts = [
      ...new Set(
        [vc, vc.toUpperCase(), vc.toLowerCase(), vc.replace(/-/g, '')].filter(Boolean)
      )
    ];

    const verifyNmId = async (nm, listCard = null) => {
      if (nm == null) return null;
      // textSearch уже отдал карточку с нужным vendor — не дергаем снова Content API
      if (listCard && this._wbCardVendorCodes(listCard).some((c) => this._wbNormVendor(c) === want)) {
        return {
          nmId: Number(listCard?.nmID ?? listCard?.nmId ?? nm),
          vendorCode: String(
            this._wbCardVendorCodes(listCard).find((c) => this._wbNormVendor(c) === want) || vc
          ).trim(),
        };
      }
      let full = null;
      try {
        full = await this.getWildberriesProductInfo({ nm_id: nm, vendor_code: vc, ...scope });
      } catch {
        full = null;
      }
      const codes = [
        ...(full ? this._wbCardVendorCodes(full) : []),
        ...(listCard ? this._wbCardVendorCodes(listCard) : []),
      ];
      if (!codes.some((c) => this._wbNormVendor(c) === want)) return null;
      const matched = codes.find((c) => this._wbNormVendor(c) === want) || vc;
      return {
        nmId: Number(full?.nmId ?? full?.nmID ?? listCard?.nmID ?? listCard?.nmId ?? nm),
        vendorCode: String(matched).trim()
      };
    };

    const seenNm = new Set();
    const MAX_PAGES = 3;
    const MAX_VERIFY = 40;

    const scanAllCards = async (maxCards = 2000) => {
      let cursor = { limit: 100 };
      let scanned = 0;
      while (scanned < maxCards) {
        const body = {
          settings: {
            sort: { ascending: true },
            cursor,
            filter: { withPhoto: -1 }
          }
        };
        let data;
        try {
          data = await this._wbContentApiPost('/content/v2/get/cards/list', body, scope);
        } catch {
          break;
        }
        const cards = data?.cards ?? data?.data?.cards ?? data?.result?.cards ?? [];
        if (!Array.isArray(cards) || cards.length === 0) break;
        for (const c of cards) {
          const nm = c?.nmID ?? c?.nmId;
          if (nm == null) continue;
          const key = String(nm);
          if (seenNm.has(key)) continue;
          seenNm.add(key);
          scanned += 1;
          if (!this._wbCardVendorCodes(c).some((code) => this._wbNormVendor(code) === want)) continue;
          const hit = await verifyNmId(nm, c);
          if (hit) return hit;
        }
        const next = data?.cursor;
        if (!next?.updatedAt || next?.nmID == null) break;
        if (cards.length < cursor.limit) break;
        cursor = { limit: cursor.limit, updatedAt: next.updatedAt, nmID: next.nmID };
      }
      return null;
    };

    for (const searchText of searchTexts) {
      let cursor = { limit: 100 };
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const body = {
          settings: {
            sort: { ascending: true },
            cursor,
            filter: { withPhoto: -1, textSearch: searchText }
          }
        };
        let data;
        try {
          data = await this._wbContentApiPost('/content/v2/get/cards/list', body, scope);
        } catch {
          break;
        }
        const cards = data?.cards ?? data?.data?.cards ?? data?.result?.cards ?? [];
        if (!Array.isArray(cards) || cards.length === 0) break;

        for (const c of cards) {
          const nm = c?.nmID ?? c?.nmId;
          if (nm == null) continue;
          const key = String(nm);
          if (seenNm.has(key)) continue;
          seenNm.add(key);
          // Сначала дешёвая проверка по ответу textSearch — не тратим лимит verify на чужие карточки
          if (!this._wbCardVendorCodes(c).some((code) => this._wbNormVendor(code) === want)) {
            continue;
          }
          const hit = await verifyNmId(nm, c);
          if (hit) return hit;
          if (seenNm.size >= MAX_VERIFY) break;
        }

        const next = data?.cursor;
        if (!next?.updatedAt || next?.nmID == null) break;
        if (cards.length < cursor.limit) break;
        cursor = {
          limit: cursor.limit,
          updatedAt: next.updatedAt,
          nmID: next.nmID
        };
      }
    }

    if (opts.skipCatalogScan) return null;
    return scanAllCards(2000);
  }

  /**
   * nmId только что созданной карточки: свежие cards/list (новые сверху), без полного скана каталога.
   * textSearch после upload часто пустой несколько десятков секунд.
   */
  async findRecentWildberriesNmIdByVendorCode(vendorCode, opts = {}) {
    const vc = sanitizeWbVendorCode(vendorCode);
    if (!vc) return null;
    const want = this._wbNormVendor(vc);
    const scope = {
      profileId: opts.profileId ?? opts.profile_id ?? null,
      organizationId: opts.organizationId ?? opts.organization_id ?? null,
      wbOverride: opts.wbOverride,
    };
    const pages = Number(opts.pages) > 0 ? Number(opts.pages) : 3;
    const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 100;
    let cursor = { limit };
    for (let page = 0; page < pages; page += 1) {
      let data;
      try {
        data = await this._wbContentApiPost(
          '/content/v2/get/cards/list',
          {
            settings: {
              sort: { ascending: false },
              cursor,
              filter: { withPhoto: -1 },
            },
          },
          scope
        );
      } catch {
        break;
      }
      const cards = data?.cards ?? data?.data?.cards ?? data?.result?.cards ?? [];
      if (!Array.isArray(cards) || cards.length === 0) break;
      for (const c of cards) {
        if (!this._wbCardVendorCodes(c).some((code) => this._wbNormVendor(code) === want)) continue;
        const nm = Number(c?.nmID ?? c?.nmId ?? c?.nm_id);
        if (Number.isFinite(nm) && nm >= 1) return nm;
      }
      const next = data?.cursor;
      if (!next?.updatedAt || next?.nmID == null) break;
      if (cards.length < limit) break;
      cursor = { limit, updatedAt: next.updatedAt, nmID: next.nmID };
    }
    return null;
  }

  /**
   * Запрос offer-mappings Яндекс.Маркета по offerId.
   * @returns {Promise<object|null>} элемент offerMappings или null
   */
  async _fetchYandexOfferMappingHit(offerId, opts = {}) {
    const oid = offerId != null ? String(offerId).trim() : '';
    if (!oid) {
      const err = new Error('Укажите offerId.');
      err.statusCode = 400;
      throw err;
    }
    const ctx = await this._resolveYandexBusinessApiContext(opts);
    const fetch = (await import('node-fetch')).default;
    const agent = getYandexHttpsAgent();
    const url = `https://api.partner.market.yandex.ru/v2/businesses/${encodeURIComponent(String(ctx.businessId))}/offer-mappings`;
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Api-Key': ctx.apiKey
        },
        body: JSON.stringify({ offerIds: [oid] }),
        ...(agent ? { agent } : {})
      });
    } catch (e) {
      throw new Error(`Яндекс.Маркет: не удалось запросить offer-mappings. ${formatYandexNetworkError(e)}`);
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      let msg = `Яндекс.Маркет API ${response.status}`;
      try {
        const j = JSON.parse(text);
        if (j?.errors?.[0]?.message) msg += `: ${j.errors[0].message}`;
        else if (j?.message) msg += `: ${j.message}`;
      } catch (_) {
        if (text) msg += `: ${text.substring(0, 200)}`;
      }
      const err = new Error(msg);
      err.statusCode = response.status >= 400 && response.status < 500 ? response.status : 502;
      throw err;
    }
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      data = {};
    }
    const mappings =
      data?.result?.offerMappings ??
      data?.offerMappings ??
      data?.result?.mappings ??
      [];
    const list = Array.isArray(mappings) ? mappings : [];
    return list.find((m) => String(m?.offer?.offerId ?? m?.offerId ?? '').trim() === oid) || list[0] || null;
  }

  /**
   * Категорийные характеристики карточки — POST /offer-cards (в offer-mappings их нет).
   * @returns {Promise<object[]>}
   */
  async fetchYandexOfferCardsByOfferIds(offerIds, opts = {}) {
    const ids = [...new Set((Array.isArray(offerIds) ? offerIds : [offerIds]).map((x) => String(x || '').trim()).filter(Boolean))];
    if (!ids.length) return [];
    const ctx = opts.apiKey && opts.businessId
      ? { apiKey: opts.apiKey, businessId: opts.businessId }
      : await this._resolveYandexBusinessApiContext(opts);
    const fetch = (await import('node-fetch')).default;
    const agent = getYandexHttpsAgent();
    const url = `https://api.partner.market.yandex.ru/v2/businesses/${encodeURIComponent(String(ctx.businessId))}/offer-cards`;
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Api-Key': ctx.apiKey
        },
        body: JSON.stringify({ offerIds: ids }),
        ...(agent ? { agent } : {})
      });
    } catch (e) {
      logger.warn('[YM] offer-cards network error:', formatYandexNetworkError(e));
      return [];
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      logger.warn('[YM] offer-cards HTTP', response.status, text?.substring?.(0, 200));
      return [];
    }
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      return [];
    }
    const cards =
      data?.result?.offerCards ??
      data?.offerCards ??
      data?.result?.cards ??
      [];
    return Array.isArray(cards) ? cards : [];
  }

  /**
   * Категорийные характеристики карточки — POST /offer-cards (в offer-mappings их нет).
   * @returns {Promise<object|null>} элемент offerCards
   */
  async _fetchYandexOfferCardHit(offerId, opts = {}) {
    const oid = offerId != null ? String(offerId).trim() : '';
    if (!oid) return null;
    const list = await this.fetchYandexOfferCardsByOfferIds([oid], opts);
    return list.find((c) => String(c?.offerId ?? '').trim() === oid) || list[0] || null;
  }

  /**
   * @param {{ profileId?: number|string|null, organizationId?: number|string|null }} opts
   * @returns {Promise<{ apiKey: string, businessId: number }>}
   */
  async _resolveYandexBusinessApiContext(opts = {}) {
    const cfg = await this.getMarketplaceConfig('yandex', {
      profileId: opts.profileId ?? opts.profile_id ?? null,
      organizationId: opts.organizationId ?? opts.organization_id ?? null
    });
    const apiKey = this._normalizeYandexApiKey(cfg?.api_key ?? cfg?.apiKey);
    if (!apiKey) {
      const err = new Error('Api-Key Яндекс.Маркета не настроен для организации.');
      err.statusCode = 400;
      throw err;
    }
    let businessId = cfg?.business_id ?? cfg?.businessId ?? null;
    const campaignId = cfg?.campaign_id ?? cfg?.campaignId ?? null;
    if ((businessId == null || businessId === '') && campaignId != null && String(campaignId).trim() !== '') {
      try {
        const meta = await this._fetchYandexCampaignSnapshot(campaignId, apiKey);
        businessId = meta?.businessId ?? businessId;
      } catch (_) {
        /* ignore */
      }
    }
    const bid = businessId != null ? Number(businessId) : NaN;
    if (!Number.isFinite(bid) || bid < 1) {
      const err = new Error('Укажите business_id в кабинете Яндекс.Маркета организации.');
      err.statusCode = 400;
      throw err;
    }
    return { apiKey, businessId: bid };
  }

  /**
   * Предложение Яндекс.Маркета по offerId (артикул ERP) через offer-mappings.
   * @param {string} offerId
   * @param {{ profileId?: number|string|null, organizationId?: number|string|null }} [opts]
   */
  async getYandexOfferByOfferId(offerId, opts = {}) {
    const hit = await this._fetchYandexOfferMappingHit(offerId, opts);
    if (!hit) return null;
    const oid = offerId != null ? String(offerId).trim() : '';
    const resolvedOfferId = String(hit?.offer?.offerId ?? hit?.offerId ?? oid).trim();
    const shopSku = hit?.offer?.shopSku ?? hit?.shopSku ?? null;
    const commodityCodes = hit?.offer?.commodityCodes ?? hit?.commodityCodes;
    return {
      offerId: resolvedOfferId,
      shopSku: shopSku != null ? String(shopSku).trim() : null,
      commodityCodes: Array.isArray(commodityCodes) ? commodityCodes : [],
    };
  }

  /**
   * Сгенерировать штрихкоды Маркета для офферов без GTIN.
   * POST /v1/businesses/{businessId}/offer-mappings/barcodes/generate
   */
  async generateYandexOfferBarcodes(offerIds, opts = {}) {
    const ids = (Array.isArray(offerIds) ? offerIds : [offerIds])
      .map((x) => String(x || '').trim())
      .filter(Boolean);
    if (!ids.length) {
      const err = new Error('Укажите offerId для генерации штрихкодов Яндекс.Маркета.');
      err.statusCode = 400;
      throw err;
    }
    const ctx = await this._resolveYandexBusinessApiContext(opts);
    const fetch = (await import('node-fetch')).default;
    const agent = getYandexHttpsAgent();
    const url = `https://api.partner.market.yandex.ru/v1/businesses/${encodeURIComponent(String(ctx.businessId))}/offer-mappings/barcodes/generate`;
    const skipIfExists = opts.skipIfExists !== false;
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Api-Key': ctx.apiKey,
        },
        body: JSON.stringify({ offerIds: ids, skipIfExists }),
        ...(agent ? { agent } : {}),
      });
    } catch (e) {
      throw new Error(`Яндекс.Маркет: не удалось сгенерировать штрихкоды. ${formatYandexNetworkError(e)}`);
    }
    const text = await response.text().catch(() => '');
    let payload = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = {};
    }
    if (!response.ok) {
      const msg =
        payload?.errors?.[0]?.message ||
        payload?.message ||
        (text ? text.substring(0, 200) : '') ||
        `HTTP ${response.status}`;
      const err = new Error(`Яндекс.Маркет: генерация штрихкодов — ${msg}`);
      err.statusCode = response.status >= 400 && response.status < 500 ? response.status : 502;
      throw err;
    }
    return payload;
  }

  /**
   * Данные карточки товара Яндекс.Маркета по offerId (артикул продавца).
   * Основные поля — из offer-mappings; категорийные характеристики — из offer-cards.
   * @param {{ offer_id?: string, profileId?: number|string|null, organizationId?: number|string|null }} params
   */
  async getYandexProductInfo(params = {}) {
    const offerId = params.offer_id ?? params.offerId ?? null;
    const scope = {
      profileId: params.profileId ?? params.profile_id ?? null,
      organizationId: params.organizationId ?? params.organization_id ?? null
    };
    const hit = await this._fetchYandexOfferMappingHit(offerId, scope);
    if (!hit) return null;
    const oid = offerId != null ? String(offerId).trim() : '';
    const offer = hit?.offer && typeof hit.offer === 'object' ? hit.offer : {};
    const mapping = hit?.mapping && typeof hit.mapping === 'object' ? hit.mapping : {};
    const resolvedOfferId = String(offer.offerId ?? hit.offerId ?? oid).trim();
    const shopSku = offer.shopSku ?? hit.shopSku ?? null;

    let parameterValues = Array.isArray(offer.parameterValues) ? offer.parameterValues : [];
    let offerCard = null;
    try {
      offerCard = await this._fetchYandexOfferCardHit(resolvedOfferId || oid, scope);
      const cardParams = Array.isArray(offerCard?.parameterValues) ? offerCard.parameterValues : [];
      if (cardParams.length > 0) {
        parameterValues = cardParams;
      }
    } catch (e) {
      logger.warn('[YM] offer-cards failed:', e?.message || e);
    }

    const weightDimensionsRaw =
      (offer.weightDimensions && typeof offer.weightDimensions === 'object'
        ? offer.weightDimensions
        : null) ||
      (offerCard?.weightDimensions && typeof offerCard.weightDimensions === 'object'
        ? offerCard.weightDimensions
        : null) ||
      (offerCard?.offer?.weightDimensions && typeof offerCard.offer.weightDimensions === 'object'
        ? offerCard.offer.weightDimensions
        : null);
    const weightDimensions = weightDimensionsRaw;
    const manufacturerCountriesRaw =
      (Array.isArray(offer.manufacturerCountries) && offer.manufacturerCountries.length
        ? offer.manufacturerCountries
        : null) ||
      (Array.isArray(offerCard?.manufacturerCountries) && offerCard.manufacturerCountries.length
        ? offerCard.manufacturerCountries
        : null) ||
      (Array.isArray(offerCard?.offer?.manufacturerCountries) && offerCard.offer.manufacturerCountries.length
        ? offerCard.offer.manufacturerCountries
        : null) ||
      [];
    const manufacturerCountries = manufacturerCountriesRaw
      .map((c) => String(c || '').trim())
      .filter(Boolean);
    const result = {
      offerId: resolvedOfferId,
      shopSku: shopSku != null ? String(shopSku).trim() : null,
      marketSku: mapping.marketSku != null ? String(mapping.marketSku) : null,
      marketCategoryId:
        offer.marketCategoryId ??
        offerCard?.marketCategoryId ??
        mapping.marketCategoryId ??
        mapping.categoryId ??
        null,
      name: offer.name != null ? String(offer.name).trim() : null,
      description: offer.description != null ? String(offer.description).trim() : null,
      vendor: offer.vendor != null ? String(offer.vendor).trim() : null,
      vendorCode:
        offer.vendorCode != null && String(offer.vendorCode).trim()
          ? String(offer.vendorCode).trim()
          : offerCard?.vendorCode != null && String(offerCard.vendorCode).trim()
            ? String(offerCard.vendorCode).trim()
            : offerCard?.offer?.vendorCode != null && String(offerCard.offer.vendorCode).trim()
              ? String(offerCard.offer.vendorCode).trim()
              : null,
      manufacturerCountries,
      barcodes: normalizeIntegrationOfferBarcodes(offer.barcodes),
      parameterValues,
      weightDimensions,
      pictures: Array.isArray(offer.pictures)
        ? offer.pictures
        : Array.isArray(offerCard?.pictures)
          ? offerCard.pictures
          : Array.isArray(offerCard?.offer?.pictures)
            ? offerCard.offer.pictures
            : [],
      contentRating: offerCard?.contentRating ?? null,
      cardStatus: offerCard?.cardStatus ?? null,
      contentRatingStatus: offerCard?.contentRatingStatus ?? null,
      recommendations: Array.isArray(offerCard?.recommendations) ? offerCard.recommendations : [],
      content_rating: null,
      raw: { mapping: hit, offerCard }
    };
    try {
      const { normalizeYmContentRating } = await import('./marketplaceCardQuality.service.js');
      result.content_rating = normalizeYmContentRating(offerCard);
    } catch (_) {
      /* ignore */
    }
    return result;
  }

  _hasOzonCredentials(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    return !!(cfg.client_id || cfg.clientId) && !!(cfg.api_key || cfg.apiKey);
  }

  _hasWbCredentials(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    return !!this._normalizeWbToken(cfg.api_key ?? cfg.apiKey);
  }

  _hasYandexCredentials(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    return !!this._normalizeYandexApiKey(cfg.api_key ?? cfg.apiKey);
  }

  /**
   * Обновить тарифы Wildberries (вызывается из планировщика)
   */
  async updateWildberriesTariffs(opts = {}) {
    const scope = this._normalizeIntegrationScope(opts);
    try {
      logger.info('[Integrations Service] Starting WB tariffs update...');

      const config = await this.getMarketplaceConfig('wildberries', scope);
      if (!config || !config.api_key) {
        logger.warn('[Integrations Service] WB API key not configured, skipping tariffs update');
        return { success: false, message: 'API ключ Wildberries не настроен' };
      }

      const tariffsData = await this._fetchWildberriesTariffsFromAPI(null, scope);

      if (!hasWbTariffsWarehouseList(tariffsData)) {
        const warehouses = extractWbWarehouseList(tariffsData).length;
        logger.warn('[Integrations Service] WB tariffs update: empty warehouseList', {
          warehouses,
          keys: tariffsData && typeof tariffsData === 'object' ? Object.keys(tariffsData) : [],
        });
        return {
          success: false,
          message:
            'WB не вернул тарифы складов. Проверьте токен (категория «Тарифы») и повторите позже.',
        };
      }

      await writeData('wbTariffsCache', {
        data: tariffsData,
        lastUpdate: new Date().toISOString(),
        profileId: scope.profileId ?? null,
      });

      try {
        const returnData = await this._fetchWildberriesReturnTariffsFromAPI(null, scope);
        if (hasWbTariffsWarehouseList(returnData)) {
          await writeData('wbReturnTariffsCache', {
            data: returnData,
            lastUpdate: new Date().toISOString(),
            profileId: scope.profileId ?? null,
          });
        }
      } catch (e) {
        logger.warn('[Integrations Service] WB return tariffs update skipped:', e?.message || e);
      }

      logger.info('[Integrations Service] WB tariffs updated successfully', {
        warehouses: extractWbWarehouseList(tariffsData).length,
      });
      return {
        success: true,
        message: `Тарифы обновлены (${extractWbWarehouseList(tariffsData).length} складов)`,
      };
    } catch (error) {
      // При 401 от WB не «роняем» приложение на старте/в планировщике — просто пропускаем обновление.
      const status = error?.statusCode ?? error?.status ?? null;
      const msg = error?.message || '';
      if (status === 401 || String(msg).includes('401') || String(msg).toLowerCase().includes('unauthorized')) {
        logger.warn('[Integrations Service] WB tariffs update skipped (unauthorized). Check WB API token.');
        return { success: false, message: 'WB: нет доступа к API (токен недействителен/отозван). Обновите токен в настройках WB.' };
      }
      logger.error('[Integrations Service] Error updating WB tariffs:', error);
      throw error;
    }
  }

  /**
   * Получить комиссии Wildberries из БД
   * Комиссии обновляются только через планировщик в 01:00
   */
  async getWildberriesCommissions(locale = 'ru') {
    try {
      // Импортируем wbMarketplaceService для получения данных из БД
      const wbMarketplaceService = (await import('./wbMarketplace.service.js')).default;
      
      // Загружаем комиссии из БД
      const commissions = await wbMarketplaceService.getAllCommissions();
      
      // Преобразуем данные из БД в формат, который ожидает фронтенд
      // Формат API: { report: [{ parentID, parentName, subjectID, subjectName, kgvpBooking, kgvpMarketplace, ... }] }
      const report = commissions.map(comm => {
        // Извлекаем данные из raw_data, если они там есть, иначе используем поля из БД
        let rawData = {};
        try {
          if (comm.raw_data) {
            rawData = typeof comm.raw_data === 'string' ? JSON.parse(comm.raw_data) : comm.raw_data;
          }
        } catch (e) {
          logger.warn('[Integrations Service] Failed to parse raw_data for commission:', comm.category_id);
        }
        
        // Логируем первые несколько записей для отладки
        if (commissions.indexOf(comm) < 3) {
          logger.info(`[Integrations Service] Commission ${comm.category_id}:`, {
            hasRawData: !!comm.raw_data,
            rawDataSubjectName: rawData.subjectName,
            category_name: comm.category_name,
            rawDataKeys: Object.keys(rawData)
          });
        }
        
        return {
          parentID: rawData.parentID || null,
          parentName: rawData.parentName || '—',
          subjectID: comm.category_id,
          subjectName: rawData.subjectName || comm.category_name || '—',
          kgvpBooking: rawData.kgvpBooking !== undefined && rawData.kgvpBooking !== null ? rawData.kgvpBooking : null,
          kgvpMarketplace: rawData.kgvpMarketplace !== undefined && rawData.kgvpMarketplace !== null ? rawData.kgvpMarketplace : null,
          kgvpPickup: rawData.kgvpPickup !== undefined && rawData.kgvpPickup !== null ? rawData.kgvpPickup : null,
          kgvpSupplier: rawData.kgvpSupplier !== undefined && rawData.kgvpSupplier !== null ? rawData.kgvpSupplier : null,
          kgvpSupplierExpress: rawData.kgvpSupplierExpress !== undefined && rawData.kgvpSupplierExpress !== null ? rawData.kgvpSupplierExpress : null,
          paidStorageKgvp: rawData.paidStorageKgvp !== undefined && rawData.paidStorageKgvp !== null ? rawData.paidStorageKgvp : null
        };
      });
      
      logger.info(`[Integrations Service] Returning ${report.length} WB commissions from database`);
      return { report };
    } catch (error) {
      logger.error('[Integrations Service] Error getting WB commissions from database:', error);
      throw error;
    }
  }

  /**
   * Получить категории Wildberries из комиссий
   * Возвращает список уникальных категорий (subjectName и subjectID) из комиссий
   */
  async getWildberriesCategories() {
    try {
      // Импортируем wbMarketplaceService для получения данных из БД
      const wbMarketplaceService = (await import('./wbMarketplace.service.js')).default;
      
      // Загружаем комиссии из БД
      const commissions = await wbMarketplaceService.getAllCommissions();
      
      // Если комиссий нет, возвращаем пустой массив
      if (!commissions || commissions.length === 0) {
        logger.info('[Integrations Service] No Wildberries commissions found, returning empty categories list');
        return [];
      }
      
      // Создаем Map для уникальных категорий (по subjectID)
      const categoriesMap = new Map();
      
      commissions.forEach(comm => {
        // Извлекаем данные из raw_data, если они там есть
        let rawData = {};
        try {
          if (comm.raw_data) {
            rawData = typeof comm.raw_data === 'string' ? JSON.parse(comm.raw_data) : comm.raw_data;
          }
        } catch (e) {
          logger.warn('[Integrations Service] Failed to parse raw_data for commission:', comm.category_id);
        }
        
        const subjectID = comm.category_id;
        const subjectName = rawData.subjectName || comm.category_name || '—';
        const parentID = rawData.parentID || null;
        const parentName = rawData.parentName || null;
        
        // Добавляем в Map только если еще нет такой категории
        if (!categoriesMap.has(subjectID)) {
          categoriesMap.set(subjectID, {
            subjectID,
            subjectName,
            parentID,
            parentName
          });
        }
      });
      
      // Преобразуем Map в массив
      const categories = Array.from(categoriesMap.values());
      
      logger.info(`[Integrations Service] Loaded ${categories.length} Wildberries categories from commissions`);
      return categories;
    } catch (error) {
      logger.error('[Integrations Service] Error getting Wildberries categories:', error);
      // Если таблица не существует или другая ошибка БД, возвращаем пустой массив
      if (error.code === '42P01' || error.code === '42P02' || error.message?.includes('does not exist')) {
        logger.warn('[Integrations Service] WB commissions table does not exist, returning empty list');
        return [];
      }
      throw error;
    }
  }
  
  /**
   * Получить категории Ozon
   * По умолчанию: из БД, если свежие (<24 ч). При forceRefresh всегда загружает из API.
   * @param {Object} [opts]
   * @param {boolean} [opts.forceRefresh] — загружать из API Ozon
   * @param {boolean} [opts.dbOnly] — только из БД, никогда не вызывать внешний API (для быстрой загрузки в формах)
   */
  async getOzonCategories(opts = {}) {
    const forceRefresh = !!opts.forceRefresh;
    const dbOnly = !!opts.dbOnly;
    try {
      if (!forceRefresh && this.usePostgreSQL) {
        try {
          const dbCategories = await query(
            `SELECT marketplace_category_id as id, name, path, parent_id, updated_at
             FROM categories 
             WHERE marketplace = 'ozon'
             ORDER BY name`
          );
          
          if (dbCategories.rows && dbCategories.rows.length > 0) {
            const lastUpdate = dbCategories.rows[0]?.updated_at;
            const now = new Date();
            const lastUpdateTime = lastUpdate ? new Date(lastUpdate) : null;
            const hoursSinceUpdate = lastUpdateTime ? (now - lastUpdateTime) / (1000 * 60 * 60) : 999;
            
            if (hoursSinceUpdate < 24 || dbOnly) {
              const mapped = dbCategories.rows.map(cat => {
                const idStr = String(cat.id || '');
                const out = {
                id: cat.id,
                name: cat.name,
                path: cat.path || cat.name,
                disabled: false,
                parent_id: cat.parent_id
                };
                if (idStr.includes('_')) {
                  const [d, t] = idStr.split('_');
                  if (d && t) {
                    out.description_category_id = d.trim() ? Number(d) || d : null;
                    out.type_id = Number(t) || null;
                  }
                }
                return out;
              }).filter(cat => cat.name !== 'Без названия' && (cat.name || '').trim() !== '');
              logger.info(`[Integrations Service] Returning ${mapped.length} Ozon categories from database (updated ${Math.round(hoursSinceUpdate)}h ago)`);
              return mapped;
            } else if (!dbOnly) {
              logger.info(`[Integrations Service] Ozon categories in DB are stale (${Math.round(hoursSinceUpdate)}h old), will refresh from API`);
            }
          }
        } catch (dbError) {
          if (!dbOnly) logger.warn('[Integrations Service] Error loading Ozon categories from DB, will try API:', dbError.message);
        }
      }
      
      if (dbOnly) {
        return [];
      }
      
      const categoriesFromAPI = await this.loadOzonCategoriesFromAPI();
      const filtered = categoriesFromAPI.filter(cat => cat.name !== 'Без названия' && (cat.name || '').trim() !== '');
      if (this.usePostgreSQL && filtered.length > 0) {
        await this.saveOzonCategories(filtered);
      }
      return filtered;
      
    } catch (error) {
      logger.error('[Integrations Service] Error getting Ozon categories:', error);
      
      // Если ошибка при загрузке из API, пробуем вернуть данные из БД (даже если старые)
      if (this.usePostgreSQL) {
        try {
          const dbCategories = await query(
            `SELECT marketplace_category_id as id, name, path, parent_id
             FROM categories 
             WHERE marketplace = 'ozon'
             ORDER BY name
             LIMIT 1000`
          );
          
          if (dbCategories.rows && dbCategories.rows.length > 0) {
            const mapped = dbCategories.rows.map(cat => ({
              id: cat.id,
              name: cat.name,
              path: cat.path || cat.name,
              disabled: false,
              parent_id: cat.parent_id
            })).filter(cat => cat.name !== 'Без названия' && (cat.name || '').trim() !== '');
            logger.info(`[Integrations Service] API failed, returning ${mapped.length} stale categories from DB`);
            return mapped;
          }
        } catch (dbError) {
          logger.warn('[Integrations Service] Failed to get categories from DB as fallback:', dbError.message);
        }
      }
      
      throw error;
    }
  }

  /**
   * Загрузить категории Ozon из API
   * Внутренний метод для загрузки категорий из API Ozon
   */
  async loadOzonCategoriesFromAPI() {
    // Получаем конфигурацию Ozon
    const integrations = await this.getAll();
    const ozonIntegration = integrations.find(i => i.code === 'ozon');
    const client_id = ozonIntegration?.config?.client_id || ozonIntegration?.config?.clientId;
    const api_key = ozonIntegration?.config?.api_key || ozonIntegration?.config?.apiKey;
    
    logger.info('[Integrations Service] Ozon config check:', {
      hasIntegration: !!ozonIntegration,
      hasClientId: !!client_id,
      hasApiKey: !!api_key,
      clientIdLength: client_id?.length || 0,
      apiKeyLength: api_key?.length || 0,
      configKeys: ozonIntegration?.config ? Object.keys(ozonIntegration.config) : []
    });
    
    if (!client_id || !api_key) {
      logger.warn('[Integrations Service] Ozon Client ID or API Key not configured');
      throw new Error('Необходимы Client ID и API Key для подключения к Ozon. Пожалуйста, настройте интеграцию Ozon на странице "Интеграции".');
    }
    
    // Импортируем fetch
    const fetch = (await import('node-fetch')).default;
    
    // Дерево категорий: v1/description-category/tree, language: DEFAULT (см. документацию Ozon)
    const apiUrl = 'https://api-seller.ozon.ru/v1/description-category/tree';
    const requestBody = { language: 'DEFAULT' };
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Client-Id': String(client_id),
        'Api-Key': String(api_key)
      },
      body: JSON.stringify(requestBody),
      timeout: 60000
    });
    logger.info(`[Integrations Service] Ozon categories from: ${apiUrl}, status: ${response.status}`);
    
    if (!response.ok) {
      const errorText = await response.text();
      let errorJson = null;
      try {
        errorJson = JSON.parse(errorText);
      } catch (e) {
        // Не JSON, используем как текст
      }
      
      logger.error('[Integrations Service] Ozon API error:', {
        status: response.status,
        statusText: response.statusText,
        url: apiUrl,
        errorText: errorText.substring(0, 500),
        errorJson: errorJson,
        headers: Object.fromEntries(response.headers.entries())
      });
      
      // Формируем понятное сообщение об ошибке
      let errorMsg = `Ozon API error: ${response.status}`;
      if (response.status === 404) {
        const detail = errorJson?.message || errorText || '';
        errorMsg += ' - Endpoint not found. ';
        if (detail.includes('not found') || detail.includes('404')) {
          errorMsg += 'Возможно, endpoint изменился или требуется другой метод. ';
        }
        errorMsg += 'Проверьте правильность Client ID и API Key. Убедитесь, что используете актуальные учетные данные из личного кабинета Ozon Seller. Также проверьте, что API ключ имеет права на доступ к категориям.';
      } else if (response.status === 401 || response.status === 403) {
        errorMsg += ' - Unauthorized. Проверьте правильность Client ID и API Key. Убедитесь, что ключ активен и не истек срок его действия.';
      } else if (response.status === 429) {
        errorMsg += ' - Too Many Requests. Превышен лимит запросов. Попробуйте позже.';
      } else {
        errorMsg += ` - ${response.statusText || 'Unknown error'}`;
        if (errorJson?.message) {
          errorMsg += `. ${errorJson.message}`;
        } else if (errorText) {
          errorMsg += `. ${errorText.substring(0, 200)}`;
        }
      }
      
      throw new Error(errorMsg);
    }
    
    const data = await response.json();
    
    const flattenCategories = (categories, parentPath = '', parentId = null, parentDescriptionCategoryId = null, indexCounter = { value: 0 }) => {
      const list = Array.isArray(categories) ? categories : [];
      let result = [];
      for (const category of list) {
        const descId = category.description_category_id != null ? Number(category.description_category_id) : null;
        const typeId = category.type_id != null ? Number(category.type_id) : null;
        const isTypeNode = typeId != null && typeId > 0 && parentDescriptionCategoryId != null && parentDescriptionCategoryId > 0;
        let categoryId = descId ?? typeId ?? category.category_id ?? category.id;
        if (!categoryId) {
          categoryId = `temp_${indexCounter.value++}_${Date.now()}`;
          logger.warn('[Integrations Service] Category without ID found, generated temporary ID:', categoryId);
        }
        const rawName = category.category_name || category.type_name || category.name || category.title || category.categoryName || '';
        const displayName = (rawName && String(rawName).trim()) || null;
        const invalidId = !displayName;
        const nextDescId = descId != null ? descId : parentDescriptionCategoryId;
        const children = Array.isArray(category.children) ? category.children : [];
        const sub = Array.isArray(category.subcategories) ? category.subcategories : [];
        const types = Array.isArray(category.types) ? category.types : [];
        const productTypes = Array.isArray(category.product_types) ? category.product_types : [];
        const allChildren = [...children, ...sub, ...types, ...productTypes];
        if (displayName) {
          const categoryPath = parentPath ? `${parentPath} > ${displayName}` : displayName;
          const id = isTypeNode
            ? `${parentDescriptionCategoryId}_${typeId}`
            : String(categoryId);
          result.push({
            id,
            name: displayName,
            path: categoryPath,
            disabled: false,
            parent_id: parentId ? String(parentId) : null,
            description_category_id: isTypeNode ? parentDescriptionCategoryId : (descId != null ? descId : null),
            type_id: isTypeNode ? typeId : (typeId != null ? typeId : null)
          });
          if (allChildren.length > 0) {
            const childCategories = flattenCategories(allChildren, categoryPath, id, nextDescId != null ? nextDescId : parentDescriptionCategoryId, indexCounter);
            result = result.concat(childCategories);
          }
        } else {
          if (allChildren.length > 0) {
            const childCategories = flattenCategories(allChildren, parentPath, parentId, nextDescId != null ? nextDescId : parentDescriptionCategoryId, indexCounter);
            result = result.concat(childCategories);
          }
        }
      }
      return result;
    };
    
    let categoriesTree = data.result ?? data;
    if (!Array.isArray(categoriesTree)) {
      if (categoriesTree && typeof categoriesTree === 'object') {
        categoriesTree = categoriesTree.list ?? categoriesTree.categories ?? categoriesTree.items ?? [];
      }
      categoriesTree = Array.isArray(categoriesTree) ? categoriesTree : [];
    }
    const flatCategories = flattenCategories(categoriesTree);
    
    logger.info(`[Integrations Service] Loaded ${flatCategories.length} Ozon categories from API`);
    
    return flatCategories;
  }

  async _resolveOzonCredentials({ profileId = null, organizationId = null, ozonOverride = null } = {}) {
    let client_id;
    let api_key;
    if (ozonOverride && typeof ozonOverride === 'object') {
      client_id = ozonOverride.client_id ?? ozonOverride.clientId;
      api_key = ozonOverride.api_key ?? ozonOverride.apiKey;
    } else if (this.usePostgreSQL && profileId != null && profileId !== '') {
      const ozonCfg = await this.getMarketplaceConfig('ozon', { profileId, organizationId });
      client_id = ozonCfg?.client_id || ozonCfg?.clientId;
      api_key = ozonCfg?.api_key || ozonCfg?.apiKey;
    } else {
      const integrations = await this.getAll();
      const ozonIntegration = integrations.find(i => i.code === 'ozon');
      client_id = ozonIntegration?.config?.client_id || ozonIntegration?.config?.clientId;
      api_key = ozonIntegration?.config?.api_key || ozonIntegration?.config?.apiKey;
    }
    if (!client_id || !api_key) {
      const err = new Error(
        'Необходимы Client ID и API Key для Ozon. Укажите их в «Интеграции» для выбранной организации (или в кабинете Ozon организации) и выберите ту же организацию в шапке сайта.'
      );
      err.statusCode = 400;
      throw err;
    }
    return { client_id, api_key };
  }

  _ozonSellerUrl(path) {
    return path.startsWith('http')
      ? path
      : `https://api-seller.ozon.ru${path.startsWith('/') ? path : '/' + path}`;
  }

  _ozonFetchNetworkError(fetchErr) {
    const code = fetchErr?.cause?.code || fetchErr?.code || '';
    if (code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') {
      return new Error('Таймаут соединения с API Ozon. Проверьте интернет или попробуйте позже.');
    }
    if (code === 'ENOTFOUND' || code === 'ECONNREFUSED') {
      return new Error('Не удалось подключиться к API Ozon. Проверьте интернет и доступность api-seller.ozon.ru.');
    }
    return new Error('Не удалось связаться с API Ozon. Проверьте интернет и настройки интеграции.');
  }

  async _ozonParseResponse(response) {
    if (!response.ok) {
      const errorText = await response.text();
      let errMsg = `Ozon API ${response.status}`;
      try {
        const j = JSON.parse(errorText);
        if (j.message) errMsg += ': ' + j.message;
      } catch (_) {
        if (errorText) errMsg += ': ' + errorText.substring(0, 200);
      }
      const err = new Error(errMsg);
      // 401/403 от Ozon — это ключи интеграции, а не сессия ERP: клиент на 401 разлогинивает пользователя
      err.statusCode = response.status === 401 || response.status === 403 ? 400 : response.status;
      err.upstreamStatus = response.status;
      throw err;
    }
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch (_) {
      return { result: text };
    }
  }

  /**
   * Внутренний запрос к API Ozon Seller (POST).
   * @param {string} path - путь без базового URL, например '/v1/description-category/attribute'
   * @param {object} body - тело запроса
   * @returns {Promise<object>} - ответ result или весь data
   */
  async _ozonApiPost(path, body, opts = {}) {
    const {
      profileId = null,
      organizationId = null,
      ozonOverride = null,
      __ozonRaw = false,
      priority = 'normal',
      maxAttempts = 4,
    } = opts || {};
    // Прямые вызовы (reviews/questions/FBO import) тоже через очередь — иначе съедают лимит FBS.
    // priority:'high' — ответы пользователю (не ждут окна синка заказов / хвоста normal-очереди).
    if (!__ozonRaw) {
      const { ozonApiPostWithRetry } = await import('../utils/ozonSellerApi.js');
      return ozonApiPostWithRetry(path, body, { profileId, organizationId, ozonOverride }, {
        maxAttempts,
        priority,
      });
    }
    const { client_id, api_key } = await this._resolveOzonCredentials({ profileId, organizationId, ozonOverride });
    const fetch = (await import('node-fetch')).default;
    const url = this._ozonSellerUrl(path);
    const timeoutMs = Math.max(5000, Number(opts?.timeoutMs) || 30000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Client-Id': String(client_id),
          'Api-Key': String(api_key)
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (fetchErr) {
      throw this._ozonFetchNetworkError(fetchErr);
    } finally {
      clearTimeout(timer);
    }
    return this._ozonParseResponse(response);
  }

  /**
   * GET к Ozon Seller API (справочники сертификатов и т.п.).
   */
  async _ozonApiGet(path, opts = {}) {
    const {
      profileId = null,
      organizationId = null,
      ozonOverride = null,
      __ozonRaw = false,
    } = opts || {};
    if (!__ozonRaw) {
      const { ozonApiGetWithRetry } = await import('../utils/ozonSellerApi.js');
      return ozonApiGetWithRetry(path, { profileId, organizationId, ozonOverride }, { maxAttempts: 4 });
    }
    const { client_id, api_key } = await this._resolveOzonCredentials({ profileId, organizationId, ozonOverride });
    const fetch = (await import('node-fetch')).default;
    const url = this._ozonSellerUrl(path);
    const timeoutMs = Math.max(5000, Number(opts?.timeoutMs) || 30000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'Client-Id': String(client_id),
          'Api-Key': String(api_key),
        },
        signal: controller.signal,
      });
    } catch (fetchErr) {
      throw this._ozonFetchNetworkError(fetchErr);
    } finally {
      clearTimeout(timer);
    }
    return this._ozonParseResponse(response);
  }

  /**
   * multipart/form-data POST (создание сертификата на Ozon).
   * @param {string} path
   * @param {FormData} formData — нативный FormData (Node 18+)
   */
  async _ozonApiMultipartPost(path, formData, opts = {}) {
    const {
      profileId = null,
      organizationId = null,
      ozonOverride = null,
      __ozonRaw = false,
    } = opts || {};
    if (!__ozonRaw) {
      const { ozonApiMultipartPostWithRetry } = await import('../utils/ozonSellerApi.js');
      return ozonApiMultipartPostWithRetry(path, formData, { profileId, organizationId, ozonOverride }, {
        maxAttempts: 3,
      });
    }
    const { client_id, api_key } = await this._resolveOzonCredentials({ profileId, organizationId, ozonOverride });
    const fetch = (await import('node-fetch')).default;
    const url = this._ozonSellerUrl(path);
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Client-Id': String(client_id),
          'Api-Key': String(api_key),
          // Content-Type с boundary выставляет fetch по FormData
        },
        body: formData,
        timeout: 120000,
      });
    } catch (fetchErr) {
      throw this._ozonFetchNetworkError(fetchErr);
    }
    return this._ozonParseResponse(response);
  }

  /**
   * Получить данные товара из Ozon по product_id или offer_id (артикулу продавца).
   * Использует v3/product/info/list и v4/product/info/attributes для сбора всех возможных данных.
   * @param {{ product_id?: number, offer_id?: string }} params - либо product_id (Ozon), либо offer_id (артикул)
   * @returns {Promise<object|null>} - объект товара из Ozon со всеми полями или null
   */
  async getOzonProductInfo(params = {}) {
    const productId = params.product_id != null ? Number(params.product_id) : null;
    const offerId = params.offer_id != null ? String(params.offer_id).trim() : null;
    if ((!productId || productId <= 0) && (!offerId || offerId === '')) {
      throw new Error('Укажите product_id (Ozon) или offer_id (артикул продавца).');
    }
    const body = productId != null && productId > 0
      ? { product_id: [productId] }
      : { offer_id: [offerId] };
    let ozonOverride = params.ozonOverride ?? null;
    if (
      (!ozonOverride || typeof ozonOverride !== 'object' || (!ozonOverride.client_id && !ozonOverride.api_key)) &&
      params.organizationId != null &&
      params.organizationId !== ''
    ) {
      ozonOverride = await this.getMarketplaceConfig('ozon', {
        organizationId: params.organizationId,
        profileId: params.profileId ?? params.profile_id ?? null
      });
    }
    const organizationId = params.organizationId ?? params.organization_id ?? null;
    const ozonApiOpts = {
      profileId: params.profileId ?? params.profile_id ?? null,
      organizationId:
        organizationId != null && String(organizationId).trim() !== ''
          ? String(organizationId).trim()
          : null,
      ozonOverride:
        ozonOverride && typeof ozonOverride === 'object' && (ozonOverride.client_id || ozonOverride.api_key)
          ? ozonOverride
          : null
    };
    const data = await this._ozonApiPost('/v3/product/info/list', body, ozonApiOpts);
    const items = data.result?.items ?? data.items ?? [];
    const raw = Array.isArray(items) && items.length > 0 ? items[0] : null;
    if (!raw) return null;

    // Дополнительно запрашиваем атрибуты и расширенные данные через v4
    let v4Data = null;
    const idForFilter = raw.id ?? productId;
    const offerIdForFilter = raw.offer_id ?? raw.offer_id_alt ?? raw.sku ?? offerId;
    try {
      const filter = idForFilter > 0
        ? { product_id: [Number(idForFilter)] }
        : (offerIdForFilter ? { offer_id: [String(offerIdForFilter)] } : null);
      if (filter) {
        const attrsBody = { filter, limit: 100 };
        try {
          v4Data = await this._ozonApiPost('/v4/product/info/attributes', attrsBody, ozonApiOpts);
        } catch (pathErr) {
          if (String(pathErr?.message || '').includes('404')) {
            v4Data = await this._ozonApiPost('/v4/products/info/attributes', attrsBody, ozonApiOpts);
          } else {
            throw pathErr;
          }
        }
      }
    } catch (e) {
      logger.warn('[Integrations Service] Ozon v4 product/info/attributes failed', e?.message);
    }

    const v4Items = v4Data?.result?.items ?? v4Data?.result ?? v4Data?.items ?? [];
    const v4Array = Array.isArray(v4Items) ? v4Items : [];
    const v4Item = v4Array.length > 0
      ? v4Array.find(
          (i) => String(i.id ?? i.product_id) === String(raw.id) ||
            (i.offer_id && String(i.offer_id) === String(raw.offer_id ?? raw.offer_id_alt ?? raw.sku))
        ) ?? v4Array[0]
      : null;

    // Нормализуем name/description только если есть значение (не затираем существующие поля)
    const nameStr = [raw.name, raw.title, raw.product_name].find(Boolean);
    const name = nameStr != null && String(nameStr).trim() ? String(nameStr).trim() : (raw.name ?? raw.title ?? null);
    let descStr = raw.description;
    if (typeof descStr !== 'string' && raw.description_html) descStr = raw.description_html;
    if (typeof descStr !== 'string' && raw.description && typeof raw.description === 'object')
      descStr = raw.description.html ?? raw.description.text ?? '';
    const description = descStr != null && String(descStr).trim() ? String(descStr).trim() : (raw.description ?? raw.description_html ?? null);

    // Объединяем все поля: raw + v4 (атрибуты и прочее) + нормализованные name/description
    const mergedAttributes = (v4Item?.attributes && v4Item.attributes.length > 0)
      ? v4Item.attributes
      : (raw.attributes ?? raw.attribute_values ?? null);
    const item = {
      ...raw,
      ...(v4Item && typeof v4Item === 'object' ? v4Item : {}),
      id: raw.id,
      offer_id: raw.offer_id ?? raw.offer_id_alt ?? raw.sku ?? (v4Item?.offer_id) ?? null,
      name: name ?? v4Item?.name ?? null,
      description: description ?? v4Item?.description ?? null,
      attributes: mergedAttributes
    };
    logger.debug('[Integrations Service] Ozon product info loaded', {
      id: item.id,
      offer_id: item.offer_id,
      hasName: !!item.name,
      hasDescription: !!item.description,
      attributesCount: Array.isArray(item.attributes) ? item.attributes.length : 0,
      fromV4: !!v4Item
    });
    if (!params.skipContentRating) {
      try {
        const quality = (await import('./marketplaceCardQuality.service.js')).default;
        item.content_rating = await quality.ratingFromOzonItem(item, ozonApiOpts);
      } catch (e) {
        logger.warn('[Integrations Service] Ozon content rating failed', e?.message || e);
      }
    }
    return item;
  }

  /**
   * Получить характеристики категории Ozon для указанных description_category_id и type_id.
   * POST /v1/description-category/attribute
   * API Ozon требует type_id > 0; при type_id=0 подставляем description_category_id.
   */
  async getOzonCategoryAttributes(description_category_id, type_id = 0, opts = {}) {
    const descId = Number(description_category_id) || 0;
    const typeIdNum = Number(type_id) || 0;
    if (descId <= 0 || typeIdNum <= 0) {
      throw new Error('Для запроса атрибутов Ozon нужны description_category_id и type_id > 0. Выберите конкретный тип товара в категории Ozon.');
    }

    const forceRefresh = this._isTruthy(opts.forceRefresh || opts.force_refresh || opts.force);
    // TTL: 14 дней — атрибуты категорий меняются редко, а дергать API часто нельзя
    const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
    const cache_type = 'mp_attributes';
    const cache_key = `ozon:${descId}:${typeIdNum}`;

    if (!forceRefresh) {
      const cached = await this._cacheGet({ cache_type, cache_key });
      if (Array.isArray(cached)) return cached;
    }

    const body = {
      description_category_id: descId,
      language: 'DEFAULT',
      type_id: typeIdNum
    };
    const data = await this._ozonApiPost('/v1/description-category/attribute', body, {
      profileId: opts.profileId ?? null,
      organizationId: opts.organizationId ?? null,
    });
    const list = data.result ?? data.attributes ?? data ?? [];
    const normalized = Array.isArray(list) ? list : [];
    // пишем кэш “как есть” (raw list) — нормализацию типов/enum можно добавить позже без ломания контракта
    await this._cacheSet({ cache_type, cache_key, cache_value: normalized, ttl_ms: CACHE_TTL_MS }).catch((e) => {
      logger.warn('[Integrations Service] Failed to cache Ozon category attributes', { cache_key, err: e?.message });
    });
    return normalized;
  }

  /**
   * Получить справочник значений характеристики Ozon.
   * POST /v1/description-category/attribute/values
   */
  async getOzonAttributeValues(attribute_id, description_category_id, type_id, options = {}) {
    const descId = Number(description_category_id) || 0;
    const typeIdNum = Number(type_id) || 0;
    if (descId <= 0 || typeIdNum <= 0) {
      throw new Error('Для запроса значений атрибута Ozon нужны description_category_id и type_id > 0.');
    }

    const forceRefresh = this._isTruthy(options.forceRefresh || options.force_refresh || options.force);
    const attrIdNum = Number(attribute_id);
    const lastValueIdNum = options.last_value_id != null ? Number(options.last_value_id) : 0;
    const limitNum = Math.min(Number(options.limit) || 100, 500);

    // Кэшируем только “первую страницу” справочника (last_value_id=0) — этого хватает для селекта.
    // Если UI захочет пагинацию — будет ходить в API напрямую или добавим расширенный кэш.
    const canCache = lastValueIdNum === 0 && limitNum <= 500;
    const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 дней: справочники меняются редко
    const cache_type = 'mp_dict_values';
    const cache_key = `ozon:${attrIdNum}:${descId}:${typeIdNum}:limit=${limitNum}`;

    if (canCache && !forceRefresh) {
      const cached = await this._cacheGet({ cache_type, cache_key });
      if (cached && Array.isArray(cached.result)) {
        return { result: cached.result, has_next: Boolean(cached.has_next) };
      }
    }

    const body = {
      attribute_id: attrIdNum,
      description_category_id: descId,
      language: 'DEFAULT',
      last_value_id: lastValueIdNum,
      limit: limitNum,
      type_id: typeIdNum
    };
    const data = await this._ozonApiPost('/v1/description-category/attribute/values', body, {
      profileId: options.profileId ?? null,
      organizationId: options.organizationId ?? null,
      priority: options.priority || 'normal',
    });
    const result = {
      result: Array.isArray(data.result) ? data.result : [],
      has_next: Boolean(data.has_next)
    };
    if (canCache) {
      await this._cacheSet({ cache_type, cache_key, cache_value: result, ttl_ms: CACHE_TTL_MS }).catch((e) => {
        logger.warn('[Integrations Service] Failed to cache Ozon attribute values', { cache_key, err: e?.message });
      });
    }
    return result;
  }

  /**
   * Догрузить в кэш mp_dict_values значения справочников Ozon (атрибуты с dictionary_id).
   * В карточке товара список подгружается при фокусе на поле; экспорт Excel до этого брал только БД — без вызова списки в файле пустые («Особенности» и др.).
   * @param {Array<{ cache_key: string, cache_value: unknown }>} mpAttributeCaches — cache_type mp_attributes
   * @param {Iterable<string>} existingDictCacheKeys — ключи уже существующих записей mp_dict_values
   * @param {{ maxCalls?: number }} [opts] — лимит запросов к API за один проход (по умолчанию 250)
   */
  async prefetchOzonDictionaryCachesFromMpAttributes(mpAttributeCaches, existingDictCacheKeys, opts = {}) {
    if (!this.cacheRepository || !this.usePostgreSQL) {
      return { fetched: 0, errors: 0, capped: false };
    }
    const maxCalls = Math.min(Math.max(Number(opts.maxCalls) || 250, 1), 500);
    const attempted = new Set([...(existingDictCacheKeys || [])].map((k) => String(k)));
    let fetched = 0;
    let errors = 0;
    const LIMIT = 500;

    for (const entry of mpAttributeCaches || []) {
      if (fetched >= maxCalls) break;
      const ck = String(entry.cache_key || '');
      const m = /^ozon:(\d+):(\d+)$/.exec(ck);
      if (!m) continue;
      const descId = Number(m[1]);
      const typeId = Number(m[2]);
      if (descId <= 0 || typeId <= 0) continue;

      const raw = this._safeParseJsonMaybe(entry.cache_value);
      if (raw == null) continue;
      let arr = Array.isArray(raw) ? raw : [];
      if (!arr.length && typeof raw === 'object' && Array.isArray(raw.result)) arr = raw.result;
      if (!arr.length && typeof raw === 'object' && Array.isArray(raw.attributes)) arr = raw.attributes;
      if (!Array.isArray(arr) || !arr.length) continue;

      for (const a of arr) {
        if (fetched >= maxCalls) break;
        const attrId = a?.id ?? a?.attribute_id;
        if (attrId == null || String(attrId).trim() === '') continue;
        const dictNum = this._ozonEffectiveDictionaryId(a);
        if (!dictNum) continue;

        const cacheKey = `ozon:${Number(attrId)}:${descId}:${typeId}:limit=${LIMIT}`;
        if (attempted.has(cacheKey)) continue;
        attempted.add(cacheKey);

        try {
          await this.getOzonAttributeValues(attrId, descId, typeId, { limit: LIMIT });
          fetched += 1;
        } catch (e) {
          errors += 1;
          logger.warn('[Integrations Service] Prefetch Ozon dict values for Excel failed', {
            cacheKey,
            err: e?.message
          });
        }
      }
    }

    return { fetched, errors, capped: fetched >= maxCalls };
  }

  /**
   * Поиск справочных значений характеристики Ozon по value.
   * POST /v1/description-category/attribute/values/search
   */
  async searchOzonAttributeValues(attribute_id, description_category_id, type_id, value, options = {}) {
    const descId = Number(description_category_id) || 0;
    const typeIdNum = Number(type_id) || 0;
    if (descId <= 0 || typeIdNum <= 0) {
      throw new Error('Для поиска значений атрибута Ozon нужны description_category_id и type_id > 0.');
    }
    const body = {
      attribute_id: Number(attribute_id),
      description_category_id: descId,
      limit: 100,
      type_id: typeIdNum,
      value: String(value || '').trim() || ''
    };
    const data = await this._ozonApiPost('/v1/description-category/attribute/values/search', body, {
      profileId: options.profileId ?? options.profile_id ?? null,
      organizationId: options.organizationId ?? options.organization_id ?? null,
      priority: options.priority || 'normal',
    });
    const list = data.result ?? data ?? [];
    return Array.isArray(list) ? list : [];
  }

  /**
   * Сохранить категории Ozon в БД
   */
  async saveOzonCategories(categories) {
    if (!this.usePostgreSQL) {
      logger.warn('[Integrations Service] PostgreSQL not enabled, skipping Ozon categories save');
      return { saved: 0, updated: 0, total: 0 };
    }

    return await transaction(async (client) => {
      let saved = 0;
      let updated = 0;
      
      // Сначала создаем маппинг marketplace_category_id -> db_id для родительских категорий
      const categoryIdMap = new Map();
      
      // Проходим по категориям дважды: сначала создаем/обновляем все категории,
      // затем обновляем parent_id на основе маппинга
      for (const cat of categories) {
        const categoryId = String(cat.id);
        
        // Проверяем, существует ли категория
        const existing = await client.query(
          `SELECT id FROM categories 
           WHERE marketplace = 'ozon' AND marketplace_category_id = $1`,
          [categoryId]
        );
        
        let dbId;
        if (existing.rows.length > 0) {
          dbId = existing.rows[0].id;
          // Обновляем существующую категорию (без parent_id пока)
          await client.query(
            `UPDATE categories 
             SET name = $1, path = $2, updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [cat.name, cat.path || cat.name, dbId]
          );
          updated++;
        } else {
          // Создаем новую категорию (без parent_id пока)
          const result = await client.query(
            `INSERT INTO categories (marketplace, marketplace_category_id, name, path)
             VALUES ('ozon', $1, $2, $3)
             RETURNING id`,
            [categoryId, cat.name, cat.path || cat.name]
          );
          dbId = result.rows[0].id;
          saved++;
        }
        
        categoryIdMap.set(categoryId, { dbId, parentId: cat.parent_id });
      }
      
      // Теперь обновляем parent_id для всех категорий
      for (const cat of categories) {
        const categoryId = String(cat.id);
        const categoryData = categoryIdMap.get(categoryId);
        
        if (categoryData && cat.parent_id) {
          // Находим parent_marketplace_id по parent_id из API
          const parentCategory = categories.find(c => c.id === cat.parent_id);
          if (parentCategory) {
            const parentCategoryId = String(parentCategory.id);
            const parentData = categoryIdMap.get(parentCategoryId);
            
            if (parentData) {
              await client.query(
                `UPDATE categories SET parent_id = $1 WHERE id = $2`,
                [parentData.dbId, categoryData.dbId]
              );
            }
          }
        }
      }
      
      logger.info(`[Integrations Service] Ozon categories saved: ${saved} new, ${updated} updated`);
      return { saved, updated, total: categories.length };
    });
  }

  /**
   * Получить категории Яндекс.Маркета
   * Из БД, если свежие (<24 ч), иначе загружает из API.
   * @param {boolean} [opts.dbOnly] — только из БД, никогда не вызывать внешний API
   */
  async getYandexCategories(opts = {}) {
    const forceRefresh = !!opts.forceRefresh;
    const dbOnly = !!opts.dbOnly;
    try {
      if (!forceRefresh && this.usePostgreSQL) {
        try {
          const dbCategories = await query(
            `SELECT marketplace_category_id as id, name, path, parent_id, updated_at
             FROM categories 
             WHERE marketplace = 'ym'
             ORDER BY name`
          );

          if (dbCategories.rows && dbCategories.rows.length > 0) {
            const lastUpdate = dbCategories.rows[0]?.updated_at;
            const now = new Date();
            const lastUpdateTime = lastUpdate ? new Date(lastUpdate) : null;
            const hoursSinceUpdate = lastUpdateTime ? (now - lastUpdateTime) / (1000 * 60 * 60) : 999;

            if (hoursSinceUpdate < 24 || dbOnly) {
              const mapped = dbCategories.rows.map(cat => ({
                id: String(cat.id),
                name: cat.name,
                path: cat.path || cat.name,
                marketplace_category_id: cat.id,
                marketplace: 'ym',
                parent_id: cat.parent_id ? String(cat.parent_id) : null
              })).filter(cat => cat.name && String(cat.name).trim() !== '');
              logger.info(`[Integrations Service] Returning ${mapped.length} Yandex categories from database (updated ${Math.round(hoursSinceUpdate)}h ago)`);
              return mapped;
            } else if (!dbOnly) {
              logger.info(`[Integrations Service] Yandex categories in DB are stale (${Math.round(hoursSinceUpdate)}h old), will refresh from API`);
            }
          }
        } catch (dbError) {
          if (!dbOnly) logger.warn('[Integrations Service] Error loading Yandex categories from DB, will try API:', dbError.message);
        }
      }

      if (dbOnly) return [];

      const categoriesFromAPI = await this.loadYandexCategoriesFromAPI();
      const filtered = categoriesFromAPI.filter(cat => cat.name && String(cat.name).trim() !== '');
      if (this.usePostgreSQL && filtered.length > 0) {
        await this.saveYandexCategories(filtered);
      }
      return filtered;
    } catch (error) {
      logger.error('[Integrations Service] Error getting Yandex categories:', error);

      if (this.usePostgreSQL) {
        try {
          const dbCategories = await query(
            `SELECT marketplace_category_id as id, name, path, parent_id
             FROM categories 
             WHERE marketplace = 'ym'
             ORDER BY name
             LIMIT 1000`
          );

          if (dbCategories.rows && dbCategories.rows.length > 0) {
            const mapped = dbCategories.rows.map(cat => ({
              id: String(cat.id),
              name: cat.name,
              path: cat.path || cat.name,
              marketplace_category_id: cat.id,
              marketplace: 'ym',
              parent_id: cat.parent_id ? String(cat.parent_id) : null
            })).filter(cat => cat.name && String(cat.name).trim() !== '');
            logger.info(`[Integrations Service] API failed, returning ${mapped.length} stale Yandex categories from DB`);
            return mapped;
          }
        } catch (dbError) {
          logger.warn('[Integrations Service] Failed to get Yandex categories from DB as fallback:', dbError.message);
        }
      }

      throw error;
    }
  }

  /**
   * Нормализация Api-Key Яндекс.Маркета: убрать пробелы, BOM, переносы строк.
   */
  _normalizeYandexApiKey(apiKey) {
    if (apiKey == null) return '';
    return String(apiKey).replace(/\s+/g, ' ').replace(/\uFEFF/g, '').trim();
  }

  /**
   * Дополнительные числовые поля из ответа GET /api/v1/account/balance (WB может отдавать «в обработке» и др.).
   * @private
   */
  _wbParseExtraBalanceAmounts(body) {
    if (!body || typeof body !== 'object') return [];
    const skip = new Set(['currency', 'current', 'for_withdraw']);
    const out = [];
    for (const [k, v] of Object.entries(body)) {
      if (skip.has(k)) continue;
      let n;
      if (typeof v === 'number' && Number.isFinite(v)) n = v;
      else if (typeof v === 'string' && String(v).trim() !== '') {
        n = Number(String(v).replace(',', '.').trim());
      } else continue;
      if (!Number.isFinite(n)) continue;
      const kl = String(k).toLowerCase().replace(/-/g, '_');
      let label;
      if (kl.includes('process') || kl.includes('pending') || kl.includes('queue')) {
        label = 'Платежи в обработке / ожидание';
      } else if (kl.includes('frozen') || kl.includes('block') || kl.includes('hold')) {
        label = 'Зарезервировано / заморозка';
      } else if (kl.includes('mutual') || kl.includes('settlement') || kl.includes('accrual')) {
        label = 'Взаиморасчёты / начисления';
      } else if (kl.includes('pay') || kl.includes('withdraw') || kl.includes('payout')) {
        label = 'Выплаты';
      } else {
        label = `Поле «${k}»`;
      }
      out.push({ key: k, label, amountRub: n });
    }
    out.sort((a, b) => String(a.key).localeCompare(String(b.key), 'en'));
    return out;
  }

  /**
   * Справка по магазину Яндекс.Маркета (GET /v2/campaigns/{id}) — суммы «кошелька» API не отдаёт.
   * @private
   */
  async _fetchYandexCampaignSnapshot(campaignId, apiKey) {
    const cid = Number(campaignId);
    if (!Number.isFinite(cid) || cid <= 0) {
      const err = new Error('Укажите campaign_id (магазин) в интеграции Яндекс.Маркета');
      err.statusCode = 400;
      throw err;
    }
    const key = this._normalizeYandexApiKey(apiKey);
    if (!key) {
      const err = new Error('Api-Key Яндекс.Маркета не настроен');
      err.statusCode = 400;
      throw err;
    }
    const fetch = (await import('node-fetch')).default;
    const agent = getYandexHttpsAgent();
    const url = `https://api.partner.market.yandex.ru/v2/campaigns/${encodeURIComponent(String(cid))}`;
    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'Api-Key': key },
        ...(agent ? { agent } : {})
      });
    } catch (e) {
      throw new Error(`Яндекс.Маркет: не удалось запросить магазин. ${formatYandexNetworkError(e)}`);
    }
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      let msg = `Яндекс.Маркет API ${response.status}`;
      try {
        const j = JSON.parse(text);
        const errs = j?.errors || j?.error?.errors;
        if (Array.isArray(errs) && errs[0]?.message) msg += `: ${errs[0].message}`;
        else if (j?.message) msg += `: ${j.message}`;
      } catch (_) {
        if (text) msg += `: ${text.substring(0, 200)}`;
      }
      if (response.status === 403) {
        msg +=
          ' Возможно, у токена нет доступа к магазину или нужен доступ «Просмотр финансовой информации» для отчётов в ЛК.';
      }
      const err = new Error(msg);
      err.statusCode = response.status;
      throw err;
    }
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      data = {};
    }
    const camp = data?.result?.campaign ?? data?.campaign ?? null;
    if (!camp || typeof camp !== 'object') {
      return { campaignId: cid, domain: null, placementType: null, businessId: null, businessName: null, clientId: null };
    }
    return {
      campaignId: cid,
      domain: camp.domain != null ? String(camp.domain) : null,
      placementType: camp.placementType != null ? String(camp.placementType) : null,
      businessId: camp.business?.id != null ? Number(camp.business.id) : null,
      businessName: camp.business?.name != null ? String(camp.business.name) : null,
      clientId: camp.clientId != null ? Number(camp.clientId) : null
    };
  }

  /**
   * Проверка токена Яндекс.Маркета через POST /v2/auth/token.
   * Возвращает { valid, message, scopes? }. Метод доступен только для Api-Key (не OAuth).
   */
  async _validateYandexToken(apiKey) {
    const key = this._normalizeYandexApiKey(apiKey);
    if (!key) {
      return { valid: false, message: 'Укажите API Key в настройках интеграции (Настройки → API и модули → Токены авторизации в кабинете Маркета).' };
    }
    const fetch = (await import('node-fetch')).default;
    const agent = getYandexHttpsAgent();
    const fetchOpts = agent ? { agent } : {};
    const url = 'https://api.partner.market.yandex.ru/v2/auth/token';

    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Api-Key': key
        },
        body: JSON.stringify({}),
        ...fetchOpts
      });
    } catch (netErr) {
      // Запасная проверка тем же хостом, что и синхронизация заказов (GET /v2/campaigns)
      try {
        const campaignsUrl = 'https://api.partner.market.yandex.ru/v2/campaigns';
        const res2 = await fetch(campaignsUrl, {
          method: 'GET',
          headers: {
            'Api-Key': key,
            'Content-Type': 'application/json'
          },
          ...fetchOpts
        });
        if (res2.ok) {
          return {
            valid: true,
            message:
              'Яндекс.Маркет: API Key принят (проверка через GET /v2/campaigns). POST /v2/auth/token с этого сервера недоступен — часто из‑за прокси/firewall; убедитесь, что для Node задан HTTPS_PROXY.',
            scopes: []
          };
        }
        const t = await res2.text().catch(() => '');
        if (res2.status === 401 || res2.status === 403) {
          const hint = key.startsWith('ACMA:')
            ? ' Нужен Api-Key из кабинета (Настройки → API и модули → Токены авторизации).'
            : ' Проверьте, что вставлен Api-Key формата ACMA:...';
          return {
            valid: false,
            message: `Яндекс.Маркет: ключ не принят (${res2.status}).${hint}${t ? ` ${t.substring(0, 180)}` : ''}`
          };
        }
      } catch (_) {
        /* оба запроса недоступны */
      }
      return {
        valid: false,
        message: `Яндекс.Маркет: сеть — ${formatYandexNetworkError(netErr, url)}`
      };
    }

    const bodyText = await response.text();
    let body = {};
    try {
      body = bodyText ? JSON.parse(bodyText) : {};
    } catch (_) {}

    if (response.ok) {
      const scopes = body?.result?.apiKey?.authScopes ?? body?.apiKey?.authScopes ?? [];
      const name = body?.result?.apiKey?.name ?? body?.apiKey?.name ?? '';
      const scopeStr = Array.isArray(scopes) && scopes.length ? scopes.join(', ') : '';
      const msg = scopeStr
        ? `Яндекс.Маркет: токен валиден${name ? ` (${name})` : ''}. Доступы: ${scopeStr}`
        : 'Яндекс.Маркет: токен валиден';
      return { valid: true, message: msg, scopes: Array.isArray(scopes) ? scopes : [] };
    }

    const errMsg = body?.errors?.[0]?.message ?? body?.message ?? bodyText?.substring(0, 150) ?? '';
    if (response.status === 401) {
      const hint = key.startsWith('ACMA:')
        ? ' Токен должен быть Api-Key из кабинета (Настройки → API и модули → Токены авторизации), не OAuth.'
        : ' Убедитесь, что скопировали именно Api-Key (формат ACMA:...), не пароль и не OAuth-токен.';
      return {
        valid: false,
        message: `Яндекс.Маркет: токен не принят (401).${hint}${errMsg ? ` Ответ API: ${errMsg}` : ''}`
      };
    }
    if (response.status === 403) {
      return {
        valid: false,
        message: `Яндекс.Маркет: доступ запрещён (403).${errMsg ? ` ${errMsg}` : ''}`
      };
    }
    return {
      valid: false,
      message: `Яндекс.Маркет: ошибка ${response.status}.${errMsg ? ` ${errMsg}` : ''}`
    };
  }

  /**
   * Загрузить категории Яндекс.Маркета из API
   * Endpoint: https://api.partner.market.yandex.ru/v2/categories/tree
   */
  async loadYandexCategoriesFromAPI() {
    const integrations = await this.getAll();
    const yandexIntegration = integrations.find(i => i.code === 'yandex');
    const api_key = this._normalizeYandexApiKey(yandexIntegration?.config?.api_key);

    if (!api_key) {
      throw new Error('Необходим API Key для подключения к Яндекс.Маркету. Настройте интеграцию на странице "Интеграции".');
    }

    const fetch = (await import('node-fetch')).default;
    const apiUrl = 'https://api.partner.market.yandex.ru/v2/categories/tree';
    const agent = getYandexHttpsAgent();
    const fetchBase = agent ? { agent } : {};

    // API Яндекс.Маркета: только заголовок Api-Key (документация — не использовать Authorization: Bearer)
    const headers = {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Api-Key': api_key
    };

    let response = await fetch(apiUrl, {
      method: 'GET',
      headers,
      ...fetchBase
    });

    if (response.status === 405 || response.status === 404) {
      response = await fetch(apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
        ...fetchBase
      });
    }

    logger.info(`[Integrations Service] Yandex categories from: ${apiUrl}, status: ${response.status}`);

    if (!response.ok) {
      const errorText = await response.text();
      let errorMsg = `Ошибка API Яндекс.Маркета: ${response.status}`;
      if (response.status === 401 || response.status === 403) {
        errorMsg += '. Проверьте API Key в настройках интеграции. Для Api-Key укажите токен из кабинета: Настройки → API и модули → Токены авторизации; убедитесь, что у токена есть доступ к методам категорий.';
      } else if (errorText) {
        errorMsg += ` - ${errorText.substring(0, 200)}`;
      }
      throw new Error(errorMsg);
    }

    const data = await response.json();

    const flattenCategories = (categories, parentPath = '', parentId = null) => {
      const arr = Array.isArray(categories) ? categories : [];

      let result = [];
      for (const category of arr) {
        const categoryId = category.id ?? category.categoryId ?? category.typeId;
        const rawName = category.name ?? category.categoryName ?? category.title ?? '';
        const displayName = rawName && String(rawName).trim() ? rawName.trim() : null;
        const children = category.children ?? category.subcategories ?? category.childCategories ?? [];

        if (displayName && categoryId) {
          const categoryPath = parentPath ? `${parentPath} > ${displayName}` : displayName;
          result.push({
            id: String(categoryId),
            name: displayName,
            path: categoryPath,
            parent_id: parentId ? String(parentId) : null
          });
          if (children.length > 0) {
            const childCategories = flattenCategories(children, categoryPath, categoryId);
            result = result.concat(childCategories);
          }
        } else if (children.length > 0) {
          const childCategories = flattenCategories(children, parentPath, parentId);
          result = result.concat(childCategories);
        }
      }
      return result;
    };

    let tree = data.result?.result ?? data.result?.categories ?? data.categories ?? data.result ?? data;
    if (!Array.isArray(tree)) {
      tree = tree && typeof tree === 'object' ? (tree.categories ?? tree.children ?? []) : [];
    }
    tree = Array.isArray(tree) ? tree : [];

    const flatCategories = flattenCategories(tree);

    logger.info(`[Integrations Service] Loaded ${flatCategories.length} Yandex categories from API`);
    return flatCategories;
  }

  /**
   * Нормализация одной характеристики категории YM для UI (ProductForm).
   * @private
   */
  _normalizeYandexCategoryParameter(p) {
    if (!p || p.id == null) return null;
    const id = Number(p.id);
    if (!Number.isFinite(id)) return null;
    const name = (p.name && String(p.name).trim()) ? String(p.name).trim() : `Параметр ${id}`;
    const ymType = String(p.type || 'TEXT').toUpperCase();
    const values = Array.isArray(p.values) ? p.values : [];
    let type = 'string';
    let dictionary_options = null;
    if (ymType === 'ENUM' && values.length > 0) {
      type = 'dictionary';
      dictionary_options = values
        .filter((v) => v && v.id != null)
        .map((v) => ({
          id: v.id,
          label: String(v.value ?? v.description ?? v.id)
        }));
    } else if (ymType === 'BOOLEAN') {
      type = 'boolean';
    } else if (ymType === 'NUMERIC') {
      type = 'number';
    }
    return {
      id,
      name,
      description: p.description ? String(p.description) : '',
      required: Boolean(p.required),
      multivalue: Boolean(p.multivalue),
      filtering: Boolean(p.filtering),
      distinctive: Boolean(p.distinctive),
      ym_parameter_type: ymType,
      type,
      dictionary_options,
      constraints: p.constraints && typeof p.constraints === 'object' ? p.constraints : null,
      allow_custom: Boolean(p.allowCustomValues)
    };
  }

  /**
   * Характеристики листовой категории Яндекс.Маркета (для заполнения карточки).
   * POST https://api.partner.market.yandex.ru/v2/category/{categoryId}/parameters
   * Опционально ?businessId= — из интеграции (business_id / campaign_id).
   *
   * @param {number|string} categoryId
   * @param {{ forceRefresh?: boolean }} [opts]
   * @returns {Promise<object[]>}
   */
  async getYandexCategoryContentParameters(categoryId, opts = {}) {
    const catIdStr = categoryId != null ? String(categoryId).trim().replace(/\s+/g, '') : '';
    if (!catIdStr || !/^\d+$/.test(catIdStr)) {
      throw new Error('Некорректный id категории Яндекс.Маркета (ожидается числовой id листовой категории из дерева Маркета).');
    }

    let api_key = null;
    let businessId = null;
    try {
      const ctx = await this._resolveYandexBusinessApiContext({
        profileId: opts.profileId ?? opts.profile_id ?? null,
        organizationId: opts.organizationId ?? opts.organization_id ?? null
      });
      api_key = ctx.apiKey;
      businessId = ctx.businessId;
    } catch (e) {
      // fallback: глобальная интеграция (как раньше)
      const integrations = await this.getAll();
      const yandexIntegration = integrations.find((i) => i.code === 'yandex');
      api_key = this._normalizeYandexApiKey(yandexIntegration?.config?.api_key);
      if (!api_key) {
        throw e?.message
          ? e
          : new Error('Необходим API Key Яндекс.Маркета. Настройте интеграцию на странице «Интеграции».');
      }
      const cfg = yandexIntegration?.config || {};
      const businessIdRaw = cfg.business_id ?? cfg.businessId ?? cfg.campaign_id ?? cfg.campaignId;
      if (businessIdRaw != null && String(businessIdRaw).trim() !== '') {
        const n = Number(businessIdRaw);
        if (Number.isFinite(n) && n > 0) businessId = n;
      }
    }

    const forceRefresh = this._isTruthy(opts.forceRefresh || opts.force_refresh || opts.force);
    const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
    const cache_type = 'mp_attributes';
    const cache_key = `ym:v3:${catIdStr}:${businessId || 0}`;

    if (!forceRefresh) {
      const cached = await this._cacheGet({ cache_type, cache_key });
      if (Array.isArray(cached)) return cached;
    }

    const fetch = (await import('node-fetch')).default;
    let url = `https://api.partner.market.yandex.ru/v2/category/${catIdStr}/parameters`;
    if (businessId != null) {
      url += `?businessId=${businessId}`;
    }

    const agent = getYandexHttpsAgent();
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Api-Key': api_key
      },
      body: JSON.stringify({}),
      ...(agent && { agent })
    });

    const errorText = await response.text();
    let data = {};
    try {
      data = errorText ? JSON.parse(errorText) : {};
    } catch (_) {
      data = {};
    }

    if (!response.ok) {
      const errMsg = data?.errors?.[0]?.message ?? data?.message ?? errorText?.substring(0, 300) ?? '';
      if (response.status === 401 || response.status === 403) {
        throw new Error(`Яндекс.Маркет: нет доступа к характеристикам категории (${response.status}). Проверьте API Key и права offers-and-cards-management. ${errMsg}`.trim());
      }
      throw new Error(`Яндекс.Маркет: ошибка ${response.status} при запросе параметров категории. ${errMsg}`.trim());
    }

    if (data.status && String(data.status).toUpperCase() === 'ERROR') {
      const errMsg = data?.errors?.[0]?.message ?? 'Неизвестная ошибка API';
      throw new Error(`Яндекс.Маркет: ${errMsg}`);
    }

    const result = data.result ?? data;
    const rawParams = Array.isArray(result?.parameters) ? result.parameters : [];
    const normalized = dedupeYmCategoryParamsByName(
      rawParams.map((p) => this._normalizeYandexCategoryParameter(p)).filter(Boolean)
    );

    await this._cacheSet({ cache_type, cache_key, cache_value: normalized, ttl_ms: CACHE_TTL_MS }).catch((e) => {
      logger.warn('[Integrations Service] Failed to cache Yandex category parameters', { cache_key, err: e?.message });
    });

    logger.info(`[Integrations Service] Yandex category ${catIdStr} parameters: ${normalized.length} fields`);
    return normalized;
  }

  /**
   * Сохранить категории Яндекс.Маркета в БД
   */
  async saveYandexCategories(categories) {
    if (!this.usePostgreSQL) {
      logger.warn('[Integrations Service] PostgreSQL not enabled, skipping Yandex categories save');
      return { saved: 0, updated: 0, total: 0 };
    }

    return await transaction(async (client) => {
      let saved = 0;
      let updated = 0;
      const categoryIdMap = new Map();

      for (const cat of categories) {
        const categoryId = String(cat.id);

        const existing = await client.query(
          `SELECT id FROM categories 
           WHERE marketplace = 'ym' AND marketplace_category_id = $1`,
          [categoryId]
        );

        let dbId;
        if (existing.rows.length > 0) {
          dbId = existing.rows[0].id;
          await client.query(
            `UPDATE categories 
             SET name = $1, path = $2, updated_at = CURRENT_TIMESTAMP
             WHERE id = $3`,
            [cat.name, cat.path || cat.name, dbId]
          );
          updated++;
        } else {
          const result = await client.query(
            `INSERT INTO categories (marketplace, marketplace_category_id, name, path)
             VALUES ('ym', $1, $2, $3)
             RETURNING id`,
            [categoryId, cat.name, cat.path || cat.name]
          );
          dbId = result.rows[0].id;
          saved++;
        }

        categoryIdMap.set(categoryId, { dbId, parentId: cat.parent_id });
      }

      for (const cat of categories) {
        const categoryId = String(cat.id);
        const categoryData = categoryIdMap.get(categoryId);

        if (categoryData && cat.parent_id) {
          const parentCategory = categories.find(c => c.id === cat.parent_id);
          if (parentCategory) {
            const parentCategoryId = String(parentCategory.id);
            const parentData = categoryIdMap.get(parentCategoryId);

            if (parentData) {
              await client.query(
                `UPDATE categories SET parent_id = $1 WHERE id = $2`,
                [parentData.dbId, categoryData.dbId]
              );
            }
          }
        }
      }

      logger.info(`[Integrations Service] Yandex categories saved: ${saved} new, ${updated} updated`);
      return { saved, updated, total: categories.length };
    });
  }

  /**
   * Обновить категории Яндекс.Маркета вручную
   */
  async updateYandexCategories() {
    try {
      logger.info('[Integrations Service] Starting manual update of Yandex categories...');

      const categories = await this.loadYandexCategoriesFromAPI();

      if (this.usePostgreSQL && categories.length > 0) {
        const saveResult = await this.saveYandexCategories(categories);
        logger.info('[Integrations Service] Yandex categories update completed:', saveResult);
        return { success: true, categories: saveResult };
      }

      return { success: true, categories: { total: categories.length } };
    } catch (error) {
      logger.error('[Integrations Service] Error updating Yandex categories:', error);
      throw error;
    }
  }

  /**
   * Обновить категории Ozon вручную
   * Принудительно загружает категории из API и сохраняет в БД
   */
  async updateOzonCategories() {
    try {
      logger.info('[Integrations Service] Starting manual update of Ozon categories...');
      
      // Загружаем из API
      const categories = await this.loadOzonCategoriesFromAPI();
      
      // Сохраняем в БД
      if (this.usePostgreSQL && categories.length > 0) {
        const saveResult = await this.saveOzonCategories(categories);
        logger.info('[Integrations Service] Ozon categories update completed:', saveResult);
        return {
          success: true,
          categories: saveResult
        };
      }
      
      return {
        success: true,
        categories: { total: categories.length }
      };
      
    } catch (error) {
      logger.error('[Integrations Service] Error updating Ozon categories:', error);
      throw error;
    }
  }

  /**
   * Загрузить комиссии из API Wildberries
   * @private
   */
  async _fetchWildberriesCommissionsFromAPI(locale = 'ru', scope = {}) {
    const config = await this.getMarketplaceConfig('wildberries', scope);
    const apiKey = this._normalizeWbToken(config?.api_key ?? config?.apiKey);
    if (!apiKey) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }

    const url = `https://common-api.wildberries.ru/api/v1/tariffs/commission?locale=${locale}`;
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'Authorization': `Bearer ${apiKey}` }
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Unknown error');
      const err = new Error(`Ошибка API Wildberries: ${response.status} - ${errorText}`);
      err.statusCode = response.status;
      throw err;
    }

    const data = await response.json();
    return data;
  }

  /**
   * Обновить комиссии Wildberries (вызывается из планировщика)
   * Загружает комиссии из API и сохраняет в БД
   */
  async updateWildberriesCommissions(scope = {}) {
    try {
      logger.info('[Integrations Service] Starting WB commissions update...', {
        profileId: scope.profileId ?? null,
        organizationId: scope.organizationId ?? null,
      });
      
      const config = await this.getMarketplaceConfig('wildberries', scope);
      const apiKey = this._normalizeWbToken(config?.api_key ?? config?.apiKey);
      if (!apiKey) {
        logger.warn('[Integrations Service] WB API key not configured, skipping commissions update');
        return { success: false, message: 'API ключ не настроен' };
      }

      const wbMarketplaceService = (await import('./wbMarketplace.service.js')).default;

      const commissionsData = await this._fetchWildberriesCommissionsFromAPI('ru', scope);
      
      // Преобразуем данные в формат для сохранения в БД
      // API возвращает { report: [...] }, где каждый элемент имеет структуру:
      // { parentID, parentName, subjectID, subjectName, kgvpBooking, kgvpMarketplace, kgvpPickup, kgvpSupplier, kgvpSupplierExpress, paidStorageKgvp }
      let commissions = [];
      if (commissionsData.report && Array.isArray(commissionsData.report)) {
        commissions = commissionsData.report;
      } else if (commissionsData.data && Array.isArray(commissionsData.data)) {
        commissions = commissionsData.data;
      } else if (Array.isArray(commissionsData)) {
        commissions = commissionsData;
      }
      
      if (commissions.length === 0) {
        logger.warn('[Integrations Service] No commissions data found in API response');
        return { success: false, message: 'Нет данных о комиссиях в ответе API' };
      }
      
      // Сохраняем в БД через wbMarketplaceService
      // wbMarketplaceService.saveCommissions() ожидает массив объектов с полями:
      // subjectID, name (или categoryName), kgvpMarketplace, kgvpSupplier и т.д.
      const saveResult = await wbMarketplaceService.saveCommissions(commissions);
      
      logger.info('[Integrations Service] WB commissions updated successfully', saveResult);
      return { 
        success: true, 
        message: 'Комиссии обновлены успешно',
        data: saveResult
      };
    } catch (error) {
      const status = error?.statusCode ?? error?.status ?? null;
      const msg = error?.message || '';
      if (status === 401 || String(msg).includes('401') || String(msg).toLowerCase().includes('unauthorized')) {
        logger.warn('[Integrations Service] WB commissions update skipped (unauthorized). Check WB API token.');
        return { success: false, message: 'WB: нет доступа к API (токен недействителен/отозван). Обновите токен в настройках WB.' };
      }
      logger.error('[Integrations Service] Error updating WB commissions:', error);
      throw error;
    }
  }

  /**
   * Найти любой конфиг маркетплейса с ключами (кабинет организации или integrations).
   * Для ночных задач — без profileId; для UI — в рамках профиля пользователя.
   * @private
   */
  async _findAnyMarketplaceConfig(type, { profileId = null } = {}) {
    if (!this.usePostgreSQL) return null;
    try {
      let cabSql = `
        SELECT mc.config
        FROM marketplace_cabinets mc
        INNER JOIN organizations o ON o.id = mc.organization_id
        WHERE mc.marketplace_type = $1
          AND COALESCE(mc.is_active, true) = true`;
      const cabParams = [type];
      if (profileId != null && profileId !== '') {
        cabSql += ` AND o.profile_id = $2`;
        cabParams.push(profileId);
      }
      cabSql += ` ORDER BY o.name ASC NULLS LAST, mc.sort_order ASC NULLS LAST, mc.id ASC`;
      const cabResult = await query(cabSql, cabParams);
      for (const row of cabResult.rows || []) {
        const parsed =
          this._safeParseJsonMaybe(row.config) ??
          (row.config && typeof row.config === 'object' ? row.config : null);
        if (parsed && this._hasCredentialsForBalance(type, parsed)) return parsed;
      }

      let intSql = `
        SELECT config FROM integrations
        WHERE code = $1 AND type = 'marketplace' AND is_active = true`;
      const intParams = [type];
      if (profileId != null && profileId !== '') {
        intSql += ` AND profile_id = $2`;
        intParams.push(profileId);
      }
      intSql += ` ORDER BY updated_at DESC NULLS LAST, id DESC`;
      const intResult = await query(intSql, intParams);
      for (const row of intResult.rows || []) {
        const parsed =
          this._safeParseJsonMaybe(row.config) ??
          (row.config && typeof row.config === 'object' ? row.config : null);
        if (parsed && this._hasCredentialsForBalance(type, parsed)) return parsed;
      }
    } catch (e) {
      logger.warn('[Integrations Service] _findAnyMarketplaceConfig:', e?.message || e);
    }
    return null;
  }

  /**
   * Кабинеты Ozon с включённым запретом авто-добавления в акции.
   * @returns {Promise<Array<{ client_id: string, api_key: string, organizationId?: number|null, profileId?: number|null }>>}
   */
  async listOzonConfigsWithBlockAutoPromotions() {
    if (!this.usePostgreSQL) return [];

    const scopes = [];
    const seen = new Set();

    const pushScope = (cfg, meta = {}) => {
      if (!isOzonBlockAutoPromotionsEnabled(cfg)) return;
      const { client_id, api_key } = pickOzonCredentials(cfg);
      if (!client_id || !api_key) return;
      const dedupeKey = `${String(client_id).trim()}:${String(api_key).trim()}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      scopes.push({
        client_id: String(client_id).trim(),
        api_key: String(api_key).trim(),
        organizationId: meta.organizationId ?? null,
        profileId: meta.profileId ?? null,
      });
    };

    try {
      const cabResult = await query(
        `SELECT mc.organization_id, mc.config, o.profile_id
         FROM marketplace_cabinets mc
         LEFT JOIN organizations o ON o.id = mc.organization_id
         WHERE mc.marketplace_type = 'ozon'
           AND COALESCE(mc.is_active, true) = true
         ORDER BY mc.id ASC`
      );
      for (const row of cabResult.rows || []) {
        const parsed =
          this._safeParseJsonMaybe(row.config) ??
          (row.config && typeof row.config === 'object' ? row.config : null);
        pushScope(parsed, {
          organizationId: row.organization_id != null ? Number(row.organization_id) : null,
          profileId: row.profile_id != null ? Number(row.profile_id) : null,
        });
      }
    } catch (e) {
      logger.warn('[Integrations Service] listOzonConfigsWithBlockAutoPromotions cabinets:', e?.message || e);
    }

    try {
      const intResult = await query(
        `SELECT profile_id, organization_id, config
         FROM integrations
         WHERE code = 'ozon' AND type = 'marketplace' AND is_active = true
         ORDER BY updated_at DESC NULLS LAST, id DESC`
      );
      for (const row of intResult.rows || []) {
        const parsed =
          this._safeParseJsonMaybe(row.config) ??
          (row.config && typeof row.config === 'object' ? row.config : null);
        pushScope(parsed, {
          organizationId: row.organization_id != null ? Number(row.organization_id) : null,
          profileId: row.profile_id != null ? Number(row.profile_id) : null,
        });
      }
    } catch (e) {
      logger.warn('[Integrations Service] listOzonConfigsWithBlockAutoPromotions integrations:', e?.message || e);
    }

    return scopes;
  }

  /** Есть ли в объекте конфига учётные данные для запроса баланса / API. */
  _hasCredentialsForBalance(type, cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    if (type === 'ozon') {
      const c = String(cfg.client_id ?? cfg.clientId ?? '').trim();
      const k = String(cfg.api_key ?? cfg.apiKey ?? '').trim();
      return !!(c && k);
    }
    if (type === 'wildberries') {
      const raw = cfg.api_key ?? cfg.apiKey;
      return !!(raw && this._normalizeWbToken(raw));
    }
    if (type === 'yandex') {
      return !!this._normalizeYandexApiKey(cfg.api_key ?? cfg.apiKey);
    }
    return false;
  }

  /**
   * Первый активный кабинет маркетплейса по организациям профиля (для подписи источника и конфига).
   * @returns {Promise<null|{ config: object, cabinetId: number, cabinetName: string|null, organizationId: number, organizationName: string|null }>}
   * @private
   */
  async _getFirstCabinetBalanceRow(marketplaceType, profileId) {
    if (!this.usePostgreSQL || profileId == null || profileId === '') return null;
    try {
      const result = await query(
        `SELECT mc.id AS cabinet_id,
                mc.name AS cabinet_name,
                mc.config AS config,
                o.id AS organization_id,
                o.name AS organization_name
         FROM marketplace_cabinets mc
         INNER JOIN organizations o ON o.id = mc.organization_id
         WHERE o.profile_id = $1
           AND mc.marketplace_type = $2
           AND COALESCE(mc.is_active, true) = true
         ORDER BY o.name ASC NULLS LAST, mc.sort_order ASC NULLS LAST, mc.id ASC
         LIMIT 1`,
        [profileId, marketplaceType]
      );
      const row = result.rows[0];
      if (!row) return null;
      const raw = row.config;
      const parsed =
        this._safeParseJsonMaybe(raw) ?? (raw && typeof raw === 'object' ? raw : null);
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        config: parsed,
        cabinetId: row.cabinet_id,
        cabinetName: row.cabinet_name != null ? String(row.cabinet_name) : null,
        organizationId: row.organization_id,
        organizationName: row.organization_name != null ? String(row.organization_name) : null
      };
    } catch (e) {
      logger.warn('[Integrations Service] marketplace_cabinets config lookup:', e?.message || e);
      return null;
    }
  }

  /**
   * Подпись источника данных для баланса (профиль или организация + кабинет).
   * @private
   */
  _balanceContextPayload(keysSource, cabinetMeta) {
    if (keysSource === 'integrations') {
      return {
        contextDescription: 'Профиль: общие интеграции (без привязки к организации)',
        organizationId: null,
        organizationName: null,
        cabinetId: null,
        cabinetName: null
      };
    }
    if (keysSource === 'marketplace_cabinet' && cabinetMeta && typeof cabinetMeta === 'object') {
      const org = String(cabinetMeta.organizationName || '').trim() || '—';
      const cab = String(cabinetMeta.cabinetName || '').trim() || 'Кабинет';
      return {
        contextDescription: `Организация «${org}», кабинет «${cab}»`,
        organizationId: cabinetMeta.organizationId ?? null,
        organizationName: org,
        cabinetId: cabinetMeta.cabinetId ?? null,
        cabinetName: cab
      };
    }
    return {
      contextDescription: null,
      organizationId: null,
      organizationName: null,
      cabinetId: null,
      cabinetName: null
    };
  }

  /**
   * Конфиг для баланса: сначала integrations по profile_id, иначе кабинет организации этого профиля.
   * @returns {Promise<{ config: object, source: 'integrations'|'marketplace_cabinet'|'none', cabinetMeta: object|null }>}
   */
  async _resolveMarketplaceConfigForBalance(type, profileId) {
    const fromInt = await this.getMarketplaceConfig(type, { profileId });
    if (this._hasCredentialsForBalance(type, fromInt)) {
      return {
        config: fromInt && typeof fromInt === 'object' ? fromInt : {},
        source: 'integrations',
        cabinetMeta: null
      };
    }
    const cabRow = await this._getFirstCabinetBalanceRow(type, profileId);
    if (cabRow && this._hasCredentialsForBalance(type, cabRow.config)) {
      return {
        config: cabRow.config,
        source: 'marketplace_cabinet',
        cabinetMeta: {
          organizationId: cabRow.organizationId,
          organizationName: cabRow.organizationName,
          cabinetId: cabRow.cabinetId,
          cabinetName: cabRow.cabinetName
        }
      };
    }
    return {
      config: fromInt && typeof fromInt === 'object' ? fromInt : {},
      source: 'none',
      cabinetMeta: null
    };
  }

  /**
   * Ozon: «конец периода» из отчёта движения средств (ближе всего к балансу в ЛК; не кошелёк рекламы).
   * @private
   */
  _ozonExtractEndBalanceFromCashFlowPayload(data) {
    const result = data?.result ?? data;
    if (!result || typeof result !== 'object') return { value: null, periodEndMs: 0 };

    const candidates = [];
    const pushDetail = (det) => {
      if (!det || typeof det !== 'object') return;
      const end = Number(det.end_balance_amount);
      if (!Number.isFinite(end)) return;
      const pend = det.period?.end ?? det.period_end;
      const ts = pend ? new Date(pend).getTime() : 0;
      candidates.push({ end, ts: Number.isFinite(ts) ? ts : 0 });
    };

    const rootDetails = result.details;
    if (Array.isArray(rootDetails)) rootDetails.forEach(pushDetail);
    else pushDetail(rootDetails);

    const flows = result.cash_flows;
    if (Array.isArray(flows)) {
      for (const row of flows) {
        if (row?.details) {
          if (Array.isArray(row.details)) row.details.forEach(pushDetail);
          else pushDetail(row.details);
        }
      }
    }

    if (candidates.length === 0) return { value: null, periodEndMs: 0 };
    candidates.sort((a, b) => a.ts - b.ts);
    const best = candidates[candidates.length - 1];
    return { value: best.end, periodEndMs: best.ts };
  }

  /**
   * Ozon: баланс по отчёту cash-flow-statement за текущий календарный месяц (агрегат по страницам).
   * @param {number|string|null} profileId
   * @param {object|null} [ozonOverride] — явный конфиг (например из marketplace_cabinets)
   * @param {string} [cacheContextId='profile'] — суффикс кэша (разные кабинеты / профиль)
   */
  async _fetchOzonCashFlowEndBalance(profileId, ozonOverride = null, cacheContextId = 'profile') {
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999));
    const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const ctx = String(cacheContextId || 'profile').replace(/[^\w:.-]/g, '_').slice(0, 80);
    const cacheKey = `ozon_cash_flow_end:${profileId ?? 'default'}:${monthKey}:${ctx}`;
    const cached = await this._cacheGet({ cache_type: 'marketplace_balance', cache_key: cacheKey });
    if (cached && typeof cached === 'object' && Number.isFinite(Number(cached.amountRub))) {
      return Number(cached.amountRub);
    }

    let bestEnd = null;
    let bestTs = 0;
    const pageCountMax = 25;
    for (let page = 1; page <= pageCountMax; page++) {
      const data = await this._ozonApiPost(
        '/v1/finance/cash-flow-statement/list',
        {
          date: { from: from.toISOString(), to: to.toISOString() },
          with_details: true,
          page,
          page_size: 50
        },
        ozonOverride && typeof ozonOverride === 'object'
          ? { profileId, ozonOverride }
          : { profileId }
      );
      const { value, periodEndMs } = this._ozonExtractEndBalanceFromCashFlowPayload(data);
      if (value != null && periodEndMs >= bestTs) {
        bestTs = periodEndMs;
        bestEnd = value;
      }
      const result = data?.result ?? data;
      const pc = Number(result?.page_count);
      if (Number.isFinite(pc) && pc > 0 && page >= pc) break;
    }

    if (bestEnd == null || !Number.isFinite(bestEnd)) return null;
    await this._cacheSet({
      cache_type: 'marketplace_balance',
      cache_key: cacheKey,
      cache_value: { amountRub: bestEnd, at: new Date().toISOString() },
      ttl_ms: 5 * 60 * 1000
    });
    return bestEnd;
  }

  /**
   * Wildberries Finance API: баланс продавца (нужна категория «Финансы» у токена). Лимит ~1 запрос / мин.
   * @param {number|string|null} profileId
   * @param {object|null} [wbOverride] — явный конфиг (например из marketplace_cabinets)
   * @param {string} [cacheContextId='profile'] — суффикс кэша (разные кабинеты / профиль)
   */
  async _fetchWildberriesFinanceBalance(profileId, wbOverride = null, cacheContextId = 'profile') {
    const ctx = String(cacheContextId || 'profile').replace(/[^\w:.-]/g, '_').slice(0, 80);
    const cacheKey = `wb_finance_balance:${profileId ?? 'default'}:${ctx}`;
    const cached = await this._cacheGet({ cache_type: 'marketplace_balance', cache_key: cacheKey });
    if (cached && typeof cached === 'object') return cached;

    const config =
      wbOverride && typeof wbOverride === 'object'
        ? wbOverride
        : await this.getMarketplaceConfig('wildberries', { profileId });
    const apiKey = this._normalizeWbToken(config?.api_key ?? config?.apiKey);
    if (!apiKey) {
      const err = new Error('API ключ Wildberries не настроен');
      err.statusCode = 400;
      throw err;
    }

    const fetch = (await import('node-fetch')).default;
    const url = 'https://finance-api.wildberries.ru/api/v1/account/balance';
    const authHeader = `Bearer ${apiKey}`;
    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: authHeader }
      });
    } catch (e) {
      throw new Error('Не удалось связаться с Finance API Wildberries. Проверьте сеть.');
    }

    const text = await response.text().catch(() => '');
    if (response.status === 429) {
      throw new Error('Wildberries: лимит запросов баланса (не чаще 1 раза в минуту). Подождите и обновите.');
    }
    if (!response.ok) {
      let detail = text?.substring(0, 400) || '';
      try {
        const j = JSON.parse(text);
        detail = String(j?.detail || j?.message || detail);
      } catch (_) {}
      const low = detail.toLowerCase();
      if (response.status === 401 || response.status === 403) {
        if (low.includes('scope') || low.includes('not allowed')) {
          throw new Error('Wildberries: для баланса нужен токен с категорией «Финансы» (Finance) в ЛК WB → Доступ к API.');
        }
        throw new Error('Wildberries: Finance API не авторизовал запрос. Проверьте токен.');
      }
      throw new Error(`Wildberries Finance API: ${response.status}${detail ? ` — ${detail}` : ''}`);
    }

    let body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch (_) {
      body = {};
    }
    const out = {
      currency: body.currency != null ? String(body.currency) : 'RUB',
      currentRub: Number(body.current),
      forWithdrawRub: Number(body.for_withdraw),
      extraAmounts: this._wbParseExtraBalanceAmounts(body)
    };
    if (!Number.isFinite(out.currentRub)) out.currentRub = null;
    if (!Number.isFinite(out.forWithdrawRub)) out.forWithdrawRub = null;

    await this._cacheSet({
      cache_type: 'marketplace_balance',
      cache_key: cacheKey,
      cache_value: out,
      ttl_ms: 55 * 1000
    });
    return out;
  }

  /**
   * Балансы по маркетплейсам для дашборда (Ozon — отчёт о движении средств; WB — Finance API; Я.Маркет — нет аналога в Partner API).
   * @param {{ profileId?: number|string|null }} opts
   */
  async getMarketplaceAccountBalances(opts = {}) {
    const profileId = opts.profileId ?? opts.profile_id ?? null;

    const {
      config: ozonCfg,
      source: ozonKeysSource,
      cabinetMeta: ozonCabinetMeta
    } = await this._resolveMarketplaceConfigForBalance('ozon', profileId);
    const ozonConfigured = ozonKeysSource !== 'none';
    const ozonCtx = this._balanceContextPayload(ozonKeysSource, ozonCabinetMeta);
    const ozonCacheId =
      ozonKeysSource === 'marketplace_cabinet' && ozonCabinetMeta?.cabinetId != null
        ? `cabinet:${ozonCabinetMeta.cabinetId}`
        : 'profile';

    const {
      config: wbCfg,
      source: wbKeysSource,
      cabinetMeta: wbCabinetMeta
    } = await this._resolveMarketplaceConfigForBalance('wildberries', profileId);
    const wbConfigured = wbKeysSource !== 'none';
    const wbCtx = this._balanceContextPayload(wbKeysSource, wbCabinetMeta);
    const wbCacheId =
      wbKeysSource === 'marketplace_cabinet' && wbCabinetMeta?.cabinetId != null
        ? `cabinet:${wbCabinetMeta.cabinetId}`
        : 'profile';

    const {
      config: yandexCfg,
      source: yandexKeysSource,
      cabinetMeta: yandexCabinetMeta
    } = await this._resolveMarketplaceConfigForBalance('yandex', profileId);
    const yandexConfigured = yandexKeysSource !== 'none';
    const yandexCtx = this._balanceContextPayload(yandexKeysSource, yandexCabinetMeta);

    const ozon = {
      configured: ozonConfigured,
      amountRub: null,
      error: null,
      source: 'ozon_finance_cash_flow',
      keysSource: ozonKeysSource,
      ...ozonCtx
    };
    const wildberries = {
      configured: wbConfigured,
      currentRub: null,
      forWithdrawRub: null,
      currency: null,
      extraAmounts: [],
      error: null,
      source: 'wb_finance_api_v1_account_balance',
      keysSource: wbKeysSource,
      ...wbCtx
    };
    const yandex = {
      configured: yandexConfigured,
      available: false,
      keysSource: yandexKeysSource,
      ...yandexCtx,
      campaignSnapshot: null,
      snapshotError: null,
      message:
        'В Partner API нет одной суммы «баланс» в рублях (как у Ozon/WB). Ниже — данные магазина по campaign_id; деньги — в личном кабинете Маркета.'
    };

    const tasks = [];
    if (ozonConfigured) {
      tasks.push(
        (async () => {
          try {
            const override =
              ozonKeysSource === 'marketplace_cabinet' && ozonCfg && typeof ozonCfg === 'object' ? ozonCfg : null;
            ozon.amountRub = await this._fetchOzonCashFlowEndBalance(profileId, override, ozonCacheId);
          } catch (e) {
            ozon.error = e?.message || String(e);
          }
        })()
      );
    }
    if (wbConfigured) {
      tasks.push(
        (async () => {
          try {
            const override =
              wbKeysSource === 'marketplace_cabinet' && wbCfg && typeof wbCfg === 'object' ? wbCfg : null;
            const b = await this._fetchWildberriesFinanceBalance(profileId, override, wbCacheId);
            wildberries.currentRub = b.currentRub;
            wildberries.forWithdrawRub = b.forWithdrawRub;
            wildberries.currency = b.currency;
            wildberries.extraAmounts = Array.isArray(b.extraAmounts) ? b.extraAmounts : [];
          } catch (e) {
            wildberries.error = e?.message || String(e);
          }
        })()
      );
    }
    if (yandexConfigured) {
      tasks.push(
        (async () => {
          try {
            const override =
              yandexKeysSource === 'marketplace_cabinet' && yandexCfg && typeof yandexCfg === 'object'
                ? yandexCfg
                : null;
            const cfg = override || yandexCfg || {};
            const cid = cfg.campaign_id ?? cfg.campaignId ?? null;
            const apiKey = cfg.api_key ?? cfg.apiKey;
            if (cid == null || String(cid).trim() === '') {
              yandex.snapshotError =
                'Укажите campaign_id (ID магазина) в интеграции — тогда здесь отобразится название и домен магазина.';
              return;
            }
            yandex.campaignSnapshot = await this._fetchYandexCampaignSnapshot(cid, apiKey);
          } catch (e) {
            yandex.snapshotError = e?.message || String(e);
          }
        })()
      );
    }

    await Promise.all(tasks);

    return {
      ozon,
      wildberries,
      yandex
    };
  }
}

export default new IntegrationsService();


/**
 * FBO Supplies Controller
 */

import { readFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import fboSuppliesService from '../services/fboSupplies.service.js';
import fboSuppliesImportService from '../services/fboSuppliesImport.service.js';
import fboSuppliesExportService from '../services/fboSuppliesExport.service.js';
import fboSuppliesPackingService from '../services/fboSuppliesPacking.service.js';
import fboSuppliesReturnService from '../services/fboSuppliesReturn.service.js';
import fboSuppliesCollectService from '../services/fboSuppliesCollect.service.js';
import fboSuppliesExpressService from '../services/fboSuppliesExpress.service.js';
import fboSuppliesPurchaseCalcService from '../services/fboSuppliesPurchaseCalc.service.js';
import fboPurchaseCalcSessionService from '../services/fboPurchaseCalcSession.service.js';
import fboSuppliesSubmitService from '../services/fboSuppliesSubmit.service.js';
import fboSuppliesOzonCargoesService from '../services/fboSuppliesOzonCargoes.service.js';
import fboWbCargoLabelsService from '../services/fboWbCargoLabels.service.js';
import ymInternalCargoLabelsService from '../services/ymInternalCargoLabels.service.js';
import {
  buildYmThermalCargoLabelPages,
  findYmCargoLabelPageIndex,
  mergeYmThermalCargoLabelPages,
} from '../services/ymCargoLabelsPrint.service.js';
import fboSuppliesMarketplaceContentService from '../services/fboSuppliesMarketplaceContent.service.js';
import fboSupplyCreateService from '../services/fboSupplyCreate.service.js';
import fboSupplyForecastService from '../services/fboSupplyForecast.service.js';
import {
  isProfileFbsToFboEnabled,
  listFbsToFboCandidates,
} from '../services/fbsToFboCandidates.service.js';
import employeeMetricsService from '../services/employeeMetrics.service.js';
import { tenantListProfileId, TENANT_LIST_EMPTY } from '../utils/tenantListProfileId.js';
import { FBO_SUPPLY_STATUSES } from '../constants/fboSupplyStatuses.js';
import { EMPLOYEE_EVENT, logEmployeeEvent } from '../services/employeeActivity.service.js';

/** Скан упаковки FBO в журнал сотрудников: quantity — сколько штук добавлено (+1) или снято (−1). */
function logPackingScan(req, supplyId, { quantity = 0, action = null, error = null } = {}) {
  logEmployeeEvent({
    user: req.user,
    eventType: EMPLOYEE_EVENT.FBO_PACKING_SCAN,
    isError: Boolean(error),
    entityType: 'fbo_supply',
    entityId: supplyId,
    quantity,
    meta: {
      action,
      barcode: String(req.body?.barcode || '').slice(0, 120),
      message: error ? String(error).slice(0, 300) : undefined,
    },
  });
}

function logPackingAction(req, supplyId, action) {
  logEmployeeEvent({
    user: req.user,
    eventType: EMPLOYEE_EVENT.FBO_PACKING_ACTION,
    entityType: 'fbo_supply',
    entityId: supplyId,
    meta: { action },
  });
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const FBO_TEMPLATE_XLSX = join(__dirname, '../../templates/fbo_import_artikul_kolichestvo.xlsx');

function isStatusOnlyUpdate(payload) {
  if (!payload || payload.status === undefined) return false;
  const keys = Object.keys(payload).filter((k) => payload[k] !== undefined);
  return keys.length === 1 && keys[0] === 'status';
}

function setAttachmentXlsx(res, filename) {
  const encoded = encodeURIComponent(filename).replace(/['()]/g, escape);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encoded}`);
}

/** Статусы списка FBO: ?statuses=new,collecting,packing или повтор status=. */
function parseFboListStatuses(query = {}) {
  // packed — устаревший алиас ready_for_supply; всегда принимаем актуальный набор,
  // даже если константы на диске отстали от миграции статусов.
  const allowed = new Set([
    ...FBO_SUPPLY_STATUSES,
    'collecting',
    'packing',
    'ready_for_supply',
    'packed',
  ]);
  const raw = [];
  const multi = query.statuses;
  if (Array.isArray(multi)) {
    for (const v of multi) raw.push(...String(v).split(','));
  } else if (multi != null && String(multi).trim() !== '') {
    raw.push(...String(multi).split(','));
  }
  const single = query.status;
  if (Array.isArray(single)) {
    for (const v of single) raw.push(...String(v).split(','));
  } else if (single != null && String(single).trim() !== '') {
    raw.push(...String(single).split(','));
  }
  const out = [];
  for (const part of raw) {
    let key = String(part || '').trim().toLowerCase();
    if (key === 'packed') key = 'ready_for_supply';
    if (!key || !allowed.has(key) || out.includes(key)) continue;
    out.push(key);
  }
  return out.length > 0 ? out : null;
}

/** Профиль для сессий расчёта закупки — как у списка поставок + заголовок X-Account-Id. */
function resolveFboProfileId(req) {
  const tid = tenantListProfileId(req);
  if (tid === TENANT_LIST_EMPTY) {
    const h = req.get('x-account-id') || req.get('X-Account-Id');
    const n = h != null && String(h).trim() !== '' ? Number(String(h).trim()) : NaN;
    return Number.isFinite(n) && n > 0 ? n : TENANT_LIST_EMPTY;
  }
  if (tid == null) {
    const h = req.get('x-account-id') || req.get('X-Account-Id');
    const n = h != null && String(h).trim() !== '' ? Number(String(h).trim()) : NaN;
    if (Number.isFinite(n) && n > 0) return n;
    return null;
  }
  return tid;
}

/** Организация из тела запроса или заголовка (как на странице «Интеграции»). */
function resolveOrganizationIdFromRequest(req) {
  const fromBody = req.body?.organizationId ?? req.body?.organization_id ?? null;
  if (fromBody != null && String(fromBody).trim() !== '') return String(fromBody).trim();
  const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
  if (orgHeader != null && String(orgHeader).trim() !== '') return String(orgHeader).trim();
  return null;
}

class FboSuppliesController {
  async listDeductionWarehouses(req, res, next) {
    try {
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(200).json({ ok: true, data: [] });
      }
      const orgQ = req.query?.organizationId;
      const organizationId =
        orgQ != null && String(orgQ).trim() !== '' ? String(orgQ).trim() : null;
      const data = await fboSuppliesService.listDeductionWarehouses({
        profileId: tid,
        organizationId,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      next(e);
    }
  }

  async getFbsToFboCandidates(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(200).json({
          ok: true,
          data: { days: 30, minOrders: 2, marketplace: null, rows: [], suggestCount: 0 },
        });
      }
      if (!(await isProfileFbsToFboEnabled(tid))) {
        return res.status(200).json({
          ok: true,
          data: {
            days: 30,
            minOrders: 2,
            marketplace: null,
            rows: [],
            suggestCount: 0,
            enabled: false,
          },
        });
      }
      const data = await listFbsToFboCandidates({
        profileId: tid,
        days: req.query?.days,
        minOrders: req.query?.minOrders,
        marketplace: req.query?.marketplace,
      });
      return res.status(200).json({ ok: true, data: { ...data, enabled: true } });
    } catch (e) {
      next(e);
    }
  }

  async exportFbsToFboCandidatesExcel(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(400).json({ ok: false, message: 'Не выбран профиль' });
      }
      if (!(await isProfileFbsToFboEnabled(tid))) {
        return res.status(403).json({ ok: false, message: 'Раздел недоступен для этого аккаунта' });
      }
      const data = await listFbsToFboCandidates({
        profileId: tid,
        days: req.query?.days,
        minOrders: req.query?.minOrders,
        marketplace: req.query?.marketplace,
      });
      const buffer = await fboSuppliesExportService.buildFbsToFboCandidatesExportBuffer(data.rows);
      const date = new Date().toISOString().slice(0, 10);
      const filename = `fbs_na_sklad_${date}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      setAttachmentXlsx(res, filename);
      res.send(buffer);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 403) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async getWbForecast(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(200).json({
          ok: true,
          data: {
            syncedAt: null,
            rows: [],
            clusters: [],
            totals: {
              quantity: 0,
              inWayToClient: 0,
              inWayFromClient: 0,
              ordersCount: 0,
              toSupply: 0,
              rowCount: 0,
            },
          },
        });
      }
      const organizationId = resolveOrganizationIdFromRequest(req) || req.query?.organizationId || null;
      const cluster = req.query?.cluster ?? req.query?.clusterKey ?? null;
      const search = req.query?.q ?? req.query?.search ?? null;
      const unlinkedOnly =
        req.query?.unlinkedOnly === '1' ||
        req.query?.unlinkedOnly === 'true' ||
        req.query?.unlinked === '1';
      const planDaysRaw = req.query?.planDays ?? req.query?.plan_days ?? req.query?.periodDays ?? null;
      const ordersDaysRaw =
        req.query?.ordersDays ?? req.query?.orders_days ?? req.query?.ordersPeriodDays ?? null;
      const ordersStart = req.query?.ordersStart ?? req.query?.orders_start ?? null;
      const ordersEnd = req.query?.ordersEnd ?? req.query?.orders_end ?? null;
      const boostRaw =
        req.query?.zeroStockBoostPercent ??
        req.query?.zero_stock_boost_percent ??
        req.query?.zeroStockBoost ??
        null;
      const planDays =
        planDaysRaw != null && String(planDaysRaw).trim() !== '' ? Number(planDaysRaw) : 30;
      const ordersDays =
        ordersDaysRaw != null && String(ordersDaysRaw).trim() !== '' ? Number(ordersDaysRaw) : null;
      const zeroStockBoostPercent =
        boostRaw != null && String(boostRaw).trim() !== '' ? Number(boostRaw) : 0;
      const forecastArgs = {
        profileId: tid,
        organizationId,
        cluster,
        search,
        unlinkedOnly,
        planDays,
        ordersDays,
        ordersStart,
        ordersEnd,
        zeroStockBoostPercent,
      };
      const mp = String(req.query?.marketplace || 'wb').trim().toLowerCase();
      const data =
        mp === 'ozon' || mp === 'ym' || mp === 'yandex' || mp === 'yandexmarket'
          ? await fboSupplyForecastService.getMarketplaceForecast({
              ...forecastArgs,
              marketplace: mp,
            })
          : await fboSupplyForecastService.getWbForecast(forecastArgs);
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      next(e);
    }
  }

  async syncWbForecast(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(400).json({ ok: false, message: 'Не выбран профиль' });
      }
      const organizationId = resolveOrganizationIdFromRequest(req);
      const data = await fboSupplyForecastService.syncWb({
        profileId: tid,
        organizationId,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 429) {
        return res.status(429).json({
          ok: false,
          message: e.message,
          retryAfterSec: e.retryAfterSec ?? null,
        });
      }
      if (e.statusCode === 400) {
        return res.status(400).json({ ok: false, message: e.message });
      }
      if (e.statusCode === 502) {
        return res.status(502).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async syncMarketplaceForecast(req, res, next) {
    const mp = String(req.body?.marketplace || req.query?.marketplace || '').trim().toLowerCase();
    if (mp === '' || mp === 'wb' || mp === 'wildberries') {
      return this.syncWbForecast(req, res, next);
    }
    if (mp !== 'ozon' && mp !== 'ym' && mp !== 'yandex' && mp !== 'yandexmarket') {
      return res.status(400).json({ ok: false, message: 'Неизвестная площадка' });
    }
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(400).json({ ok: false, message: 'Не выбран профиль' });
      }
      const organizationId = resolveOrganizationIdFromRequest(req);
      const { runMarketplaceInventoryDailySnapshot } = await import(
        '../services/marketplaceInventorySnapshots.service.js'
      );
      const data = await runMarketplaceInventoryDailySnapshot({
        profileId: tid,
        organizationId,
        onlyMarketplace: mp === 'ozon' ? 'ozon' : 'yandex',
      });
      if (data?.reason === 'no_credentials') {
        return res.status(400).json({
          ok: false,
          message: 'Нет ключей API этой площадки у выбранной организации',
        });
      }
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      next(e);
    }
  }

  async exportWbForecastClusterExcel(req, res, next) {
    try {
      const rows = req.body?.rows;
      const clusterName = req.body?.clusterName ?? req.body?.cluster ?? 'cluster';
      const buffer = await fboSuppliesExportService.buildWbForecastClusterExportBuffer(rows, {
        clusterName,
      });
      const date = new Date().toISOString().slice(0, 10);
      const safeCluster = String(clusterName)
        .trim()
        .replace(/[^\p{L}\p{N}\-_]+/gu, '_')
        .slice(0, 40) || 'cluster';
      const filename = `wb_postavka_${safeCluster}_${date}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      setAttachmentXlsx(res, filename);
      res.send(buffer);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async list(req, res, next) {
    try {
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(200).json({ ok: true, data: [] });
      }
      const limit = req.query.limit ? parseInt(req.query.limit, 10) : 200;
      const statuses = parseFboListStatuses(req.query);
      const marketplace = req.query.marketplace?.trim() || null;
      const skipReserveTotals =
        req.query.skipReserve === '1' ||
        req.query.skipReserve === 'true' ||
        req.query.light === '1';
      const data = await fboSuppliesService.list({
        profileId: tid,
        limit,
        statuses,
        marketplace,
        skipReserveTotals,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      next(e);
    }
  }

  /** Нормы сек/шт (приёмка FBO / сборка / упаковка) для прогресса в списке поставок. */
  async getProgressNorms(req, res, next) {
    try {
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(200).json({
          ok: true,
          data: {
            receiptFboSecPerUnit: null,
            fboCollectSecPerUnit: null,
            packingSecPerUnit: null,
            fboSupplyProgressMode: 'receipt_collect_pack',
          },
        });
      }
      const data = await employeeMetricsService.getProgressNorms({ profileId: tid });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      next(e);
    }
  }

  async getById(req, res, next) {
    try {
      const { id } = req.params;
      const tid = tenantListProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(404).json({ ok: false, message: 'Поставка FBO не найдена' });
      }
      const skipReserveEnrichment =
        req.query.skipReserve === '1' ||
        req.query.skipReserve === 'true' ||
        req.query.light === '1';
      const data = await fboSuppliesService.getById(id, {
        profileId: tid,
        skipReserveEnrichment,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 404) {
        return res.status(404).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async listOzonCreateClusters(req, res, next) {
    try {
      const profileId = resolveFboProfileId(req) ?? req.user?.profileId ?? null;
      const data = await fboSupplyCreateService.listOzonClusters({
        profileId,
        organizationId: resolveOrganizationIdFromRequest(req),
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 429 || e.statusCode === 502) {
        return res.status(e.statusCode === 429 ? 400 : e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async listOzonDropOffPoints(req, res, next) {
    try {
      const profileId = resolveFboProfileId(req) ?? req.user?.profileId ?? null;
      const data = await fboSupplyCreateService.listOzonDropOffPoints({
        profileId,
        organizationId: resolveOrganizationIdFromRequest(req),
        search: req.query?.q ?? req.query?.search,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 429 || e.statusCode === 502) {
        return res.status(e.statusCode === 429 ? 400 : e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async prepareOzonCreateDraft(req, res, next) {
    try {
      const profileId = resolveFboProfileId(req) ?? req.user?.profileId ?? null;
      const data = await fboSupplyCreateService.prepareOzonDraft({
        profileId,
        organizationId: resolveOrganizationIdFromRequest(req),
        clusterId: req.body?.clusterId,
        lines: req.body?.lines,
        supplyType: req.body?.supplyType,
        dropOffWarehouseId: req.body?.dropOffWarehouseId,
        dropOffWarehouseType: req.body?.dropOffWarehouseType,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 502) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async listOzonCreateTimeslots(req, res, next) {
    try {
      const profileId = resolveFboProfileId(req) ?? req.user?.profileId ?? null;
      const data = await fboSupplyCreateService.listOzonTimeslots({
        profileId,
        organizationId: resolveOrganizationIdFromRequest(req),
        draftId: req.body?.draftId,
        clusterId: req.body?.clusterId,
        warehouseId: req.body?.warehouseId,
        supplyType: req.body?.supplyType,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 502) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async createOzonSupply(req, res, next) {
    try {
      const profileId = resolveFboProfileId(req) ?? req.user?.profileId ?? null;
      const data = await fboSupplyCreateService.createOzonSupply({
        profileId,
        userId: req.user?.id ?? null,
        organizationId: resolveOrganizationIdFromRequest(req),
        draftId: req.body?.draftId,
        clusterId: req.body?.clusterId,
        clusterName: req.body?.clusterName,
        warehouseId: req.body?.warehouseId,
        warehouseName: req.body?.warehouseName,
        timeslot: req.body?.timeslot,
        lines: req.body?.lines,
        supplyType: req.body?.supplyType,
        dropOffName: req.body?.dropOffName,
        dropOffWarehouseId: req.body?.dropOffWarehouseId,
        deductionWarehouseId: req.body?.deductionWarehouseId,
      });
      return res.status(201).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 409 || e.statusCode === 502) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      next(e);
    }
  }

  async createWbDraftSupply(req, res, next) {
    try {
      const profileId = resolveFboProfileId(req) ?? req.user?.profileId ?? null;
      const data = await fboSupplyCreateService.createWbDraft({
        profileId,
        userId: req.user?.id ?? null,
        organizationId: resolveOrganizationIdFromRequest(req),
        lines: req.body?.lines,
        deductionWarehouseId: req.body?.deductionWarehouseId,
      });
      return res.status(201).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 409 || e.statusCode === 502) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      next(e);
    }
  }

  async create(req, res, next) {
    try {
      const profileId = req.user?.profileId ?? null;
      const userId = req.user?.id ?? null;
      const data = await fboSuppliesService.create(req.body || {}, { profileId, userId });
      return res.status(201).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 409) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      next(e);
    }
  }

  async update(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const body = req.body || {};
      const statusOnly = isStatusOnlyUpdate(body);
      const data = await fboSuppliesService.update(id, body, {
        profileId,
        deferReserveRebalance: statusOnly,
        skipMarketplaceSync: statusOnly,
        lightReturn: statusOnly,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      next(e);
    }
  }

  async advanceStatus(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesService.advanceStatus(id, { profileId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      if (/PostgreSQL pool is not initialized/i.test(String(e?.message || ''))) {
        return res.status(503).json({
          ok: false,
          message:
            'Временная ошибка подключения к базе данных. Подождите 10–20 секунд и повторите. Если не помогло — сообщите администратору.',
          code: 'DB_POOL_NOT_READY',
        });
      }
      next(e);
    }
  }

  async syncOzonPlacementZones(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesImportService.syncOzonPlacementZones(id, { profileId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async syncMarketplaceStatus(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesImportService.syncSupplyStatusFromMarketplace(id, { profileId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async syncMarketplaceContent(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesMarketplaceContentService.syncSupplyContentToMarketplace(id, {
        profileId,
      });
      const supply = await fboSuppliesService.getById(id, { profileId });
      return res.status(200).json({ ok: true, data: { ...data, supply } });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
        });
      }
      next(e);
    }
  }

  async pullMarketplaceContent(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesImportService.pullMarketplaceContentFromMarketplace(id, {
        profileId,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async submitPackingToMarketplace(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesSubmitService.submitPackingToMarketplace(id, { profileId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
        });
      }
      next(e);
    }
  }

  async delete(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesService.delete(id, { profileId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 404) {
        return res.status(404).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async downloadImportTemplateExcel(req, res, next) {
    try {
      let buffer;
      if (existsSync(FBO_TEMPLATE_XLSX)) {
        buffer = readFileSync(FBO_TEMPLATE_XLSX);
      } else {
        buffer = await fboSuppliesExportService.buildImportTemplateBuffer();
      }
      const date = new Date().toISOString().slice(0, 10);
      const filename = `fbo_postavka_artikul_kolichestvo_${date}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('X-Fbo-Template-Version', 'sku-quantity-v2');
      setAttachmentXlsx(res, filename);
      res.send(buffer);
    } catch (e) {
      next(e);
    }
  }

  async previewApiImport(req, res, next) {
    try {
      const profileId = req.user?.profileId ?? null;
      const { marketplace, daysBack } = req.body || {};
      const organizationId = resolveOrganizationIdFromRequest(req);
      const data = await fboSuppliesImportService.fetchMarketplacePreview({
        marketplace,
        profileId,
        organizationId,
        daysBack,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400) {
        return res.status(400).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async previewExcelImport(req, res, next) {
    try {
      const profileId = req.user?.profileId ?? null;
      if (!req.file?.buffer) {
        return res.status(400).json({ ok: false, message: 'Загрузите файл Excel (.xlsx)' });
      }
      const data = await fboSuppliesImportService.parseExcelBuffer(req.file.buffer, { profileId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400) {
        return res.status(400).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async purchaseCalculation(req, res, next) {
    try {
      const profileId = req.user?.profileId ?? null;
      const supplyIds = req.body?.supplyIds ?? req.body?.ids ?? [];
      const data = await fboSuppliesPurchaseCalcService.calculate(supplyIds, {
        profileId,
        warehouseId: req.body?.warehouseId,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async exportPurchaseCalcExcel(req, res, next) {
    try {
      const profileId = req.user?.profileId ?? null;
      const supplyIds = req.body?.supplyIds ?? req.body?.ids ?? [];
      const calcPayload = {
        supplies: req.body?.supplies,
        rows: req.body?.rows,
        totals: req.body?.totals,
        fboWarehouse: req.body?.fboWarehouse,
      };
      const buffer = await fboSuppliesExportService.buildPurchaseCalcExportBuffer(
        supplyIds,
        calcPayload,
        { profileId }
      );
      const date = new Date().toISOString().slice(0, 10);
      const filename = `fbo_raschet_zakupki_${date}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      setAttachmentXlsx(res, filename);
      res.send(buffer);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async listPurchaseCalcSessions(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(200).json({ ok: true, data: [] });
      }
      const data = await fboPurchaseCalcSessionService.listOpen({ profileId: tid });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      next(e);
    }
  }

  async openPurchaseCalcSession(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const profileId = tid;
      const userId = req.user?.id ?? null;
      const supplyIds = req.body?.supplyIds ?? req.body?.ids ?? [];
      const opened = await fboPurchaseCalcSessionService.openOrCreate(supplyIds, {
        profileId,
        userId,
        warehouseId: req.body?.warehouseId,
      });
      const view = await fboPurchaseCalcSessionService.getSessionView(opened.id, {
        profileId,
      });
      return res.status(200).json({
        ok: true,
        data: { ...opened, ...view },
      });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 403) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async getPurchaseCalcSession(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY) {
        return res.status(403).json({ ok: false, message: 'Сессия недоступна' });
      }
      const profileId = tid;
      const sessionId = req.params.sessionId;
      const supplierId = req.query?.supplierId ?? null;
      const data = await fboPurchaseCalcSessionService.getSessionView(sessionId, {
        profileId,
        supplierId,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 403) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async createPurchaseFromCalcSession(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const profileId = tid;
      const userId = req.user?.id ?? null;
      const sessionId = req.params.sessionId;
      const body = req.body || {};
      const data = await fboPurchaseCalcSessionService.createPurchaseFromSession(sessionId, {
        supplierId: body.supplierId,
        organizationId: body.organizationId ?? resolveOrganizationIdFromRequest(req),
        warehouseId: body.warehouseId,
        items: body.items,
        declined: body.declined,
        note: body.note,
        maxWaitDays: body.maxWaitDays,
        userId,
        profileId,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 403) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async deletePurchaseCalcSession(req, res, next) {
    try {
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const data = await fboPurchaseCalcSessionService.deleteSession(req.params.sessionId, {
        profileId: tid,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 403) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async addSupplyItem(req, res, next) {
    try {
      const { id: supplyId } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesService.addSupplyItem(supplyId, req.body, { profileId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async updateSupplyItem(req, res, next) {
    try {
      const { id: supplyId, itemId } = req.params;
      const profileId = req.user?.profileId ?? null;
      const body = req.body || {};
      let data;
      if (body.productId != null) {
        data = await fboSuppliesService.replaceSupplyItemProduct(supplyId, itemId, body, {
          profileId,
        });
      } else {
        data = await fboSuppliesService.updateSupplyItemQuantity(
          supplyId,
          itemId,
          body.quantity,
          { profileId }
        );
      }
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async getCollect(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const userId = req.user?.id ?? req.user?.userId ?? null;
      const userName =
        req.user?.fullName ||
        req.user?.name ||
        [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ').trim() ||
        req.user?.email ||
        null;
      const resetRaw = String(req.query.resetPartialProgress ?? req.query.reset_partial ?? '')
        .trim()
        .toLowerCase();
      const resetPartialProgress =
        resetRaw === '1' || resetRaw === 'true' || resetRaw === 'yes';
      const data = await fboSuppliesCollectService.getCollectState(id, {
        profileId,
        resetPartialProgress,
        userId,
        userName,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 503) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async collectScan(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const userId = req.user?.id ?? req.user?.userId ?? null;
      const userName =
        req.user?.fullName ||
        req.user?.name ||
        [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ').trim() ||
        req.user?.email ||
        null;
      const { barcode, allowOverage } = req.body || {};
      const data = await fboSuppliesCollectService.scan(
        id,
        { barcode, allowOverage: allowOverage === true },
        { profileId, userId, userName }
      );
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
          ...(e.details && typeof e.details === 'object' ? e.details : {}),
        });
      }
      next(e);
    }
  }

  /** Экспресс: ГМ → товар = приёмка(с «в пути») + сборка + упаковка. */
  async expressScan(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const userId = req.user?.id ?? req.user?.userId ?? null;
      const userName =
        req.user?.fullName ||
        req.user?.name ||
        [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ').trim() ||
        req.user?.email ||
        null;
      const {
        barcode,
        activeCargoUnitId,
        scanMode,
        allowOverage,
        allowReceive,
        purchaseId,
        expressMode,
      } = req.body || {};
      const data = await fboSuppliesExpressService.scan(
        id,
        {
          barcode,
          activeCargoUnitId,
          scanMode,
          allowOverage: allowOverage === true,
          allowReceive: allowReceive !== false,
          purchaseId: purchaseId != null && purchaseId !== '' ? Number(purchaseId) : null,
          expressMode: expressMode != null && expressMode !== '' ? String(expressMode) : null,
        },
        { profileId, userId, userName }
      );
      logPackingScan(req, id, {
        quantity: data?.action === 'express_packed' ? 1 : 0,
        action: data?.action || 'express',
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        logPackingScan(req, req.params.id, { action: e.code || 'express_error', error: e.message });
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
          ...(e.details && typeof e.details === 'object' ? e.details : {}),
        });
      }
      next(e);
    }
  }

  async getPacking(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const includeOzonMeta =
        req.query.includeOzonMeta !== '0' && req.query.includeOzonMeta !== 'false';
      const data = await fboSuppliesPackingService.getPackingState(id, { profileId });
      if (includeOzonMeta) {
        const supply = await fboSuppliesService.getById(id, {
          profileId,
          skipReserveEnrichment: true,
          skipPackingEval: true,
        });
        const mp = String(supply?.marketplace || 'ozon').toLowerCase();
        const isOzon = mp !== 'wb' && mp !== 'ym' && mp !== 'yandex';
        if (isOzon && (supply?.externalSupplyId || supply?.externalShipmentNumber)) {
          try {
            data.ozonMeta = await fboSuppliesOzonCargoesService.getPackingOzonMeta(id, { profileId });
          } catch (ozonErr) {
            data.ozonMeta = {
              error: ozonErr.message,
              canSubmitCompositionViaApi: false,
              filledCargoWarning: null,
            };
          }
        }
      }
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.set('Pragma', 'no-cache');
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 404) {
        return res.status(404).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async createOzonCargoUnits(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const { count, cargoKind } = req.body || {};
      const data = await fboSuppliesOzonCargoesService.createEmptyCargoesOnOzon(id, {
        count,
        cargoKind,
        profileId: tid,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
        });
      }
      next(e);
    }
  }

  async syncOzonCargoUnits(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const data = await fboSuppliesOzonCargoesService.syncOzonCargoesToErm(id, { profileId: tid });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
        });
      }
      next(e);
    }
  }

  async syncYmCargoUnits(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const data = await fboSuppliesPackingService.syncYmCargoUnits(id, { profileId: tid });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 502) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
        });
      }
      next(e);
    }
  }

  async createYmInternalCargoUnit(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const data = await fboSuppliesPackingService.createYmInternalCargoUnit(id, { profileId: tid });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
        });
      }
      next(e);
    }
  }

  async downloadYmInternalCargoLabels(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Этикетки недоступны без привязки к аккаунту' });
      }
      const raw = req.query?.cargoIds ?? req.query?.cargo_ids ?? req.query?.barcode ?? '';
      const cargoIds = String(raw)
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const { buffer } = await ymInternalCargoLabelsService.buildCargoLabelsPdf(id, cargoIds, {
        profileId: tid,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="ym_internal_cargo_labels_${id}.pdf"`);
      return res.send(buffer);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      next(e);
    }
  }

  async createOzonTransportCargoes(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const { count } = req.body || {};
      const data = await fboSuppliesOzonCargoesService.createTransportCargoesOnOzon(id, {
        count,
        profileId: tid,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 429) {
        return res.status(e.statusCode === 429 ? 400 : e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
        });
      }
      next(e);
    }
  }

  async bindOzonTransportCargoes(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({
          ok: false,
          message: 'Действие доступно только пользователям с привязкой к аккаунту (профилю)',
        });
      }
      const data = await fboSuppliesOzonCargoesService.bindCargoesToTransport(id, req.body || {}, {
        profileId: tid,
      });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 429) {
        return res.status(e.statusCode === 429 ? 400 : e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
        });
      }
      next(e);
    }
  }

  async downloadTransportCargoLabels(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Этикетки недоступны без привязки к аккаунту' });
      }
      const raw = req.query?.transportCargoIds ?? req.query?.ids ?? '';
      const transportCargoIds = String(raw)
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const { buffer } = await fboSuppliesOzonCargoesService.fetchTransportCargoLabelsPdf(
        id,
        transportCargoIds,
        { profileId: tid }
      );
      const filename = `ozon_transport_labels_${id}.pdf`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      return res.send(buffer);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      next(e);
    }
  }

  async downloadCargoLabels(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Этикетки недоступны без привязки к аккаунту' });
      }
      const raw = req.query?.cargoIds ?? req.query?.cargo_ids ?? '';
      const cargoIds = String(raw)
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const supply = await fboSuppliesService.getById(id, {
        profileId: tid,
        skipReserveEnrichment: true,
        skipPackingEval: true,
        skipTerminalReserveRelease: true,
      });
      const mp = String(supply?.marketplace || '').toLowerCase();
      const isWb = mp === 'wb' || mp === 'wildberries';
      const isYm = mp === 'ym' || mp === 'yandex' || mp.includes('yandex');
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
      const fetched = isYm
        ? await fboSuppliesImportService.fetchYmCargoLabelsPdf(id, { profileId: tid })
        : isWb
          ? await fboWbCargoLabelsService.buildCargoLabelsPdf(id, cargoIds, { profileId: tid })
          : await fboSuppliesOzonCargoesService.fetchCargoLabelsPdf(id, cargoIds, {
              profileId: tid,
              useCache: req.query?.refresh !== '1',
            });
      logPackingAction(req, id, 'labels_print');
      const filename = isYm
        ? `ym_cargo_labels_${id}.pdf`
        : isWb
          ? `wb_cargo_labels_${id}.pdf`
          : `ozon_cargo_labels_${id}.pdf`;
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Label-Source', fetched.cached ? 'cache' : isYm ? 'yandex' : isWb ? 'local' : 'ozon');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
      return res.send(fetched.buffer);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 502) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      next(e);
    }
  }

  async downloadYmCargoLabels(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).json({ ok: false, message: 'Ярлыки недоступны без привязки к аккаунту' });
      }
      const { buffer } = await fboSuppliesImportService.fetchYmCargoLabelsPdf(id, {
        profileId: tid,
      });
      logPackingAction(req, id, 'labels_print');
      const thermal = String(req.query?.thermal || '') === '1';
      const rawBarcode = String(req.query?.barcode || '').trim();
      let out = buffer;
      let pageCount = null;
      if (thermal || rawBarcode) {
        const pages = await buildYmThermalCargoLabelPages(buffer);
        pageCount = pages.length;
        if (rawBarcode) {
          const pageIndex = findYmCargoLabelPageIndex(buffer, rawBarcode);
          if (pageIndex >= pages.length) {
            return res.status(502).json({
              ok: false,
              message: 'Число ярлыков Маркета не совпало со штрихкодами грузомест',
            });
          }
          out = pages[pageIndex];
        } else {
          const rawPage = req.query?.page;
          if (rawPage != null && String(rawPage).trim() !== '') {
            const pageIndex = Number(rawPage);
            if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pages.length) {
              return res.status(400).json({
                ok: false,
                message: 'Нет такой страницы ярлыка грузоместа',
              });
            }
            out = pages[pageIndex];
          } else {
            out = await mergeYmThermalCargoLabelPages(pages);
          }
        }
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="ym_cargo_labels_${id}.pdf"`);
      if (pageCount != null) {
        res.setHeader('X-Label-Count', String(pageCount));
        res.setHeader('Access-Control-Expose-Headers', 'X-Label-Count');
      }
      return res.send(out);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 502) {
        return res.status(e.statusCode).json({ ok: false, message: e.message, code: e.code });
      }
      next(e);
    }
  }

  async printCargoLabels(req, res, next) {
    try {
      const { id } = req.params;
      const tid = resolveFboProfileId(req);
      if (tid === TENANT_LIST_EMPTY || tid == null) {
        return res.status(403).send('<p>Этикетки недоступны без привязки к аккаунту</p>');
      }
      const raw = req.query?.cargoIds ?? req.query?.cargo_ids ?? '';
      const cargoIds = String(raw)
        .split(/[,;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const supply = await fboSuppliesService.getById(id, {
        profileId: tid,
        skipReserveEnrichment: true,
        skipPackingEval: true,
        skipTerminalReserveRelease: true,
      });
      const mp = String(supply?.marketplace || '').toLowerCase();
      const isWb = mp === 'wb' || mp === 'wildberries';
      const isYm = mp === 'ym' || mp === 'yandex' || mp.includes('yandex');
      const { buffer } = isYm
        ? await fboSuppliesImportService.fetchYmCargoLabelsPdf(id, { profileId: tid })
        : isWb
          ? await fboWbCargoLabelsService.buildCargoLabelsPdf(id, cargoIds, { profileId: tid })
          : await fboSuppliesOzonCargoesService.fetchCargoLabelsPdf(id, cargoIds, {
              profileId: tid,
              useCache: req.query?.refresh !== '1',
            });
      logPackingAction(req, id, 'labels_print');
      const b64 = buffer.toString('base64');
      const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Этикетки грузомест</title>
  <style>body{margin:0}iframe{width:100%;height:100vh;border:none}</style>
</head>
<body>
  <iframe id="labelFrame" src="data:application/pdf;base64,${b64}"></iframe>
  <script>
    (function(){
      var done=false;
      function doPrint(){if(done)return;done=true;try{window.focus();window.print();}catch(e){}}
      document.getElementById('labelFrame').addEventListener('load',function(){setTimeout(doPrint,400);});
      setTimeout(doPrint,1500);
    })();
  </script>
</body>
</html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(html);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).send(`<p>${e.message}</p>`);
      }
      next(e);
    }
  }

  async packingScan(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const { barcode, activeCargoUnitId, scanMode, allowOverage } = req.body || {};
      const data = await fboSuppliesPackingService.scan(
        id,
        {
          barcode,
          activeCargoUnitId,
          scanMode,
          allowOverage: allowOverage === true,
        },
        { profileId }
      );
      logPackingScan(req, id, { quantity: data?.action === 'product_added' ? 1 : 0, action: data?.action });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        logPackingScan(req, req.params.id, { action: e.code || 'error', error: e.message });
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code || undefined,
          ...(e.details && typeof e.details === 'object' ? e.details : {}),
        });
      }
      next(e);
    }
  }

  async downloadPackingExcel(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const { buffer, marketplace } = await fboSuppliesExportService.buildPackingExportBuffer(id, {
        profileId,
      });
      const date = new Date().toISOString().slice(0, 10);
      const mpLabel = marketplace === 'wb' ? 'wb' : 'ozon';
      const filename = `fbo_gruzomesta_${id}_${mpLabel}_${date}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      setAttachmentXlsx(res, filename);
      res.send(buffer);
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async packingUpdateContent(req, res, next) {
    try {
      const { id, contentId } = req.params;
      const profileId = req.user?.profileId ?? null;
      const { placementZone, expiresAt } = req.body || {};
      const data = await fboSuppliesPackingService.updateCargoContent(
        id,
        contentId,
        { placementZone, expiresAt },
        { profileId }
      );
      logPackingAction(req, id, 'content_update');
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async packingScanRemove(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const { barcode, activeCargoUnitId, revertCollect } = req.body || {};
      const data = await fboSuppliesPackingService.scanRemove(
        id,
        { barcode, activeCargoUnitId, revertCollect: revertCollect === true },
        { profileId }
      );
      logPackingScan(req, id, { quantity: -1, action: 'remove' });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async packingUpdateCargoUnit(req, res, next) {
    try {
      const { id, cargoUnitId } = req.params;
      const profileId = req.user?.profileId ?? null;
      const { cargoKind, palletTareWeightKg, barcode } = req.body || {};
      const data = await fboSuppliesPackingService.updateCargoUnit(
        id,
        cargoUnitId,
        { cargoKind, palletTareWeightKg, barcode },
        { profileId }
      );
      logPackingAction(req, id, 'cargo_update');
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async deleteCargoUnit(req, res, next) {
    try {
      const { id, cargoUnitId } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesPackingService.deleteCargoUnit(id, cargoUnitId, { profileId });
      logPackingAction(req, id, 'cargo_delete');
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 404) {
        return res.status(404).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async getReturn(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const data = await fboSuppliesReturnService.getReturnState(id, { profileId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 404) {
        return res.status(404).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }

  async returnScan(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const { barcode } = req.body || {};
      const data = await fboSuppliesReturnService.scanReturnBox(id, { barcode }, { profileId });
      logPackingAction(req, id, 'return_scan');
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (
        e.statusCode === 400 ||
        e.statusCode === 404 ||
        e.statusCode === 409
      ) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code,
        });
      }
      next(e);
    }
  }

  async reactivate(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const { externalShipmentNumber, externalSupplyId } = req.body || {};
      const data = await fboSuppliesReturnService.reactivateSupply(
        id,
        { externalShipmentNumber, externalSupplyId },
        { profileId }
      );
      logPackingAction(req, id, 'reactivate');
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code,
        });
      }
      next(e);
    }
  }

  async assignReturnLabel(req, res, next) {
    try {
      const { id } = req.params;
      const profileId = req.user?.profileId ?? null;
      const { fromBarcode, toBarcode, cargoUnitId } = req.body || {};
      const data = await fboSuppliesReturnService.assignCargoLabel(
        id,
        { fromBarcode, toBarcode, cargoUnitId },
        { profileId }
      );
      logPackingAction(req, id, 'assign_label');
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 404 || e.statusCode === 409) {
        return res.status(e.statusCode).json({
          ok: false,
          message: e.message,
          code: e.code,
        });
      }
      next(e);
    }
  }

  async confirmImport(req, res, next) {
    try {
      const profileId = req.user?.profileId ?? null;
      const userId = req.user?.id ?? null;
      const { supplies, source } = req.body || {};
      const rows = (supplies || []).map((s) => ({
        ...s,
        source: s.source || source || 'api',
      }));
      const data = await fboSuppliesImportService.confirmImport(rows, { profileId, userId });
      return res.status(200).json({ ok: true, data });
    } catch (e) {
      if (e.statusCode === 400 || e.statusCode === 409 || e.statusCode === 503) {
        return res.status(e.statusCode).json({ ok: false, message: e.message });
      }
      next(e);
    }
  }
}

export default new FboSuppliesController();

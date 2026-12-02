/**
 * Scheduler Service
 * Сервис для планирования периодических задач (cron jobs)
 *
 * Минимальные цены по маркетплейсам:
 * Комиссии и справочники MP обновляются примерно раз в сутки (ночные задачи 1:00–2:00 МСК — общие справочники).
 * Тенант-задачи (отчёты FBO/FBS, архив заказов, карточки МП, остатки МП, проверка API) —
 * по локальному времени профиля (profiles.timezone), диспетчер PROFILE_NIGHTLY_DISPATCH_CRON.
 * После справочников — полный прогон мин. цен (MIN_PRICES_NIGHTLY_CRON, по умолчанию МСК),
 * затем пуш цен на МП (MARKETPLACE_MIN_PRICE_PUSH_ENABLED; только org с auto_push_marketplace_prices).
 * Днём — сверка каждые 2 ч (MARKETPLACE_MIN_PRICE_RECONCILE_CRON): пуш ERP-цен на МП,
 * если цена/пол отличаются (стратегия / selling / мин.; org с auto_push).
 * В течение дня при изменении карточки (себестоимость, габариты, категория и т.д.) достаточно
 * точечного пересчёта — POST .../recalculate-one (по умолчанию live API для затронутого товара)
 * с отложенным пушем мин. цены на МП.
 */

import logger from '../utils/logger.js';
import { readData } from '../utils/storage.js';
import repositoryFactory from '../config/repository-factory.js';
import wbMarketplaceService from './wbMarketplace.service.js';
import integrationsService from './integrations.service.js';
import pricesService from './prices.service.js';
import { pushRecalculatedPrices, reconcileBelowFloor as reconcileMinPricesBelowFloor } from './marketplaceMinPricePush.service.js';
import { reconcileOzonFbsZeroStocks } from './marketplaceStockReconcile.service.js';
import categoryMarketplaceCommissionsService from './categoryMarketplaceCommissions.service.js';
import ordersSyncService from './orders.sync.service.js';
import { getReserveDbLimiterStats } from '../utils/reserveDbLimiter.js';
import { syncMarketplaceReviews } from './marketplaceReviews.service.js';
import { syncMarketplaceQuestions } from './marketplaceQuestions.service.js';
import { syncMarketplaceReturnClaims } from './marketplaceReturnClaims.service.js';
import productCompetitorsService from './productCompetitors.service.js';
import { addRuntimeNotification } from '../utils/runtime-notifications.js';
import { runMarketplaceInventoryDailySnapshot } from './marketplaceInventorySnapshots.service.js';
import marketplaceFboReportsService from './marketplaceFboReports.service.js';
import marketplaceFbsReportsService from './marketplaceFbsReports.service.js';
import marketplaceProductCardPull from './marketplaceProductCardPull.service.js';
import {
  getProfileNightlyDispatcherCron,
  runProfileNightlyDispatcherTick,
} from './profileNightlyDispatcher.service.js';
import {
  getSchedulerDbJobName,
  isSchedulerDbJobRunning,
  runSchedulerDbJob,
} from '../utils/schedulerDbMutex.js';

/** Фоновая синхронизация FBS-заказов (Ozon/WB/Яндекс). Выкл: ORDERS_FBS_SYNC_ENABLED=0 */
function isOrdersFbsSyncEnabled() {
  const v = process.env.ORDERS_FBS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (node-cron, Europe/Moscow). По умолчанию каждые 5 мин; переопределение: ORDERS_FBS_SYNC_CRON */
function getOrdersFbsSyncCronExpression() {
  const c = process.env.ORDERS_FBS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '*/5 * * * *';
}

/**
 * Быстрый опрос только WB /orders/new (не ждёт auto-procurement / полный sync mutex).
 * Выкл: ORDERS_WB_NEW_POLL_ENABLED=0
 */
function isOrdersWbNewPollEnabled() {
  // По умолчанию включён вместе с FBS sync; явный OFF отключает.
  if (!isOrdersFbsSyncEnabled()) return false;
  const v = process.env.ORDERS_WB_NEW_POLL_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (Europe/Moscow). По умолчанию каждую минуту; ORDERS_WB_NEW_POLL_CRON */
function getOrdersWbNewPollCronExpression() {
  const c = process.env.ORDERS_WB_NEW_POLL_CRON;
  return c && String(c).trim() ? String(c).trim() : '*/1 * * * *';
}

/** Фоновая синхронизация отзывов (Ozon/WB/Яндекс). Выкл: REVIEWS_SYNC_ENABLED=0 */
function isReviewsSyncEnabled() {
  const v = process.env.REVIEWS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (node-cron, Europe/Moscow). По умолчанию раз в час; переопределение: REVIEWS_SYNC_CRON */
function getReviewsSyncCronExpression() {
  const c = process.env.REVIEWS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '0 * * * *';
}

/** Фоновая синхронизация вопросов (Ozon/WB/Яндекс). Выкл: QUESTIONS_SYNC_ENABLED=0 */
function isQuestionsSyncEnabled() {
  const v = process.env.QUESTIONS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (node-cron, Europe/Moscow). По умолчанию каждые 10 минут; QUESTIONS_SYNC_CRON */
function getQuestionsSyncCronExpression() {
  const c = process.env.QUESTIONS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '*/10 * * * *';
}

/** Фоновая синхронизация заявок на возврат (Ozon/WB/Яндекс). Выкл: RETURN_CLAIMS_SYNC_ENABLED=0 */
function isReturnClaimsSyncEnabled() {
  const v = process.env.RETURN_CLAIMS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (node-cron, Europe/Moscow). По умолчанию каждые 10 минут; RETURN_CLAIMS_SYNC_CRON */
function getReturnClaimsSyncCronExpression() {
  const c = process.env.RETURN_CLAIMS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '*/10 * * * *';
}

/**
 * Заказы FBO почти в реальном времени (Ozon / WB Statistics / Яндекс FBY).
 * По умолчанию только в production: у WB Statistics лимит 1 запрос/мин на токен, общий с продом.
 * Явно: MARKETPLACE_FBO_ORDERS_SYNC_ENABLED=1|0
 */
function isFboOrdersSyncEnabled() {
  const v = process.env.MARKETPLACE_FBO_ORDERS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return process.env.NODE_ENV === 'production';
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (Europe/Moscow). По умолчанию каждые 30 мин; MARKETPLACE_FBO_ORDERS_SYNC_CRON */
function getFboOrdersSyncCronExpression() {
  const c = process.env.MARKETPLACE_FBO_ORDERS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '*/30 * * * *';
}

async function runFboOrdersSync() {
  try {
    const { default: marketplaceFboOrdersService } = await import('./marketplaceFboOrders.service.js');
    const out = await marketplaceFboOrdersService.syncAllProfiles();
    logger.info('[Scheduler] FBO orders sync done', out);
  } catch (error) {
    logger.error('[Scheduler] FBO orders sync failed:', error);
  }
}

async function getSchedulerProfiles() {
  let profiles = [{ id: null }];
  try {
    if (repositoryFactory.isUsingPostgreSQL()) {
      const rows = await repositoryFactory.getProfilesRepository().findAll();
      profiles = rows?.length ? rows.map((r) => ({ id: r.id })) : [{ id: null }];
    }
  } catch (e) {
    throw e;
  }
  return profiles;
}

async function runQuestionsSyncForAllProfiles({ force = false } = {}) {
  let profiles = [{ id: null }];
  try {
    profiles = await getSchedulerProfiles();
  } catch (e) {
    logger.warn('[Scheduler] Questions sync: could not load profiles:', e?.message || e);
    return;
  }
  for (const p of profiles) {
    const profileId = p?.id ?? null;
    if (!profileId) continue;
    try {
      const out = await syncMarketplaceQuestions(profileId, { scheduler: true, force });
      logger.info('[Scheduler] Questions sync done', { profileId, ...out });
    } catch (error) {
      logger.warn('[Scheduler] Questions sync failed', {
        profileId,
        message: error?.message || String(error),
      });
      await addRuntimeNotification({
        type: 'job_failed',
        severity: 'warn',
        source: 'scheduler',
        title: 'Сбой синхронизации вопросов',
        message: `Questions sync failed (profile=${profileId}): ${error?.message || String(error)}`,
      });
    }
  }
}

async function runReviewsSyncForAllProfiles({ force = false } = {}) {
  let profiles = [{ id: null }];
  try {
    profiles = await getSchedulerProfiles();
  } catch (e) {
    logger.warn('[Scheduler] Reviews sync: could not load profiles:', e?.message || e);
    return;
  }
  for (const p of profiles) {
    const profileId = p?.id ?? null;
    if (!profileId) continue;
    try {
      const out = await syncMarketplaceReviews(profileId, { scheduler: true, force });
      logger.info('[Scheduler] Reviews sync done', { profileId, ...out });
    } catch (error) {
      logger.warn('[Scheduler] Reviews sync failed', {
        profileId,
        message: error?.message || String(error),
      });
      await addRuntimeNotification({
        type: 'job_failed',
        severity: 'warn',
        source: 'scheduler',
        title: 'Сбой синхронизации отзывов',
        message: `Reviews sync failed (profile=${profileId}): ${error?.message || String(error)}`,
      });
    }
  }
}

async function runReturnClaimsSyncForAllProfiles() {
  let profiles = [{ id: null }];
  try {
    profiles = await getSchedulerProfiles();
  } catch (e) {
    logger.warn('[Scheduler] Return claims sync: could not load profiles:', e?.message || e);
    return;
  }
  for (const p of profiles) {
    const profileId = p?.id ?? null;
    if (!profileId) continue;
    try {
      const out = await syncMarketplaceReturnClaims(profileId, { only: 'all' });
      const results = Array.isArray(out?.results) ? out.results : [];
      const imported = results.reduce((s, r) => s + (Number(r?.imported) || 0), 0);
      logger.info('[Scheduler] Return claims sync done', {
        profileId,
        imported,
        results: results.map((r) => ({
          marketplace: r.marketplace,
          ok: r.ok,
          imported: r.imported,
          error: r.error || undefined,
        })),
      });
    } catch (error) {
      logger.warn('[Scheduler] Return claims sync failed', {
        profileId,
        message: error?.message || String(error),
      });
      await addRuntimeNotification({
        type: 'job_failed',
        severity: 'warn',
        source: 'scheduler',
        title: 'Сбой синхронизации заявок на возврат',
        message: `Return claims sync failed (profile=${profileId}): ${error?.message || String(error)}`,
      });
    }
  }
}

/** Мониторинг цен конкурентов. Выкл: COMPETITORS_SYNC_ENABLED=0 */
function isCompetitorsSyncEnabled() {
  const v = process.env.COMPETITORS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron конкурентов. По умолчанию каждый час; COMPETITORS_SYNC_CRON */
function getCompetitorsSyncCronExpression() {
  const c = process.env.COMPETITORS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '15 * * * *';
}

/** Фоновая синхронизация остатков поставщиков (Mikado, Москворечье). Выкл: SUPPLIER_STOCKS_SYNC_ENABLED=0 */
function isSupplierStocksSyncEnabled() {
  const v = process.env.SUPPLIER_STOCKS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (node-cron, Europe/Moscow). По умолчанию каждые 10 минут; переопределение: SUPPLIER_STOCKS_SYNC_CRON */
function getSupplierStocksSyncCronExpression() {
  const c = process.env.SUPPLIER_STOCKS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '*/10 * * * *';
}

/** Фоновая синхронизация статусов FBO с МП (кроме «Закрыт»/«Возврат»). Выкл: FBO_SUPPLY_STATUS_SYNC_ENABLED=0 */
function isFboSupplyStatusSyncEnabled() {
  const v = process.env.FBO_SUPPLY_STATUS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (Europe/Moscow). По умолчанию каждые 10 мин; переопределение: FBO_SUPPLY_STATUS_SYNC_CRON */
function getFboSupplyStatusSyncCronExpression() {
  const c = process.env.FBO_SUPPLY_STATUS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '*/30 * * * *';
}

/** Архивация старых завершённых заказов. Выкл: ORDERS_ARCHIVE_ENABLED=0 */
function isOrdersArchiveEnabled() {
  const v = process.env.ORDERS_ARCHIVE_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (Europe/Moscow). По умолчанию 3:45 МСК; переопределение: ORDERS_ARCHIVE_CRON */
function getOrdersArchiveCronExpression() {
  const c = process.env.ORDERS_ARCHIVE_CRON;
  return c && String(c).trim() ? String(c).trim() : '45 3 * * *';
}

/** Фоновая автозакупка и отправка в API поставщиков. Выкл: AUTO_PROCUREMENT_ENABLED=0 */
function isAutoProcurementEnabled() {
  const v = process.env.AUTO_PROCUREMENT_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (Europe/Moscow). По умолчанию каждые 2 мин; переопределение: AUTO_PROCUREMENT_CRON */
function getAutoProcurementCronExpression() {
  const c = process.env.AUTO_PROCUREMENT_CRON;
  return c && String(c).trim() ? String(c).trim() : '*/2 * * * *';
}

async function runOrdersArchive() {
  const { runOrdersArchiveBlocking, getOrdersArchiveStatus } = await import('./ordersArchive.job.js');
  if (getOrdersArchiveStatus().inProgress) {
    logger.info('[Scheduler] Orders archive: skip (previous run still in progress)');
    return;
  }
  try {
    const result = await runOrdersArchiveBlocking();
    if ((result?.archived ?? 0) > 0) {
      logger.info('[Scheduler] Orders archive done', result);
    }
  } catch (e) {
    logger.warn('[Scheduler] Orders archive failed:', e?.message || e);
  }
}

async function runFboSupplyStatusSync() {
  const { runFboShippedStatusSyncBlocking, getFboSupplyStatusSyncStatus } = await import(
    './fboSupplyStatusSync.job.js'
  );
  if (getFboSupplyStatusSyncStatus().inProgress) {
    logger.info('[Scheduler] FBO supply status sync: skip (previous run still in progress)');
    return;
  }
  try {
    const result = await runFboShippedStatusSyncBlocking();
    if ((result?.updated ?? 0) > 0) {
      logger.info('[Scheduler] FBO supply status sync done', result);
    }
  } catch (e) {
    logger.warn('[Scheduler] FBO supply status sync failed:', e?.message || e);
  }
}

async function runSupplierStocksSync() {
  const { runSupplierStocksSyncBlocking, getSupplierStocksSyncStatus } = await import(
    './supplierStocksRefresh.job.js'
  );
  if (getSupplierStocksSyncStatus().inProgress) {
    logger.info('[Scheduler] Supplier stocks sync: skip (previous run still in progress)');
    return;
  }
  try {
    const result = await runSupplierStocksSyncBlocking();
    logger.info('[Scheduler] Supplier stocks sync done', {
      total: result?.total ?? 0,
      success: result?.success ?? 0,
      failed: result?.failed ?? 0
    });
  } catch (error) {
    logger.warn('[Scheduler] Supplier stocks sync failed:', error?.message || String(error));
    await addRuntimeNotification({
      type: 'job_failed',
      severity: 'warning',
      source: 'scheduler',
      title: 'Сбой синхронизации остатков поставщиков',
      message: error?.message || String(error)
    });
  }
}

/**
 * Ночной полный пересчёт мин. цен: после обновления комиссий/категорий (последняя пачка — YM в 2:00 МСК).
 * По умолчанию 3:15 МСК — запас после ночных справочников; переопределение: MIN_PRICES_NIGHTLY_CRON.
 */
function getMinPricesNightlyCron() {
  const c = process.env.MIN_PRICES_NIGHTLY_CRON;
  return c && String(c).trim() ? String(c).trim() : '15 4 * * *';
}

/**
 * Дневная сверка цен с МП (батч WB + точечный Ozon/YM для затронутых).
 * По умолчанию каждые 2 часа в :20 МСК. MARKETPLACE_MIN_PRICE_RECONCILE_CRON.
 * Пуш при любом расхождении с целевой ERP-ценой (не только «ниже пола»).
 */
function getMinPriceReconcileCron() {
  const c = process.env.MARKETPLACE_MIN_PRICE_RECONCILE_CRON;
  return c && String(c).trim() ? String(c).trim() : '20 */2 * * *';
}

function isMinPriceReconcileEnabled() {
  const v = process.env.MARKETPLACE_MIN_PRICE_RECONCILE_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/**
 * Сверка остатков Ozon FBS: ERM available > 0, а на МП present = 0 → повторный пуш.
 * По умолчанию каждые 30 мин в :05/:35 МСК. MARKETPLACE_STOCK_RECONCILE_CRON.
 */
function getMarketplaceStockReconcileCron() {
  const c = process.env.MARKETPLACE_STOCK_RECONCILE_CRON;
  return c && String(c).trim() ? String(c).trim() : '5,35 * * * *';
}

function isMarketplaceStockReconcileEnabled() {
  const v = process.env.MARKETPLACE_STOCK_RECONCILE_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Ежедневный импорт остатков МП + "в пути"/возвраты. По умолчанию 04:30 МСК; переопределение: MP_INVENTORY_DAILY_CRON */
function getMarketplaceInventoryDailyCron() {
  const c = process.env.MP_INVENTORY_DAILY_CRON;
  return c && String(c).trim() ? String(c).trim() : '30 4 * * *';
}

function isMarketplaceInventoryDailyEnabled() {
  const v = process.env.MP_INVENTORY_DAILY_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Ежедневная загрузка финансовых отчётов FBO с маркетплейсов. По умолчанию 05:00 МСК; MP_FBO_REPORTS_DAILY_CRON */
function getMarketplaceFboReportsDailyCron() {
  const c = process.env.MP_FBO_REPORTS_DAILY_CRON;
  return c && String(c).trim() ? String(c).trim() : '0 5 * * *';
}

function isMarketplaceFboReportsDailyEnabled() {
  const v = process.env.MP_FBO_REPORTS_DAILY_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Ежедневная загрузка финансовых отчётов FBS. По умолчанию 05:20 МСК; MP_FBS_REPORTS_DAILY_CRON */
function getMarketplaceFbsReportsDailyCron() {
  const c = process.env.MP_FBS_REPORTS_DAILY_CRON;
  return c && String(c).trim() ? String(c).trim() : '20 5 * * *';
}

function isMarketplaceFbsReportsDailyEnabled() {
  const v = process.env.MP_FBS_REPORTS_DAILY_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Суточная синхронизация % выкупа из API маркетплейсов. По умолчанию 05:40 МСК. */
function getBuyoutRateDailyCron() {
  const c = process.env.BUYOUT_RATE_DAILY_CRON;
  return c && String(c).trim() ? String(c).trim() : '40 5 * * *';
}

function isBuyoutRateDailyEnabled() {
  const v = process.env.BUYOUT_RATE_DAILY_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Ежедневный импорт карточек МП для org с daily_pull_marketplace_cards. По умолчанию 03:40 МСК. */
function getMarketplaceCardPullDailyCron() {
  const c = process.env.MP_CARD_PULL_DAILY_CRON;
  return c && String(c).trim() ? String(c).trim() : '40 3 * * *';
}

function isMarketplaceCardPullDailyEnabled() {
  const v = process.env.MP_CARD_PULL_DAILY_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Уведомления о ДР сотрудников. По умолчанию 09:00 МСК. */
function getBirthdayNotificationsCron() {
  const c = process.env.BIRTHDAY_NOTIFICATIONS_CRON;
  return c && String(c).trim() ? String(c).trim() : '0 9 * * *';
}

function isBirthdayNotificationsEnabled() {
  const v = process.env.BIRTHDAY_NOTIFICATIONS_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Напоминание об окончании trial (за 1–2 дня). По умолчанию 10:00 МСК. */
function getTrialEndingNotifyCron() {
  const c = process.env.TRIAL_ENDING_NOTIFY_CRON;
  return c && String(c).trim() ? String(c).trim() : '0 10 * * *';
}

function isTrialEndingNotifyEnabled() {
  const v = process.env.TRIAL_ENDING_NOTIFY_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Автосбор новостей МП (API + тарифы/условия) для супер-админа. Выкл: PLATFORM_MP_NEWS_SYNC_ENABLED=0 */
function isPlatformMpNewsSyncEnabled() {
  const v = process.env.PLATFORM_MP_NEWS_SYNC_ENABLED;
  if (v == null || String(v).trim() === '') return true;
  return !/^(0|false|no|off)$/i.test(String(v).trim());
}

/** Cron (Europe/Moscow). По умолчанию ежедневно в 06:30; PLATFORM_MP_NEWS_SYNC_CRON */
function getPlatformMpNewsSyncCron() {
  const c = process.env.PLATFORM_MP_NEWS_SYNC_CRON;
  return c && String(c).trim() ? String(c).trim() : '30 6 * * *';
}

function reportsDailyDateRangeYmd(daysBack = 7) {
  const to = new Date();
  const from = new Date(to);
  from.setDate(from.getDate() - daysBack);
  const fmt = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  return { dateFrom: fmt(from), dateTo: fmt(to) };
}

async function loadSchedulerProfileIds() {
  if (!repositoryFactory.isUsingPostgreSQL()) return [];
  const rows = await repositoryFactory.getProfilesRepository().findAll();
  return (rows || []).map((r) => Number(r.id)).filter((id) => Number.isFinite(id) && id > 0);
}

async function syncMarketplaceReportsForAllProfiles(service, label) {
  const { dateFrom, dateTo } = reportsDailyDateRangeYmd(7);
  let profiles = [];
  try {
    profiles = await loadSchedulerProfileIds();
  } catch (e) {
    logger.warn(`[Scheduler] ${label}: could not load profiles:`, e?.message || e);
    return;
  }
  if (!profiles.length) {
    logger.warn(`[Scheduler] ${label}: skip — no profiles`);
    return;
  }
  for (const profileId of profiles) {
    try {
      const out = await service.sync({ profileId, dateFrom, dateTo, marketplace: 'all' });
      const imported = (out?.results || []).reduce((s, r) => s + (Number(r.rowsImported) || 0), 0);
      logger.info(`[Scheduler] ${label} done`, {
        profileId,
        dateFrom,
        dateTo,
        imported,
        errors: out?.errors?.length || 0,
      });
      if (out?.errors?.length) {
        await addRuntimeNotification({
          type: 'error',
          message: `${label} profile=${profileId}: ${out.errors.map((e) => `${e.marketplace}: ${e.message}`).join('; ')}`,
        });
      }
    } catch (e) {
      logger.error(`[Scheduler] ${label} failed profile=${profileId}:`, e?.message || e);
      await addRuntimeNotification({
        type: 'error',
        message: `Ошибка ${label} (profile=${profileId}): ${e?.message || e}`,
      });
    }
  }
}

/** Для fallback-планировщика: минут от 01:00 МСК до запуска полного пересчёта (должно совпадать с дефолтным cron). */
const FALLBACK_MIN_PRICES_MINUTES_AFTER_1AM = 195; // 01:00 + 3ч15м = 04:15 (после категорий МП)

/** Если 1|true — прежний сценарий: только recalculateAndSaveAll() (live API на каждый товар). */
function isMinPricesLegacyLiveRecalc() {
  const v = process.env.MIN_PRICES_NIGHTLY_LEGACY_LIVE;
  return /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
}

function getCalculatorCacheSyncDelayMs() {
  const n = Number(process.env.MP_CALC_CACHE_SYNC_DELAY_MS);
  return Number.isFinite(n) && n >= 0 ? n : 150;
}

class SchedulerService {
  constructor() {
    this.jobs = [];
    this.isRunning = false;
    /** Только FBS-заказы без полного init() (нет PostgreSQL или корневой server.js) */
    this.ordersFbsStandaloneStarted = false;
    this.ordersFbsStandaloneIntervalId = null;
  }

  /**
   * Инициализация планировщика
   */
  async init() {
    if (this.isRunning) {
      logger.warn('[Scheduler] Already initialized');
      return;
    }

    // Проверяем наличие комиссий WB и загружаем при необходимости
    await this.checkAndLoadInitialData();

    // Однократная проверка API интеграций при старте (для уведомлений).
    // Таймаут: иначе 429/очередь Ozon могут на минуты отложить cron и deferred FBS.
    try {
      const marketplaces = ['ozon', 'wildberries', 'yandex'];
      for (const code of marketplaces) {
        try {
          const config = await integrationsService.getMarketplaceConfig(code);
          const hasKey = config?.api_key != null && String(config.api_key).trim() !== '';
          if (!hasKey) continue;
          await Promise.race([
            integrationsService.getMarketplaceTokenStatus(code),
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('startup API check timeout')), 12_000)
            ),
          ]);
        } catch (err) {
          logger.warn(`[Scheduler] Startup API check ${code}:`, err?.message);
        }
      }
    } catch (e) {
      logger.warn('[Scheduler] Startup API check failed:', e?.message);
    }

    try {
      // Используем node-cron для планирования задач
      const cron = await import('node-cron');
      
      // Обновление категорий и комиссий WB каждый день в 1:00 ночи
      const wbUpdateJob = cron.schedule('0 1 * * *', async () => {
        await runSchedulerDbJob('wb-categories-commissions', async () => {
        logger.info('[Scheduler] Starting scheduled WB categories and commissions update...');
        try {
          const res = await wbMarketplaceService.updateCategoriesAndCommissions();
          if (res?.skipped) {
            logger.warn(`[Scheduler] WB update skipped: ${res.message || 'skipped'}`);
            return;
          }
          logger.info('[Scheduler] WB update completed successfully');
        } catch (error) {
          const status = error?.statusCode ?? error?.status ?? null;
          const msg = error?.message || String(error);
          const isRateLimit = status === 429 || String(msg).includes('429');
          const isNoKey =
            String(msg).toLowerCase().includes('api key not configured') ||
            String(msg).toLowerCase().includes('not configured');

          // Для отсутствия ключа — не шумим ошибкой: это штатная ситуация (аккаунт без WB).
          if (isNoKey) {
            logger.warn('[Scheduler] WB update skipped (no API key)');
            return;
          }

          logger.error('[Scheduler] WB update failed:', error);
          await addRuntimeNotification({
            type: 'job_failed',
            severity: isRateLimit ? 'warning' : 'error',
            source: 'scheduler',
            title: isRateLimit ? 'WB: лимит API (429)' : 'Сбой ночного обновления WB',
            message: `WB categories/commissions update failed: ${msg}`,
            marketplace: 'wildberries',
          });
        }
        });
      }, {
        scheduled: false, // Не запускаем автоматически, запустим вручную
        timezone: 'Europe/Moscow'
      });

      // Тарифы WB — в 1:10 (не в 1:00 вместе с категориями/комиссиями, чтобы не ловить 429 от лимитов API)
      const wbTariffsJob = cron.schedule('10 1 * * *', async () => {
        await runSchedulerDbJob('wb-tariffs', async () => {
        logger.info('[Scheduler] Starting scheduled WB tariffs update...');
        try {
          await integrationsService.updateWildberriesTariffs();
          logger.info('[Scheduler] WB tariffs update completed successfully');
        } catch (error) {
          logger.error('[Scheduler] WB tariffs update failed:', error);
          await addRuntimeNotification({
            type: 'job_failed',
            severity: 'error',
            source: 'scheduler',
            title: 'Сбой ночного обновления тарифов WB',
            message: `WB tariffs update failed: ${error?.message || String(error)}`,
            marketplace: 'wildberries'
          });
        }
        });
      }, {
        scheduled: false, // Не запускаем автоматически, запустим вручную
        timezone: 'Europe/Moscow'
      });

      // Комиссии WB обновляются в wbUpdateJob (wbMarketplaceService.updateCategoriesAndCommissions → loadCommissionsFromAPI).
      // Отдельная ночная задача integrationsService.updateWildberriesCommissions убрана: тот же endpoint в 1:00 давал дубль и 429.

      // Обновление списка акций Ozon каждый день в 1:00 ночи
      const ozonActionsJob = cron.schedule('0 1 * * *', async () => {
        await runSchedulerDbJob('ozon-actions', async () => {
        logger.info('[Scheduler] Starting scheduled Ozon actions update...');
        try {
          await pricesService.updateAndCacheOzonActions();
          logger.info('[Scheduler] Ozon actions update completed successfully');
        } catch (error) {
          logger.error('[Scheduler] Ozon actions update failed:', error);
          await addRuntimeNotification({
            type: 'job_failed',
            severity: 'error',
            source: 'scheduler',
            title: 'Сбой ночного обновления акций Ozon',
            message: `Ozon actions update failed: ${error?.message || String(error)}`,
            marketplace: 'ozon'
          });
        }
        });
      }, {
        scheduled: false,
        timezone: 'Europe/Moscow'
      });

      // Пульс акций: после кэша акций (1:20 МСК). dry_run политики соблюдается.
      const promoPulseCron = process.env.PROMO_PULSE_CRON || '20 1 * * *';
      const promoPulseEnabled = !['0', 'false', 'off', 'no'].includes(
        String(process.env.PROMO_PULSE_CRON_ENABLED || '1').trim().toLowerCase()
      );
      let promoPulseJob = null;
      if (promoPulseEnabled) {
        promoPulseJob = cron.schedule(promoPulseCron, async () => {
          await runSchedulerDbJob('promo-pulse', async () => {
            logger.info('[Scheduler] Starting promo pulse run...');
            try {
              const { runPulseForAllProfiles } = await import('./promoPulse/service.js');
              const results = await runPulseForAllProfiles();
              const failed = (results || []).filter((r) => !r.ok);
              logger.info('[Scheduler] Promo pulse completed', {
                profiles: results?.length || 0,
                failed: failed.length,
              });
              if (failed.length) {
                await addRuntimeNotification({
                  type: 'job_failed',
                  severity: 'warning',
                  source: 'scheduler',
                  title: 'Пульс акций: ошибки прогона',
                  message: failed
                    .slice(0, 5)
                    .map((r) => `profile=${r.profileId}: ${r.error || 'fail'}`)
                    .join('; '),
                });
              }
            } catch (error) {
              logger.error('[Scheduler] Promo pulse failed:', error);
              await addRuntimeNotification({
                type: 'job_failed',
                severity: 'error',
                source: 'scheduler',
                title: 'Сбой пульса акций',
                message: `Promo pulse failed: ${error?.message || String(error)}`,
              });
            }
          });
        }, {
          scheduled: false,
          timezone: 'Europe/Moscow',
        });
      }

      // Обновление категорий Ozon каждый день в 1:30 ночи (после WB, чтобы не перегружать API)
      const ozonCategoriesJob = cron.schedule('30 1 * * *', async () => {
        await runSchedulerDbJob('ozon-categories', async () => {
        logger.info('[Scheduler] Starting scheduled Ozon categories update...');
        try {
          await integrationsService.updateOzonCategories();
          logger.info('[Scheduler] Ozon categories update completed successfully');
        } catch (error) {
          logger.error('[Scheduler] Ozon categories update failed:', error);
          await addRuntimeNotification({
            type: 'job_failed',
            severity: 'error',
            source: 'scheduler',
            title: 'Сбой ночного обновления категорий Ozon',
            message: `Ozon categories update failed: ${error?.message || String(error)}`,
            marketplace: 'ozon'
          });
        }
        });
      }, {
        scheduled: false, // Не запускаем автоматически, запустим вручную
        timezone: 'Europe/Moscow'
      });

      // Обновление категорий Яндекс.Маркета — 2:30 МСК (очередь DB job, не параллельно с Ozon)
      const ymCategoriesJob = cron.schedule('30 2 * * *', async () => {
        await runSchedulerDbJob('yandex-categories', async () => {
        logger.info('[Scheduler] Starting scheduled Yandex categories update...');
        try {
          await integrationsService.updateYandexCategories();
          logger.info('[Scheduler] Yandex categories update completed successfully');
        } catch (error) {
          logger.error('[Scheduler] Yandex categories update failed:', error);
          await addRuntimeNotification({
            type: 'job_failed',
            severity: 'error',
            source: 'scheduler',
            title: 'Сбой ночного обновления категорий Я.Маркет',
            message: `Yandex categories update failed: ${error?.message || String(error)}`,
            marketplace: 'yandex'
          });
        }
        });
      }, {
        scheduled: false,
        timezone: 'Europe/Moscow'
      });

      // Кэш комиссий Ozon/YM по сопоставленным категориям — после обновления справочников YM
      const mpCategoryCommissionsJob = cron.schedule('45 2 * * *', async () => {
        await runSchedulerDbJob('mp-category-commissions', async () => {
          logger.info('[Scheduler] Starting MP category commissions cache refresh...');
          try {
            const result = await categoryMarketplaceCommissionsService.refreshAllCommissions({}, 'nightly');
            logger.info('[Scheduler] MP category commissions cache refresh completed', {
              filled: result?.filled,
              empty: result?.empty,
              skippedEmptyOverwrite: result?.skippedEmptyOverwrite,
              before: result?.before,
              health: result?.health,
            });
            if (result?.health?.unhealthy) {
              await addRuntimeNotification({
                type: 'commission_refresh_degraded',
                severity: 'error',
                source: 'scheduler',
                title: 'Ночное обновление комиссий ухудшило кэш',
                message:
                  `Заполнено ${result.filled} (было ${result.before?.filled}), ` +
                  `пустых ${result.empty} (было ${result.before?.empty}), ` +
                  `пропусков пустой перезаписи: ${result.skippedEmptyOverwrite || 0}.`,
                meta: result.health,
              });
            }
            try {
              await categoryMarketplaceCommissionsService.checkAndNotifyStaleCache();
            } catch (staleErr) {
              logger.warn('[Scheduler] commission stale check failed:', staleErr?.message || staleErr);
            }
          } catch (error) {
            logger.error('[Scheduler] MP category commissions cache refresh failed:', error);
            await addRuntimeNotification({
              type: 'commission_refresh_failed',
              severity: 'error',
              source: 'scheduler',
              title: 'Сбой ночного обновления комиссий Ozon/YM',
              message: `MP category commissions refresh failed: ${error?.message || String(error)}`,
            });
          }
        });
      }, {
        scheduled: false,
        timezone: 'Europe/Moscow',
      });

      // Справочники брендов МП — после категорий, до пересчёта цен
      const mpBrandDirectoryJob = cron.schedule('0 3 * * *', async () => {
        await runSchedulerDbJob('mp-brand-directory', async () => {
          logger.info('[Scheduler] Starting marketplace brand directories refresh...');
          try {
            const { refreshMarketplaceBrandDirectories } = await import(
              './marketplaceBrandDirectory.service.js'
            );
            const result = await refreshMarketplaceBrandDirectories();
            logger.info('[Scheduler] Marketplace brand directories refresh completed', result);
          } catch (error) {
            logger.error('[Scheduler] Marketplace brand directories refresh failed:', error);
            await addRuntimeNotification({
              type: 'job_failed',
              severity: 'error',
              source: 'scheduler',
              title: 'Сбой ночного обновления справочников брендов МП',
              message: `MP brand directory refresh failed: ${error?.message || String(error)}`,
            });
          }
        });
      }, {
        scheduled: false,
        timezone: 'Europe/Moscow',
      });

      // Один раз в сутки после свежих комиссий: кэш калькулятора из MP API → массовый пересчёт из БД.
      // Днём — только recalculate-one / смена данных по товару (live для этого SKU).
      const minPricesNightlyCron = getMinPricesNightlyCron();
      const minPricesRecalcJob = cron.schedule(minPricesNightlyCron, async () => {
        await runSchedulerDbJob('min-prices-nightly', async () => {
        if (isMinPricesLegacyLiveRecalc()) {
          logger.info('[Scheduler] Min prices: LEGACY recalculateAndSaveAll (live API per product)...');
          let legacyUpdated = [];
          try {
            const recalcRes = await pricesService.recalculateAndSaveAll();
            legacyUpdated = recalcRes?.updated || [];
            logger.info('[Scheduler] Legacy min prices recalculate completed');
          } catch (error) {
            logger.error('[Scheduler] Legacy min prices recalculate failed:', error);
            await addRuntimeNotification({
              type: 'job_failed',
              severity: 'error',
              source: 'scheduler',
              title: 'Сбой ночного пересчёта мин. цен (legacy live)',
              message: `Legacy recalculateAndSaveAll failed: ${error?.message || String(error)}`
            });
          }
          try {
            const pushRes = await pushRecalculatedPrices(legacyUpdated);
            logger.info('[Scheduler] Legacy min price push completed', pushRes);
          } catch (error) {
            logger.error('[Scheduler] Legacy min price push failed:', error);
          }
          return;
        }
        logger.info('[Scheduler] Nightly: sync marketplace ads (Ozon/WB/YM ДРР)...');
        try {
          const adsService = (await import('./ads/ads.service.js')).default;
          const adsRes = await adsService.syncAllConfiguredProfiles({ days: 14, kind: 'stats' });
          logger.info('[Scheduler] Ads sync finished', {
            processed: adsRes?.processed,
          });
        } catch (error) {
          logger.warn('[Scheduler] Ads sync failed (продолжаем пересчёт):', error?.message || error);
          try {
            const ozonPerformanceAdsService = (await import('./ozonPerformanceAds.service.js')).default;
            const adsRes = await ozonPerformanceAdsService.syncAllConfiguredScopes({ days: 14 });
            logger.info('[Scheduler] Ozon ads fallback sync finished', adsRes);
          } catch (e2) {
            logger.warn('[Scheduler] Ozon ads fallback failed:', e2?.message || e2);
          }
        }
        logger.info('[Scheduler] Nightly: sync MP calculator cache from APIs...');
        try {
          const syncRes = await pricesService.syncCalculatorCacheFromApi({
            delayMs: getCalculatorCacheSyncDelayMs()
          });
          logger.info('[Scheduler] MP calculator cache sync finished', {
            ozon: syncRes?.ozon && { updated: syncRes.ozon.updated, requests: syncRes.ozon.requests },
            wb: syncRes?.wb && { updated: syncRes.wb.updated },
            ym: syncRes?.ym && { updated: syncRes.ym.updated }
          });
        } catch (error) {
          logger.error('[Scheduler] MP calculator cache sync failed:', error);
          await addRuntimeNotification({
            type: 'job_failed',
            severity: 'error',
            source: 'scheduler',
            title: 'Сбой ночной синхронизации кэша калькулятора',
            message: `syncCalculatorCacheFromApi failed: ${error?.message || String(error)}`
          });
        }
        logger.info('[Scheduler] Nightly: recalculate min prices from DB cache...');
        let nightlyUpdated = [];
        try {
          const { totalProcessed, updated } = await pricesService.recalculateAndSaveAllFromCache();
          nightlyUpdated = updated || [];
          logger.info(`[Scheduler] Min prices from cache completed (${totalProcessed} products)`);
        } catch (error) {
          logger.error('[Scheduler] Min prices from cache failed:', error);
          await addRuntimeNotification({
            type: 'job_failed',
            severity: 'error',
            source: 'scheduler',
            title: 'Сбой ночного пересчёта мин. цен из кэша',
            message: `recalculateAndSaveAllFromCache failed: ${error?.message || String(error)}`
          });
        }
        try {
          const { pruneMarketplacePriceChanges } = await import(
            './marketplacePriceChanges.service.js'
          );
          const pruned = await pruneMarketplacePriceChanges(30);
          logger.info('[Scheduler] Price changes prune', pruned);
        } catch (error) {
          logger.warn('[Scheduler] Price changes prune failed:', error?.message || error);
        }
        logger.info('[Scheduler] Nightly: push min prices to marketplaces...');
        try {
          const pushRes = await pushRecalculatedPrices(nightlyUpdated);
          logger.info('[Scheduler] Min price push completed', pushRes);
        } catch (error) {
          logger.error('[Scheduler] Min price push failed:', error);
          await addRuntimeNotification({
            type: 'job_failed',
            severity: 'error',
            source: 'scheduler',
            title: 'Сбой ночного пуша мин. цен на МП',
            message: `pushForAllProfiles failed: ${error?.message || String(error)}`
          });
        }
        });
      }, {
        scheduled: false,
        timezone: 'Europe/Moscow'
      });

      // Днём: членство SKU в активных кампаниях (Ozon/WB/YM).
      // Чтобы после отключения рекламы товар быстро ушёл из «Высокий ДРР» / 0% в мин. цене.
      const ozonAdsMembershipJob = cron.schedule(
        process.env.OZON_ADS_MEMBERSHIP_CRON && String(process.env.OZON_ADS_MEMBERSHIP_CRON).trim()
          ? String(process.env.OZON_ADS_MEMBERSHIP_CRON).trim()
          : '20 */2 * * *',
        async () => {
          logger.info('[Scheduler] Ads campaign membership sync...');
          try {
            const adsService = (await import('./ads/ads.service.js')).default;
            const res = await adsService.syncAllConfiguredProfiles({ kind: 'membership' });
            logger.info('[Scheduler] Ads membership done', { processed: res?.processed });
          } catch (error) {
            logger.warn('[Scheduler] Ads membership failed:', error?.message || error);
            try {
              const ozonPerformanceAdsService = (await import('./ozonPerformanceAds.service.js'))
                .default;
              const res = await ozonPerformanceAdsService.syncMembershipAllConfiguredScopes();
              logger.info('[Scheduler] Ozon ads membership fallback done', res);
            } catch (e2) {
              logger.warn('[Scheduler] Ozon ads membership fallback failed:', e2?.message || e2);
            }
          }
        },
        { scheduled: false, timezone: 'Europe/Moscow' }
      );

      // Автоматизация рекламы: автопауза / биддер
      const adsAutomationJob = cron.schedule(
        process.env.ADS_AUTOMATION_CRON && String(process.env.ADS_AUTOMATION_CRON).trim()
          ? String(process.env.ADS_AUTOMATION_CRON).trim()
          : '5,35 * * * *',
        async () => {
          logger.info('[Scheduler] Ads automation tick...');
          try {
            const adsAutomationService = (await import('./ads/adsAutomation.service.js')).default;
            const res = await adsAutomationService.runAllEnabled();
            logger.info('[Scheduler] Ads automation done', res);
          } catch (error) {
            logger.warn('[Scheduler] Ads automation failed:', error?.message || error);
          }
        },
        { scheduled: false, timezone: 'Europe/Moscow' }
      );

      // Дневная сверка: если цена на МП ≠ ERP (стратегия/selling/мин.) — пушим.
      let minPriceReconcileJob = null;
      const minPriceReconcileCron = getMinPriceReconcileCron();
      if (isMinPriceReconcileEnabled()) {
        minPriceReconcileJob = cron.schedule(minPriceReconcileCron, async () => {
          const hour = Number(
            new Intl.DateTimeFormat('en-GB', {
              timeZone: 'Europe/Moscow',
              hour: 'numeric',
              hour12: false,
            }).format(new Date())
          );
          // Окно ночного пересчёта мин. цен (по умолчанию 4:15) — не дублируем.
          if (hour >= 3 && hour <= 5) {
            logger.info('[Scheduler] Min price reconcile: пропуск — ночное окно 3–5 МСК');
            return;
          }
          // Без runSchedulerDbJob: иначе каждые 2 ч блокируется автозакупка заказов.
          logger.info('[Scheduler] Min price reconcile (mismatch sync)...');
          try {
            const res = await reconcileMinPricesBelowFloor();
            logger.info('[Scheduler] Min price reconcile done', res);
          } catch (error) {
            logger.error('[Scheduler] Min price reconcile failed:', error);
            await addRuntimeNotification({
              type: 'job_failed',
              severity: 'error',
              source: 'scheduler',
              title: 'Сбой сверки цен с МП',
              message: `reconcileBelowFloor failed: ${error?.message || String(error)}`,
            });
          }
        }, {
          scheduled: false,
          timezone: 'Europe/Moscow',
        });
      } else {
        logger.info('[Scheduler] Min price reconcile disabled (MARKETPLACE_MIN_PRICE_RECONCILE_ENABLED)');
      }

      let stockReconcileJob = null;
      const stockReconcileCron = getMarketplaceStockReconcileCron();
      if (isMarketplaceStockReconcileEnabled()) {
        stockReconcileJob = cron.schedule(
          stockReconcileCron,
          async () => {
            logger.info('[Scheduler] Ozon FBS stock reconcile (zero present)...');
            try {
              const res = await reconcileOzonFbsZeroStocks();
              logger.info('[Scheduler] Ozon FBS stock reconcile done', res);
            } catch (error) {
              logger.error('[Scheduler] Ozon FBS stock reconcile failed:', error);
              await addRuntimeNotification({
                type: 'job_failed',
                severity: 'error',
                source: 'scheduler',
                title: 'Сбой сверки остатков Ozon FBS',
                message: `reconcileOzonFbsZeroStocks failed: ${error?.message || String(error)}`,
              });
            }
          },
          { scheduled: false, timezone: 'Europe/Moscow' }
        );
      } else {
        logger.info('[Scheduler] Ozon FBS stock reconcile disabled (MARKETPLACE_STOCK_RECONCILE_ENABLED)');
      }

      // Ежедневная проверка API — в диспетчере по TZ профиля (см. profile-nightly-dispatch).
      const apiCheckJob = null;

      // Периодическая синхронизация отзывов — по каждому профилю (аккаунту)
      let questionsSyncJob = null;
      const questionsCron = getQuestionsSyncCronExpression();
      if (isQuestionsSyncEnabled()) {
        questionsSyncJob = cron.schedule(
          questionsCron,
          async () => {
            logger.info('[Scheduler] Questions sync (cron)...');
            await runQuestionsSyncForAllProfiles();
          },
          {
            scheduled: false,
            timezone: 'Europe/Moscow',
          }
        );
      } else {
        logger.info('[Scheduler] Questions background sync disabled (QUESTIONS_SYNC_ENABLED)');
      }

      // Периодическая синхронизация отзывов — по каждому профилю (аккаунту)
      let reviewsSyncJob = null;
      const reviewsCron = getReviewsSyncCronExpression();
      if (isReviewsSyncEnabled()) {
        reviewsSyncJob = cron.schedule(reviewsCron, async () => {
          logger.info('[Scheduler] Reviews sync (cron)...');
          await runReviewsSyncForAllProfiles();
        }, {
          scheduled: false,
          timezone: 'Europe/Moscow'
        });
      } else {
        logger.info('[Scheduler] Reviews background sync disabled (REVIEWS_SYNC_ENABLED)');
      }

      let returnClaimsSyncJob = null;
      const returnClaimsCron = getReturnClaimsSyncCronExpression();
      if (isReturnClaimsSyncEnabled()) {
        returnClaimsSyncJob = cron.schedule(
          returnClaimsCron,
          async () => {
            logger.info('[Scheduler] Return claims sync (cron)...');
            await runReturnClaimsSyncForAllProfiles();
          },
          {
            scheduled: false,
            timezone: 'Europe/Moscow',
          }
        );
      } else {
        logger.info('[Scheduler] Return claims background sync disabled (RETURN_CLAIMS_SYNC_ENABLED)');
      }

      let competitorsSyncJob = null;
      const competitorsCron = getCompetitorsSyncCronExpression();
      if (isCompetitorsSyncEnabled()) {
        competitorsSyncJob = cron.schedule(
          competitorsCron,
          async () => {
            logger.info('[Scheduler] Competitors sync (cron)...');
            try {
              const out = await productCompetitorsService.refreshAll({ limit: 800, delayMs: 600 });
              logger.info('[Scheduler] Competitors sync done', out);
            } catch (error) {
              logger.warn('[Scheduler] Competitors sync failed', {
                message: error?.message || String(error),
              });
              await addRuntimeNotification({
                type: 'job_failed',
                severity: 'warn',
                source: 'scheduler',
                title: 'Сбой мониторинга конкурентов',
                message: `Competitors sync failed: ${error?.message || String(error)}`,
              });
            }
          },
          { scheduled: false, timezone: 'Europe/Moscow' }
        );
      } else {
        logger.info('[Scheduler] Competitors sync disabled (COMPETITORS_SYNC_ENABLED)');
      }

      let ordersFbsSyncJob = null;
      const ordersFbsCron = getOrdersFbsSyncCronExpression();
      if (isOrdersFbsSyncEnabled()) {
        ordersFbsSyncJob = cron.schedule(ordersFbsCron, async () => {
          const syncStatus = ordersSyncService.getSyncFbsStatus();
          if (syncStatus.inProgress) {
            logger.info('[Scheduler] FBS orders sync: пропуск — предыдущий прогон ещё выполняется');
            return;
          }
          if (isSchedulerDbJobRunning()) {
            logger.info(
              `[Scheduler] FBS orders sync: пропуск — ночная задача БД (${getSchedulerDbJobName() || '…'})`
            );
            return;
          }
          const reserveStats = getReserveDbLimiterStats();
          if (reserveStats.queued > 0 || reserveStats.active >= reserveStats.max) {
            logger.info(
              `[Scheduler] FBS orders sync: пропуск — очередь резерва (active=${reserveStats.active}, queued=${reserveStats.queued})`
            );
            return;
          }
          logger.info('[Scheduler] FBS orders sync (cron, background)...');
          const out = ordersSyncService.startSyncFbsForAllProfilesInBackground({
            force: true,
            scheduler: true
          });
          if (!out.started && out.inProgress) {
            logger.info('[Scheduler] FBS orders sync: пропуск — предыдущий прогон ещё выполняется');
          }
        }, {
          scheduled: false,
          timezone: 'Europe/Moscow'
        });
      } else {
        logger.info('[Scheduler] FBS orders background sync disabled (ORDERS_FBS_SYNC_ENABLED)');
      }

      let ordersWbNewPollJob = null;
      const ordersWbNewPollCron = getOrdersWbNewPollCronExpression();
      if (isOrdersWbNewPollEnabled()) {
        ordersWbNewPollJob = cron.schedule(
          ordersWbNewPollCron,
          async () => {
            try {
              const out = await ordersSyncService.pollWbNewOrdersForAllProfiles({ scheduler: true });
              if (out?.skipped && out.reason && out.reason !== 'poll_in_progress') {
                // тихий skip при полном sync / pause — без шума каждую минуту
                if (out.reason === 'full_sync_in_progress' || out.reason === 'paused') return;
              }
              if (out?.inserted > 0 || out?.error) {
                logger.info('[Scheduler] WB new-orders poll', {
                  inserted: out.inserted || 0,
                  feedTotal: out.feedTotal || 0,
                  skipped: out.skipped || false,
                  reason: out.reason || null,
                  error: out.error || null,
                  durationMs: out.durationMs || null,
                });
              }
            } catch (e) {
              logger.warn('[Scheduler] WB new-orders poll failed:', e?.message || e);
            }
          },
          { scheduled: false, timezone: 'Europe/Moscow' }
        );
      } else {
        logger.info('[Scheduler] WB new-orders poll disabled (ORDERS_WB_NEW_POLL_ENABLED)');
      }

      const wbSupplyPushRetryCron = '*/3 * * * *';
      const wbSupplyPushRetryJob = cron.schedule(
        wbSupplyPushRetryCron,
        async () => {
          try {
            const { default: shipmentsService } = await import('./shipments.service.js');
            const out = await shipmentsService.retryFailedWildberriesSupplyPushes();
            if (out.length) logger.info('[Scheduler] WB supply push retry', { results: out });
          } catch (e) {
            logger.warn('[Scheduler] WB supply push retry failed:', e?.message || e);
          }
        },
        { scheduled: false, timezone: 'Europe/Moscow' }
      );

      let supplierStocksSyncJob = null;
      const supplierStocksCron = getSupplierStocksSyncCronExpression();
      if (isSupplierStocksSyncEnabled()) {
        supplierStocksSyncJob = cron.schedule(supplierStocksCron, async () => {
          if (isSchedulerDbJobRunning()) {
            logger.info('[Scheduler] Supplier stocks sync: пропуск — ночная задача БД');
            return;
          }
          await runSchedulerDbJob('supplier-stocks', () => runSupplierStocksSync());
        }, {
          scheduled: false,
          timezone: 'Europe/Moscow'
        });
      } else {
        logger.info('[Scheduler] Supplier stocks background sync disabled (SUPPLIER_STOCKS_SYNC_ENABLED)');
      }

      let fboSupplyStatusSyncJob = null;
      const fboSupplyStatusCron = getFboSupplyStatusSyncCronExpression();
      if (isFboSupplyStatusSyncEnabled()) {
        fboSupplyStatusSyncJob = cron.schedule(fboSupplyStatusCron, async () => {
          if (isSchedulerDbJobRunning()) {
            logger.info('[Scheduler] FBO supply status sync: пропуск — ночная задача БД');
            return;
          }
          await runSchedulerDbJob('fbo-supply-status', () => runFboSupplyStatusSync());
        }, {
          scheduled: false,
          timezone: 'Europe/Moscow'
        });
      } else {
        logger.info('[Scheduler] FBO supply status sync disabled (FBO_SUPPLY_STATUS_SYNC_ENABLED)');
      }

      // Архивация заказов — по локальной ночи профиля (profile-nightly-dispatch).
      const ordersArchiveJob = null;
      if (!isOrdersArchiveEnabled()) {
        logger.info('[Scheduler] Orders archive disabled (ORDERS_ARCHIVE_ENABLED)');
      } else {
        logger.info(
          '[Scheduler] Orders archive: через profile-nightly-dispatch (локальное время профиля, ORDERS_ARCHIVE_CRON)'
        );
      }

      let orphanOrderReserveJob = null;
      const orphanOrderReserveCron =
        process.env.ORPHAN_ORDER_RESERVE_CRON && String(process.env.ORPHAN_ORDER_RESERVE_CRON).trim()
          ? String(process.env.ORPHAN_ORDER_RESERVE_CRON).trim()
          : '*/30 * * * *';
      const orphanOrderReserveEnabled = !/^(0|false|no|off)$/i.test(
        String(process.env.ORPHAN_ORDER_RESERVE_ENABLED ?? '1').trim()
      );
      if (orphanOrderReserveEnabled) {
        orphanOrderReserveJob = cron.schedule(
          orphanOrderReserveCron,
          async () => {
            if (isSchedulerDbJobRunning()) {
              logger.info('[Scheduler] Orphan order reserve cleanup: пропуск — ночная задача БД');
              return;
            }
            await runSchedulerDbJob('orphan-order-reserve', async () => {
              const { default: ordersService } = await import('./orders.service.js');
              const out = await ordersService.releaseReservesForOrphanOrderKeysInJournal({ limit: 50 });
              if (out.released > 0) {
                logger.info(
                  `[Scheduler] Orphan order reserve cleanup: released=${out.released} checked=${out.checked}`
                );
              }
            });
          },
          {
            scheduled: false,
            timezone: 'Europe/Moscow'
          }
        );
      } else {
        logger.info('[Scheduler] Orphan order reserve cleanup disabled (ORPHAN_ORDER_RESERVE_ENABLED)');
      }

      let autoOrderReserveJob = null;
      const autoOrderReserveCron =
        process.env.AUTO_ORDER_RESERVE_CRON && String(process.env.AUTO_ORDER_RESERVE_CRON).trim()
          ? String(process.env.AUTO_ORDER_RESERVE_CRON).trim()
          : '35 * * * *';
      // Основной авторезерв — при импорте нового заказа (orders.sync). Крон — редкая страховка.
      const autoOrderReserveEnabled = !/^(0|false|no|off)$/i.test(
        String(process.env.AUTO_ORDER_RESERVE_ENABLED ?? '0').trim()
      );
      if (autoOrderReserveEnabled) {
        autoOrderReserveJob = cron.schedule(
          autoOrderReserveCron,
          async () => {
            if (isSchedulerDbJobRunning()) {
              logger.info('[Scheduler] Auto order reserve: пропуск — ночная задача БД');
              return;
            }
            const reserveStats = getReserveDbLimiterStats();
            if (reserveStats.queued > 0 || reserveStats.active >= reserveStats.max) {
              logger.info(
                `[Scheduler] Auto order reserve: пропуск — очередь резерва (active=${reserveStats.active}, queued=${reserveStats.queued})`
              );
              return;
            }
            await runSchedulerDbJob('auto-order-reserve', async () => {
              const { default: ordersService } = await import('./orders.service.js');
              const out = await ordersService.runScheduledAutoReserveAllProfiles({ limitPerProfile: 20 });
              if (out.reapplied > 0) {
                logger.info(
                  `[Scheduler] Auto order reserve: reapplied=${out.reapplied} checked=${out.checked} profiles=${out.profiles}`
                );
              }
            });
          },
          {
            scheduled: false,
            timezone: 'Europe/Moscow'
          }
        );
      } else {
        logger.info(
          '[Scheduler] Auto order reserve cron disabled (AUTO_ORDER_RESERVE_ENABLED); reserve on new order sync'
        );
      }

      let autoProcurementJob = null;
      const autoProcurementCron = getAutoProcurementCronExpression();
      if (isAutoProcurementEnabled()) {
        autoProcurementJob = cron.schedule(
          autoProcurementCron,
          async () => {
            // Не пропускаем тик при занятом мьютексе — ставим в очередь (priority+coalesce),
            // иначе заказы часами не уходят поставщику.
            await runSchedulerDbJob(
              'auto-procurement',
              async () => {
                const { default: autoProcurementService } = await import('./autoProcurement.service.js');
                const out = await autoProcurementService.runForAllProfiles();
                if (out?.skipped && out.reason === 'in_progress') {
                  logger.info('[AutoProcurement] пропуск — предыдущий прогон ещё выполняется');
                  return;
                }
                const purchased = (out.results || []).reduce((s, r) => s + (r.purchases || 0), 0);
                const submitted = (out.results || []).reduce((s, r) => s + (r.submitted || 0), 0);
                if (purchased > 0 || submitted > 0) {
                  logger.info(
                    `[AutoProcurement] profiles=${out.profiles || 0} purchases=${purchased} submitted=${submitted}`
                  );
                }
              },
              { coalesce: true, priority: true }
            );
          },
          {
            scheduled: false,
            timezone: 'Europe/Moscow'
          }
        );
      } else {
        logger.info('[Scheduler] Auto procurement disabled (AUTO_PROCUREMENT_ENABLED)');
      }

      let birthdayNotificationsJob = null;
      const birthdayNotificationsCron = getBirthdayNotificationsCron();
      if (isBirthdayNotificationsEnabled()) {
        birthdayNotificationsJob = cron.schedule(
          birthdayNotificationsCron,
          async () => {
            await runSchedulerDbJob('birthday-notifications', async () => {
              logger.info('[Scheduler] Birthday notifications check...');
              try {
                const { runBirthdayNotificationsForAllProfiles } = await import(
                  './birthdayNotifications.service.js'
                );
                const out = await runBirthdayNotificationsForAllProfiles();
                logger.info('[Scheduler] Birthday notifications done', out);
              } catch (error) {
                logger.error('[Scheduler] Birthday notifications failed:', error);
                await addRuntimeNotification({
                  type: 'job_failed',
                  severity: 'error',
                  source: 'scheduler',
                  title: 'Сбой проверки дней рождения',
                  message: `birthdayNotifications failed: ${error?.message || String(error)}`,
                });
              }
            });
          },
          {
            scheduled: false,
            timezone: 'Europe/Moscow',
          }
        );
      } else {
        logger.info('[Scheduler] Birthday notifications disabled (BIRTHDAY_NOTIFICATIONS_ENABLED)');
      }

      let trialEndingNotifyJob = null;
      const trialEndingNotifyCron = getTrialEndingNotifyCron();
      if (isTrialEndingNotifyEnabled()) {
        trialEndingNotifyJob = cron.schedule(
          trialEndingNotifyCron,
          async () => {
            await runSchedulerDbJob('trial-ending-notify', async () => {
              logger.info('[Scheduler] Trial ending notifications...');
              try {
                const { runTrialEndingNotifications } = await import(
                  './trialEndingNotify.service.js'
                );
                const out = await runTrialEndingNotifications();
                logger.info('[Scheduler] Trial ending notifications done', out);
              } catch (error) {
                logger.error('[Scheduler] Trial ending notifications failed:', error);
                await addRuntimeNotification({
                  type: 'job_failed',
                  severity: 'error',
                  source: 'scheduler',
                  title: 'Сбой напоминаний о trial',
                  message: `trialEndingNotify failed: ${error?.message || String(error)}`,
                });
              }
            });
          },
          { scheduled: false, timezone: 'Europe/Moscow' }
        );
      } else {
        logger.info('[Scheduler] Trial ending notify disabled (TRIAL_ENDING_NOTIFY_ENABLED)');
      }

      let platformMpNewsSyncJob = null;
      const platformMpNewsSyncCron = getPlatformMpNewsSyncCron();
      if (isPlatformMpNewsSyncEnabled()) {
        platformMpNewsSyncJob = cron.schedule(
          platformMpNewsSyncCron,
          async () => {
            await runSchedulerDbJob('platform-marketplace-news', async () => {
              logger.info('[Scheduler] Platform marketplace news sync...');
              try {
                const { syncMarketplaceNews } = await import('./platformMarketplaceNews.service.js');
                const out = await syncMarketplaceNews();
                logger.info('[Scheduler] Platform marketplace news sync done', {
                  inserted: out?.inserted,
                  updated: out?.updated,
                  errors: out?.errors?.length || 0,
                });
              } catch (error) {
                logger.error('[Scheduler] Platform marketplace news sync failed:', error);
                await addRuntimeNotification({
                  type: 'job_failed',
                  severity: 'warning',
                  source: 'scheduler',
                  title: 'Сбой сбора новостей маркетплейсов',
                  message: `platform marketplace news sync failed: ${error?.message || String(error)}`,
                });
              }
            });
          },
          {
            scheduled: false,
            timezone: 'Europe/Moscow',
          }
        );
      } else {
        logger.info('[Scheduler] Platform marketplace news sync disabled (PLATFORM_MP_NEWS_SYNC_ENABLED)');
      }

      let certificatesStatusSyncJob = null;
      const certificatesStatusSyncCron =
        String(process.env.CERTIFICATES_STATUS_SYNC_CRON || '').trim() || '20 * * * *';
      if (!/^(0|false|no|off)$/i.test(String(process.env.CERTIFICATES_STATUS_SYNC_ENABLED ?? '1').trim())) {
        certificatesStatusSyncJob = cron.schedule(
          certificatesStatusSyncCron,
          async () => {
            try {
              const { default: certificatesStatusSyncService } = await import(
                './certificatesStatusSync.service.js'
              );
              const out = await certificatesStatusSyncService.syncAllPending();
              if (out.profiles > 0) logger.info('[Scheduler] Certificates status sync done', out);
            } catch (error) {
              logger.error('[Scheduler] Certificates status sync failed:', error);
            }
          },
          {
            scheduled: false,
            timezone: 'Europe/Moscow',
          }
        );
      } else {
        logger.info('[Scheduler] Certificates status sync disabled (CERTIFICATES_STATUS_SYNC_ENABLED)');
      }

      let fboOrdersSyncJob = null;
      const fboOrdersSyncCron = getFboOrdersSyncCronExpression();
      if (isFboOrdersSyncEnabled()) {
        fboOrdersSyncJob = cron.schedule(fboOrdersSyncCron, runFboOrdersSync, {
          scheduled: false,
          timezone: 'Europe/Moscow',
        });
      } else {
        logger.info('[Scheduler] FBO orders sync disabled (MARKETPLACE_FBO_ORDERS_SYNC_ENABLED / not production)');
      }

      const stockDailySnapshotCron = String(process.env.STOCK_DAILY_SNAPSHOT_CRON || '').trim() || '55 23 * * *';
      const runStockDailySnapshot = async () => {
        try {
          const { default: lostRevenueAnalyticsService } = await import('./lostRevenueAnalytics.service.js');
          const out = await lostRevenueAnalyticsService.snapshotStockDaily();
          logger.info('[Scheduler] Product stock daily snapshot done', out);
        } catch (error) {
          logger.error('[Scheduler] Product stock daily snapshot failed:', error);
        }
      };
      const stockDailySnapshotJob = cron.schedule(stockDailySnapshotCron, runStockDailySnapshot, {
        scheduled: false,
        timezone: 'Europe/Moscow',
      });

      this.jobs.push({
        name: 'wb-marketplace-update',
        job: wbUpdateJob,
        schedule: '0 1 * * *',
        description: 'Обновление категорий и комиссий WB каждый день в 1:00'
      });

      this.jobs.push({
        name: 'wb-tariffs-update',
        job: wbTariffsJob,
        schedule: '10 1 * * *',
        description: 'Обновление тарифов WB каждый день в 1:10 (после категорий/комиссий)'
      });

      this.jobs.push({
        name: 'ozon-actions-update',
        job: ozonActionsJob,
        schedule: '0 1 * * *',
        description: 'Обновление списка акций Ozon каждый день в 1:00'
      });

      if (promoPulseJob) {
        this.jobs.push({
          name: 'promo-pulse',
          job: promoPulseJob,
          schedule: promoPulseCron,
          description:
            'Пульс акций (A/B/C): preview+apply по политикам. PROMO_PULSE_CRON (по умолчанию 1:20 МСК). Live только если dry_run=false',
        });
      }

      this.jobs.push({
        name: 'ozon-categories-update',
        job: ozonCategoriesJob,
        schedule: '30 1 * * *',
        description: 'Обновление категорий Ozon каждый день в 1:30'
      });

      this.jobs.push({
        name: 'ym-categories-update',
        job: ymCategoriesJob,
        schedule: '30 2 * * *',
        description: 'Обновление категорий Яндекс.Маркета каждый день в 2:30'
      });

      this.jobs.push({
        name: 'mp-category-commissions',
        job: mpCategoryCommissionsJob,
        schedule: '45 2 * * *',
        description: 'Кэш комиссий Ozon/YM по сопоставленным категориям — 2:45 МСК'
      });

      this.jobs.push({
        name: 'mp-brand-directory',
        job: mpBrandDirectoryJob,
        schedule: '0 3 * * *',
        description: 'Справочники брендов WB/Ozon/YM каждый день в 3:00 МСК'
      });

      this.jobs.push({
        name: 'min-prices-recalculate',
        job: minPricesRecalcJob,
        schedule: minPricesNightlyCron,
        description: isMinPricesLegacyLiveRecalc()
          ? 'LEGACY: пересчёт мин. цен через live API (MIN_PRICES_NIGHTLY_LEGACY_LIVE). Расписание: MIN_PRICES_NIGHTLY_CRON'
          : 'Ночной полный прогон: sync кэша калькулятора + пересчёт всех мин. цен из БД (MIN_PRICES_NIGHTLY_CRON, по умолчанию 4:15 МСК)'
      });

      if (minPriceReconcileJob) {
        this.jobs.push({
          name: 'min-prices-reconcile',
          job: minPriceReconcileJob,
          schedule: minPriceReconcileCron,
          description:
            'Сверка цен с МП каждые 2 ч: пуш при расхождении с ERP (стратегия/selling/мин.). MARKETPLACE_MIN_PRICE_RECONCILE_CRON',
        });
      }

      if (stockReconcileJob) {
        this.jobs.push({
          name: 'ozon-fbs-stock-reconcile',
          job: stockReconcileJob,
          schedule: stockReconcileCron,
          description:
            'Сверка остатков Ozon FBS: при available>0 в ERM и present=0 на МП — повторный пуш. MARKETPLACE_STOCK_RECONCILE_CRON',
        });
      }

      this.jobs.push({
        name: 'marketplace-api-check',
        job: null,
        schedule: '0 6 * * *',
        description:
          'Проверка API интеграций по локальному времени профиля (profile-nightly-dispatch, 06:00)',
      });

      this.jobs.push({
        name: 'wb-closed-shipments-prune',
        job: null,
        schedule: process.env.WB_CLOSED_SHIPMENTS_PRUNE_CRON || '55 3 * * *',
        description:
          'Удаление закрытых отгрузок (все МП) старше CLOSED_SHIPMENT_RETENTION_DAYS / WB_CLOSED_SHIPMENT_RETENTION_DAYS (по умолчанию 2) через profile-nightly-dispatch',
      });

      if (isOrdersArchiveEnabled()) {
        this.jobs.push({
          name: 'orders-archive',
          job: null,
          schedule: getOrdersArchiveCronExpression(),
          description:
            'Архивация заказов по локальному времени профиля. ORDERS_ARCHIVE_CRON + profiles.timezone',
        });
      }

      if (isMarketplaceInventoryDailyEnabled()) {
        logger.info(
          '[Scheduler] Marketplace inventory daily: через profile-nightly-dispatch (MP_INVENTORY_DAILY_CRON, локальное время профиля)'
        );
        this.jobs.push({
          name: 'marketplace-inventory-daily',
          job: null,
          schedule: getMarketplaceInventoryDailyCron(),
          description:
            'Ежедневный импорт остатков МП по TZ профиля (profile-nightly-dispatch / MP_INVENTORY_DAILY_CRON)',
        });
      } else {
        logger.info('[Scheduler] Marketplace inventory daily snapshot disabled (MP_INVENTORY_DAILY_ENABLED)');
      }

      const marketplaceFboReportsDailyJob = null;
      if (isMarketplaceFboReportsDailyEnabled()) {
        logger.info(
          '[Scheduler] Marketplace FBO reports: через profile-nightly-dispatch (MP_FBO_REPORTS_DAILY_CRON)'
        );
        this.jobs.push({
          name: 'marketplace-fbo-reports-daily',
          job: null,
          schedule: getMarketplaceFboReportsDailyCron(),
          description:
            'FBO-отчёты по локальному времени профиля. MP_FBO_REPORTS_DAILY_CRON + profiles.timezone',
        });
      } else {
        logger.info('[Scheduler] Marketplace FBO reports daily sync disabled (MP_FBO_REPORTS_DAILY_ENABLED)');
      }

      const marketplaceFbsReportsDailyJob = null;
      if (isMarketplaceFbsReportsDailyEnabled()) {
        logger.info(
          '[Scheduler] Marketplace FBS reports: через profile-nightly-dispatch (MP_FBS_REPORTS_DAILY_CRON)'
        );
        this.jobs.push({
          name: 'marketplace-fbs-reports-daily',
          job: null,
          schedule: getMarketplaceFbsReportsDailyCron(),
          description:
            'FBS-отчёты по локальному времени профиля. MP_FBS_REPORTS_DAILY_CRON + profiles.timezone',
        });
      } else {
        logger.info('[Scheduler] Marketplace FBS reports daily sync disabled (MP_FBS_REPORTS_DAILY_ENABLED)');
      }

      if (isBuyoutRateDailyEnabled()) {
        logger.info(
          '[Scheduler] Buyout rate daily: через profile-nightly-dispatch (BUYOUT_RATE_DAILY_CRON)'
        );
        this.jobs.push({
          name: 'buyout-rate-daily',
          job: null,
          schedule: getBuyoutRateDailyCron(),
          description:
            '% выкупа: Ozon Analytics + WB Sales Funnel + YM shows-sales (fallback: заказы). BUYOUT_RATE_DAILY_CRON + profiles.timezone',
        });
      } else {
        logger.info('[Scheduler] Buyout rate daily disabled (BUYOUT_RATE_DAILY_ENABLED)');
      }

      const marketplaceCardPullDailyJob = null;
      if (isMarketplaceCardPullDailyEnabled()) {
        logger.info(
          '[Scheduler] Marketplace card pull: через profile-nightly-dispatch (MP_CARD_PULL_DAILY_CRON)'
        );
        this.jobs.push({
          name: 'marketplace-card-pull-daily',
          job: null,
          schedule: getMarketplaceCardPullDailyCron(),
          description:
            'Импорт карточек МП по локальному времени профиля. MP_CARD_PULL_DAILY_CRON + profiles.timezone',
        });
      } else {
        logger.info('[Scheduler] Marketplace card pull daily disabled (MP_CARD_PULL_DAILY_ENABLED)');
      }

      const profileNightlyDispatchCron = getProfileNightlyDispatcherCron();
      const profileNightlyDispatchJob = cron.schedule(
        profileNightlyDispatchCron,
        async () => {
          try {
            const out = await runProfileNightlyDispatcherTick();
            if (out?.ran > 0 || out?.failed > 0) {
              logger.info('[Scheduler] Profile nightly dispatch tick', out);
            }
          } catch (e) {
            logger.error('[Scheduler] Profile nightly dispatch failed:', e?.message || e);
          }
        },
        // UTC: сравнение идёт через Intl в TZ профиля, а не через timezone cron.
        { scheduled: false, timezone: 'UTC' }
      );
      this.jobs.push({
        name: 'profile-nightly-dispatch',
        job: profileNightlyDispatchJob,
        schedule: profileNightlyDispatchCron,
        description:
          'Диспетчер ночных задач по profiles.timezone (отчёты, архив, карточки, остатки МП, замеры WB, API check, очистка закрытых WB-отгрузок). PROFILE_NIGHTLY_DISPATCH_CRON',
      });

      if (questionsSyncJob) {
        this.jobs.push({
          name: 'questions-sync',
          job: questionsSyncJob,
          schedule: questionsCron,
          description:
            'Синхронизация вопросов (Ozon, WB, Яндекс). Интервал: QUESTIONS_SYNC_CRON, по умолчанию */10 * * * *',
        });
      }

      if (reviewsSyncJob) {
        this.jobs.push({
          name: 'reviews-sync',
          job: reviewsSyncJob,
          schedule: reviewsCron,
          description: 'Синхронизация отзывов (Ozon, WB, Яндекс). Интервал: REVIEWS_SYNC_CRON, по умолчанию 0 * * * * (раз в час)'
        });
      }

      if (returnClaimsSyncJob) {
        this.jobs.push({
          name: 'return-claims-sync',
          job: returnClaimsSyncJob,
          schedule: returnClaimsCron,
          description:
            'Синхронизация заявок на возврат (Ozon, WB, Яндекс). Интервал: RETURN_CLAIMS_SYNC_CRON, по умолчанию */10 * * * *',
        });
      }

      if (competitorsSyncJob) {
        this.jobs.push({
          name: 'competitors-sync',
          job: competitorsSyncJob,
          schedule: competitorsCron,
          description:
            'Мониторинг цен/рейтинга конкурентов. Интервал: COMPETITORS_SYNC_CRON, по умолчанию 15 * * * * (каждый час)'
        });
      }

      if (ordersFbsSyncJob) {
        this.jobs.push({
          name: 'orders-fbs-sync',
          job: ordersFbsSyncJob,
          schedule: ordersFbsCron,
          description:
            'Синхронизация FBS-заказов (Ozon, WB, Яндекс). Интервал: ORDERS_FBS_SYNC_CRON, по умолчанию */5 * * * *'
        });
      }

      if (ordersWbNewPollJob) {
        this.jobs.push({
          name: 'orders-wb-new-poll',
          job: ordersWbNewPollJob,
          schedule: ordersWbNewPollCron,
          description:
            'Быстрый опрос WB /orders/new (только новые). ORDERS_WB_NEW_POLL_CRON, по умолчанию */1 * * * *. Не блокируется auto-procurement.'
        });
      }

      this.jobs.push({
        name: 'wb-supply-push-retry',
        job: wbSupplyPushRetryJob,
        schedule: wbSupplyPushRetryCron,
        description:
          'Повтор добавления заказов в поставку WB для открытых отгрузок, не ушедших из-за 429/сбоя WB (без поставки нет этикеток).'
      });

      if (supplierStocksSyncJob) {
        this.jobs.push({
          name: 'supplier-stocks-sync',
          job: supplierStocksSyncJob,
          schedule: supplierStocksCron,
          description:
            'Синхронизация остатков поставщиков (Mikado, Москворечье). Интервал: SUPPLIER_STOCKS_SYNC_CRON, по умолчанию */10 * * * *'
        });
      }

      if (fboSupplyStatusSyncJob) {
        this.jobs.push({
          name: 'fbo-supply-status-sync',
          job: fboSupplyStatusSyncJob,
          schedule: fboSupplyStatusCron,
          description:
            'Статусы FBO с маркетплейсов (кроме «Закрыт»/«Возврат»). Интервал: FBO_SUPPLY_STATUS_SYNC_CRON, по умолчанию */10 * * * *'
        });
      }

      if (orphanOrderReserveJob) {
        this.jobs.push({
          name: 'orphan-order-reserve',
          job: orphanOrderReserveJob,
          schedule: orphanOrderReserveCron,
          description:
            'Автоочистка залипшего резерва по удалённым заказам. ORPHAN_ORDER_RESERVE_CRON, по умолчанию */30 * * * *'
        });
      }

      if (autoOrderReserveJob) {
        this.jobs.push({
          name: 'auto-order-reserve',
          job: autoOrderReserveJob,
          schedule: autoOrderReserveCron,
          description:
            'Страховочный авторезерв (основной — при синке нового заказа). AUTO_ORDER_RESERVE_CRON, по умолчанию 35 * * * *, выкл. по умолчанию'
        });
      }

      if (autoProcurementJob) {
        this.jobs.push({
          name: 'auto-procurement',
          job: autoProcurementJob,
          schedule: autoProcurementCron,
          description:
            'Автозакупка и отправка в API поставщиков (autoOrdersEnabled). AUTO_PROCUREMENT_CRON, по умолчанию */2 * * * *. Не отбрасывается при занятом мьютексе — ставится в приоритетную очередь.'
        });
      }

      this.jobs.push({
        name: 'product-stock-daily-snapshot',
        job: stockDailySnapshotJob,
        schedule: stockDailySnapshotCron,
        description:
          'Снимок наличия (свои склады + поставщики) для упущенной выручки и прогноза. STOCK_DAILY_SNAPSHOT_CRON, по умолчанию 55 23 * * *',
      });

      if (certificatesStatusSyncJob) {
        this.jobs.push({
          name: 'certificates-status-sync',
          job: certificatesStatusSyncJob,
          schedule: certificatesStatusSyncCron,
          description:
            'Статусы проверки сертификатов на Ozon / Яндекс.Маркете (только «на проверке»). CERTIFICATES_STATUS_SYNC_CRON, по умолчанию 20 * * * *',
        });
      }

      if (fboOrdersSyncJob) {
        this.jobs.push({
          name: 'marketplace-fbo-orders-sync',
          job: fboOrdersSyncJob,
          schedule: fboOrdersSyncCron,
          description:
            'Заказы FBO (Ozon, WB, Яндекс FBY) почти в реальном времени. MARKETPLACE_FBO_ORDERS_SYNC_CRON, по умолчанию */30 * * * *; по умолчанию только production',
        });
      }

      if (birthdayNotificationsJob) {
        this.jobs.push({
          name: 'birthday-notifications',
          job: birthdayNotificationsJob,
          schedule: birthdayNotificationsCron,
          description:
            'Уведомления о ДР сотрудников за 10 дней. BIRTHDAY_NOTIFICATIONS_CRON, по умолчанию 0 9 * * * (МСК)',
        });
      }

      if (trialEndingNotifyJob) {
        this.jobs.push({
          name: 'trial-ending-notify',
          job: trialEndingNotifyJob,
          schedule: trialEndingNotifyCron,
          description:
            'Email: trial заканчивается через 1–2 дня. TRIAL_ENDING_NOTIFY_CRON, по умолчанию 0 10 * * * (МСК)',
        });
      }

      if (platformMpNewsSyncJob) {
        this.jobs.push({
          name: 'platform-marketplace-news',
          job: platformMpNewsSyncJob,
          schedule: platformMpNewsSyncCron,
          description:
            'Новости МП (API + тарифы/условия seller-каналов) для супер-админа. PLATFORM_MP_NEWS_SYNC_CRON, по умолчанию 30 6 * * * (МСК)',
        });
      }

      // Запускаем задачи
      wbUpdateJob.start();
      wbTariffsJob.start();
      ozonActionsJob.start();
      if (promoPulseJob) promoPulseJob.start();
      ozonCategoriesJob.start();
      ymCategoriesJob.start();
      mpBrandDirectoryJob.start();
      minPricesRecalcJob.start();
      if (minPriceReconcileJob) minPriceReconcileJob.start();
      if (stockReconcileJob) stockReconcileJob.start();
      ozonAdsMembershipJob.start();
      adsAutomationJob.start();
      if (questionsSyncJob) {
        questionsSyncJob.start();
      }
      if (reviewsSyncJob) {
        reviewsSyncJob.start();
      }
      if (returnClaimsSyncJob) {
        returnClaimsSyncJob.start();
      }
      if (competitorsSyncJob) {
        competitorsSyncJob.start();
      }
      if (ordersFbsSyncJob) {
        ordersFbsSyncJob.start();
      }
      if (ordersWbNewPollJob) {
        ordersWbNewPollJob.start();
      }
      wbSupplyPushRetryJob.start();
      if (supplierStocksSyncJob) {
        supplierStocksSyncJob.start();
      }
      if (fboSupplyStatusSyncJob) {
        fboSupplyStatusSyncJob.start();
      }
      if (orphanOrderReserveJob) {
        orphanOrderReserveJob.start();
      }
      if (autoOrderReserveJob) {
        autoOrderReserveJob.start();
      }
      if (autoProcurementJob) {
        autoProcurementJob.start();
      }
      if (birthdayNotificationsJob) {
        birthdayNotificationsJob.start();
      }
      if (trialEndingNotifyJob) {
        trialEndingNotifyJob.start();
      }
      if (platformMpNewsSyncJob) {
        platformMpNewsSyncJob.start();
      }
      if (certificatesStatusSyncJob) {
        certificatesStatusSyncJob.start();
      }
      if (fboOrdersSyncJob) {
        fboOrdersSyncJob.start();
        setTimeout(runFboOrdersSync, 180 * 1000);
      }
      stockDailySnapshotJob.start();
      setTimeout(() => {
        (async () => {
          try {
            const { default: lostRevenueAnalyticsService } = await import('./lostRevenueAnalytics.service.js');
            if (!(await lostRevenueAnalyticsService.hasStockSnapshotForToday())) await runStockDailySnapshot();
          } catch (error) {
            logger.warn('[Scheduler] Startup stock daily snapshot check failed:', error?.message || error);
          }
        })();
      }, 90 * 1000);
      profileNightlyDispatchJob.start();
      this.isRunning = true;

      if (isReturnClaimsSyncEnabled()) {
        setTimeout(() => {
          (async () => {
            try {
              logger.info('[Scheduler] Deferred return claims sync (~45s after startup)...');
              await runReturnClaimsSyncForAllProfiles();
            } catch (e) {
              logger.warn('[Scheduler] Deferred return claims sync:', e?.message || e);
            }
          })();
        }, 45 * 1000);
      }

      if (isOrdersFbsSyncEnabled()) {
        setTimeout(() => {
          (async () => {
            try {
              logger.info('[Scheduler] Deferred FBS orders sync (~90s after startup, background)...');
              ordersSyncService.startSyncFbsForAllProfilesInBackground({ force: true, scheduler: true });
            } catch (e) {
              logger.warn('[Scheduler] Deferred FBS orders sync:', e?.message || e);
            }
          })();
        }, 90 * 1000);
      }

      if (isOrdersWbNewPollEnabled()) {
        setTimeout(() => {
          (async () => {
            try {
              logger.info('[Scheduler] Deferred WB new-orders poll (~25s after startup)...');
              const out = await ordersSyncService.pollWbNewOrdersForAllProfiles({ scheduler: true });
              logger.info('[Scheduler] Deferred WB new-orders poll done', {
                inserted: out?.inserted || 0,
                feedTotal: out?.feedTotal || 0,
                skipped: out?.skipped || false,
                reason: out?.reason || null,
              });
            } catch (e) {
              logger.warn('[Scheduler] Deferred WB new-orders poll:', e?.message || e);
            }
          })();
        }, 25 * 1000);
      }

      if (supplierStocksSyncJob && isSupplierStocksSyncEnabled()) {
        setTimeout(() => {
          (async () => {
            try {
              logger.info('[Scheduler] Deferred supplier stocks sync (~120s after startup)...');
              await runSupplierStocksSync();
            } catch (e) {
              logger.warn('[Scheduler] Deferred supplier stocks sync:', e?.message || e);
            }
          })();
        }, 120 * 1000);
      }

      if (fboSupplyStatusSyncJob && isFboSupplyStatusSyncEnabled()) {
        setTimeout(() => {
          (async () => {
            try {
              logger.info('[Scheduler] Deferred FBO supply status sync (~150s after startup)...');
              await runFboSupplyStatusSync();
            } catch (e) {
              logger.warn('[Scheduler] Deferred FBO supply status sync:', e?.message || e);
            }
          })();
        }, 150 * 1000);
      }

      if (questionsSyncJob && isQuestionsSyncEnabled()) {
        setTimeout(() => {
          (async () => {
            try {
              logger.info('[Scheduler] Deferred questions sync (~60s after startup)...');
              await runQuestionsSyncForAllProfiles({ force: true });
            } catch (e) {
              logger.warn('[Scheduler] Deferred questions sync:', e?.message || e);
            }
          })();
        }, 60 * 1000);
      }

      if (reviewsSyncJob && isReviewsSyncEnabled()) {
        setTimeout(() => {
          (async () => {
            try {
              logger.info('[Scheduler] Deferred reviews sync (~90s after startup)...');
              await runReviewsSyncForAllProfiles({ force: true });
            } catch (e) {
              logger.warn('[Scheduler] Deferred reviews sync:', e?.message || e);
            }
          })();
        }, 90 * 1000);
      }

      logger.info('[Scheduler] Initialized successfully', {
        jobs: this.jobs.map(j => j.name)
      });
      
    } catch (error) {
      logger.error('[Scheduler] Failed to initialize:', error);
      // Если node-cron не установлен, используем альтернативный подход
      this.initFallback();
    }
  }

  /**
   * Альтернативная инициализация без node-cron (используя setTimeout).
   * Следующий запуск — 01:00 по Москве (UTC+3). 01:00 MSK = 22:00 UTC предыдущего дня.
   */
  initFallback() {
    logger.warn('[Scheduler] Using fallback scheduler (setTimeout)');
    
    const scheduleNextRun = () => {
      const now = new Date();
      // 01:00 Москва = 22:00 UTC в тот же календарный день (МСК = UTC+3)
      const next = new Date(now);
      next.setUTCHours(22, 0, 0, 0);
      if (next <= now) {
        next.setUTCDate(next.getUTCDate() + 1);
      }
      const msUntilNextRun = next.getTime() - now.getTime();
      
      logger.info(`[Scheduler] Next WB update scheduled for 01:00 MSK (${next.toISOString()} UTC, in ${Math.round(msUntilNextRun / 1000 / 60)} min)`);
      
      setTimeout(async () => {
        await runSchedulerDbJob('wb-categories-commissions', async () => {
          logger.info('[Scheduler] Starting scheduled WB categories and commissions update...');
          await wbMarketplaceService.updateCategoriesAndCommissions();
          logger.info('[Scheduler] WB update completed successfully');
        }).catch((error) => logger.error('[Scheduler] WB update failed:', error));

        await runSchedulerDbJob('wb-tariffs', async () => {
          logger.info('[Scheduler] Starting scheduled WB tariffs update...');
          await integrationsService.updateWildberriesTariffs();
          logger.info('[Scheduler] WB tariffs update completed successfully');
        }).catch((error) => logger.error('[Scheduler] WB tariffs update failed:', error));

        await runSchedulerDbJob('wb-commissions', async () => {
          logger.info('[Scheduler] Starting scheduled WB commissions update...');
          await integrationsService.updateWildberriesCommissions();
          logger.info('[Scheduler] WB commissions update completed successfully');
        }).catch((error) => logger.error('[Scheduler] WB commissions update failed:', error));

        await runSchedulerDbJob('ozon-actions', async () => {
          logger.info('[Scheduler] Starting scheduled Ozon actions update...');
          await pricesService.updateAndCacheOzonActions();
          logger.info('[Scheduler] Ozon actions update completed successfully');
        }).catch((error) => logger.error('[Scheduler] Ozon actions update failed:', error));

        setTimeout(() => {
          void runSchedulerDbJob('ozon-categories', async () => {
            logger.info('[Scheduler] Starting scheduled Ozon categories update...');
            await integrationsService.updateOzonCategories();
            logger.info('[Scheduler] Ozon categories update completed successfully');
          }).catch((error) => logger.error('[Scheduler] Ozon categories update failed:', error));
        }, 30 * 60 * 1000);

        setTimeout(() => {
          void runSchedulerDbJob('yandex-categories', async () => {
            logger.info('[Scheduler] Starting scheduled Yandex categories update...');
            await integrationsService.updateYandexCategories();
            logger.info('[Scheduler] Yandex categories update completed successfully');
          }).catch((error) => logger.error('[Scheduler] Yandex categories update failed:', error));
        }, 90 * 60 * 1000);

        setTimeout(() => {
          void runSchedulerDbJob('mp-category-commissions', async () => {
            logger.info('[Scheduler] Starting MP category commissions cache refresh...');
            try {
              const result = await categoryMarketplaceCommissionsService.refreshAllCommissions({}, 'nightly');
              logger.info('[Scheduler] MP category commissions cache refresh completed', {
                filled: result?.filled,
                empty: result?.empty,
              });
            } catch (error) {
              logger.error('[Scheduler] MP category commissions refresh failed:', error);
              await addRuntimeNotification({
                type: 'commission_refresh_failed',
                severity: 'error',
                source: 'scheduler',
                title: 'Сбой обновления комиссий Ozon/YM',
                message: `MP category commissions refresh failed: ${error?.message || String(error)}`,
              });
              throw error;
            }
          }).catch((error) => logger.error('[Scheduler] MP category commissions refresh failed:', error));
        }, 105 * 60 * 1000);

        setTimeout(() => {
          void runSchedulerDbJob('mp-brand-directory', async () => {
            logger.info('[Scheduler] Starting marketplace brand directories refresh...');
            const { refreshMarketplaceBrandDirectories } = await import(
              './marketplaceBrandDirectory.service.js'
            );
            const result = await refreshMarketplaceBrandDirectories();
            logger.info('[Scheduler] Marketplace brand directories refresh completed', result);
          }).catch((error) => logger.error('[Scheduler] Marketplace brand directories refresh failed:', error));
        }, 120 * 60 * 1000);

        setTimeout(() => {
          void runSchedulerDbJob('min-prices-nightly', async () => {
            if (isMinPricesLegacyLiveRecalc()) {
              const recalcRes = await pricesService.recalculateAndSaveAll();
              try {
                await pushRecalculatedPrices(recalcRes?.updated || []);
              } catch (error) {
                logger.error('[Scheduler] Min price push (fallback) failed:', error);
              }
              return;
            }
            await pricesService.syncCalculatorCacheFromApi({ delayMs: getCalculatorCacheSyncDelayMs() });
            const cacheRes = await pricesService.recalculateAndSaveAllFromCache();
            try {
              await pushRecalculatedPrices(cacheRes?.updated || []);
            } catch (error) {
              logger.error('[Scheduler] Min price push (fallback) failed:', error);
            }
          }).catch((error) => logger.error('[Scheduler] Min prices nightly failed:', error));
        }, FALLBACK_MIN_PRICES_MINUTES_AFTER_1AM * 60 * 1000);

        scheduleNextRun();
      }, msUntilNextRun);
    };
    
    scheduleNextRun();
    this.isRunning = true;

    if (isOrdersFbsSyncEnabled()) {
      const ivMin = Math.max(2, Number(process.env.ORDERS_FBS_SYNC_INTERVAL_MINUTES || 2));
      const runFbs = async () => {
        try {
          logger.info('[Scheduler] FBS orders sync (fallback interval, background)...');
          ordersSyncService.startSyncFbsForAllProfilesInBackground({ force: true, scheduler: true });
        } catch (e) {
          logger.error('[Scheduler] FBS orders sync failed:', e?.message || e);
        }
      };
      setInterval(runFbs, ivMin * 60 * 1000);
      setTimeout(runFbs, 90 * 1000);
      logger.info(`[Scheduler] FBS orders sync: каждые ${ivMin} мин (fallback, ORDERS_FBS_SYNC_INTERVAL_MINUTES)`);
    }

    if (isSupplierStocksSyncEnabled()) {
      const ivMin = Math.max(10, Number(process.env.SUPPLIER_STOCKS_SYNC_INTERVAL_MINUTES || 10));
      const runSupplierStocks = async () => {
        logger.info('[Scheduler] Supplier stocks sync (fallback interval)...');
        await runSupplierStocksSync();
      };
      setInterval(runSupplierStocks, ivMin * 60 * 1000);
      setTimeout(runSupplierStocks, 120 * 1000);
      logger.info(
        `[Scheduler] Supplier stocks sync: каждые ${ivMin} мин (fallback, SUPPLIER_STOCKS_SYNC_INTERVAL_MINUTES)`
      );
    }

    if (isFboSupplyStatusSyncEnabled()) {
      const ivMin = Math.max(30, Number(process.env.FBO_SUPPLY_STATUS_SYNC_INTERVAL_MINUTES || 30));
      const runFboStatus = async () => {
        logger.info('[Scheduler] FBO supply status sync (fallback interval)...');
        await runFboSupplyStatusSync();
      };
      setInterval(runFboStatus, ivMin * 60 * 1000);
      setTimeout(runFboStatus, 150 * 1000);
      logger.info(
        `[Scheduler] FBO supply status sync: каждые ${ivMin} мин (fallback, FBO_SUPPLY_STATUS_SYNC_INTERVAL_MINUTES)`
      );
    }
  }

  /**
   * Фоновая синхронизация FBS-заказов без полного планировщика (ночные задачи, WB-комиссии и т.д.).
   * Нужна при отключённом PostgreSQL и при запуске корневого server.js (монолит).
   */
  async startOrdersFbsBackgroundSyncOnly() {
    if (this.ordersFbsStandaloneStarted) {
      logger.warn('[Scheduler] FBS standalone sync already started, skip');
      return;
    }
    if (!isOrdersFbsSyncEnabled()) {
      logger.info('[Scheduler] FBS orders background sync off (ORDERS_FBS_SYNC_ENABLED)');
      return;
    }
    this.ordersFbsStandaloneStarted = true;

    const run = async () => {
      try {
        const syncStatus = ordersSyncService.getSyncFbsStatus();
        if (syncStatus.inProgress) {
          logger.info('[Scheduler] FBS orders sync: пропуск — предыдущий прогон ещё выполняется');
          return;
        }
        logger.info('[Scheduler] FBS orders sync (server background)...');
        const out = ordersSyncService.startSyncFbsForAllProfilesInBackground({
          force: true,
          scheduler: true
        });
        if (!out.started && out.inProgress) {
          logger.info('[Scheduler] FBS orders sync: пропуск — предыдущий прогон ещё выполняется');
        }
      } catch (e) {
        logger.error('[Scheduler] FBS orders sync failed:', e?.message || e);
      }
    };

    try {
      const cron = await import('node-cron');
      const expr = getOrdersFbsSyncCronExpression();
      const job = cron.schedule(expr, run, {
        scheduled: true,
        timezone: 'Europe/Moscow'
      });
      this.jobs.push({
        name: 'orders-fbs-sync-standalone',
        job,
        schedule: expr,
        description: 'Фоновая синхронизация FBS-заказов (только этот job)'
      });
      logger.info(`[Scheduler] FBS orders background: cron "${expr}" (Europe/Moscow), ORDERS_FBS_SYNC_CRON`);
    } catch (e) {
      const ivMin = Math.max(2, Number(process.env.ORDERS_FBS_SYNC_INTERVAL_MINUTES || 2));
      this.ordersFbsStandaloneIntervalId = setInterval(run, ivMin * 60 * 1000);
      logger.warn(
        `[Scheduler] node-cron недоступен (${e?.message}), FBS каждые ${ivMin} мин (ORDERS_FBS_SYNC_INTERVAL_MINUTES)`
      );
    }
    setTimeout(run, 90 * 1000);
  }

  /**
   * Остановить все задачи
   */
  stop() {
    this.jobs.forEach(({ name, job }) => {
      if (job && typeof job.stop === 'function') {
        job.stop();
        logger.info(`[Scheduler] Stopped job: ${name}`);
      }
    });
    if (this.ordersFbsStandaloneIntervalId) {
      clearInterval(this.ordersFbsStandaloneIntervalId);
      this.ordersFbsStandaloneIntervalId = null;
    }
    this.isRunning = false;
  }

  /**
   * Получить статус планировщика
   */
  getStatus() {
    return {
      isRunning: this.isRunning,
      jobs: this.jobs.map(({ name, schedule, description }) => ({
        name,
        schedule,
        description
      }))
    };
  }

  /**
   * Проверить наличие данных и загрузить при необходимости
   */
  async checkAndLoadInitialData() {
    try {
      // Проверяем, есть ли API ключ WB
      const wbConfig = await integrationsService.getMarketplaceConfig('wildberries');
      if (!wbConfig || !wbConfig.api_key) {
        logger.info('[Scheduler] WB API key not configured, skipping initial data load');
        return;
      }

      // Проверяем, есть ли комиссии в БД
      const commissions = await wbMarketplaceService.getAllCommissions();
      
      if (!commissions || commissions.length === 0) {
        logger.info('[Scheduler] WB commissions table is empty, loading initial data...');
        
        try {
          // Загружаем комиссии
          await integrationsService.updateWildberriesCommissions();
          logger.info('[Scheduler] Initial WB commissions loaded successfully');
        } catch (error) {
          logger.error('[Scheduler] Error loading initial WB commissions:', error);
        }
      } else {
        logger.info(`[Scheduler] WB commissions already loaded (${commissions.length} records)`);
      }

      // Проверяем кэш тарифов WB: если пустой или старше 24 ч — загружаем при старте
      try {
        const cachedTariffs = await readData('wbTariffsCache');
        const hasValidCache = cachedTariffs?.data?.response?.data?.warehouseList?.length > 0;
        const lastUpdate = cachedTariffs?.lastUpdate ? new Date(cachedTariffs.lastUpdate) : null;
        const hoursSinceUpdate = lastUpdate ? (Date.now() - lastUpdate.getTime()) / (1000 * 60 * 60) : 24;
        if (!hasValidCache || hoursSinceUpdate >= 24) {
          logger.info('[Scheduler] WB tariffs cache empty or stale, loading at startup...');
          await integrationsService.updateWildberriesTariffs();
          logger.info('[Scheduler] Initial WB tariffs loaded successfully');
        } else {
          logger.info(`[Scheduler] WB tariffs cache valid (updated ${hoursSinceUpdate.toFixed(1)}h ago)`);
        }
      } catch (err) {
        // Не критично для работы приложения — просто пропускаем на старте
        logger.warn('[Scheduler] Initial WB tariffs skipped:', err?.message || err);
      }
    } catch (error) {
      logger.error('[Scheduler] Error checking initial data:', error);
    }
  }
}

export default new SchedulerService();


/**
 * Main Router
 * Главный роутер для всех API endpoints
 */

import express from 'express';
import config from '../config/index.js';
import { wrapAsync } from '../middleware/errorHandler.js';
import { optionalAuth } from '../middleware/auth.js';
import { enforceSubscriptionAccess } from '../middleware/subscriptionAccess.js';
import authRoutes from './auth.routes.js';
import demoRoutes from './demo.routes.js';
import onlineStoreRoutes from './onlineStore.routes.js';
import billingRoutes from './billing.routes.js';
import profilesRoutes from './profiles.routes.js';
import usersRoutes from './users.routes.js';
import productsRoutes from './products.routes.js';
import warehousesRoutes from './warehouses.routes.js';
import warehouseMappingsRoutes from './warehouseMappings.routes.js';
import addressStorageRoutes from './addressStorage.routes.js';
import suppliersRoutes from './suppliers.routes.js';
import customersRoutes from './customers.routes.js';
import ordersController from '../controllers/orders.controller.js';
import ordersRoutes from './orders.routes.js';
import {
  validateOrderDetailParams,
  validateOrderId,
  validateOrderReserveBody,
} from '../validators/orderValidator.js';
import { requireAuth } from '../middleware/auth.js';
import mobileAppController from '../controllers/mobileApp.controller.js';
import mobilePushController from '../controllers/mobilePush.controller.js';
import catalogParserController from '../controllers/catalogParser.controller.js';
import supplierStocksRoutes from './supplierStocks.routes.js';
import integrationsRoutes from './integrations.routes.js';
import edoRoutes from './edo.routes.js';
import { categoriesRoutes } from './categories.routes.js';
import { brandsRoutes } from './brands.routes.js';
import { employeeTasksRoutes } from './employeeTasks.routes.js';
import pricesRoutes from './prices.routes.js';
import pricingStrategiesRoutes from './pricingStrategies.routes.js';
import promoPulseRoutes from './promoPulse.routes.js';
import adsRoutes from './ads.routes.js';
import userCategoriesRoutes from './user_categories.routes.js';
import categoryMappingsRoutes from './category_mappings.routes.js';
import buyoutRateRoutes from './buyout-rate.routes.js';
import wbMarketplaceRoutes from './wbMarketplace.routes.js';
import shipmentsRoutes from './shipments.routes.js';
import transportTripsRoutes from './transportTrips.routes.js';
import shipmentsController from '../controllers/shipments.controller.js';
import assemblyRoutes from './assembly.routes.js';
import productionRoutes from './production.routes.js';
import productAttributesRoutes from './product_attributes.routes.js';
import warehouseReceiptsRoutes from './warehouseReceipts.routes.js';
import purchasesRoutes from './purchases.routes.js';
import purchaseCargoPlacesRoutes from './purchaseCargoPlaces.routes.js';
import cargoBatchesRoutes from './cargoBatches.routes.js';
import fboSuppliesRoutes from './fboSupplies.routes.js';
import organizationsRoutes from './organizations.routes.js';
import marketplaceCabinetsRoutes from './marketplace_cabinets.routes.js';
import certificatesRoutes from './certificates.routes.js';
import tnVedRoutes from './tnVed.routes.js';
import okpd2Routes from './okpd2.routes.js';
import globalSearchController from '../controllers/globalSearch.controller.js';
import inquiriesRoutes from './inquiries.routes.js';
import platformMarketplaceNotificationsRoutes from './platformMarketplaceNotifications.routes.js';
import * as platformMarketplaceNotificationsController from '../controllers/platformMarketplaceNotifications.controller.js';
import platformMarketplaceNewsRoutes from './platformMarketplaceNews.routes.js';
import marketplaceNewsRoutes from './marketplaceNews.routes.js';
import questionsRoutes from './questions.routes.js';
import reviewsRoutes from './reviews.routes.js';
import marketplaceReturnsRoutes from './marketplaceReturns.routes.js';
import marketplaceReturnClaimsRoutes from './marketplaceReturnClaims.routes.js';
import downloadsRoutes from './downloads.routes.js';
import categoryLabelTemplatesRoutes from './categoryLabelTemplates.routes.js';
import packagingLabelTemplatesRoutes from './packagingLabelTemplates.routes.js';
import cellLabelTemplatesRoutes from './cellLabelTemplates.routes.js';
import categoryRichContentTemplatesRoutes from './categoryRichContentTemplates.routes.js';
import categoryVideoCoverTemplatesRoutes from './categoryVideoCoverTemplates.routes.js';
import productLabelsController from '../controllers/productLabels.controller.js';
import { validateProductId } from '../validators/productValidator.js';
import marketplaceInventoryRoutes from './marketplaceInventory.routes.js';
import salesAnalyticsRoutes from './salesAnalytics.routes.js';
import analyticsRoutes from './analytics.routes.js';
import aiRoutes from './ai.routes.js';
import marketplaceFboReportsRoutes from './marketplaceFboReports.routes.js';
import marketplaceFbsReportsRoutes from './marketplaceFbsReports.routes.js';
import procurementForecastRoutes from './procurementForecast.routes.js';
import marketplaceStockRoutes from './marketplaceStock.routes.js';
import inventorySessionsController from '../controllers/inventorySessions.controller.js';
import stockMovementsController from '../controllers/stockMovements.controller.js';
import purchasesController from '../controllers/purchases.controller.js';
import fboSuppliesController from '../controllers/fboSupplies.controller.js';
import { createProductExcelImportUpload } from '../middleware/uploads.js';
import repositoryFactory from '../config/repository-factory.js';
import { marketplaceProductIdentifiersHelp } from '../controllers/helpDocs.controller.js';
import { isAuthBootstrapRequest } from '../utils/authBootstrapPaths.js';
import secureUploadsRoutes from './secureUploads.routes.js';
import { requirePlanFeature } from '../middleware/planFeatureAccess.js';

const purchaseExcelImportUpload = createProductExcelImportUpload();

const router = express.Router();

// Публичная конфигурация для клиентов (один билд для всех ПК: тихая печать и т.д.)
router.get('/config', (req, res) => {
  res.json({
    ok: true,
    data: {
      printHelperUrl: config.printHelperUrl || '',
      publicSignupEnabled: !!config.auth?.publicSignupEnabled,
      demoRequestEnabled: config.auth?.demoRequestEnabled !== false,
      demoTrialDays: Number(config.auth?.demoTrialDays) || 7,
      turnstileSiteKey: config.auth?.turnstileSiteKey || '',
    },
  });
});

// Справочник идентификаторов товара на МП (без JSON — обычная HTML-страница для браузера)
router.get('/help/marketplace-product-identifiers', marketplaceProductIdentifiersHelp);

// Публичные: APK и QR мобильного приложения (скан с телефона без логина)
router.get('/mobile-app', wrapAsync(mobileAppController.getInfo.bind(mobileAppController)));
router.get('/mobile-app/qr.png', wrapAsync(mobileAppController.getQr.bind(mobileAppController)));
router.get('/mobile-app/download', wrapAsync(mobileAppController.download.bind(mobileAppController)));

// Опциональная авторизация для всех /api (устанавливает req.user при наличии токена;
// для Print Helper — access_token в query)
router.use(optionalAuth);

router.get('/mobile-app/settings', requireAuth, wrapAsync(mobilePushController.getSettings.bind(mobilePushController)));
router.put('/mobile-app/device', requireAuth, wrapAsync(mobilePushController.saveDevice.bind(mobilePushController)));
router.post('/mobile-app/device/clear', requireAuth, wrapAsync(mobilePushController.clearDevice.bind(mobilePushController)));

// Этикетки заказов / QR поставок / этикетки товаров — только с JWT (Bearer или ?access_token=)
router.get(
  '/orders/:orderId/label',
  requireAuth,
  validateOrderId,
  wrapAsync(ordersController.getLabel.bind(ordersController))
);
router.get(
  '/orders/:orderId/label/print',
  requireAuth,
  validateOrderId,
  wrapAsync(ordersController.getLabelPrint.bind(ordersController))
);
router.get(
  '/orders/:orderId/label/status',
  requireAuth,
  validateOrderId,
  wrapAsync(ordersController.getLabelStatus.bind(ordersController))
);
router.get(
  '/shipments/:id/qr-sticker/print',
  requireAuth,
  wrapAsync(shipmentsController.getQrStickerPrint.bind(shipmentsController))
);
router.get(
  '/shipments/:id/qr-sticker',
  requireAuth,
  wrapAsync(shipmentsController.getQrSticker.bind(shipmentsController))
);
router.get(
  '/products/:id/label',
  requireAuth,
  validateProductId,
  wrapAsync(productLabelsController.getLabel.bind(productLabelsController))
);
router.get(
  '/products/:id/label/print',
  requireAuth,
  validateProductId,
  wrapAsync(productLabelsController.getLabelPrint.bind(productLabelsController))
);
router.get(
  '/products/:id/packaging-label',
  requireAuth,
  validateProductId,
  wrapAsync(productLabelsController.getPackagingLabel.bind(productLabelsController))
);
router.get(
  '/products/:id/packaging-label/print',
  requireAuth,
  validateProductId,
  wrapAsync(productLabelsController.getPackagingLabelPrint.bind(productLabelsController))
);

// Пока действует временный пароль — доступ только к смене пароля, /auth/me и чтение своего пользователя (кабинет)
router.use((req, res, next) => {
  if (config.auth?.disabled) return next();
  if (!req.user?.mustChangePassword) return next();
  const url = (req.originalUrl || '').split('?')[0];
  if (req.method === 'POST' && url.startsWith('/api/auth/change-password')) return next();
  if (req.method === 'GET' && url.startsWith('/api/auth/me')) return next();
  if (req.method === 'GET' && url === '/api/users/me') return next();
  return res.status(403).json({
    ok: false,
    code: 'MUST_CHANGE_PASSWORD',
    message: 'Сначала смените временный пароль в личном кабинете.',
  });
});

// Железобетонная защита от "перепутанных" аккаунтов:
// - Пользователь, привязанный к profileId, не может выбрать X-Organization-Id другого профиля.
// - Если клиент прислал X-Account-Id, он должен совпадать с profileId (иначе 403).
router.use(async (req, res, next) => {
  try {
    if (config.auth?.disabled) return next();
    if (isAuthBootstrapRequest(req)) return next();
    const u = req.user;
    if (!u) return next();
    // Супер-админ без привязки к профилю может работать с любым контекстом.
    if (u.role === 'admin' && (u.profileId == null || u.profileId === '')) return next();
    const pid = u.profileId;
    if (pid == null || pid === '') return next();

    const accountHeader = req.get('x-account-id') || req.get('X-Account-Id');
    if (accountHeader != null && String(accountHeader).trim() !== '') {
      const ah = String(accountHeader).trim();
      if (ah !== String(pid)) {
        return res.status(403).json({
          ok: false,
          code: 'ACCOUNT_CONTEXT_MISMATCH',
          message: 'Неверный контекст аккаунта (X-Account-Id). Перезайдите в систему.',
        });
      }
    }

    const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
    if (orgHeader != null && String(orgHeader).trim() !== '') {
      const orgId = String(orgHeader).trim();
      const orgRepo = repositoryFactory.getOrganizationsRepository();
      const org = await orgRepo.findById(orgId);
      if (!org) {
        return res.status(400).json({ ok: false, message: 'Организация не найдена' });
      }
      const orgPid = org.profile_id ?? org.profileId ?? null;
      if (orgPid != null && String(orgPid) !== String(pid)) {
        return res.status(403).json({
          ok: false,
          code: 'ORGANIZATION_CONTEXT_MISMATCH',
          message: 'Неверный контекст организации (X-Organization-Id). Перезайдите в систему.',
        });
      }
      const { getRequestAccessScope, isOrganizationAllowed } = await import('../utils/userAccessScope.js');
      const scope = await getRequestAccessScope(req);
      if (!isOrganizationAllowed(scope, orgId)) {
        return res.status(403).json({
          ok: false,
          code: 'ORGANIZATION_ACCESS_DENIED',
          message: 'Нет доступа к выбранной организации.',
        });
      }
    }

    return next();
  } catch (e) {
    return next(e);
  }
});

// Публичный биллинг / юр. документы (до ограничения подписки)
router.use('/billing', billingRoutes);

// Auth (логин публичный, /me — с авторизацией внутри роута)
router.use('/auth', authRoutes);

// Публичная автовыдача демо-кабинета
router.use('/demo', demoRoutes);
// Интернет-магазин: публичная витрина + настройки (auth внутри роутов /me)
router.use('/online-store', onlineStoreRoutes);

// Пробный период / тариф: мутации при past_due и доступ при suspended
router.use(enforceSubscriptionAccess);

router.get('/search', requireAuth, wrapAsync(globalSearchController.search.bind(globalSearchController)));

// Установщик парсера каталогов — только профиль «Автолюбитель»
router.get(
  '/catalog-parser',
  requireAuth,
  wrapAsync(catalogParserController.getInfo.bind(catalogParserController))
);
router.get(
  '/catalog-parser/download',
  requireAuth,
  wrapAsync(catalogParserController.download.bind(catalogParserController))
);

// Профили и пользователи (защищены в своих роутах)
router.use('/profiles', profilesRoutes);
router.use('/users', usersRoutes);
router.use('/inquiries', inquiriesRoutes);
// Вебхуки маркетплейсов (без сессии; ключ X-Platform-Ingest-Key) — до защищённых префиксов не обязателен порядок
router.post(
  '/hooks/marketplaces',
  wrapAsync(platformMarketplaceNotificationsController.ingestMarketplaceHook)
);
// Push Ozon Seller API (TYPE_PING / мониторинг доступности; без ingest-ключа)
router.post('/hooks/ozon', wrapAsync(platformMarketplaceNotificationsController.ingestOzonPush));
router.use('/platform/marketplace-notifications', platformMarketplaceNotificationsRoutes);
router.use('/platform/marketplace-news', platformMarketplaceNewsRoutes);
router.use('/marketplace-news', marketplaceNewsRoutes);
router.use('/reviews', reviewsRoutes);
router.use('/downloads', downloadsRoutes);
router.use('/secure-uploads', secureUploadsRoutes);
router.use('/marketplace-inventory', marketplaceInventoryRoutes);
router.use('/sales-analytics', salesAnalyticsRoutes);
router.use('/analytics', analyticsRoutes);
router.use('/ai', aiRoutes);
router.use('/marketplace-fbo-reports', marketplaceFboReportsRoutes);
router.use('/marketplace-fbs-reports', marketplaceFbsReportsRoutes);
router.use('/procurement-forecast', procurementForecastRoutes);
router.use('/marketplace-stock', marketplaceStockRoutes);

// Products API
router.use('/products', (req, res, next) => {
  console.log(`[Main Router] Products route: ${req.method} ${req.path}`);
  productsRoutes(req, res, next);
});

// Warehouses API
router.use('/warehouses', warehousesRoutes);
// Привязка складов маркетплейсов к фактическим складам
router.use('/warehouse-mappings', warehouseMappingsRoutes);
// Адресное хранение (ячейки, перемещения, план склада)
router.use('/address-storage', addressStorageRoutes);

// Suppliers API
router.use('/suppliers', suppliersRoutes);

// Клиенты для частных заказов
router.use('/customers', customersRoutes);

// Orders API (явные маршруты до use('/orders'), чтобы PUT с :marketplace/:orderId точно находились)
router.post('/orders/manual', requireAuth, wrapAsync(ordersController.createManual.bind(ordersController)));
router.patch(
  '/orders/manual/:orderGroupId',
  requireAuth,
  wrapAsync(ordersController.updateManual.bind(ordersController))
);
router.put(
  '/orders/:marketplace/:orderId/return-to-new',
  requireAuth,
  validateOrderDetailParams,
  wrapAsync(ordersController.returnToNew.bind(ordersController))
);
router.put(
  '/orders/:marketplace/:orderId/to-procurement',
  requireAuth,
  validateOrderDetailParams,
  wrapAsync(ordersController.setToProcurement.bind(ordersController))
);
router.put(
  '/orders/:marketplace/:orderId/mark-shipped',
  requireAuth,
  validateOrderDetailParams,
  wrapAsync(ordersController.markShipped.bind(ordersController))
);
router.get(
  '/orders/:marketplace/:orderId/reserve',
  requireAuth,
  validateOrderDetailParams,
  wrapAsync(ordersController.getOrderReserve.bind(ordersController))
);
router.post(
  '/orders/:marketplace/:orderId/reserve',
  requireAuth,
  validateOrderDetailParams,
  validateOrderReserveBody,
  wrapAsync(ordersController.setOrderReserve.bind(ordersController))
);
router.use('/orders', ordersRoutes);
router.use('/questions', questionsRoutes);
router.use('/marketplace-returns', marketplaceReturnsRoutes);
router.use('/marketplace-return-claims', marketplaceReturnClaimsRoutes);
router.use('/wb-returns', marketplaceReturnsRoutes);
router.use('/supplier-stocks', supplierStocksRoutes);

// Integrations API (настройки маркетплейсов и поставщиков)
router.use('/integrations', integrationsRoutes);
router.use('/edo', edoRoutes);

// Categories API
router.use('/categories', categoriesRoutes);

// Brands API
router.use('/brands', brandsRoutes);

// Задачи сотрудникам
router.use('/employee-tasks', employeeTasksRoutes);

// Prices API (расчет цен для маркетплейсов)
router.use('/product/prices', pricesRoutes);

// Стратегии ценообразования
router.use('/pricing-strategies', pricingStrategiesRoutes);

// Пульс акций (универсальный: Ozon / WB / YM через адаптеры)
router.use('/promo-pulse', promoPulseRoutes);
router.use('/ads', adsRoutes);

// User Categories API (пользовательские категории)
router.use('/user-categories', userCategoriesRoutes);

// Шаблоны этикеток по категориям и ШК упаковки
router.use('/category-label-templates', categoryLabelTemplatesRoutes);
router.use('/packaging-label-templates', packagingLabelTemplatesRoutes);
router.use('/cell-label-templates', cellLabelTemplatesRoutes);
router.use('/category-rich-content-templates', categoryRichContentTemplatesRoutes);
router.use('/category-video-cover-templates', categoryVideoCoverTemplatesRoutes);

// Category Mappings API (сопоставление категорий с маркетплейсами)
router.use('/category-mappings', categoryMappingsRoutes);

// Buyout Rate API (синхронизация процента выкупа с маркетплейсами)
router.use('/buyout-rate', buyoutRateRoutes);

// WB Marketplace API (категории и комиссии Wildberries)
router.use('/wb-marketplace', wbMarketplaceRoutes);

// Поставки по маркетплейсам
router.use('/shipments', shipmentsRoutes);

// Перевозки и учёт электронных транспортных накладных
router.use('/transport-trips', transportTripsRoutes);

// Сборка заказов (поиск по штрихкоду)
router.use('/assembly', assemblyRoutes);
router.use('/production', requirePlanFeature('production', { label: 'Производство' }), productionRoutes);

// Атрибуты товаров (настройки → атрибуты)
router.use('/product-attributes', productAttributesRoutes);

// Сертификаты (настройки → сертификаты)
router.use('/certificates', certificatesRoutes);

// ТН ВЭД (справочник кодов для настроек категории)
router.use('/tn-ved', tnVedRoutes);

// ОКПД2 (справочник кодов для категории и карточки товара)
router.use('/okpd2', okpd2Routes);

// Приёмки на склад
router.use('/receipts', warehouseReceiptsRoutes);

// Реестр списаний со склада
router.get(
  '/stock-writeoffs',
  requireAuth,
  wrapAsync(stockMovementsController.listWriteoffs.bind(stockMovementsController))
);

// Закупки: DELETE на главном роутере — во вложенном Router в ряде окружений не срабатывал DELETE /:id (404).
router.delete(
  '/purchases/receipts/:receiptId',
  requireAuth,
  wrapAsync(purchasesController.deleteReceipt.bind(purchasesController))
);
router.delete(
  '/purchases/:id',
  requireAuth,
  wrapAsync(purchasesController.deletePurchase.bind(purchasesController))
);
router.delete(
  '/purchases/:id/items/:itemId',
  requireAuth,
  wrapAsync(purchasesController.removeDraftLineItem.bind(purchasesController))
);
// Импорт закупки из Excel — явный маршрут (во вложенном Router в части окружений 404)
router.post(
  '/purchases/import/excel',
  requireAuth,
  purchaseExcelImportUpload.single('file'),
  wrapAsync(purchasesController.importFromExcel.bind(purchasesController))
);
// Закупки (ожидание) и приёмки по закупкам — остальные методы
router.use('/purchases', requirePlanFeature('purchases', { label: 'Закупки' }), purchasesRoutes);
// Грузоместа закупок: приёмка мест и товара из них (мобильное приложение склада)
router.use('/purchase-cargo', purchaseCargoPlacesRoutes);
// Грузоместа без закупки: пакет → места → товар → оформление на склад
router.use('/cargo-batches', cargoBatchesRoutes);

// Шаблон Excel FBO (явный маршрут до вложенного router — только артикул + количество)
router.get(
  '/fbo-supplies/import/template/excel',
  requireAuth,
  wrapAsync(fboSuppliesController.downloadImportTemplateExcel.bind(fboSuppliesController))
);

// Поставки FBO на склады маркетплейсов
router.use('/fbo-supplies', requirePlanFeature('fbo', { label: 'FBO-поставки' }), fboSuppliesRoutes);

// Инвентаризация — явные маршруты (вложенный Router у части окружений не матчил POST /apply)
router.get(
  '/inventory-sessions',
  requireAuth,
  wrapAsync(inventorySessionsController.list.bind(inventorySessionsController))
);
router.post(
  '/inventory-sessions/apply',
  requireAuth,
  wrapAsync(inventorySessionsController.apply.bind(inventorySessionsController))
);
router.post(
  '/inventory-sessions/preview-unlisted',
  requireAuth,
  wrapAsync(inventorySessionsController.previewUnlisted.bind(inventorySessionsController))
);
router.post(
  '/inventory-sessions/sessions',
  requireAuth,
  wrapAsync(inventorySessionsController.createLiveSession.bind(inventorySessionsController))
);
router.get(
  '/inventory-sessions/sessions/:id',
  requireAuth,
  wrapAsync(inventorySessionsController.getLiveSession.bind(inventorySessionsController))
);
router.post(
  '/inventory-sessions/sessions/:id/scan',
  requireAuth,
  wrapAsync(inventorySessionsController.liveSessionScan.bind(inventorySessionsController))
);
router.post(
  '/inventory-sessions/sessions/:id/set-fact',
  requireAuth,
  wrapAsync(inventorySessionsController.liveSessionSetFact.bind(inventorySessionsController))
);
router.post(
  '/inventory-sessions/sessions/:id/remove-item',
  requireAuth,
  wrapAsync(inventorySessionsController.liveSessionRemoveItem.bind(inventorySessionsController))
);
router.post(
  '/inventory-sessions/sessions/:id/complete',
  requireAuth,
  wrapAsync(inventorySessionsController.completeLiveSession.bind(inventorySessionsController))
);
router.post(
  '/inventory-sessions/sessions/:id/invite',
  requireAuth,
  wrapAsync(inventorySessionsController.inviteToLiveSession.bind(inventorySessionsController))
);
router.get(
  '/inventory-sessions/:id',
  requireAuth,
  wrapAsync(inventorySessionsController.getById.bind(inventorySessionsController))
);
router.put(
  '/inventory-sessions/:id',
  requireAuth,
  wrapAsync(inventorySessionsController.update.bind(inventorySessionsController))
);
router.delete(
  '/inventory-sessions/:id',
  requireAuth,
  wrapAsync(inventorySessionsController.delete.bind(inventorySessionsController))
);

// Кабинеты маркетплейсов по организациям (до /organizations, чтобы :organizationId не перехватывался как :id)
router.use('/organizations/:organizationId/marketplace-cabinets', marketplaceCabinetsRoutes);
// Организации
router.use('/organizations', organizationsRoutes);

// Test endpoint
router.get('/test', (req, res) => {
  res.json({
    ok: true,
    message: 'API is working!',
    timestamp: new Date().toISOString()
  });
});

export default router;


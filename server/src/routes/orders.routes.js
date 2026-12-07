/**
 * Orders Routes
 * Маршруты для работы с заказами
 */

import express from 'express';
import ordersController from '../controllers/orders.controller.js';
import { wrapAsync } from '../middleware/errorHandler.js';
import { ordersSyncRateLimiter } from '../middleware/security.js';
import { requireAuth } from '../middleware/auth.js';
import {
  validateSyncOrders,
  validateOrderId,
  validateOrderDetailParams,
  validateOrderReserveBody,
} from '../validators/orderValidator.js';

const router = express.Router();

router.use(requireAuth);

// Получить все заказы
router.get('/', wrapAsync(ordersController.getAll.bind(ordersController)));

// Счётчики по статусам для фильтра (по группам)
router.get(
  '/status-counts',
  wrapAsync(ordersController.getStatusCounts.bind(ordersController))
);

router.get(
  '/today-count',
  wrapAsync(ordersController.getTodayCount.bind(ordersController))
);

router.get(
  '/shipment-days',
  wrapAsync(ordersController.getShipmentDays.bind(ordersController))
);

// Лёгкий счётчик «Новых» для звукового оповещения
router.get(
  '/new-count',
  wrapAsync(ordersController.getNewCount.bind(ordersController))
);

// Ручное добавление заказа (товар + количество)
router.post(
  '/manual',
  wrapAsync(ordersController.createManual.bind(ordersController))
);

// Редактирование ручного заказа (только статус «Новый»)
router.patch(
  '/manual/:orderGroupId',
  wrapAsync(ordersController.updateManual.bind(ordersController))
);

// Синхронизация FBS‑заказов (с strict rate limit)
router.post(
  '/sync-fbs',
  ordersSyncRateLimiter,
  validateSyncOrders,
  wrapAsync(ordersController.syncFbs.bind(ordersController))
);

// Статус текущей синхронизации (для UI: опрос после 202 Accepted)
router.get(
  '/sync-fbs/status',
  wrapAsync(ordersController.getSyncFbsStatus.bind(ordersController))
);

router.post(
  '/sync-fbs/reset',
  wrapAsync(ordersController.resetSyncFbs.bind(ordersController))
);

// Пауза фоновой синхронизации заказов с МП (cron); ручной sync-fbs всё ещё работает
router.get(
  '/sync-auto-pause',
  wrapAsync(ordersController.getOrdersFbsSyncPause.bind(ordersController))
);
router.post(
  '/sync-auto-pause',
  wrapAsync(ordersController.setOrdersFbsSyncPause.bind(ordersController))
);

// Принудительное обновление конкретного заказа Ozon
router.post(
  '/ozon/:orderId/refresh',
  validateOrderId,
  wrapAsync(ordersController.refreshOzon.bind(ordersController))
);

// Импорт / обновление конкретного заказа Яндекс.Маркета по orderId
router.post(
  '/yandex/:orderId/refresh',
  validateOrderId,
  wrapAsync(ordersController.refreshYandex.bind(ordersController))
);

// Отправить выбранные заказы на сборку
router.post(
  '/send-to-assembly',
  wrapAsync(ordersController.sendToAssembly.bind(ordersController))
);

// Массово перевести заказы в «В закупке» (один пересчёт резерва в фоне)
router.post(
  '/bulk-to-procurement',
  wrapAsync(ordersController.bulkSetToProcurement.bind(ordersController))
);

// Массово вернуть в «Новый» (резерв в фоне)
router.post(
  '/bulk-return-to-new',
  wrapAsync(ordersController.bulkReturnToNew.bind(ordersController))
);

// Повторно снять резерв и списать по заказам (после закрытой поставки)
router.post(
  '/reapply-assembly-stock',
  wrapAsync(ordersController.reapplyAssemblyStock.bind(ordersController))
);

// Вернуть заказ в статус «Новый» (со сборки / собран)
router.put(
  '/:marketplace/:orderId/return-to-new',
  validateOrderDetailParams,
  wrapAsync(ordersController.returnToNew.bind(ordersController))
);

// Перевести заказ в статус «В закупке» (только из статуса «Новый»)
router.put(
  '/:marketplace/:orderId/to-procurement',
  validateOrderDetailParams,
  wrapAsync(ordersController.setToProcurement.bind(ordersController))
);

// Отправить заказ в закупку (резерв + закупка дефицита)
router.post(
  '/:marketplace/:orderId/send-to-procurement',
  validateOrderDetailParams,
  wrapAsync(ordersController.sendToProcurement.bind(ordersController))
);

// Строки покрытия заказа (дефicit / manual_required)
router.get(
  '/:marketplace/:orderId/procurement-lines',
  validateOrderDetailParams,
  wrapAsync(ordersController.getProcurementLines.bind(ordersController))
);

// Ручная закупка с выбором поставщика
router.post(
  '/:marketplace/:orderId/manual-procurement',
  validateOrderDetailParams,
  wrapAsync(ordersController.manualProcure.bind(ordersController))
);

// Отправить открытые закупки заказа в API поставщика
router.post(
  '/:marketplace/:orderId/submit-to-supplier',
  validateOrderDetailParams,
  wrapAsync(ordersController.submitToSupplier.bind(ordersController))
);

// @deprecated — алиас submit-to-supplier
router.post(
  '/:marketplace/:orderId/order-at-supplier',
  validateOrderDetailParams,
  wrapAsync(ordersController.orderAtSupplier.bind(ordersController))
);

// Отменить заказ Wildberries через API маркетплейса
router.put(
  '/:marketplace/:orderId/cancel-marketplace',
  validateOrderDetailParams,
  wrapAsync(ordersController.cancelWildberries.bind(ordersController))
);

// Отметить заказ как отгруженный (для ручных заказов — тестирование)
router.put(
  '/:marketplace/:orderId/mark-shipped',
  validateOrderDetailParams,
  wrapAsync(ordersController.markShipped.bind(ordersController))
);

// Локальный статус DBS / C&C (готов к выдаче / у курьера / доставлен)
router.put(
  '/:marketplace/:orderId/scheme-status',
  validateOrderDetailParams,
  wrapAsync(ordersController.setSchemeStatus.bind(ordersController))
);

// Удалить заказ (для ручных заказов; при группе удаляется вся группа)
router.delete(
  '/:marketplace/:orderId',
  validateOrderDetailParams,
  wrapAsync(ordersController.deleteOrder.bind(ordersController))
);

// Детальная информация по заказу (Ozon: fbs/get, WB: список по id)
router.get(
  '/:marketplace/:orderId/detail',
  validateOrderDetailParams,
  wrapAsync(ordersController.getDetail.bind(ordersController))
);

// Резерв товаров под заказ (состояние)
router.get(
  '/:marketplace/:orderId/reserve',
  validateOrderDetailParams,
  wrapAsync(ordersController.getOrderReserve.bind(ordersController))
);

// Поставить / снять резерв (toggle по умолчанию)
router.post(
  '/:marketplace/:orderId/reserve',
  validateOrderDetailParams,
  validateOrderReserveBody,
  wrapAsync(ordersController.setOrderReserve.bind(ordersController))
);

// Страница с этикеткой и автопечатью (для сборки — сразу печатать)
router.get(
  '/label/print.js',
  wrapAsync(ordersController.getLabelPrintScript.bind(ordersController))
);

// Страница с этикеткой и автопечатью (для сборки — сразу печатать)
router.get(
  '/:orderId/label/print',
  validateOrderId,
  wrapAsync(ordersController.getLabelPrint.bind(ordersController))
);

// Получить этикетку заказа (изображение/PDF)
router.get(
  '/:orderId/label',
  validateOrderId,
  wrapAsync(ordersController.getLabel.bind(ordersController))
);

// Статус наличия этикетки
router.get(
  '/:orderId/label/status',
  validateOrderId,
  wrapAsync(ordersController.getLabelStatus.bind(ordersController))
);

// Ручное обновление этикетки и номера стикера (кнопка ожидания на сборке)
router.post(
  '/:orderId/label/refresh',
  validateOrderId,
  wrapAsync(ordersController.refreshLabel.bind(ordersController))
);

// Ручная предзагрузка этикеток
router.post(
  '/preload-labels',
  wrapAsync(ordersController.preloadLabels.bind(ordersController))
);

export default router;



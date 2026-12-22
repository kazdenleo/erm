/**
 * FBO Supplies Routes
 */

import express from 'express';
import fboSuppliesController from '../controllers/fboSupplies.controller.js';
import { wrapAsync } from '../middleware/errorHandler.js';
import { requireAuth } from '../middleware/auth.js';
import { createProductExcelImportUpload } from '../middleware/uploads.js';

const router = express.Router();
const excelUpload = createProductExcelImportUpload();

router.use(requireAuth);

router.get('/', wrapAsync(fboSuppliesController.list.bind(fboSuppliesController)));
router.get(
  '/progress-norms',
  wrapAsync(fboSuppliesController.getProgressNorms.bind(fboSuppliesController))
);
router.get(
  '/deduction-warehouses',
  wrapAsync(fboSuppliesController.listDeductionWarehouses.bind(fboSuppliesController))
);
router.post('/', wrapAsync(fboSuppliesController.create.bind(fboSuppliesController)));
router.post(
  '/purchase-calculation',
  wrapAsync(fboSuppliesController.purchaseCalculation.bind(fboSuppliesController))
);
router.post(
  '/purchase-calculation/export/excel',
  wrapAsync(fboSuppliesController.exportPurchaseCalcExcel.bind(fboSuppliesController))
);
router.get(
  '/purchase-calculation/sessions',
  wrapAsync(fboSuppliesController.listPurchaseCalcSessions.bind(fboSuppliesController))
);
router.post(
  '/purchase-calculation/sessions',
  wrapAsync(fboSuppliesController.openPurchaseCalcSession.bind(fboSuppliesController))
);
router.get(
  '/purchase-calculation/sessions/:sessionId',
  wrapAsync(fboSuppliesController.getPurchaseCalcSession.bind(fboSuppliesController))
);
router.post(
  '/purchase-calculation/sessions/:sessionId/purchase',
  wrapAsync(fboSuppliesController.createPurchaseFromCalcSession.bind(fboSuppliesController))
);
router.delete(
  '/purchase-calculation/sessions/:sessionId',
  wrapAsync(fboSuppliesController.deletePurchaseCalcSession.bind(fboSuppliesController))
);

router.get(
  '/fbs-candidates',
  wrapAsync(fboSuppliesController.getFbsToFboCandidates.bind(fboSuppliesController))
);
router.get(
  '/fbs-candidates/export/excel',
  wrapAsync(fboSuppliesController.exportFbsToFboCandidatesExcel.bind(fboSuppliesController))
);
router.get(
  '/forecast/wb',
  wrapAsync(fboSuppliesController.getWbForecast.bind(fboSuppliesController))
);
router.post(
  '/forecast/wb/sync',
  wrapAsync(fboSuppliesController.syncWbForecast.bind(fboSuppliesController))
);
router.post(
  '/forecast/sync',
  wrapAsync(fboSuppliesController.syncMarketplaceForecast.bind(fboSuppliesController))
);
router.post(
  '/forecast/wb/export/excel',
  wrapAsync(fboSuppliesController.exportWbForecastClusterExcel.bind(fboSuppliesController))
);

router.get(
  '/import/template/excel',
  wrapAsync(fboSuppliesController.downloadImportTemplateExcel.bind(fboSuppliesController))
);
router.post(
  '/import/api/preview',
  wrapAsync(fboSuppliesController.previewApiImport.bind(fboSuppliesController))
);
router.post(
  '/import/excel/preview',
  excelUpload.single('file'),
  wrapAsync(fboSuppliesController.previewExcelImport.bind(fboSuppliesController))
);
router.post(
  '/import/confirm',
  wrapAsync(fboSuppliesController.confirmImport.bind(fboSuppliesController))
);
router.get(
  '/create/ozon/clusters',
  wrapAsync(fboSuppliesController.listOzonCreateClusters.bind(fboSuppliesController))
);
router.get(
  '/create/ozon/dropoff',
  wrapAsync(fboSuppliesController.listOzonDropOffPoints.bind(fboSuppliesController))
);
router.post(
  '/create/ozon/draft',
  wrapAsync(fboSuppliesController.prepareOzonCreateDraft.bind(fboSuppliesController))
);
router.post(
  '/create/ozon/timeslots',
  wrapAsync(fboSuppliesController.listOzonCreateTimeslots.bind(fboSuppliesController))
);
router.post(
  '/create/ozon',
  wrapAsync(fboSuppliesController.createOzonSupply.bind(fboSuppliesController))
);
router.post(
  '/create/wb-draft',
  wrapAsync(fboSuppliesController.createWbDraftSupply.bind(fboSuppliesController))
);

router.get(
  '/:id/packing/export/excel',
  wrapAsync(fboSuppliesController.downloadPackingExcel.bind(fboSuppliesController))
);
router.get('/:id/packing', wrapAsync(fboSuppliesController.getPacking.bind(fboSuppliesController)));
router.get('/:id/return', wrapAsync(fboSuppliesController.getReturn.bind(fboSuppliesController)));
router.post(
  '/:id/return/scan',
  wrapAsync(fboSuppliesController.returnScan.bind(fboSuppliesController))
);
router.post(
  '/:id/return/assign-label',
  wrapAsync(fboSuppliesController.assignReturnLabel.bind(fboSuppliesController))
);
router.post(
  '/:id/reactivate',
  wrapAsync(fboSuppliesController.reactivate.bind(fboSuppliesController))
);
router.get('/:id/collect', wrapAsync(fboSuppliesController.getCollect.bind(fboSuppliesController)));
router.post(
  '/:id/collect/scan',
  wrapAsync(fboSuppliesController.collectScan.bind(fboSuppliesController))
);
router.post(
  '/:id/express/scan',
  wrapAsync(fboSuppliesController.expressScan.bind(fboSuppliesController))
);
router.post(
  '/:id/packing/ozon-cargoes/create',
  wrapAsync(fboSuppliesController.createOzonCargoUnits.bind(fboSuppliesController))
);
router.post(
  '/:id/packing/ozon-cargoes/sync',
  wrapAsync(fboSuppliesController.syncOzonCargoUnits.bind(fboSuppliesController))
);
router.post(
  '/:id/packing/ym-cargoes/sync',
  wrapAsync(fboSuppliesController.syncYmCargoUnits.bind(fboSuppliesController))
);
router.post(
  '/:id/packing/ym-cargoes/create',
  wrapAsync(fboSuppliesController.createYmInternalCargoUnit.bind(fboSuppliesController))
);
router.get(
  '/:id/packing/ym-internal-cargo-labels',
  wrapAsync(fboSuppliesController.downloadYmInternalCargoLabels.bind(fboSuppliesController))
);
router.post(
  '/:id/packing/ozon-transport-cargoes/create',
  wrapAsync(fboSuppliesController.createOzonTransportCargoes.bind(fboSuppliesController))
);
router.post(
  '/:id/packing/ozon-transport-cargoes/bind',
  wrapAsync(fboSuppliesController.bindOzonTransportCargoes.bind(fboSuppliesController))
);
router.get(
  '/:id/packing/ozon-transport-cargoes/labels',
  wrapAsync(fboSuppliesController.downloadTransportCargoLabels.bind(fboSuppliesController))
);
router.get(
  '/:id/packing/cargo-labels',
  wrapAsync(fboSuppliesController.downloadCargoLabels.bind(fboSuppliesController))
);
router.get(
  '/:id/packing/cargo-labels/print',
  wrapAsync(fboSuppliesController.printCargoLabels.bind(fboSuppliesController))
);
router.get(
  '/:id/packing/ym-cargo-labels',
  wrapAsync(fboSuppliesController.downloadYmCargoLabels.bind(fboSuppliesController))
);
router.patch(
  '/:id/packing/contents/:contentId',
  wrapAsync(fboSuppliesController.packingUpdateContent.bind(fboSuppliesController))
);
router.post('/:id/packing/scan', wrapAsync(fboSuppliesController.packingScan.bind(fboSuppliesController)));
router.post(
  '/:id/packing/scan-remove',
  wrapAsync(fboSuppliesController.packingScanRemove.bind(fboSuppliesController))
);
router.patch(
  '/:id/packing/cargo-units/:cargoUnitId',
  wrapAsync(fboSuppliesController.packingUpdateCargoUnit.bind(fboSuppliesController))
);
router.delete(
  '/:id/packing/cargo-units/:cargoUnitId',
  wrapAsync(fboSuppliesController.deleteCargoUnit.bind(fboSuppliesController))
);

router.post('/:id/items', wrapAsync(fboSuppliesController.addSupplyItem.bind(fboSuppliesController)));
router.patch(
  '/:id/items/:itemId',
  wrapAsync(fboSuppliesController.updateSupplyItem.bind(fboSuppliesController))
);

router.get('/:id', wrapAsync(fboSuppliesController.getById.bind(fboSuppliesController)));
router.put('/:id', wrapAsync(fboSuppliesController.update.bind(fboSuppliesController)));
router.post('/:id/advance-status', wrapAsync(fboSuppliesController.advanceStatus.bind(fboSuppliesController)));
router.post(
  '/:id/sync-marketplace-status',
  wrapAsync(fboSuppliesController.syncMarketplaceStatus.bind(fboSuppliesController))
);
router.post(
  '/:id/sync-ozon-placement-zones',
  wrapAsync(fboSuppliesController.syncOzonPlacementZones.bind(fboSuppliesController))
);
router.post(
  '/:id/sync-marketplace-content',
  wrapAsync(fboSuppliesController.syncMarketplaceContent.bind(fboSuppliesController))
);
router.post(
  '/:id/pull-marketplace-content',
  wrapAsync(fboSuppliesController.pullMarketplaceContent.bind(fboSuppliesController))
);
router.post(
  '/:id/packing/submit',
  wrapAsync(fboSuppliesController.submitPackingToMarketplace.bind(fboSuppliesController))
);
router.delete('/:id', wrapAsync(fboSuppliesController.delete.bind(fboSuppliesController)));

export default router;

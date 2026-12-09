import express from 'express';
import edoController from '../controllers/edo.controller.js';
import { wrapAsync } from '../middleware/errorHandler.js';
import { requireAuth, requireNavSection } from '../middleware/auth.js';

const router = express.Router();

const settings = express.Router();
settings.use(requireAuth, requireNavSection('integrations'));
settings.get('/connections/:operator', wrapAsync(edoController.getConnection.bind(edoController)));
settings.put('/connections/:operator', wrapAsync(edoController.saveConnection.bind(edoController)));
settings.post('/connections/:operator/test', wrapAsync(edoController.testConnection.bind(edoController)));
settings.post('/connections/:operator/sync', wrapAsync(edoController.sync.bind(edoController)));
settings.post('/sync', wrapAsync(edoController.sync.bind(edoController)));

const inbox = express.Router();
inbox.use(requireAuth, requireNavSection('warehouse_purchases'));
inbox.get('/documents', wrapAsync(edoController.listDocuments.bind(edoController)));
inbox.get('/documents/:id/file', wrapAsync(edoController.download.bind(edoController)));
inbox.get('/documents/:id', wrapAsync(edoController.getDocument.bind(edoController)));
inbox.post('/documents/:id/supplier', wrapAsync(edoController.linkSupplier.bind(edoController)));
inbox.post('/documents/:id/purchase', wrapAsync(edoController.linkPurchase.bind(edoController)));
inbox.post('/documents/:id/draft-purchase', wrapAsync(edoController.draftPurchase.bind(edoController)));
inbox.post('/documents/:id/cis', wrapAsync(edoController.importCis.bind(edoController)));
inbox.get('/open-purchases', wrapAsync(edoController.openPurchases.bind(edoController)));

router.use(settings);
router.use(inbox);

export default router;

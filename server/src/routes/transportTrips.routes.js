import express from 'express';
import transportTripsController from '../controllers/transportTrips.controller.js';
import { wrapAsync } from '../middleware/errorHandler.js';
import { requireAuth, requireNavSection } from '../middleware/auth.js';

const router = express.Router();

router.use(requireAuth, requireNavSection('transport'));

router.get('/catalogs', wrapAsync(transportTripsController.catalogs.bind(transportTripsController)));
router.get('/carriers', wrapAsync(transportTripsController.listCarriers.bind(transportTripsController)));
router.post('/carriers', wrapAsync(transportTripsController.createCarrier.bind(transportTripsController)));
router.put('/carriers/:id', wrapAsync(transportTripsController.updateCarrier.bind(transportTripsController)));

router.get('/prefill', wrapAsync(transportTripsController.prefill.bind(transportTripsController)));
router.get('/by-source', wrapAsync(transportTripsController.bySource.bind(transportTripsController)));
router.get('/', wrapAsync(transportTripsController.listTrips.bind(transportTripsController)));
router.post('/', wrapAsync(transportTripsController.createTrip.bind(transportTripsController)));
router.get('/:id', wrapAsync(transportTripsController.getTrip.bind(transportTripsController)));
router.put('/:id', wrapAsync(transportTripsController.updateTrip.bind(transportTripsController)));
router.post('/:id/cancel', wrapAsync(transportTripsController.cancelTrip.bind(transportTripsController)));
router.post('/:id/sources', wrapAsync(transportTripsController.addSource.bind(transportTripsController)));
router.delete('/:id/sources/:sourceRowId', wrapAsync(transportTripsController.removeSource.bind(transportTripsController)));

export default router;

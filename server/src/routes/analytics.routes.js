import express from 'express';
import analyticsController from '../controllers/analytics.controller.js';
import { wrapAsync } from '../middleware/errorHandler.js';
import { strictRateLimiter } from '../middleware/security.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';

const router = express.Router();

router.post(
  '/event',
  strictRateLimiter,
  wrapAsync((req, res, next) => analyticsController.trackPublic(req, res, next))
);

router.get(
  '/funnel',
  requireAuth,
  requireAdmin,
  wrapAsync((req, res, next) => analyticsController.funnelDashboard(req, res, next))
);

export default router;

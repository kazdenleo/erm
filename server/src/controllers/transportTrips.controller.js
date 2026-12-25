import transportTripsService from '../services/transportTrips.service.js';
import { tenantListProfileId, TENANT_LIST_EMPTY } from '../utils/tenantListProfileId.js';

function scopeFromReq(req) {
  const profileId = tenantListProfileId(req);
  const orgHeader = req.get('x-organization-id') || req.get('X-Organization-Id');
  const organizationId = orgHeader != null && String(orgHeader).trim() !== ''
    ? String(orgHeader).trim()
    : null;
  return { profileId, organizationId };
}

function requireTenant(res, profileId) {
  if (profileId === TENANT_LIST_EMPTY || profileId == null || profileId === '') {
    res.status(403).json({ ok: false, message: 'Нет привязки к аккаунту' });
    return false;
  }
  return true;
}

function sendError(res, error, next) {
  if (error?.statusCode) {
    return res.status(error.statusCode).json({ ok: false, message: error.message });
  }
  return next(error);
}

class TransportTripsController {
  catalogs(req, res) {
    return res.status(200).json({ ok: true, data: transportTripsService.catalogs() });
  }

  async listCarriers(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.listCarriers(scope.profileId, {
        search: req.query?.search,
        includeInactive: req.query?.all === '1',
      });
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async createCarrier(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.createCarrier(scope.profileId, req.body || {});
      return res.status(201).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async updateCarrier(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.updateCarrier(scope.profileId, req.params.id, req.body || {});
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async listTrips(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.listTrips(scope.profileId, {
        organizationId: scope.organizationId,
        search: req.query?.search,
        status: req.query?.status,
        etrn: req.query?.etrn,
      });
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async getTrip(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.getTrip(scope.profileId, req.params.id);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async prefill(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.prefill(scope.profileId, {
        sourceType: req.query?.sourceType,
        sourceId: req.query?.sourceId,
        organizationId: scope.organizationId,
      });
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async bySource(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.findBySource(
        scope.profileId,
        req.query?.sourceType,
        req.query?.sourceId
      );
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async createTrip(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const body = { ...(req.body || {}) };
      if (body.organizationId == null && scope.organizationId) {
        body.organizationId = scope.organizationId;
      }
      const data = await transportTripsService.createTrip(scope.profileId, body, req.user?.id);
      return res.status(201).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async updateTrip(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.updateTrip(scope.profileId, req.params.id, req.body || {});
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async cancelTrip(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.cancelTrip(scope.profileId, req.params.id);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async addSource(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.addSource(scope.profileId, req.params.id, req.body || {});
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }

  async removeSource(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await transportTripsService.removeSource(
        scope.profileId,
        req.params.id,
        req.params.sourceRowId
      );
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return sendError(res, error, next);
    }
  }
}

export default new TransportTripsController();

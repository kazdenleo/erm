import edoService from '../services/edo/edo.service.js';
import {
  syncOrganization,
  testOrganizationConnection,
} from '../services/edo/edoSync.service.js';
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

class EdoController {
  async getConnection(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.getConnection(req.params.operator, scope);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async saveConnection(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.saveConnection(req.params.operator, req.body || {}, scope);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async testConnection(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await testOrganizationConnection(req.params.operator, scope);
      return res.status(data.ok ? 200 : 400).json({
        ok: data.ok,
        message: data.message,
        data,
      });
    } catch (error) {
      next(error);
    }
  }

  async sync(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await syncOrganization(scope.profileId, scope.organizationId, req.params.operator || null);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async listDocuments(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.listDocuments({
        ...scope,
        operator: req.query.operator || null,
        status: req.query.status || null,
      });
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async getDocument(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.getDocument(req.params.id, scope);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async download(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const kind = req.query.kind === 'pdf' ? 'pdf' : 'xml';
      const file = await edoService.readDocumentFile(req.params.id, kind, scope);
      res.setHeader('Content-Type', file.contentType);
      res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
      return res.status(200).send(file.buffer);
    } catch (error) {
      next(error);
    }
  }

  async linkSupplier(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.linkSupplier(req.params.id, req.body || {}, scope);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async linkPurchase(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.linkPurchase(req.params.id, req.body?.purchaseId, scope);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async draftPurchase(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.createDraftPurchase(
        req.params.id,
        { warehouseId: req.body?.warehouseId, userId: req.user?.id },
        scope
      );
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async importCis(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.importCisCodes(req.params.id, scope);
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }

  async openPurchases(req, res, next) {
    try {
      const scope = scopeFromReq(req);
      if (!requireTenant(res, scope.profileId)) return;
      const data = await edoService.listOpenPurchases({
        ...scope,
        supplierId: req.query.supplierId,
      });
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      next(error);
    }
  }
}

const edoController = new EdoController();
export default edoController;

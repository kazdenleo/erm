/**
 * FBO Supplies API
 */

import api from './api';
import { canReachPrintHelper, printViaPrintHelper } from '../utils/printHelperClient.js';
import { fboBoxPrintKind } from '../utils/labelPrinterSettings.js';

function parseXlsxFilename(response, fallback) {
  const cd = String(
    response.headers?.['content-disposition'] ?? response.headers?.['Content-Disposition'] ?? ''
  );
  let filename = fallback;
  const utf8m = cd.match(/filename\*\s*=\s*UTF-8''([^;\s]+)/i);
  if (utf8m) {
    try {
      filename = decodeURIComponent(utf8m[1].trim());
    } catch {
      filename = utf8m[1].trim();
    }
  } else {
    const quoted = cd.match(/filename\s*=\s*"([^"]+)"/i);
    if (quoted) filename = quoted[1];
  }
  return filename;
}

function parseApiErrorPayload(error, fallback = 'Ошибка запроса') {
  const data = error?.response?.data;
  if (data instanceof ArrayBuffer) {
    try {
      const txt = new TextDecoder().decode(data);
      const j = JSON.parse(txt);
      return j.message || j.error || txt || fallback;
    } catch {
      return fallback;
    }
  }
  if (typeof data === 'string' && data.trim()) return data;
  return data?.message || data?.error || error?.message || fallback;
}

function openPdfForPrint(buffer, filename) {
  const blob = new Blob([buffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const w = window.open(url, '_blank');
  if (!w) {
    // Окно печати после долгого запроса блокируется браузером — отдаём PDF файлом.
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } else {
    w.addEventListener('load', () => {
      setTimeout(() => {
        try {
          w.focus();
          w.print();
        } catch {
          /* ignore */
        }
      }, 500);
    });
  }
  setTimeout(() => URL.revokeObjectURL(url), 120000);
  return { ok: true, opened: Boolean(w), via: 'browser' };
}

/**
 * Тихая печать PDF через Print Helper на принтер выбранного типа этикетки.
 * @param {ArrayBuffer} buffer
 * @param {{ kind: string, filename?: string, printHelperUrl?: string, orderId?: string }} opts
 */
async function printPdfBuffer(buffer, opts = {}) {
  const filename = opts.filename || 'labels.pdf';
  const kind = opts.kind || 'cargo';
  const helperUrl = opts.printHelperUrl;
  if (canReachPrintHelper(helperUrl) && buffer) {
    const printed = await printViaPrintHelper({
      printHelperUrl: helperUrl,
      kind,
      pdfBuffer: buffer,
      orderId: opts.orderId || `${kind}-${Date.now()}`,
      timeoutMs: 60000,
    });
    if (printed.ok) return { ok: true, via: 'helper' };
  }
  return openPdfForPrint(buffer, filename);
}

export const fboSuppliesApi = {
  purchaseCalculation: async (supplyIds) => {
    const response = await api.post('/fbo-supplies/purchase-calculation', {
      supplyIds,
    });
    return response.data?.data ?? response.data;
  },

  listPurchaseCalcSessions: async () => {
    const response = await api.get('/fbo-supplies/purchase-calculation/sessions');
    return response.data?.data ?? response.data;
  },

  openPurchaseCalcSession: async (supplyIds, warehouseId) => {
    const response = await api.post('/fbo-supplies/purchase-calculation/sessions', {
      supplyIds,
      warehouseId: warehouseId || undefined,
    });
    return response.data?.data ?? response.data;
  },

  getPurchaseCalcSession: async (sessionId, params = {}) => {
    const query = {};
    if (params.supplierId) query.supplierId = params.supplierId;
    if (params.warehouseId) query.warehouseId = params.warehouseId;
    const response = await api.get(`/fbo-supplies/purchase-calculation/sessions/${sessionId}`, {
      params: Object.keys(query).length ? query : undefined,
    });
    return response.data?.data ?? response.data;
  },

  createPurchaseFromCalcSession: async (sessionId, payload) => {
    const response = await api.post(
      `/fbo-supplies/purchase-calculation/sessions/${sessionId}/purchase`,
      payload,
      { timeout: 120000 }
    );
    return response.data?.data ?? response.data;
  },

  deletePurchaseCalcSession: async (sessionId) => {
    const response = await api.delete(`/fbo-supplies/purchase-calculation/sessions/${sessionId}`);
    return response.data?.data ?? response.data;
  },

  downloadPurchaseCalcExcel: async ({ supplyIds, calc }) => {
    const response = await api.post(
      '/fbo-supplies/purchase-calculation/export/excel',
      {
        supplyIds,
        supplies: calc?.supplies,
        rows: calc?.rows,
        totals: calc?.totals,
        fboWarehouse: calc?.fboWarehouse,
      },
      { responseType: 'arraybuffer' }
    );
    const date = new Date().toISOString().slice(0, 10);
    const filename = parseXlsxFilename(response, `fbo_raschet_zakupki_${date}.xlsx`);
    return { buffer: response.data, filename };
  },

  list: async (params = {}, { skipReserve = false } = {}) => {
    const queryParams = { ...params };
    if (skipReserve) queryParams.skipReserve = '1';
    const response = await api.get('/fbo-supplies', { params: queryParams });
    return response.data?.data ?? response.data;
  },

  /** Нормы сек/шт для прогресса поставки (приёмка FBO / сборка / упаковка). */
  getProgressNorms: async () => {
    const response = await api.get('/fbo-supplies/progress-norms');
    return response.data?.data ?? response.data;
  },

  getFbsToFboCandidates: async (params = {}) => {
    const response = await api.get('/fbo-supplies/fbs-candidates', { params });
    return response.data?.data ?? response.data;
  },

  exportFbsToFboCandidatesExcel: async (params = {}) => {
    try {
      const response = await api.get('/fbo-supplies/fbs-candidates/export/excel', {
        params,
        responseType: 'arraybuffer',
      });
      const date = new Date().toISOString().slice(0, 10);
      const filename = parseXlsxFilename(response, `fbs_na_sklad_${date}.xlsx`);
      return { buffer: response.data, filename };
    } catch (e) {
      throw new Error(parseApiErrorPayload(e, 'Не удалось выгрузить Excel'));
    }
  },

  getWbForecast: async (params = {}) => {
    const response = await api.get('/fbo-supplies/forecast/wb', { params });
    return response.data?.data ?? response.data;
  },

  syncWbForecast: async () => {
    const response = await api.post('/fbo-supplies/forecast/wb/sync', {}, { timeout: 120000 });
    return response.data?.data ?? response.data;
  },

  syncMarketplaceForecast: async (marketplace) => {
    const response = await api.post(
      '/fbo-supplies/forecast/sync',
      { marketplace },
      { timeout: 180000 }
    );
    return response.data?.data ?? response.data;
  },

  exportWbForecastClusterExcel: async ({ clusterName, rows }) => {
    try {
      const response = await api.post(
        '/fbo-supplies/forecast/wb/export/excel',
        { clusterName, rows },
        { responseType: 'arraybuffer' }
      );
      const date = new Date().toISOString().slice(0, 10);
      const safeCluster = String(clusterName || 'cluster')
        .trim()
        .replace(/[^\w\u0400-\u04FF\-]+/g, '_')
        .slice(0, 40);
      const filename = parseXlsxFilename(response, `wb_postavka_${safeCluster}_${date}.xlsx`);
      return { buffer: response.data, filename };
    } catch (e) {
      throw new Error(parseApiErrorPayload(e, 'Не удалось выгрузить Excel'));
    }
  },

  /** Склады для поля «Склад списания остатков» */
  getDeductionWarehouses: async (params = {}) => {
    const response = await api.get('/fbo-supplies/deduction-warehouses', { params });
    const body = response.data;
    if (Array.isArray(body)) return body;
    if (Array.isArray(body?.data)) return body.data;
    return [];
  },

  getById: async (id, { skipReserve = false } = {}) => {
    const params = skipReserve ? { skipReserve: '1' } : undefined;
    const response = await api.get(`/fbo-supplies/${id}`, { params });
    return response.data?.data ?? response.data;
  },

  create: async (payload) => {
    const response = await api.post('/fbo-supplies', payload);
    return response.data?.data ?? response.data;
  },

  listOzonCreateClusters: async () => {
    const response = await api.get('/fbo-supplies/create/ozon/clusters', { timeout: 25000 });
    return response.data?.data ?? [];
  },

  listOzonDropOffPoints: async (search) => {
    const response = await api.get('/fbo-supplies/create/ozon/dropoff', {
      params: { q: search },
      timeout: 30000,
    });
    return response.data?.data ?? [];
  },

  prepareOzonCreateDraft: async (payload) => {
    const response = await api.post('/fbo-supplies/create/ozon/draft', payload, { timeout: 180000 });
    return response.data?.data ?? response.data;
  },

  listOzonCreateTimeslots: async (payload) => {
    const response = await api.post('/fbo-supplies/create/ozon/timeslots', payload, { timeout: 60000 });
    return response.data?.data ?? [];
  },

  createOzonSupply: async (payload) => {
    const response = await api.post('/fbo-supplies/create/ozon', payload, { timeout: 180000 });
    return response.data?.data ?? response.data;
  },

  createWbDraftSupply: async (payload) => {
    const response = await api.post('/fbo-supplies/create/wb-draft', payload, { timeout: 120000 });
    return response.data?.data ?? response.data;
  },

  update: async (id, payload) => {
    const response = await api.put(`/fbo-supplies/${id}`, payload);
    return response.data?.data ?? response.data;
  },

  updateSupplyItem: async (supplyId, itemId, quantity) => {
    const response = await api.patch(`/fbo-supplies/${supplyId}/items/${itemId}`, {
      quantity,
    });
    return response.data?.data ?? response.data;
  },

  replaceSupplyItem: async (supplyId, itemId, { productId, quantity }) => {
    const response = await api.patch(`/fbo-supplies/${supplyId}/items/${itemId}`, {
      productId,
      quantity,
    });
    return response.data?.data ?? response.data;
  },

  addSupplyItem: async (supplyId, { productId, quantity }) => {
    const response = await api.post(`/fbo-supplies/${supplyId}/items`, {
      productId,
      quantity,
    });
    return response.data?.data ?? response.data;
  },

  advanceStatus: async (id) => {
    const response = await api.post(`/fbo-supplies/${id}/advance-status`, {});
    return response.data?.data ?? response.data;
  },

  delete: async (id) => {
    const response = await api.delete(`/fbo-supplies/${id}`, { timeout: 120000 });
    return response.data?.data ?? response.data;
  },

  downloadImportTemplate: async () => {
    const response = await api.get('/fbo-supplies/import/template/excel', {
      params: { _: Date.now() },
      responseType: 'arraybuffer',
    });
    let filename = parseXlsxFilename(response, 'fbo_supplies_import_template.xlsx');
    return { buffer: response.data, filename };
  },

  previewApiImport: async (payload) => {
    const response = await api.post('/fbo-supplies/import/api/preview', payload, {
      timeout: 180000,
    });
    return response.data?.data ?? response.data;
  },

  previewExcelImport: async (file) => {
    const form = new FormData();
    form.append('file', file);
    const response = await api.post('/fbo-supplies/import/excel/preview', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
    return response.data?.data ?? response.data;
  },

  confirmImport: async (supplies, source = 'api') => {
    const slim = supplies.map((row) => ({
      alreadyImported: row.alreadyImported,
      marketplace: row.marketplace,
      name: row.name,
      readyAt: row.readyAt,
      marketplaceWarehouseName: row.marketplaceWarehouseName,
      marketplaceWarehouseId: row.marketplaceWarehouseId,
      shippingCluster: row.shippingCluster,
      placementCluster: row.placementCluster,
      externalShipmentNumber: row.externalShipmentNumber,
      externalSupplyId: row.externalSupplyId,
      externalOrderId: row.externalOrderId,
      ozonPreviewOnly: row.ozonPreviewOnly,
      wbPreviewOnly: row.wbPreviewOnly,
      deductionWarehouseId: row.deductionWarehouseId,
      organizationId: row.organizationId,
      deductStock: row.deductStock,
      status: row.status,
      source: row.source,
      items: (row.items || []).map((it) => ({
        productId: it.productId,
        quantity: it.quantity,
        barcode: it.barcode,
        sku: it.sku,
        mpOfferId: it.mpOfferId,
        mpProductId: it.mpProductId,
        name: it.name,
        placementZone: it.placementZone,
        ozonTags: it.ozonTags,
      })),
    }));
    const response = await api.post(
      '/fbo-supplies/import/confirm',
      { supplies: slim, source },
      { timeout: 300000 }
    );
    return response.data?.data ?? response.data;
  },

  downloadPackingExcel: async (id) => {
    const response = await api.get(`/fbo-supplies/${id}/packing/export/excel`, {
      params: { _: Date.now() },
      responseType: 'arraybuffer',
    });
    const cd = String(
      response.headers?.['content-disposition'] ?? response.headers?.['Content-Disposition'] ?? ''
    );
    let filename = `fbo_packing_${id}.xlsx`;
    const utf8m = cd.match(/filename\*\s*=\s*UTF-8''([^;\s]+)/i);
    if (utf8m) {
      try {
        filename = decodeURIComponent(utf8m[1].trim());
      } catch {
        filename = utf8m[1].trim();
      }
    } else {
      const quoted = cd.match(/filename\s*=\s*"([^"]+)"/i);
      if (quoted) filename = quoted[1];
    }
    return { buffer: response.data, filename };
  },

  updatePackingContent: async (supplyId, contentId, payload) => {
    const response = await api.patch(
      `/fbo-supplies/${supplyId}/packing/contents/${contentId}`,
      payload
    );
    return response.data?.data ?? response.data;
  },

  getPacking: async (id, { includeOzonMeta = true } = {}) => {
    const params = {
      // Антикэш: иначе после Ctrl+F5 браузер/прокси мог отдать старый список ГМ.
      _t: Date.now(),
      ...(includeOzonMeta === false ? { includeOzonMeta: '0' } : {}),
    };
    const response = await api.get(`/fbo-supplies/${id}/packing`, {
      params,
      headers: {
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        Pragma: 'no-cache',
      },
    });
    return response.data?.data ?? response.data;
  },

  getCollect: async (id, { resetPartialProgress = false } = {}) => {
    const response = await api.get(`/fbo-supplies/${id}/collect`, {
      params: resetPartialProgress ? { resetPartialProgress: '1' } : undefined,
    });
    return response.data?.data ?? response.data;
  },

  collectScan: async (id, { barcode, allowOverage } = {}) => {
    const response = await api.post(`/fbo-supplies/${id}/collect/scan`, {
      barcode,
      ...(allowOverage === true ? { allowOverage: true } : {}),
    });
    return response.data?.data ?? response.data;
  },

  /** Экспресс: ГМ / товар → приёмка из выбранной закупки + сборка + упаковка. */
  expressScan: async (
    id,
    { barcode, activeCargoUnitId, scanMode, allowOverage, allowReceive, purchaseId, expressMode } = {}
  ) => {
    const response = await api.post(`/fbo-supplies/${id}/express/scan`, {
      barcode,
      activeCargoUnitId: activeCargoUnitId ?? null,
      ...(scanMode ? { scanMode } : {}),
      ...(allowOverage === true ? { allowOverage: true } : {}),
      ...(allowReceive === false ? { allowReceive: false } : {}),
      ...(purchaseId != null && Number(purchaseId) > 0 ? { purchaseId: Number(purchaseId) } : {}),
      ...(expressMode ? { expressMode } : {}),
    });
    return response.data?.data ?? response.data;
  },

  syncOzonPlacementZones: async (id) => {
    const response = await api.post(`/fbo-supplies/${id}/sync-ozon-placement-zones`);
    return response.data?.data ?? response.data;
  },

  syncMarketplaceStatus: async (id) => {
    const response = await api.post(`/fbo-supplies/${id}/sync-marketplace-status`, {}, { timeout: 120000 });
    return response.data?.data ?? response.data;
  },

  createOzonCargoUnits: async (id, { count = 1, cargoKind = 'box' } = {}) => {
    const response = await api.post(
      `/fbo-supplies/${id}/packing/ozon-cargoes/create`,
      { count, cargoKind },
      { timeout: 180000 }
    );
    return response.data?.data ?? response.data;
  },

  syncOzonCargoUnits: async (id) => {
    const response = await api.post(
      `/fbo-supplies/${id}/packing/ozon-cargoes/sync`,
      {},
      { timeout: 120000 }
    );
    return response.data?.data ?? response.data;
  },

  createOzonTransportCargoes: async (id, { count = 1 } = {}) => {
    const response = await api.post(
      `/fbo-supplies/${id}/packing/ozon-transport-cargoes/create`,
      { count },
      { timeout: 180000 }
    );
    return response.data?.data ?? response.data;
  },

  bindOzonTransportCargoes: async (id, payload = {}) => {
    const response = await api.post(
      `/fbo-supplies/${id}/packing/ozon-transport-cargoes/bind`,
      payload,
      { timeout: 180000 }
    );
    return response.data?.data ?? response.data;
  },

  downloadTransportCargoLabels: async (id, transportCargoIds) => {
    const ids = (transportCargoIds || []).filter(Boolean).join(',');
    try {
      const response = await api.get(`/fbo-supplies/${id}/packing/ozon-transport-cargoes/labels`, {
        params: { transportCargoIds: ids },
        responseType: 'arraybuffer',
        timeout: 180000,
      });
      return response.data;
    } catch (e) {
      throw new Error(parseApiErrorPayload(e, 'Не удалось скачать этикетки ТГМ'));
    }
  },

  /** Печать этикеток ТГМ на принтер «Стикеры грузомест (ТГМ)». */
  printTransportCargoLabels: async (id, transportCargoIds, { printHelperUrl } = {}) => {
    const buffer = await fboSuppliesApi.downloadTransportCargoLabels(id, transportCargoIds);
    return printPdfBuffer(buffer, {
      kind: 'cargo',
      filename: `transport-cargo-labels-${id}.pdf`,
      printHelperUrl,
      orderId: `tgm-${id}`,
    });
  },

  downloadCargoLabels: async (id, cargoIds, { refresh = false } = {}) => {
    const ids = (cargoIds || []).filter(Boolean).join(',');
    try {
      const response = await api.get(`/fbo-supplies/${id}/packing/cargo-labels`, {
        params: { cargoIds: ids, ...(refresh ? { refresh: '1' } : {}) },
        responseType: 'arraybuffer',
        timeout: 180000,
      });
      return response.data;
    } catch (e) {
      throw new Error(parseApiErrorPayload(e, 'Не удалось скачать этикетки грузомест'));
    }
  },

  /**
   * По одной этикетке на задание: общий PDF из нескольких страниц термопринтер
   * печатает только первой страницей, а одинаковое имя файла перепечатывает её снова.
   * @param {string|number} id
   * @param {Array<string|number>} cargoIds
   * @param {{ refresh?: boolean, kind?: string, marketplace?: string, printHelperUrl?: string }} [opts]
   */
  printCargoLabels: async (
    id,
    cargoIds,
    { refresh = false, kind = 'box', marketplace, printHelperUrl } = {}
  ) => {
    const mp = String(marketplace || '').trim().toLowerCase();
    if (mp === 'ym' || mp === 'yandex' || mp === 'yandex_market') {
      return fboSuppliesApi.printYmCargoLabels(id, { printHelperUrl, cargoIds });
    }
    const ids = [...new Set((cargoIds || []).map((x) => String(x).trim()).filter(Boolean))];
    let printKind = String(kind || 'box').trim();
    if (printKind === 'box') {
      printKind = fboBoxPrintKind(marketplace);
    } else if (printKind !== 'pallet' && printKind !== 'cargo' && !/^box_/.test(printKind)) {
      printKind = fboBoxPrintKind(marketplace);
    }
    const jobs = ids.length ? ids : [''];
    let last = null;
    for (let i = 0; i < jobs.length; i++) {
      const cargoId = jobs[i];
      let buffer;
      try {
        const response = await api.get(`/fbo-supplies/${id}/packing/cargo-labels`, {
          params: {
            cargoIds: cargoId,
            ...(refresh ? { refresh: '1' } : {}),
          },
          responseType: 'arraybuffer',
          timeout: 180000,
        });
        buffer = response.data;
      } catch (e) {
        throw new Error(parseApiErrorPayload(e, 'Не удалось получить этикетки грузомест'));
      }
      const tail = String(cargoId).replace(/[^a-zA-Z0-9]/g, '').slice(-10);
      last = await printPdfBuffer(buffer, {
        kind: printKind,
        filename: `cargo-${id}-${tail || i}.pdf`,
        printHelperUrl,
        orderId: `${Date.now().toString(36)}-${printKind}-${id}-${tail || i}`.slice(0, 78),
      });
      if (i < jobs.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
    return last;
  },

  syncYmCargoUnits: async (id) => {
    const response = await api.post(
      `/fbo-supplies/${id}/packing/ym-cargoes/sync`,
      {},
      { timeout: 180000 }
    );
    return response.data?.data ?? response.data;
  },

  createYmInternalCargoUnit: async (id) => {
    const response = await api.post(`/fbo-supplies/${id}/packing/ym-cargoes/create`, {}, { timeout: 60000 });
    return response.data?.data ?? response.data;
  },

  printYmInternalCargoLabels: async (id, cargoIds, { printHelperUrl } = {}) => {
    const codes = [...new Set((cargoIds || []).map((value) => String(value || '').trim()).filter(Boolean))];
    if (!codes.length) {
      throw new Error('Укажите грузоместо для внутренней этикетки');
    }
    let last = null;
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      let buffer;
      try {
        const response = await api.get(`/fbo-supplies/${id}/packing/ym-internal-cargo-labels`, {
          params: { cargoIds: code },
          responseType: 'arraybuffer',
          timeout: 60000,
        });
        buffer = response.data;
      } catch (e) {
        throw new Error(parseApiErrorPayload(e, 'Не удалось получить внутреннюю этикетку грузоместа'));
      }
      const tail = code.replace(/[^a-zA-Z0-9]/g, '').slice(-10);
      if (!canReachPrintHelper(printHelperUrl)) {
        last = await openPdfForPrint(buffer, `ym-internal-cargo-${id}-${tail || i}.pdf`);
      } else {
        last = await printPdfBuffer(buffer, {
          kind: 'product',
          filename: `ym-internal-cargo-${id}-${tail || i}.pdf`,
          printHelperUrl,
          orderId: `ym-int-${id}-${tail || i}-${Date.now().toString(36)}`.slice(0, 78),
        });
      }
      if (i < codes.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
    return { ...(last || {}), count: codes.length };
  },

  printYmCargoLabels: async (id, { printHelperUrl, barcode, cargoIds } = {}) => {
    const codes = [
      ...new Set(
        [barcode, ...(cargoIds || [])]
          .map((value) => String(value || '').trim())
          .filter(Boolean)
      ),
    ];
    if (!codes.length) {
      throw new Error('Укажите грузоместо для печати ярлыка');
    }

    const fetchLabels = async (params) => {
      try {
        return await api.get(`/fbo-supplies/${id}/packing/ym-cargo-labels`, {
          params,
          responseType: 'arraybuffer',
          timeout: 180000,
        });
      } catch (e) {
        throw new Error(parseApiErrorPayload(e, 'Не удалось получить ярлык грузоместа из Маркета'));
      }
    };

    let last = null;
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      const response = await fetchLabels({ thermal: '1', barcode: code });
      const tail = code.replace(/[^a-zA-Z0-9]/g, '').slice(-10);
      if (!canReachPrintHelper(printHelperUrl)) {
        last = await openPdfForPrint(response.data, `ym-cargo-label-${id}-${tail || i}.pdf`);
      } else {
        last = await printPdfBuffer(response.data, {
          kind: 'box_ym',
          filename: `ym-cargo-label-${id}-${tail || i}.pdf`,
          printHelperUrl,
          orderId: `ym-cargo-${id}-${tail || i}-${Date.now().toString(36)}`.slice(0, 78),
        });
      }
      if (i < codes.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
    return { ...(last || {}), count: codes.length };
  },

  syncMarketplaceContent: async (id) => {
    const response = await api.post(`/fbo-supplies/${id}/sync-marketplace-content`, {}, { timeout: 180000 });
    return response.data?.data ?? response.data;
  },

  pullMarketplaceContent: async (id) => {
    const response = await api.post(
      `/fbo-supplies/${id}/pull-marketplace-content`,
      {},
      { timeout: 300000 }
    );
    return response.data?.data ?? response.data;
  },

  getReturn: async (id) => {
    const response = await api.get(`/fbo-supplies/${id}/return`);
    return response.data?.data ?? response.data;
  },

  returnScan: async (id, { barcode } = {}) => {
    const response = await api.post(`/fbo-supplies/${id}/return/scan`, { barcode });
    return response.data?.data ?? response.data;
  },

  reactivate: async (id, { externalShipmentNumber, externalSupplyId } = {}) => {
    const response = await api.post(`/fbo-supplies/${id}/reactivate`, {
      externalShipmentNumber,
      ...(externalSupplyId !== undefined ? { externalSupplyId } : {}),
    });
    return response.data?.data ?? response.data;
  },

  assignReturnLabel: async (id, { fromBarcode, toBarcode, cargoUnitId } = {}) => {
    const response = await api.post(`/fbo-supplies/${id}/return/assign-label`, {
      fromBarcode,
      toBarcode,
      ...(cargoUnitId != null ? { cargoUnitId } : {}),
    });
    return response.data?.data ?? response.data;
  },

  packingScan: async (id, { barcode, activeCargoUnitId, scanMode, allowOverage } = {}) => {
    const response = await api.post(`/fbo-supplies/${id}/packing/scan`, {
      barcode,
      activeCargoUnitId: activeCargoUnitId ?? null,
      ...(scanMode ? { scanMode } : {}),
      ...(allowOverage === true ? { allowOverage: true } : {}),
    });
    return response.data?.data ?? response.data;
  },

  packingScanRemove: async (id, { barcode, activeCargoUnitId, revertCollect } = {}) => {
    const response = await api.post(`/fbo-supplies/${id}/packing/scan-remove`, {
      barcode,
      activeCargoUnitId: activeCargoUnitId ?? null,
      ...(revertCollect === true ? { revertCollect: true } : {}),
    });
    return response.data?.data ?? response.data;
  },

  updateCargoUnit: async (supplyId, cargoUnitId, patch) => {
    const response = await api.patch(
      `/fbo-supplies/${supplyId}/packing/cargo-units/${cargoUnitId}`,
      patch
    );
    return response.data?.data ?? response.data;
  },

  deleteCargoUnit: async (supplyId, cargoUnitId) => {
    const response = await api.delete(
      `/fbo-supplies/${supplyId}/packing/cargo-units/${cargoUnitId}`
    );
    return response.data?.data ?? response.data;
  },
};

import api from './api';

export const edoApi = {
  getConnection: async (operator) => {
    const response = await api.get(`/edo/connections/${operator}`);
    return response.data?.data ?? response.data;
  },

  saveConnection: async (operator, config) => {
    const response = await api.put(`/edo/connections/${operator}`, config);
    return response.data?.data ?? response.data;
  },

  testConnection: async (operator) => {
    const response = await api.post(`/edo/connections/${operator}/test`, {});
    return response.data?.data ?? response.data;
  },

  sync: async (operator) => {
    const url = operator ? `/edo/connections/${operator}/sync` : '/edo/sync';
    const response = await api.post(url, {});
    return response.data?.data ?? response.data;
  },

  listDocuments: async (params = {}) => {
    const response = await api.get('/edo/documents', { params });
    return response.data?.data ?? response.data;
  },

  getDocument: async (id) => {
    const response = await api.get(`/edo/documents/${id}`);
    return response.data?.data ?? response.data;
  },

  downloadFile: async (id, kind) => {
    const response = await api.get(`/edo/documents/${id}/file`, {
      params: { kind },
      responseType: 'blob',
    });
    return response.data;
  },

  linkSupplier: async (id, body) => {
    const response = await api.post(`/edo/documents/${id}/supplier`, body);
    return response.data?.data ?? response.data;
  },

  linkPurchase: async (id, purchaseId) => {
    const response = await api.post(`/edo/documents/${id}/purchase`, { purchaseId });
    return response.data?.data ?? response.data;
  },

  draftPurchase: async (id, warehouseId) => {
    const response = await api.post(`/edo/documents/${id}/draft-purchase`, { warehouseId });
    return response.data?.data ?? response.data;
  },

  importCis: async (id) => {
    const response = await api.post(`/edo/documents/${id}/cis`, {});
    return response.data?.data ?? response.data;
  },

  openPurchases: async (supplierId) => {
    const response = await api.get('/edo/open-purchases', {
      params: supplierId ? { supplierId } : {},
    });
    return response.data?.data ?? response.data;
  },
};

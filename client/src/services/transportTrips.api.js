import api from './api';

function unwrap(response) {
  return response.data?.data ?? null;
}

export const transportTripsApi = {
  catalogs: async () => unwrap(await api.get('/transport-trips/catalogs')),
  list: async (params = {}) => unwrap(await api.get('/transport-trips', { params })) || [],
  getById: async (id) => unwrap(await api.get(`/transport-trips/${encodeURIComponent(id)}`)),
  create: async (body) => unwrap(await api.post('/transport-trips', body)),
  update: async (id, body) => unwrap(await api.put(`/transport-trips/${encodeURIComponent(id)}`, body)),
  cancel: async (id) => unwrap(await api.post(`/transport-trips/${encodeURIComponent(id)}/cancel`)),
  prefill: async (sourceType, sourceId) =>
    unwrap(await api.get('/transport-trips/prefill', { params: { sourceType, sourceId } })),
  bySource: async (sourceType, sourceId) =>
    unwrap(await api.get('/transport-trips/by-source', { params: { sourceType, sourceId } })),
  listCarriers: async (params = {}) => unwrap(await api.get('/transport-trips/carriers', { params })) || [],
  createCarrier: async (body) => unwrap(await api.post('/transport-trips/carriers', body)),
  updateCarrier: async (id, body) =>
    unwrap(await api.put(`/transport-trips/carriers/${encodeURIComponent(id)}`, body)),
};

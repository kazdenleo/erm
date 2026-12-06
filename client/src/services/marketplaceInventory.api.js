import api from './api';

export const marketplaceInventoryApi = {
  /** @returns {Promise<{ ok?: boolean, data?: unknown[], comparisonNote?: string, mpApiDiagnostics?: Record<string, unknown> }>} */
  getSummary: async () => {
    const r = await api.get('/marketplace-inventory/summary');
    return r.data && typeof r.data === 'object' ? r.data : { data: r.data };
  },

  /** После обновления в ответе бывает mpApiDiagnostics — срез полей из API МП. */
  runNow: async () => {
    const r = await api.post('/marketplace-inventory/run-now', {});
    return r.data && typeof r.data === 'object' ? r.data : { data: r.data };
  },

  /** Подробный отчёт: товар × маркетплейс по последнему снимку. */
  getStockReport: async ({ marketplace = 'all', q = '', match = 'all' } = {}) => {
    const params = new URLSearchParams();
    if (marketplace && marketplace !== 'all') params.set('marketplace', marketplace);
    if (q) params.set('q', q);
    if (match && match !== 'all') params.set('match', match);
    const qs = params.toString();
    const r = await api.get(`/marketplace-inventory/stock-report${qs ? `?${qs}` : ''}`);
    return r.data && typeof r.data === 'object' ? r.data : { rows: [] };
  },
};


/**
 * Операционные новости маркетплейсов для пользователей аккаунта (тарифы / условия).
 */

import api from './api.js';

export const marketplaceNewsApi = {
  async list({ limit = 50, offset = 0, source, unreadOnly } = {}) {
    const response = await api.get('/marketplace-news', {
      params: {
        limit,
        offset,
        ...(source ? { source } : {}),
        ...(unreadOnly ? { unread: '1' } : {}),
      },
    });
    return response.data;
  },

  async get(id) {
    const response = await api.get(`/marketplace-news/${id}`);
    return response.data;
  },

  async getSettings() {
    const response = await api.get('/marketplace-news/settings');
    return response.data;
  },

  async updateSettings(payload) {
    const response = await api.put('/marketplace-news/settings', payload);
    return response.data;
  },

  async markRead(id) {
    const response = await api.post(`/marketplace-news/${id}/read`);
    return response.data;
  },

  async markAllRead({ source } = {}) {
    const response = await api.post('/marketplace-news/read-all', {
      ...(source ? { source } : {}),
    });
    return response.data;
  },
};

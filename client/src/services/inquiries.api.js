/**
 * Обращения в поддержку
 */

import api from './api.js';

export const inquiriesApi = {
  async list(params = {}) {
    const response = await api.get('/inquiries', { params });
    return response.data;
  },

  async summary(params = {}) {
    const response = await api.get('/inquiries/summary', { params });
    return response.data;
  },

  async getById(id) {
    const response = await api.get(`/inquiries/${id}`);
    return response.data;
  },

  async create(formData) {
    const response = await api.post('/inquiries', formData);
    return response.data;
  },

  async updateStatus(id, status) {
    const response = await api.patch(`/inquiries/${id}`, { status });
    return response.data;
  },

  async reply(id, { reply, status } = {}) {
    const body = { reply };
    if (status != null && status !== '') body.status = status;
    const response = await api.post(`/inquiries/${id}/reply`, body);
    return response.data;
  },

  /** Сообщение пользователя в переписке. */
  async addMessage(id, { body } = {}) {
    const response = await api.post(`/inquiries/${id}/messages`, { body });
    return response.data;
  },
};

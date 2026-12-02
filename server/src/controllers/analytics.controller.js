import { trackFunnelEvent, getFunnelDashboard } from '../services/siteFunnel.service.js';
import { isAllowedFunnelEvent } from '../repositories/siteFunnel.repository.pg.js';

function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf.trim()) return xf.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || null;
}

class AnalyticsController {
  async trackPublic(req, res, next) {
    try {
      const eventName = String(req.body?.event || req.body?.eventName || '').trim();
      if (!isAllowedFunnelEvent(eventName)) {
        return res.status(400).json({ ok: false, message: 'Неизвестное событие' });
      }
      // Серверные «успехи» не принимаем с клиента — только свои хуки.
      if (eventName === 'payment_success' || eventName === 'demo_submit') {
        return res.status(400).json({ ok: false, message: 'Событие только серверное' });
      }
      await trackFunnelEvent({
        eventName,
        path: req.body?.path || req.headers.referer || null,
        sessionId: req.body?.sessionId || req.body?.session_id || null,
        meta: req.body?.meta && typeof req.body.meta === 'object' ? req.body.meta : {},
        ip: clientIp(req),
        userAgent: req.headers['user-agent'] || null,
        profileId: req.user?.profileId ?? req.user?.profile_id ?? null,
      });
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  }

  async funnelDashboard(req, res, next) {
    try {
      const days = Number(req.query.days) || 30;
      const data = await getFunnelDashboard({ days });
      return res.status(200).json({ ok: true, data });
    } catch (error) {
      return next(error);
    }
  }
}

export default new AnalyticsController();

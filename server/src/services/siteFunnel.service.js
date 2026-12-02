/**
 * Воронка сайта: визиты + демо + продажи (свои события + сводка по profiles).
 */
import siteFunnelRepo from '../repositories/siteFunnel.repository.pg.js';
import repositoryFactory from '../config/repository-factory.js';
import { resolveSubscription } from '../utils/profileSubscription.js';
import { DEMO_PLAN_CODE, PROMO_SEATS_TOTAL } from '../constants/subscriptionPlans.js';
import * as requestsRepo from '../repositories/subscriptionRequests.repository.pg.js';
import logger from '../utils/logger.js';

export async function trackFunnelEvent(input = {}) {
  try {
    return await siteFunnelRepo.insert(input);
  } catch (e) {
    // Таблица может ещё не быть накатана — не ломаем UX.
    if (e?.code === '42P01') {
      logger.warn?.('[funnel] table site_funnel_events missing — run migration 261');
      return null;
    }
    throw e;
  }
}

function sinceDays(days) {
  const d = Math.min(90, Math.max(1, Number(days) || 30));
  return new Date(Date.now() - d * 86400000).toISOString();
}

export async function getFunnelDashboard({ days = 30 } = {}) {
  const since = sinceDays(days);
  let eventCounts = {};
  let landingDaily = [];
  let landingSessions = 0;
  let demoSessions = 0;
  try {
    eventCounts = await siteFunnelRepo.countByEventSince(since);
    landingDaily = await siteFunnelRepo.dailyLandingViews(Math.min(Number(days) || 30, 30));
    landingSessions = await siteFunnelRepo.uniqueSessions('landing_view', since);
    demoSessions = await siteFunnelRepo.uniqueSessions('demo_open', since);
  } catch (e) {
    if (e?.code !== '42P01') throw e;
  }

  const profilesRepo = repositoryFactory.getProfilesRepository();
  const profiles = (await profilesRepo.findAll()) || [];

  let demoPlans = 0;
  let freeTrial = 0;
  let activePaid = 0;
  let pastDue = 0;
  let suspended = 0;
  let createdInPeriod = 0;
  const sinceMs = new Date(since).getTime();

  for (const p of profiles) {
    const created = p.created_at ? new Date(p.created_at).getTime() : NaN;
    if (Number.isFinite(created) && created >= sinceMs) createdInPeriod += 1;

    const plan = String(p.plan_code || p.planCode || '').toLowerCase();
    const sub = resolveSubscription(p);
    if (plan === DEMO_PLAN_CODE) demoPlans += 1;
    if (sub.status === 'trial') freeTrial += 1;
    else if (sub.status === 'active') activePaid += 1;
    else if (sub.status === 'past_due') pastDue += 1;
    else if (sub.status === 'suspended') suspended += 1;
  }

  let pendingRequests = 0;
  let approvedInPeriod = 0;
  try {
    const pending = await requestsRepo.listAll({ status: 'pending', limit: 200 });
    pendingRequests = pending.length;
    const approved = await requestsRepo.listAll({ status: 'approved', limit: 200 });
    approvedInPeriod = approved.filter((r) => {
      const t = r.updated_at || r.created_at;
      const ms = t ? new Date(t).getTime() : NaN;
      return Number.isFinite(ms) && ms >= sinceMs;
    }).length;
  } catch {
    /* таблица заявок может отсутствовать на старых стендах */
  }

  const landingViews = eventCounts.landing_view || 0;
  const demoOpens = eventCounts.demo_open || 0;
  const demoSubmits = eventCounts.demo_submit || 0;
  const pricingViews = eventCounts.pricing_view || 0;
  const checkouts = eventCounts.checkout_start || 0;
  const payments = eventCounts.payment_success || 0;
  const subRequests = eventCounts.subscription_request || 0;

  const pct = (num, den) => (den > 0 ? Math.round((1000 * num) / den) / 10 : 0);

  return {
    days: Number(days) || 30,
    since,
    metrikaId: String(process.env.YANDEX_METRIKA_ID || '').trim() || null,
    traffic: {
      landingViews,
      landingSessions,
      demoOpens,
      demoSessions,
      pricingViews,
      dailyLandingViews: landingDaily,
    },
    funnel: [
      { id: 'landing', label: 'Заходы на лендинг', value: landingViews, rate: 100 },
      {
        id: 'demo_open',
        label: 'Открыли демо',
        value: demoOpens,
        rate: pct(demoOpens, landingViews),
      },
      {
        id: 'demo_submit',
        label: 'Создали демо-кабинет',
        value: demoSubmits,
        rate: pct(demoSubmits, demoOpens || landingViews),
      },
      {
        id: 'pricing',
        label: 'Смотрели тарифы',
        value: pricingViews,
        rate: pct(pricingViews, demoSubmits || landingViews),
      },
      {
        id: 'intent',
        label: 'Заявка / checkout',
        value: checkouts + subRequests,
        rate: pct(checkouts + subRequests, pricingViews || demoSubmits || landingViews),
      },
      {
        id: 'paid',
        label: 'Оплаты',
        value: payments + approvedInPeriod,
        rate: pct(payments + approvedInPeriod, checkouts + subRequests || pricingViews),
      },
    ],
    accounts: {
      total: profiles.length,
      createdInPeriod,
      demoPlans,
      freeTrial,
      activePaid,
      pastDue,
      suspended,
      pendingRequests,
      approvedInPeriod,
      promoSeatsTotal: PROMO_SEATS_TOTAL,
      promoSeatsLeft: Math.max(0, PROMO_SEATS_TOTAL - profiles.length),
    },
  };
}

export default { trackFunnelEvent, getFunnelDashboard };

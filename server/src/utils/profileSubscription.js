/**
 * Подписка аккаунта: статус, пробный период, доступ к записи.
 */

import {
  TRIAL_DAYS,
  TRIAL_PLAN_CODE,
  PROMO_FREE_DAYS,
  PROMO_FREE_MONTHS,
  PROMO_SEATS_TOTAL,
  getSubscriptionPlan,
  planFeatureFlagsForProfile,
  restrictedFeatureFlags,
} from '../constants/subscriptionPlans.js';
import repositoryFactory from '../config/repository-factory.js';
import { clearProfileFeatureFlagsCache } from './profileFeatureFlags.js';
import logger from './logger.js';

export function computeTrialEndsAt(fromDate = new Date(), days = TRIAL_DAYS) {
  const d = new Date(fromDate);
  const n = Number(days);
  d.setUTCDate(d.getUTCDate() + (Number.isFinite(n) && n > 0 ? n : TRIAL_DAYS));
  return d;
}

/**
 * Сводка акции лендинга.
 * Места = PROMO_SEATS_TOTAL − число зарегистрированных кабинетов (profiles).
 * Модель: мгновенное демо → 14 дней бесплатно; для первых N — 2 месяца.
 */
export async function getLandingPromoSummary() {
  const profilesRepo = repositoryFactory.getProfilesRepository();
  const registeredCount =
    typeof profilesRepo.countAll === 'function'
      ? await profilesRepo.countAll()
      : 0;
  const seatsLeft = Math.max(0, PROMO_SEATS_TOTAL - registeredCount);
  return {
    trialDays: TRIAL_DAYS,
    freeDays: TRIAL_DAYS,
    demoDays: TRIAL_DAYS,
    promo: {
      active: seatsLeft > 0,
      freeMonths: PROMO_FREE_MONTHS,
      freeDays: PROMO_FREE_DAYS,
      seatsTotal: PROMO_SEATS_TOTAL,
      registeredCount,
      seatsLeft,
      title: `Бесплатный доступ на ${PROMO_FREE_MONTHS} месяца`,
      subtitle: `Для первых ${PROMO_SEATS_TOTAL} кабинетов — 2 месяца; иначе 14 дней после демо`,
    },
  };
}

/** Длительность бесплатного доступа: акция 2 мес. или 14 дней. */
export async function resolveNewAccountTrialDays() {
  const summary = await getLandingPromoSummary();
  if (summary.promo.active) return summary.promo.freeDays;
  return TRIAL_DAYS;
}

export function normalizeSubscriptionStatus(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase();
  if (s === 'trial' || s === 'active' || s === 'past_due' || s === 'suspended') return s;
  return 'active';
}

/**
 * Эффективный статус с учётом истечения trial / subscription_ends_at.
 * Не пишет в БД — только вычисление.
 */
export function resolveSubscription(profile) {
  if (!profile) {
    return {
      status: 'suspended',
      planCode: null,
      plan: null,
      trialEndsAt: null,
      subscriptionEndsAt: null,
      effectivePlanCode: null,
      writeAllowed: false,
      readAllowed: false,
      reason: 'no_profile',
    };
  }

  let status = normalizeSubscriptionStatus(
    profile.subscription_status ?? profile.subscriptionStatus
  );
  const planCodeRaw = profile.plan_code ?? profile.planCode ?? null;
  const planCode =
    planCodeRaw != null && String(planCodeRaw).trim() !== ''
      ? String(planCodeRaw).trim().toLowerCase()
      : null;
  const trialEndsAt = profile.trial_ends_at ?? profile.trialEndsAt ?? null;
  const subscriptionEndsAt =
    profile.subscription_ends_at ?? profile.subscriptionEndsAt ?? null;
  const now = Date.now();

  if (status === 'trial' && trialEndsAt) {
    const end = new Date(trialEndsAt).getTime();
    if (Number.isFinite(end) && end < now) {
      status = 'past_due';
    }
  }

  if (status === 'active' && subscriptionEndsAt) {
    const end = new Date(subscriptionEndsAt).getTime();
    if (Number.isFinite(end) && end < now) {
      status = 'past_due';
    }
  }

  const effectivePlanCode =
    status === 'trial' ? planCode || TRIAL_PLAN_CODE : planCode;
  const plan = getSubscriptionPlan(effectivePlanCode);

  const writeAllowed = status === 'trial' || status === 'active';
  const readAllowed = status !== 'suspended';

  return {
    status,
    planCode,
    plan,
    trialEndsAt: trialEndsAt ? new Date(trialEndsAt).toISOString() : null,
    subscriptionEndsAt: subscriptionEndsAt
      ? new Date(subscriptionEndsAt).toISOString()
      : null,
    effectivePlanCode,
    writeAllowed,
    readAllowed,
    reason: writeAllowed ? null : status,
  };
}

/** Поля для /auth/me и UI. */
export function subscriptionPayloadForClient(profile) {
  const sub = resolveSubscription(profile);
  return {
    status: sub.status,
    planCode: sub.planCode,
    effectivePlanCode: sub.effectivePlanCode,
    planName: sub.plan?.name ?? null,
    trialEndsAt: sub.trialEndsAt,
    subscriptionEndsAt: sub.subscriptionEndsAt,
    writeAllowed: sub.writeAllowed,
    readAllowed: sub.readAllowed,
    features: sub.plan?.features ?? null,
    limits: sub.plan
      ? {
          maxUsers: sub.plan.maxUsers,
          maxOrganizations: sub.plan.maxOrganizations,
          maxMpCabinets: sub.plan.maxMpCabinets,
          maxProducts: sub.plan.maxProducts,
        }
      : null,
    trialDays: TRIAL_DAYS,
  };
}

/**
 * Значения для INSERT нового аккаунта (self-serve trial).
 * @param {{ days?: number }} [opts]
 */
export function newAccountTrialFields(opts = {}) {
  const days = opts.days != null ? Number(opts.days) : TRIAL_DAYS;
  const planCode =
    opts.planCode != null && String(opts.planCode).trim()
      ? String(opts.planCode).trim().toLowerCase()
      : TRIAL_PLAN_CODE;
  const trialEndsAt = computeTrialEndsAt(new Date(), days);
  const flags = planFeatureFlagsForProfile(planCode);
  return {
    subscription_status: 'trial',
    plan_code: getSubscriptionPlan(planCode) ? planCode : TRIAL_PLAN_CODE,
    trial_ends_at: trialEndsAt.toISOString(),
    subscription_ends_at: null,
    trialDays: Number.isFinite(days) && days > 0 ? days : TRIAL_DAYS,
    ...flags,
  };
}

/**
 * Обновление подписки платформенным админом.
 * @returns {object} поля для profiles.update
 */
export function buildSubscriptionUpdatePayload({
  status,
  planCode,
  trialEndsAt,
  subscriptionEndsAt,
  applyFeatureFlags = true,
} = {}) {
  const out = {};
  if (status !== undefined) {
    out.subscription_status = normalizeSubscriptionStatus(status);
  }
  if (planCode !== undefined) {
    const code =
      planCode == null || String(planCode).trim() === ''
        ? null
        : String(planCode).trim().toLowerCase();
    if (code && !getSubscriptionPlan(code)) {
      const err = new Error('Неизвестный тариф (start, business, pro)');
      err.statusCode = 400;
      throw err;
    }
    out.plan_code = code;
  }
  if (trialEndsAt !== undefined) {
    out.trial_ends_at =
      trialEndsAt == null || trialEndsAt === ''
        ? null
        : new Date(trialEndsAt).toISOString();
  }
  if (subscriptionEndsAt !== undefined) {
    out.subscription_ends_at =
      subscriptionEndsAt == null || subscriptionEndsAt === ''
        ? null
        : new Date(subscriptionEndsAt).toISOString();
  }

  const codeForFlags = out.plan_code !== undefined ? out.plan_code : planCode;
  if (
    applyFeatureFlags &&
    codeForFlags &&
    getSubscriptionPlan(codeForFlags) &&
    (out.subscription_status === 'active' ||
      out.subscription_status === 'trial' ||
      status === undefined)
  ) {
    Object.assign(out, planFeatureFlagsForProfile(codeForFlags));
  }
  return out;
}

/**
 * Если trial/подписка истекли по дате, а в БД ещё trial/active —
 * пишем past_due и урезаем модули (один раз на профиль, идемпотентно).
 */
export async function syncExpiredSubscriptionState(profile) {
  if (!profile?.id) return profile;
  const sub = resolveSubscription(profile);
  const dbStatus = normalizeSubscriptionStatus(
    profile.subscription_status ?? profile.subscriptionStatus
  );
  const needsStatus =
    (sub.status === 'past_due' || sub.status === 'suspended') &&
    dbStatus !== sub.status &&
    (dbStatus === 'trial' || dbStatus === 'active');
  const flagsOn =
    profile.kits_enabled !== false ||
    profile.production_enabled === true ||
    profile.fbo_enabled === true ||
    profile.pricing_strategies_enabled !== false;
  const needsRestrict =
    (sub.status === 'past_due' || sub.status === 'suspended') && flagsOn;

  if (!needsStatus && !needsRestrict) return profile;

  try {
    const repo = repositoryFactory.getProfilesRepository();
    if (!repo) return profile;
    const patch = {
      ...restrictedFeatureFlags(),
    };
    if (needsStatus) {
      patch.subscription_status = sub.status;
    }
    const updated = await repo.update(profile.id, patch);
    clearProfileFeatureFlagsCache(profile.id);
    logger.info('[subscription] synced expired state', {
      profileId: profile.id,
      from: dbStatus,
      to: sub.status,
      restricted: true,
    });
    return updated || { ...profile, ...patch };
  } catch (e) {
    logger.warn('[subscription] sync expired failed', e?.message || e);
    return profile;
  }
}

/** Есть ли у эффективного тарифа feature-ключ (ads, ai, fbo, …). */
export function planHasFeature(subscription, featureKey) {
  if (!subscription?.writeAllowed) return false;
  const f = subscription.plan?.features;
  if (!f || !featureKey) return false;
  return f[featureKey] === true;
}

/** Пути API, доступные при past_due / suspended (чтение сессии, поддержка, биллинг). */
export function isSubscriptionBypassPath(method, urlPath) {
  const m = String(method || 'GET').toUpperCase();
  const path = String(urlPath || '').split('?')[0];
  if (m === 'GET' && path.startsWith('/api/auth/me')) return true;
  if (m === 'POST' && path.startsWith('/api/auth/logout')) return true;
  if (m === 'POST' && path.startsWith('/api/auth/change-password')) return true;
  if (m === 'GET' && path === '/api/users/me') return true;
  if (path.startsWith('/api/billing')) return true;
  if (path.startsWith('/api/inquiries')) return true;
  if (m === 'GET' && (path === '/api/profiles/me' || path.startsWith('/api/profiles/me/'))) {
    return true;
  }
  // Платформа / супер-админ роуты не режем здесь — у admin нет profile или role=admin
  if (path.startsWith('/api/platform')) return true;
  if (path.startsWith('/api/hooks/')) return true;
  return false;
}

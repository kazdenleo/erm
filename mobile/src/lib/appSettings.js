/**
 * Настройки приложения: локально и в аккаунте.
 * При обновлении остаются на телефоне. После переустановки подтягиваются с сервера.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { mobileDeviceApi } from '../api/erp';
import { readItem, writeItem } from './storage';
import { registerPushToken } from './pushNotifications';

const PREFS_SNAP_KEY = 'erm.accountPrefs';

const PREF_KEYS = [
  'organizationId',
  'autoPrintLabel',
  'cameraScanMode',
  'labelPrinter',
  'notifyOrders',
  'notifyReturns',
  'notifyQuestions',
];

let syncTimer = null;
let applying = false;

export function notifyFlag(value) {
  if (value == null || value === '') return true;
  return value === '1' || value === 'true';
}

export async function ensureInstallationId() {
  let id = await readItem('installationId');
  if (id) return id;
  id = globalThis.crypto?.randomUUID?.() || `inst-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  await writeItem('installationId', id, { sync: false });
  return id;
}

export async function collectSettings() {
  const pairs = await Promise.all(PREF_KEYS.map(async (key) => [key, await readItem(key)]));
  const settings = {};
  for (const [key, value] of pairs) {
    if (value != null && value !== '') settings[key] = value;
  }
  return settings;
}

function hasUserPrefs(settings) {
  return PREF_KEYS.some((key) => key !== 'organizationId' && settings[key] != null && settings[key] !== '');
}

export async function applySettings(settings) {
  if (!settings || typeof settings !== 'object') return;
  applying = true;
  try {
    for (const key of PREF_KEYS) {
      const value = settings[key];
      if (value == null || value === '') continue;
      await writeItem(key, value, { sync: false });
    }
  } finally {
    applying = false;
  }
}

/** Если на телефоне ещё нет своих настроек — берём сохранённые в аккаунте. */
export async function restoreAppSettings(userId) {
  if (userId == null || userId === '') return collectSettings();
  const lastUser = await readItem('settingsUserId');
  const sameUser = lastUser != null && String(lastUser) === String(userId);
  const local = await collectSettings();
  if ((sameUser || !lastUser) && hasUserPrefs(local)) {
    await writeItem('settingsUserId', String(userId), { sync: false });
    return local;
  }
  if (lastUser && !sameUser) {
    for (const key of PREF_KEYS) await writeItem(key, null, { sync: false });
  }
  try {
    const data = await mobileDeviceApi.getSettings();
    const remote = data?.settings && typeof data.settings === 'object' ? data.settings : null;
    if (remote && Object.keys(remote).length) await applySettings(remote);
  } catch {
    /* сервер ещё без настроек или нет сети */
  }
  await writeItem('settingsUserId', String(userId), { sync: false });
  return collectSettings();
}

export async function syncAppSettings() {
  if (applying) return;
  const installationId = await ensureInstallationId();
  const settings = await collectSettings();
  let pushToken = null;
  try {
    pushToken = await registerPushToken();
  } catch {
    pushToken = null;
  }
  await mobileDeviceApi.saveDevice({
    installationId,
    pushToken,
    platform: Platform.OS,
    settings,
  });
}

async function readPrefSnaps() {
  try {
    const raw = await AsyncStorage.getItem(PREFS_SNAP_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Снимок настроек аккаунта на этом телефоне — чтобы переключение не ждало сервер. */
export async function snapshotAccountPrefs(userId) {
  if (userId == null || userId === '') return;
  const snaps = await readPrefSnaps();
  snaps[String(userId)] = await collectSettings();
  try {
    await AsyncStorage.setItem(PREFS_SNAP_KEY, JSON.stringify(snaps));
  } catch {
    /* без снимка настройки подтянутся с сервера */
  }
}

async function replaceSettings(settings) {
  applying = true;
  try {
    for (const key of PREF_KEYS) {
      const value = settings?.[key];
      await writeItem(key, value == null || value === '' ? null : value, { sync: false });
    }
  } finally {
    applying = false;
  }
}

/** Если этот аккаунт уже входил с телефона — вернуть его настройки до запроса к серверу. */
export async function prepareIncomingAccount(userId) {
  if (userId == null || userId === '') return false;
  const snap = (await readPrefSnaps())[String(userId)];
  if (!snap || typeof snap !== 'object') return false;
  await replaceSettings(snap);
  await writeItem('settingsUserId', String(userId), { sync: false });
  return true;
}

export function scheduleAppSettingsSync() {
  if (applying) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncAppSettings().catch(() => {});
  }, 700);
}

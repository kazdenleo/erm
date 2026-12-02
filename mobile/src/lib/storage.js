import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

const KEYS = {
  token: 'erm.token',
  server: 'erm.server',
  organizationId: 'erm.organizationId',
  receiptSession: 'erm.receiptSession',
  cargoPurchase: 'erm.cargoPurchase',
  cargoBatch: 'erm.cargoBatch',
  inventorySession: 'erm.inventorySession',
  autoPrintLabel: 'erm.autoPrintLabel',
  labelPrinter: 'erm.labelPrinter',
  /** Камера: continuous | button */
  cameraScanMode: 'erm.cameraScanMode',
  installationId: 'erm.installationId',
  notifyOrders: 'erm.notifyOrders',
  notifyReturns: 'erm.notifyReturns',
  notifyQuestions: 'erm.notifyQuestions',
  settingsUserId: 'erm.settingsUserId',
};

const SYNC_KEYS = new Set([
  'organizationId',
  'autoPrintLabel',
  'labelPrinter',
  'cameraScanMode',
  'notifyOrders',
  'notifyReturns',
  'notifyQuestions',
]);

/**
 * AsyncStorage переживает обновление приложения.
 * Старые значения из SecureStore подхватываются один раз и остаются.
 */
export async function readItem(key) {
  const storageKey = KEYS[key];
  if (!storageKey) return null;
  try {
    const fromAsync = await AsyncStorage.getItem(storageKey);
    if (fromAsync != null) return fromAsync;
  } catch {
    /* дальше пробуем SecureStore */
  }
  try {
    const fromSecure = await SecureStore.getItemAsync(storageKey);
    if (fromSecure != null) {
      AsyncStorage.setItem(storageKey, fromSecure).catch(() => {});
      return fromSecure;
    }
  } catch {
    /* хранилище недоступно */
  }
  return null;
}

export async function writeItem(key, value, { sync = true } = {}) {
  const storageKey = KEYS[key];
  if (!storageKey) return;
  try {
    if (value == null || value === '') {
      await AsyncStorage.removeItem(storageKey);
      await SecureStore.deleteItemAsync(storageKey).catch(() => {});
    } else {
      const text = String(value);
      await AsyncStorage.setItem(storageKey, text);
      await SecureStore.setItemAsync(storageKey, text).catch(() => {});
    }
  } catch {
    /* хранилище недоступно — работаем без сохранения */
  }
  if (sync && SYNC_KEYS.has(key)) {
    import('./appSettings.js')
      .then((mod) => mod.scheduleAppSettingsSync())
      .catch(() => {});
  }
}

import AsyncStorage from '@react-native-async-storage/async-storage';

const ACCOUNTS_KEY = 'erm.accounts';

export async function readAccounts() {
  try {
    const raw = await AsyncStorage.getItem(ACCOUNTS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list.filter((row) => row && row.userId != null && row.token);
  } catch {
    return [];
  }
}

export async function writeAccounts(list) {
  try {
    const rows = Array.isArray(list) ? list : [];
    if (!rows.length) {
      await AsyncStorage.removeItem(ACCOUNTS_KEY);
      return;
    }
    await AsyncStorage.setItem(ACCOUNTS_KEY, JSON.stringify(rows));
  } catch {
    /* список аккаунтов останется только в памяти до следующего входа */
  }
}

export function upsertAccount(list, record) {
  const userId = String(record.userId);
  const rest = (list || []).filter((row) => String(row.userId) !== userId);
  return [{ ...record, userId }, ...rest];
}

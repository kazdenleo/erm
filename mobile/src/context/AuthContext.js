import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import Constants from 'expo-constants';
import { configureApi, getApiConfig, getApiToken, normalizeServerUrl, ApiError } from '../api/client';
import { authApi, mobileDeviceApi, organizationsApi } from '../api/erp';
import { readAccounts, upsertAccount, writeAccounts } from '../lib/accounts';
import { ensureInstallationId, prepareIncomingAccount, restoreAppSettings, snapshotAccountPrefs, syncAppSettings } from '../lib/appSettings';
import { readItem, writeItem } from '../lib/storage';

const AuthContext = createContext(null);

/** В разработке телефон видит ПК по тому же IP, что и Metro (hostUri), backend — на порту 3001. */
function defaultServerUrl() {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL;
  if (fromEnv) return fromEnv;
  const host = String(Constants.expoConfig?.hostUri || '').split(':')[0];
  return host ? `http://${host}:3001` : '';
}

function profileIdOf(user) {
  const raw = user?.profileId ?? user?.profile_id ?? user?.profile?.id;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function personName(user) {
  return user?.fullName || user?.email || user?.phone || 'Аккаунт';
}

async function clearWorkState() {
  await writeItem('receiptSession', null);
  await writeItem('cargoPurchase', null);
  await writeItem('cargoBatch', null);
  await writeItem('inventorySession', null);
}

export function AuthProvider({ children }) {
  const [status, setStatus] = useState('loading'); // loading | signedOut | signedIn | error
  const [bootError, setBootError] = useState(null);
  const [user, setUser] = useState(null);
  const [organizations, setOrganizations] = useState([]);
  const [organizationId, setOrganizationId] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [serverUrl, setServerUrl] = useState('');
  const signOutRef = useRef(null);
  const authLock = useRef(false);
  const pendingLoginRef = useRef('');
  const userIdRef = useRef(null);

  const resetSession = useCallback(async () => {
    configureApi({ token: null, accountId: null, organizationId: null });
    setUser(null);
    setOrganizations([]);
    setOrganizationId(null);
    setAccounts([]);
    await writeItem('token', null);
    await writeAccounts([]);
    setStatus('signedOut');
  }, []);

  const rememberAccount = useCallback(async (me, orgId, orgName) => {
    const token = getApiToken();
    if (!token || me?.id == null) return;
    const list = await readAccounts();
    const prev = list.find((row) => String(row.userId) === String(me.id));
    const next = upsertAccount(list, {
      userId: String(me.id),
      token,
      name: personName(me),
      login: pendingLoginRef.current || prev?.login || me.phone || me.email || '',
      organizationId: orgId,
      organizationName: orgName || '',
    });
    pendingLoginRef.current = '';
    await writeAccounts(next);
    setAccounts(next);
  }, []);

  /** /auth/me → профиль → список организаций → выбранная организация. */
  const loadSession = useCallback(async (preferredOrgId) => {
    const me = await authApi.me();
    if (me?.mustChangePassword) {
      throw new ApiError('Сначала смените временный пароль в веб-версии MySell.', 403, 'MUST_CHANGE_PASSWORD');
    }
    if (userIdRef.current && String(userIdRef.current) !== String(me.id)) {
      await clearWorkState();
    }
    await prepareIncomingAccount(me?.id);
    await restoreAppSettings(me?.id);
    preferredOrgId = (await readItem('organizationId')) || preferredOrgId;
    const pid = profileIdOf(me);
    configureApi({ accountId: pid, organizationId: null });
    let orgs = [];
    try {
      orgs = await organizationsApi.list();
    } catch {
      orgs = [];
    }
    const preferred = orgs.find((o) => String(o.id) === String(preferredOrgId));
    const org = preferred || orgs[0] || null;
    const orgId = org ? String(org.id) : null;
    configureApi({ organizationId: orgId });
    await writeItem('organizationId', orgId);
    await rememberAccount(me, orgId, org?.name || '');
    setUser(me);
    setOrganizations(orgs);
    setOrganizationId(orgId);
    setStatus('signedIn');
    syncAppSettings().catch(() => {});
  }, [rememberAccount]);

  const bootstrap = useCallback(
    () =>
      Promise.all([readItem('server'), readItem('token'), readItem('organizationId'), readAccounts()]).then(
        async ([savedServer, token, orgId, storedAccounts]) => {
          const storedServer = savedServer || defaultServerUrl();
          setServerUrl(storedServer);
          setAccounts(storedAccounts);
          authLock.current = true;
          configureApi({
            baseUrl: normalizeServerUrl(storedServer),
            token: null,
            accountId: null,
            organizationId: null,
            onUnauthorized: () => {
              if (authLock.current) return;
              signOutRef.current?.();
            },
          });
          const queue = [];
          if (token) queue.push({ token, organizationId: orgId });
          for (const account of storedAccounts) {
            if (account.token && account.token !== token) queue.push(account);
          }
          if (!storedServer || !queue.length) {
            setStatus('signedOut');
            authLock.current = false;
            return;
          }
          let networkError = null;
          try {
            for (const candidate of queue) {
              configureApi({ token: candidate.token, accountId: null, organizationId: null });
              try {
                await loadSession(candidate.organizationId || orgId);
                await writeItem('token', candidate.token);
                return;
              } catch (e) {
                if (e?.status === 401 || e?.status === 403) {
                  const left = (await readAccounts()).filter((row) => row.token !== candidate.token);
                  await writeAccounts(left);
                  setAccounts(left);
                  continue;
                }
                networkError = e;
                break;
              }
            }
            if (networkError) {
              setBootError(networkError?.message || 'Не удалось подключиться к серверу');
              setStatus('error');
              return;
            }
            await resetSession();
          } finally {
            authLock.current = false;
          }
        }
      ),
    [loadSession, resetSession]
  );

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  const retry = useCallback(() => {
    setStatus('loading');
    setBootError(null);
    bootstrap();
  }, [bootstrap]);

  const signIn = useCallback(
    async ({ server, login, password }) => {
      const base = normalizeServerUrl(server);
      if (!base) throw new ApiError('Укажите адрес сервера');
      const prev = getApiConfig();
      authLock.current = true;
      try {
        if (user?.id) await snapshotAccountPrefs(user.id);
        pendingLoginRef.current = String(login || '').trim();
        configureApi({ baseUrl: base, token: null, accountId: null, organizationId: null });
        const res = await authApi.login(pendingLoginRef.current, password);
        if (!res?.token) throw new ApiError('Сервер не вернул токен');
        configureApi({ token: res.token });
        try {
          await loadSession(null);
        } catch (e) {
          configureApi(prev);
          throw e;
        }
        await writeItem('server', String(server).trim());
        await writeItem('token', res.token);
        setServerUrl(String(server).trim());
      } catch (e) {
        pendingLoginRef.current = '';
        if (prev.token) configureApi(prev);
        throw e;
      } finally {
        authLock.current = false;
      }
    },
    [loadSession, user?.id]
  );

  const activateAccount = useCallback(
    async (account) => {
      configureApi({ token: account.token, accountId: null, organizationId: null });
      await loadSession(account.organizationId);
      await writeItem('token', account.token);
    },
    [loadSession]
  );

  const dropAccountToken = useCallback(async (token) => {
    const left = (await readAccounts()).filter((row) => row.token !== token);
    await writeAccounts(left);
    setAccounts(left);
    return left;
  }, []);

  const signOut = useCallback(async () => {
    if (authLock.current) return;
    authLock.current = true;
    try {
      const currentId = user?.id;
      if (currentId) await snapshotAccountPrefs(currentId);
      try {
        const installationId = await ensureInstallationId();
        await mobileDeviceApi.clearDevice({ installationId });
      } catch {
        /* выход из аккаунта не должен зависеть от сети */
      }
      await clearWorkState();
      let left = (await readAccounts()).filter((row) => String(row.userId) !== String(currentId));
      await writeAccounts(left);
      setAccounts(left);
      for (const candidate of left) {
        try {
          await activateAccount(candidate);
          return;
        } catch (e) {
          if (e?.status === 401 || e?.status === 403) {
            left = await dropAccountToken(candidate.token);
            continue;
          }
          throw e;
        }
      }
      await resetSession();
    } finally {
      authLock.current = false;
    }
  }, [activateAccount, dropAccountToken, resetSession, user?.id]);

  useEffect(() => {
    signOutRef.current = signOut;
  }, [signOut]);

  useEffect(() => {
    userIdRef.current = user?.id ?? null;
  }, [user?.id]);

  const selectOrganization = useCallback(async (id) => {
    const next = id != null ? String(id) : null;
    const org = organizations.find((row) => String(row.id) === String(next));
    configureApi({ organizationId: next });
    setOrganizationId(next);
    await writeItem('organizationId', next);
    if (!user?.id) return;
    const list = await readAccounts();
    const current = list.find((row) => String(row.userId) === String(user.id));
    if (current) {
      const updated = upsertAccount(list, {
        ...current,
        organizationId: next,
        organizationName: org?.name || '',
      });
      await writeAccounts(updated);
      setAccounts(updated);
    }
    await snapshotAccountPrefs(user.id);
  }, [organizations, user?.id]);

  const switchAccount = useCallback(
    async (userId) => {
      if (String(userId) === String(user?.id)) return;
      const account = (await readAccounts()).find((row) => String(row.userId) === String(userId));
      if (!account?.token) throw new ApiError('Аккаунт не найден на этом телефоне');
      const prev = getApiConfig();
      authLock.current = true;
      try {
        if (user?.id) await snapshotAccountPrefs(user.id);
        try {
          await activateAccount(account);
        } catch (e) {
          configureApi(prev);
          if (e?.status === 401 || e?.status === 403) {
            await dropAccountToken(account.token);
            throw new ApiError('Сессия этого аккаунта истекла. Войдите снова.');
          }
          throw e;
        }
      } finally {
        authLock.current = false;
      }
    },
    [activateAccount, dropAccountToken, user?.id]
  );

  const value = useMemo(
    () => ({
      status,
      bootError,
      user,
      accounts,
      organizations,
      organizationId,
      organization: organizations.find((o) => String(o.id) === String(organizationId)) || null,
      serverUrl,
      signIn,
      signOut,
      switchAccount,
      selectOrganization,
      retry,
    }),
    [
      status,
      bootError,
      user,
      accounts,
      organizations,
      organizationId,
      serverUrl,
      signIn,
      signOut,
      switchAccount,
      selectOrganization,
      retry,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth вызван вне AuthProvider');
  return ctx;
}

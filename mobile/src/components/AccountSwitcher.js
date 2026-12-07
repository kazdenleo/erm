import { useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useAuth } from '../context/AuthContext';
import { errorMessage } from '../api/client';
import { Banner, Button, Field } from '../ui/components';
import { colors } from '../ui/theme';

const DEFAULT_SERVER = 'https://mysell.su';

function accountTitle(account) {
  return account?.organizationName || account?.name || 'Аккаунт';
}

function accountSubtitle(account) {
  const parts = [account?.name, account?.login].filter(Boolean);
  return [...new Set(parts)].join(' · ');
}

export default function AccountSwitcher() {
  const { user, organization, accounts, serverUrl, switchAccount, signIn, signOut } = useAuth();
  const title = organization?.name || 'MySell';
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const close = () => {
    if (busy) return;
    setOpen(false);
    setAdding(false);
    setError(null);
    setPassword('');
  };

  const pick = async (account) => {
    if (String(account.userId) === String(user?.id)) {
      close();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await switchAccount(account.userId);
      setOpen(false);
      setAdding(false);
    } catch (e) {
      setError(errorMessage(e, 'Не удалось переключить аккаунт'));
    } finally {
      setBusy(false);
    }
  };

  const addAccount = async () => {
    if (!login.trim() || !password) {
      setError('Заполните логин и пароль');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const server = String(serverUrl || process.env.EXPO_PUBLIC_API_URL || DEFAULT_SERVER).replace(/\/+$/, '');
      await signIn({ server, login, password });
      setPassword('');
      setLogin('');
      setAdding(false);
      setOpen(false);
    } catch (e) {
      setError(errorMessage(e, 'Не удалось войти'));
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    setBusy(true);
    setError(null);
    try {
      await signOut();
      setOpen(false);
    } catch (e) {
      setError(errorMessage(e, 'Не удалось выйти'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        hitSlop={8}
        style={styles.titleBtn}
        accessibilityRole="button"
        accessibilityLabel="Сменить аккаунт"
      >
        <Text style={styles.title} numberOfLines={1}>
          {title}
        </Text>
        <Text style={styles.chevron}>▾</Text>
      </Pressable>

      <Modal visible={open} transparent animationType="fade" onRequestClose={close}>
        <Pressable style={styles.backdrop} onPress={close}>
          <Pressable style={styles.sheet} onPress={() => {}}>
            <Text style={styles.sheetTitle}>Аккаунты</Text>
            <Text style={styles.sheetHint}>Нажмите, чтобы переключиться. У каждого свои заказы и настройки.</Text>
            <ScrollView style={styles.list} keyboardShouldPersistTaps="handled">
              {accounts.map((account) => {
                const active = String(account.userId) === String(user?.id);
                const subtitle = accountSubtitle(account);
                return (
                  <Pressable
                    key={account.userId}
                    onPress={() => pick(account)}
                    disabled={busy}
                    style={[styles.row, active && styles.rowOn]}
                  >
                    <View style={styles.rowText}>
                      <Text style={[styles.rowTitle, active && styles.rowTitleOn]} numberOfLines={1}>
                        {accountTitle(account)}
                      </Text>
                      {subtitle ? (
                        <Text style={styles.rowSub} numberOfLines={1}>
                          {subtitle}
                        </Text>
                      ) : null}
                    </View>
                    {active ? <Text style={styles.mark}>✓</Text> : null}
                  </Pressable>
                );
              })}
            </ScrollView>

            {adding ? (
              <View style={styles.form}>
                <Field
                  label="Email или телефон"
                  value={login}
                  onChangeText={setLogin}
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="username"
                  autoComplete="username"
                />
                <Field
                  label="Пароль"
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                  textContentType="password"
                  onSubmitEditing={addAccount}
                  returnKeyType="go"
                />
                <Button title="Войти" onPress={addAccount} loading={busy} />
              </View>
            ) : (
              <Button
                title="Добавить аккаунт"
                variant="secondary"
                onPress={() => {
                  setAdding(true);
                  setError(null);
                }}
                disabled={busy}
              />
            )}

            <Banner text={error} onClose={() => setError(null)} />
            {busy && !adding ? <ActivityIndicator color={colors.primary} /> : null}
            <Button title="Выйти из аккаунта" variant="danger" onPress={leave} disabled={busy} />
            <Button title="Закрыть" variant="secondary" onPress={close} disabled={busy} />
          </Pressable>
        </Pressable>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  titleBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: 230 },
  title: { fontSize: 17, fontWeight: '700', color: colors.text, flexShrink: 1 },
  chevron: { fontSize: 14, color: colors.muted, marginTop: 1 },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 32, 0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: colors.card,
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    padding: 16,
    gap: 12,
    maxHeight: '86%',
  },
  sheetTitle: { fontSize: 20, fontWeight: '800', color: colors.text },
  sheetHint: { fontSize: 14, color: colors.muted, lineHeight: 20 },
  list: { maxHeight: 280 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 12,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: 8,
  },
  rowOn: { borderColor: colors.primary, backgroundColor: colors.primarySoft },
  rowText: { flex: 1, gap: 2 },
  rowTitle: { fontSize: 16, fontWeight: '700', color: colors.text },
  rowTitleOn: { color: colors.primary },
  rowSub: { fontSize: 13, color: colors.muted },
  mark: { fontSize: 18, fontWeight: '800', color: colors.primary },
  form: { gap: 12 },
});

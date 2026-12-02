import { useState } from 'react';
import { Image, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '../context/AuthContext';
import { errorMessage } from '../api/client';
import { Banner, Button, Card, Field, Loading } from '../ui/components';
import { colors } from '../ui/theme';

const logoSource = require('../../assets/logo.png');

const DEFAULT_SERVER = 'https://mysell.su';

export default function LoginScreen() {
  const { status } = useAuth();
  if (status === 'loading') return <Loading text="Подключение к серверу…" />;
  return <LoginForm />;
}

function LoginForm() {
  const { status, bootError, retry, signIn } = useAuth();
  const server = String(process.env.EXPO_PUBLIC_API_URL || DEFAULT_SERVER).replace(/\/+$/, '');
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const submit = async () => {
    if (!login.trim() || !password) {
      setError('Заполните логин и пароль');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await signIn({ server, login, password });
    } catch (e) {
      setError(errorMessage(e, 'Не удалось войти'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <Image source={logoSource} style={styles.logo} accessibilityLabel="MySell" />
            <Text style={styles.title}>MySell</Text>
            <Text style={styles.subtitle}>Сборка заказов и приёмка товара</Text>
          </View>

          {status === 'error' && bootError ? (
            <Card style={styles.gap}>
              <Banner kind="warning" text={`Сервер недоступен: ${bootError}`} />
              <Button title="Повторить подключение" variant="secondary" onPress={retry} />
            </Card>
          ) : null}

          <Card style={styles.gap}>
            <Field
              label="Email или телефон"
              value={login}
              onChangeText={setLogin}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="default"
              textContentType="username"
              autoComplete="username"
            />
            <Field
              label="Пароль"
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              textContentType="password"
              onSubmitEditing={submit}
              returnKeyType="go"
            />
            <Banner text={error} onClose={() => setError(null)} />
            <Button title="Войти" onPress={submit} loading={busy} />
          </Card>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.bg },
  flex: { flex: 1 },
  content: { padding: 20, gap: 16, flexGrow: 1, justifyContent: 'center' },
  header: { alignItems: 'center', marginBottom: 8, gap: 8 },
  logo: {
    width: 88,
    height: 88,
    borderRadius: 20,
    marginBottom: 4,
  },
  title: { fontSize: 30, fontWeight: '700', color: colors.text },
  subtitle: { fontSize: 16, color: colors.muted },
  gap: { gap: 14 },
});

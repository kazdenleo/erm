import { useEffect } from 'react';
import { Stack, router } from 'expo-router';
import { useAuth } from '../../context/AuthContext';
import { listenForNotificationOpens } from '../../lib/pushNotifications';
import { colors } from '../../ui/theme';

export const unstable_settings = {
  initialRouteName: '(tabs)',
};

export default function AppLayout() {
  const { user } = useAuth();

  useEffect(() => {
    return listenForNotificationOpens((type) => {
      if (type === 'orders') router.push('/orders');
      else if (type === 'questions') router.push('/questions');
      else if (type === 'returns') router.push('/home');
    });
  }, []);

  return (
    <Stack
      key={String(user?.id || '0')}
      screenOptions={{
        headerStyle: { backgroundColor: colors.card },
        headerTintColor: colors.text,
        headerTitleStyle: { fontWeight: '600' },
        contentStyle: { backgroundColor: colors.bg },
        headerBackTitle: 'Назад',
      }}
    >
      <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen name="assembly" options={{ title: 'Сборка' }} />
      <Stack.Screen name="send-to-assembly" options={{ title: 'Заказы' }} />
      <Stack.Screen name="receiving/index" options={{ title: 'Приёмка' }} />
      <Stack.Screen name="inventory/index" options={{ title: 'Инвентаризация' }} />
      <Stack.Screen name="inventory/[sessionId]" options={{ title: 'Пересчёт' }} />
      <Stack.Screen name="writeoff/index" options={{ title: 'Списание' }} />
      <Stack.Screen name="customer-return/index" options={{ title: 'Приёмка возвратов' }} />
      <Stack.Screen name="receipt/index" options={{ title: 'Сразу товар' }} />
      <Stack.Screen name="receipt/[sessionId]" options={{ title: 'Приёмка' }} />
      <Stack.Screen name="cargo/index" options={{ title: 'Приёмка по закупке' }} />
      <Stack.Screen name="cargo/[purchaseId]" options={{ title: 'Закупка' }} />
      <Stack.Screen name="cargo/place/[placeId]" options={{ title: 'Грузоместо' }} />
      <Stack.Screen name="cargo-free/index" options={{ title: 'Грузоместа без закупки' }} />
      <Stack.Screen name="cargo-free/[batchId]" options={{ title: 'Пакет грузомест' }} />
      <Stack.Screen name="cargo-free/place/[placeId]" options={{ title: 'Грузоместо' }} />
      <Stack.Screen name="packaging-print" options={{ title: 'ШК упаковок' }} />
      <Stack.Screen name="transfer/index" options={{ title: 'Перемещение' }} />
      <Stack.Screen name="address-moves" options={{ title: 'Между ячейками' }} />
      <Stack.Screen name="address-transfer-out" options={{ title: 'На другой склад' }} />
      <Stack.Screen name="address-transfer" options={{ title: 'С другого склада' }} />
      <Stack.Screen name="question/[id]" options={{ title: 'Ответ' }} />
      <Stack.Screen name="settings" options={{ title: 'Настройки' }} />
    </Stack>
  );
}

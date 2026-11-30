import { Stack } from 'expo-router';
import { colors } from '../../ui/theme';

export default function AppLayout() {
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.card },
        headerTintColor: colors.text,
        headerTitleStyle: { fontWeight: '600' },
        contentStyle: { backgroundColor: colors.bg },
        headerBackTitle: 'Назад',
      }}
    >
      <Stack.Screen name="index" options={{ title: 'MySell' }} />
      <Stack.Screen name="orders/index" options={{ title: 'Заказы' }} />
      <Stack.Screen name="warehouse/index" options={{ title: 'Склад' }} />
      <Stack.Screen name="assembly" options={{ title: 'Сборка' }} />
      <Stack.Screen name="send-to-assembly" options={{ title: 'Заказы' }} />
      <Stack.Screen name="receipt/index" options={{ title: 'Приёмка' }} />
      <Stack.Screen name="receipt/[sessionId]" options={{ title: 'Приёмка' }} />
      <Stack.Screen name="cargo/index" options={{ title: 'Приёмка по закупке' }} />
      <Stack.Screen name="cargo/[purchaseId]" options={{ title: 'Закупка' }} />
      <Stack.Screen name="cargo/place/[placeId]" options={{ title: 'Грузоместо' }} />
      <Stack.Screen name="cargo-free/index" options={{ title: 'Грузоместа без закупки' }} />
      <Stack.Screen name="cargo-free/[batchId]" options={{ title: 'Пакет грузомест' }} />
      <Stack.Screen name="cargo-free/place/[placeId]" options={{ title: 'Грузоместо' }} />
      <Stack.Screen name="packaging-print" options={{ title: 'ШК упаковок' }} />
      <Stack.Screen name="address-moves" options={{ title: 'Ячейка → ячейка' }} />
      <Stack.Screen name="address-transfer-out" options={{ title: 'На другой склад' }} />
      <Stack.Screen name="address-transfer" options={{ title: 'С другого склада' }} />
      <Stack.Screen name="settings" options={{ title: 'Настройки' }} />
    </Stack>
  );
}

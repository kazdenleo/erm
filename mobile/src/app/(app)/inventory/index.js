import { useState } from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { router } from 'expo-router';
import { useAuth } from '../../../context/AuthContext';
import { inventoryApi } from '../../../api/erp';
import { errorMessage } from '../../../api/client';
import { writeItem } from '../../../lib/storage';
import { WarehouseList, useOwnWarehouses } from '../../../features/warehouse/warehouseUi';
import { Banner, Button, Card, Field } from '../../../ui/components';
import { colors } from '../../../ui/theme';

export default function InventoryStartScreen() {
  const { organizationId } = useAuth();
  const { warehouses, sorted, warehouseId, setWarehouseId, error, setError } = useOwnWarehouses(organizationId);
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState(false);

  const open = async (sessionId) => {
    await writeItem('inventorySession', sessionId);
    router.replace(`/inventory/${encodeURIComponent(sessionId)}`);
  };

  const start = async () => {
    if (!warehouseId) {
      setError('Выберите склад');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const session = await inventoryApi.createSession(Number(warehouseId));
      await open(session.sessionId);
    } catch (e) {
      setError(errorMessage(e, 'Не удалось начать инвентаризацию'));
    } finally {
      setBusy(false);
    }
  };

  const join = async () => {
    const code = joinCode.trim();
    if (!code) return;
    setBusy(true);
    setError(null);
    try {
      const session = await inventoryApi.getSession(code);
      await open(session.sessionId);
    } catch (e) {
      setError(errorMessage(e, 'Сессия не найдена'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.hint}>
        Сканируйте фактический остаток. Товары, которые не попали в пересчёт, можно обнулить при проведении.
      </Text>
      <Banner text={error} onClose={() => setError(null)} />
      <Card style={styles.gap}>
        <Text style={styles.section}>Склад</Text>
        <WarehouseList warehouses={warehouses === null ? null : sorted} warehouseId={warehouseId} onSelect={setWarehouseId} />
        <Button title="Начать пересчёт" onPress={start} loading={busy} disabled={!warehouseId} />
      </Card>
      <Card style={styles.gap}>
        <Text style={styles.section}>Подключиться к общей инвентаризации</Text>
        <Field value={joinCode} onChangeText={setJoinCode} placeholder="Код сессии" autoCapitalize="none" autoCorrect={false} />
        <Button title="Подключиться" variant="secondary" onPress={join} disabled={!joinCode.trim() || busy} />
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 14 },
  hint: { fontSize: 15, color: colors.muted, lineHeight: 21 },
  gap: { gap: 10 },
  section: { fontSize: 18, fontWeight: '700', color: colors.text },
});

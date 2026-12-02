import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useAuth } from '../../../context/AuthContext';
import { receiptsApi } from '../../../api/erp';
import { errorMessage } from '../../../api/client';
import {
  ScanLineList,
  WarehouseList,
  useOwnWarehouses,
  useScanLines,
} from '../../../features/warehouse/warehouseUi';
import { ScanBar } from '../../../components/ScanBar';
import { Banner, Button, Card } from '../../../ui/components';
import { colors } from '../../../ui/theme';

export default function CustomerReturnScreen() {
  const { organizationId } = useAuth();
  const { warehouses, sorted, warehouseId, setWarehouseId, error, setError } = useOwnWarehouses(organizationId);
  const { lines, busy, message, setMessage, scan, setQty } = useScanLines();
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    if (!warehouseId) {
      setError('Выберите склад');
      return;
    }
    if (!lines.length) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await receiptsApi.create({
        documentType: 'customer_return',
        organizationId: organizationId ? Number(organizationId) : null,
        warehouseId: Number(warehouseId),
        lines: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
      });
      const number = res?.receipt?.receipt_number;
      setMessage({ kind: 'success', text: number ? `Возврат ${number} принят` : 'Возврат принят на склад' });
      setTimeout(() => router.back(), 700);
    } catch (e) {
      setError(errorMessage(e, 'Не удалось принять возврат'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={styles.screen}>
      <ScanBar onScan={scan} busy={busy || submitting} />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.hint}>Возврат от клиента увеличивает остаток на выбранном складе. Сканируйте товар.</Text>
        <Banner text={error} onClose={() => setError(null)} />
        <Banner kind={message?.kind} text={message?.text} onClose={() => setMessage(null)} />
        <Card style={styles.gap}>
          <Text style={styles.section}>Склад</Text>
          <WarehouseList warehouses={warehouses === null ? null : sorted} warehouseId={warehouseId} onSelect={setWarehouseId} />
        </Card>
        <ScanLineList lines={lines} onChangeQty={setQty} />
        <Button
          title="Принять возврат"
          onPress={submit}
          loading={submitting}
          disabled={!lines.length || !warehouseId}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  hint: { fontSize: 15, color: colors.muted, lineHeight: 21 },
  gap: { gap: 10 },
  section: { fontSize: 16, fontWeight: '700', color: colors.text },
});
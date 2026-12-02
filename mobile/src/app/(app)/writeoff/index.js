import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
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

const REASONS = ['Брак', 'Утеря'];

export default function WriteoffScreen() {
  const { organizationId } = useAuth();
  const { warehouses, sorted, warehouseId, setWarehouseId, error, setError } = useOwnWarehouses(organizationId);
  const { lines, busy, message, setMessage, scan, setQty } = useScanLines();
  const [reason, setReason] = useState('Брак');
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
        documentType: 'writeoff',
        organizationId: organizationId ? Number(organizationId) : null,
        warehouseId: Number(warehouseId),
        writeoffReason: reason,
        lines: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })),
      });
      const number = res?.receipt?.receipt_number;
      setMessage({ kind: 'success', text: number ? `Списание ${number} проведено` : 'Списание проведено' });
      setTimeout(() => router.back(), 700);
    } catch (e) {
      setError(errorMessage(e, 'Не удалось провести списание'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <View style={styles.screen}>
      <ScanBar onScan={scan} busy={busy || submitting} />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.hint}>Скан уменьшает остаток. Причина обязательна: брак или утеря.</Text>
        <Banner text={error} onClose={() => setError(null)} />
        <Banner kind={message?.kind} text={message?.text} onClose={() => setMessage(null)} />
        <Card style={styles.gap}>
          <Text style={styles.section}>Склад</Text>
          <WarehouseList warehouses={warehouses === null ? null : sorted} warehouseId={warehouseId} onSelect={setWarehouseId} />
          <Text style={styles.section}>Причина</Text>
          <View style={styles.reasons}>
            {REASONS.map((item) => {
              const active = item === reason;
              return (
                <Pressable key={item} onPress={() => setReason(item)} style={[styles.reason, active && styles.reasonOn]}>
                  <Text style={[styles.reasonText, active && styles.reasonTextOn]}>{item}</Text>
                </Pressable>
              );
            })}
          </View>
        </Card>
        <ScanLineList lines={lines} onChangeQty={setQty} />
        <Button
          title="Провести списание"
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
  reasons: { flexDirection: 'row', gap: 8 },
  reason: {
    flex: 1,
    minHeight: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reasonOn: { backgroundColor: colors.dangerBg, borderColor: colors.danger },
  reasonText: { fontSize: 16, fontWeight: '600', color: colors.text },
  reasonTextOn: { color: colors.danger },
});

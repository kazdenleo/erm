import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { inventoryApi } from '../../../api/erp';
import { errorMessage } from '../../../api/client';
import { scanError, scanOk } from '../../../lib/feedback';
import { writeItem } from '../../../lib/storage';
import { ScanBar } from '../../../components/ScanBar';
import { Banner, Button } from '../../../ui/components';
import { colors } from '../../../ui/theme';

export default function InventorySessionScreen() {
  const { sessionId } = useLocalSearchParams();
  const sid = String(sessionId || '');
  const [session, setSession] = useState(null);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [zeroUnlisted, setZeroUnlisted] = useState(true);
  const busyRef = useRef(false);

  const refresh = useCallback(
    () =>
      inventoryApi.getSession(sid).then(
        (data) => {
          setSession(data);
          setZeroUnlisted(data?.zeroUnlisted !== false);
          setError(null);
        },
        (e) => setError(errorMessage(e, 'Не удалось загрузить пересчёт'))
      ),
    [sid]
  );

  useEffect(() => {
    refresh();
  }, [refresh]);

  const run = async (fn) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await fn();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleScan = (code) =>
    run(async () => {
      setMessage(null);
      try {
        const next = await inventoryApi.scan(sid, code, 1);
        setSession(next);
        const name = next?.lastScan ? `+${next.lastScan.quantityDelta}` : '+1';
        setMessage({ kind: 'success', text: name });
        scanOk();
      } catch (e) {
        setMessage({ kind: 'error', text: `${code}: ${errorMessage(e, 'Товар не найден')}` });
        scanError();
      }
    });

  const setFact = (item, fact) =>
    run(async () => {
      try {
        if (fact <= 0) setSession(await inventoryApi.removeItem(sid, item.productId));
        else setSession(await inventoryApi.setFact(sid, item.productId, fact));
      } catch (e) {
        setMessage({ kind: 'error', text: errorMessage(e, 'Не удалось изменить количество') });
      }
    });

  const complete = () =>
    run(async () => {
      setMessage(null);
      try {
        await inventoryApi.complete(sid, { zeroUnlisted });
        await writeItem('inventorySession', null);
        setMessage({ kind: 'success', text: 'Инвентаризация проведена' });
        setTimeout(() => router.back(), 600);
      } catch (e) {
        setMessage({ kind: 'error', text: errorMessage(e, 'Не удалось провести инвентаризацию') });
      }
    });

  const items = session?.items || [];

  return (
    <View style={styles.screen}>
      <ScanBar onScan={handleScan} busy={busy} />
      <ScrollView contentContainerStyle={styles.content}>
        <Banner text={error} />
        <Banner kind={message?.kind} text={message?.text} onClose={() => setMessage(null)} />
        <View style={styles.switchRow}>
          <Text style={styles.switchText}>Обнулить то, что не сканировали</Text>
          <Switch value={zeroUnlisted} onValueChange={setZeroUnlisted} />
        </View>
        {items.length === 0 ? <Text style={styles.muted}>Отсканируйте товар. Факт сравнивается с остатком в системе.</Text> : null}
        {items.map((item) => (
          <View key={item.productId} style={styles.line}>
            <View style={styles.flex}>
              <Text style={styles.title}>{item.name || 'Без названия'}</Text>
              <Text style={styles.muted}>
                {item.sku || '—'} · в системе {item.current ?? 0}
              </Text>
            </View>
            <View style={styles.qtyRow}>
              <Pressable onPress={() => setFact(item, (Number(item.fact) || 0) - 1)} style={styles.qtyBtn}>
                <Text style={styles.qtyBtnText}>−</Text>
              </Pressable>
              <Text style={styles.qty}>{item.fact ?? 0}</Text>
              <Pressable onPress={() => setFact(item, (Number(item.fact) || 0) + 1)} style={styles.qtyBtn}>
                <Text style={styles.qtyBtnText}>+</Text>
              </Pressable>
            </View>
          </View>
        ))}
        <Button title="Провести инвентаризацию" onPress={complete} loading={busy} disabled={!items.length} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  muted: { fontSize: 14, color: colors.muted, lineHeight: 20 },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  switchText: { flex: 1, fontSize: 15, color: colors.text },
  line: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderRadius: 12,
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  flex: { flex: 1 },
  title: { fontSize: 16, fontWeight: '700', color: colors.text },
  qtyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  qtyBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.primarySoft,
  },
  qtyBtnText: { fontSize: 20, fontWeight: '700', color: colors.primary },
  qty: { minWidth: 28, textAlign: 'center', fontSize: 18, fontWeight: '700', color: colors.text },
});

import { useCallback, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { marketplaceReturnsApi, ordersApi, questionsApi } from '../../../../api/erp';
import { assemblySessionKey } from '../../../../features/assembly/useAssemblySession';
import { colors, marketplaceColors } from '../../../../ui/theme';

const RETURN_MARKETS = [
  { id: 'ozon', label: 'Ozon' },
  { id: 'wildberries', label: 'Wildberries' },
  { id: 'yandex', label: 'Яндекс Маркет' },
];

function dayLabel(iso) {
  const [, month, day] = String(iso || '').split('-');
  if (!day || !month) return '';
  return `${Number(day)}.${month}`;
}

function OrdersChart({ days }) {
  const rows = Array.isArray(days) ? days : null;
  const max = Math.max(1, ...(rows || []).map((row) => Number(row.count) || 0));
  return (
    <View style={styles.stat}>
      <Text style={styles.statLabel}>Заказы по дням</Text>
      <Text style={styles.statHint}>По дате отгрузки, предыдущие 14 дней</Text>
      {rows == null ? (
        <Text style={styles.statValue}>—</Text>
      ) : (
        <View style={styles.chart}>
          {rows.map((row, index) => {
            const count = Number(row.count) || 0;
            const width = `${Math.max(count === 0 ? 0 : 6, Math.round((count / max) * 100))}%`;
            return (
              <View key={row.date || index} style={styles.barRow}>
                <Text style={[styles.barDate, index === rows.length - 1 && styles.barDateToday]}>{dayLabel(row.date)}</Text>
                <View style={styles.barTrack}>
                  <View
                    style={[
                      styles.bar,
                      { width },
                      index === rows.length - 1 ? styles.barToday : null,
                    ]}
                  />
                </View>
                <Text style={styles.barCount}>{count}</Text>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

function countNewOrderGroups(rows) {
  const keys = new Set();
  for (const row of rows || []) keys.add(assemblySessionKey(row));
  return keys.size;
}

function ReturnsCard({ stats }) {
  const by = stats?.countsByMarketplace || {};
  const known = RETURN_MARKETS.reduce((sum, row) => sum + (Number(by[row.id]) || 0), 0);
  const total = stats == null ? null : Number.isFinite(Number(stats.waitingCount)) ? Number(stats.waitingCount) : known;
  return (
    <View style={styles.stat}>
      <Text style={styles.statLabel}>Возвраты</Text>
      <Text style={styles.statValue}>{total == null ? '—' : String(total)}</Text>
      <Text style={styles.statHint}>Ждут, пока их заберут с маркетплейса</Text>
      {stats
        ? RETURN_MARKETS.map((row) => (
            <View key={row.id} style={styles.mpRow}>
              <View style={[styles.mpDot, { backgroundColor: marketplaceColors[row.id] || colors.muted }]} />
              <Text style={styles.mpName}>{row.label}</Text>
              <Text style={styles.mpCount}>{Number(by[row.id]) || 0}</Text>
            </View>
          ))
        : null}
    </View>
  );
}

function StatCard({ label, hint, value, onPress }) {
  const body = (
    <>
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statHint}>{hint}</Text>
    </>
  );
  if (!onPress) return <View style={styles.stat}>{body}</View>;
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.stat, pressed && styles.pressed]}>
      {body}
    </Pressable>
  );
}

export default function HomeScreen() {
  const [orders, setOrders] = useState(null);
  const [questions, setQuestions] = useState(null);
  const [returns, setReturns] = useState(null);
  const [shipmentDays, setShipmentDays] = useState(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(() => {
    return Promise.all([
      ordersApi
        .listByStatus('new')
        .then((rows) => setOrders(countNewOrderGroups(rows)))
        .catch(() => setOrders(null)),
      questionsApi.stats().then((d) => setQuestions(Number(d?.newCount) || 0)).catch(() => setQuestions(null)),
      marketplaceReturnsApi.waitingStats().then((d) => setReturns(d || {})).catch(() => setReturns(null)),
      ordersApi
        .shipmentDays(14)
        .then((d) => setShipmentDays(Array.isArray(d?.days) ? d.days : []))
        .catch(() => setShipmentDays(null)),
    ]);
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  const refresh = () => {
    setRefreshing(true);
    load().finally(() => setRefreshing(false));
  };

  const show = (n) => (n == null ? '—' : String(n));

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}
    >
      <Text style={styles.lead}>Сводка</Text>
      <OrdersChart days={shipmentDays} />
      <StatCard
        label="Новые заказы"
        hint="Ждут обработки, как в списке заказов"
        value={show(orders)}
        onPress={() => router.push('/orders')}
      />
      <StatCard
        label="Вопросы"
        hint="Ещё без ответа продавца"
        value={show(questions)}
        onPress={() => router.push('/questions')}
      />
      <ReturnsCard stats={returns} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 12 },
  lead: { fontSize: 15, color: colors.muted },
  stat: {
    backgroundColor: colors.card,
    borderRadius: 16,
    padding: 18,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 4,
  },
  statLabel: { fontSize: 15, fontWeight: '700', color: colors.muted },
  statValue: { fontSize: 36, fontWeight: '800', color: colors.text },
  statHint: { fontSize: 14, color: colors.muted, lineHeight: 20 },
  pressed: { opacity: 0.85 },
  mpRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
  mpDot: { width: 10, height: 10, borderRadius: 5 },
  mpName: { flex: 1, fontSize: 15, color: colors.text },
  mpCount: { fontSize: 16, fontWeight: '700', color: colors.text },
  chart: { gap: 7, marginTop: 10 },
  barRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  barDate: { width: 40, fontSize: 13, color: colors.muted },
  barDateToday: { color: colors.primary, fontWeight: '700' },
  barTrack: {
    flex: 1,
    height: 10,
    borderRadius: 5,
    backgroundColor: colors.border,
    overflow: 'hidden',
  },
  bar: { height: '100%', borderRadius: 5, backgroundColor: colors.primary },
  barToday: { backgroundColor: '#117a48' },
  barCount: { width: 32, textAlign: 'right', fontSize: 14, fontWeight: '700', color: colors.text },
});

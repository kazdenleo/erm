import { useCallback, useLayoutEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useNavigation } from 'expo-router';
import { useAuth } from '../../../../context/AuthContext';
import { marketplaceReturnsApi, ordersApi, questionsApi } from '../../../../api/erp';
import { assemblySessionKey } from '../../../../features/assembly/useAssemblySession';
import { colors, marketplaceColors } from '../../../../ui/theme';

const RETURN_MARKETS = [
  { id: 'ozon', label: 'Ozon' },
  { id: 'wildberries', label: 'Wildberries' },
  { id: 'yandex', label: 'Яндекс Маркет' },
];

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
  const navigation = useNavigation();
  const { organization } = useAuth();
  const orgTitle = organization?.name || 'Главная';
  const [orders, setOrders] = useState(null);
  const [questions, setQuestions] = useState(null);
  const [returns, setReturns] = useState(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(() => {
    return Promise.all([
      ordersApi
        .listByStatus('new')
        .then((rows) => setOrders(countNewOrderGroups(rows)))
        .catch(() => setOrders(null)),
      questionsApi.stats().then((d) => setQuestions(Number(d?.newCount) || 0)).catch(() => setQuestions(null)),
      marketplaceReturnsApi.waitingStats().then((d) => setReturns(d || {})).catch(() => setReturns(null)),
    ]);
  }, []);

  useLayoutEffect(() => {
    navigation.setOptions({ title: orgTitle });
  }, [navigation, orgTitle]);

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
});

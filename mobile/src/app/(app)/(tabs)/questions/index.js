import { useCallback, useLayoutEffect, useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router, useFocusEffect, useNavigation } from 'expo-router';
import { useAuth } from '../../../../context/AuthContext';
import { questionsApi } from '../../../../api/erp';
import { errorMessage } from '../../../../api/client';
import { Banner, Loading } from '../../../../ui/components';
import { colors, marketplaceColors, marketplaceLabels } from '../../../../ui/theme';

function formatDate(value) {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export default function QuestionsScreen() {
  const navigation = useNavigation();
  const { organization } = useAuth();
  const orgTitle = organization?.name || 'Вопросы';
  const [items, setItems] = useState(null);
  const [error, setError] = useState(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(
    () =>
      questionsApi.listNew().then(
        (list) => {
          setItems(list);
          setError(null);
        },
        (e) => {
          setItems((prev) => prev || []);
          setError(errorMessage(e, 'Не удалось загрузить вопросы'));
        }
      ),
    []
  );

  useLayoutEffect(() => {
    navigation.setOptions({ title: orgTitle });
  }, [navigation, orgTitle]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load])
  );

  if (items === null && !error) return <Loading text="Загружаем вопросы…" />;

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            load().finally(() => setRefreshing(false));
          }}
        />
      }
    >
      <Banner text={error} onClose={() => setError(null)} />
      {items.length === 0 && !error ? <Text style={styles.empty}>Необработанных вопросов нет</Text> : null}
      {items.map((q) => {
        const mp = String(q.marketplace || '');
        return (
          <Pressable
            key={q.id}
            onPress={() => router.push(`/question/${encodeURIComponent(q.id)}`)}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <View style={styles.head}>
              <View style={[styles.badge, { backgroundColor: marketplaceColors[mp] || colors.muted }]}>
                <Text style={styles.badgeText}>{marketplaceLabels[mp] || mp}</Text>
              </View>
              <Text style={styles.date}>{formatDate(q.sourceCreatedAt || q.createdAt)}</Text>
            </View>
            <Text style={styles.title} numberOfLines={2}>
              {q.subject || q.skuOrOffer || 'Вопрос покупателя'}
            </Text>
            {q.body ? (
              <Text style={styles.body} numberOfLines={3}>
                {q.body}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 10, paddingBottom: 24 },
  empty: { textAlign: 'center', color: colors.muted, fontSize: 16, marginTop: 24 },
  row: {
    backgroundColor: colors.card,
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 6,
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  badgeText: { color: '#fff', fontSize: 12, fontWeight: '700' },
  date: { fontSize: 13, color: colors.muted },
  title: { fontSize: 16, fontWeight: '700', color: colors.text },
  body: { fontSize: 15, color: colors.text, lineHeight: 21 },
  pressed: { opacity: 0.85 },
});

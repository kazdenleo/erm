/**
 * Раздел «Склад»: приёмка, грузоместа, перемещения, ШК.
 */

import { useLayoutEffect } from 'react';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { router, useNavigation } from 'expo-router';
import { useAuth } from '../../../../context/AuthContext';
import { colors } from '../../../../ui/theme';

function Tile({ title, subtitle, onPress, accent }) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [styles.tile, { borderLeftColor: accent }, pressed && styles.pressed]}
    >
      <Text style={styles.tileTitle}>{title}</Text>
      {subtitle ? <Text style={styles.tileSubtitle}>{subtitle}</Text> : null}
    </Pressable>
  );
}

export default function WarehouseHubScreen() {
  const navigation = useNavigation();
  const { organization } = useAuth();
  const orgTitle = organization?.name || 'Склад';

  useLayoutEffect(() => {
    navigation.setOptions({ title: orgTitle });
  }, [navigation, orgTitle]);

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.hint}>Приёмка, пересчёт, списание, возвраты и перемещение.</Text>

      <Tile
        title="Приёмка"
        subtitle="По закупке, коробками или сразу товар"
        accent={colors.success}
        onPress={() => router.push('/receiving')}
      />
      <Tile
        title="Инвентаризация"
        subtitle="Пересчёт остатков сканом штрихкода"
        accent={colors.primary}
        onPress={() => router.push('/inventory')}
      />
      <Tile
        title="Списание"
        subtitle="Брак или утеря — товар уходит со склада"
        accent={colors.danger}
        onPress={() => router.push('/writeoff')}
      />
      <Tile
        title="Приёмка возвратов"
        subtitle="Возврат от клиента обратно на склад"
        accent={colors.success}
        onPress={() => router.push('/customer-return')}
      />

      <Tile
        title="ШК упаковок"
        subtitle="Скан товара — печать этикетки с штрихкодом коробки"
        accent={colors.primary}
        onPress={() => router.push('/packaging-print')}
      />
      <Tile
        title="Перемещение"
        subtitle="Между ячейками или между складами"
        accent={colors.warning}
        onPress={() => router.push('/transfer')}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  hint: { fontSize: 15, color: colors.muted, lineHeight: 22 },
  tile: {
    backgroundColor: colors.card,
    borderRadius: 14,
    padding: 20,
    borderWidth: 1,
    borderColor: colors.border,
    borderLeftWidth: 6,
    gap: 6,
  },
  tileTitle: { fontSize: 21, fontWeight: '700', color: colors.text },
  tileSubtitle: { fontSize: 15, color: colors.muted },
  pressed: { opacity: 0.85 },
});

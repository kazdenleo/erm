/**
 * Единое перемещение: между ячейками или между складами.
 */

import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { router } from 'expo-router';
import { colors } from '../../../ui/theme';

function Mode({ title, subtitle, onPress }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.mode, pressed && styles.pressed]}>
      <Text style={styles.modeTitle}>{title}</Text>
      <Text style={styles.modeText}>{subtitle}</Text>
    </Pressable>
  );
}

export default function TransferScreen() {
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.hint}>
        Один процесс. Отличие только в том, откуда и куда едет товар: внутри склада или на другой склад.
      </Text>

      <Mode
        title="Между ячейками"
        subtitle="Тот же склад: из одной ячейки в другую"
        onPress={() => router.push('/address-moves')}
      />
      <Mode
        title="На другой склад"
        subtitle="Собрать товар сканом ячейки и оформить документ перемещения"
        onPress={() => router.push('/address-transfer-out')}
      />
      <Mode
        title="С другого склада"
        subtitle="Принять уже созданное перемещение в ячейку этого склада"
        onPress={() => router.push('/address-transfer')}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  hint: { fontSize: 15, color: colors.muted, lineHeight: 22 },
  mode: {
    backgroundColor: colors.card,
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: colors.border,
    gap: 4,
  },
  modeTitle: { fontSize: 18, fontWeight: '700', color: colors.text },
  modeText: { fontSize: 15, color: colors.muted, lineHeight: 21 },
  pressed: { opacity: 0.85 },
});

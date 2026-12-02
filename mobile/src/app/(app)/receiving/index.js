/**
 * Единая приёмка: закупка, коробки или сразу товар.
 */

import { useCallback, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { readItem } from '../../../lib/storage';
import { colors } from '../../../ui/theme';

function Mode({ title, subtitle, onPress }) {
  return (
    <Pressable onPress={onPress} style={({ pressed }) => [styles.mode, pressed && styles.pressed]}>
      <Text style={styles.modeTitle}>{title}</Text>
      <Text style={styles.modeText}>{subtitle}</Text>
    </Pressable>
  );
}

export default function ReceivingScreen() {
  const [activeReceipt, setActiveReceipt] = useState(null);
  const [activePurchase, setActivePurchase] = useState(null);
  const [activeBatch, setActiveBatch] = useState(null);

  useFocusEffect(
    useCallback(() => {
      readItem('receiptSession').then(setActiveReceipt);
      readItem('cargoPurchase').then(setActivePurchase);
      readItem('cargoBatch').then(setActiveBatch);
    }, [])
  );

  const hasContinue = Boolean(activePurchase || activeBatch || activeReceipt);

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.hint}>
        Один процесс. Отличие только в том, к чему привязывается товар: к закупке, к коробкам или сразу к складу.
      </Text>

      {hasContinue ? <Text style={styles.section}>Продолжить</Text> : null}
      {activePurchase ? (
        <Mode
          title={`Закупка №${activePurchase}`}
          subtitle="Незаконченные грузоместа по закупке"
          onPress={() => router.push(`/cargo/${encodeURIComponent(activePurchase)}`)}
        />
      ) : null}
      {activeBatch ? (
        <Mode
          title={`Коробки · пакет №${activeBatch}`}
          subtitle="Незаконченная приёмка по местам"
          onPress={() => router.push(`/cargo-free/${encodeURIComponent(activeBatch)}`)}
        />
      ) : null}
      {activeReceipt ? (
        <Mode
          title="Скан товара"
          subtitle={`Сессия ${activeReceipt}`}
          onPress={() => router.push(`/receipt/${encodeURIComponent(activeReceipt)}`)}
        />
      ) : null}

      <Text style={styles.section}>Как принимаем</Text>
      <Mode
        title="По закупке"
        subtitle="Есть документ закупки: коробки и товар сверяются с ним"
        onPress={() => router.push('/cargo')}
      />
      <Mode
        title="Коробками"
        subtitle="Закупки нет. Сначала места, потом товар внутри — остаётся отчёт по коробкам"
        onPress={() => router.push('/cargo-free')}
      />
      <Mode
        title="Сразу товар"
        subtitle="Без коробок и без закупки: сканируете товар, он сразу ложится на склад"
        onPress={() => router.push('/receipt')}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  hint: { fontSize: 15, color: colors.muted, lineHeight: 22 },
  section: { fontSize: 13, fontWeight: '700', color: colors.muted, marginTop: 6, textTransform: 'uppercase' },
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

/**
 * Раздел «Склад»: приёмка, грузоместа, перемещения, ШК.
 */

import { useCallback, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { readItem } from '../../../lib/storage';
import { colors } from '../../../ui/theme';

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

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.hint}>Приёмка, грузоместа и перемещения между ячейками и складами.</Text>

      {activePurchase ? (
        <Tile
          title={`Закупка №${activePurchase}`}
          subtitle="Продолжить приёмку грузомест"
          accent={colors.warning}
          onPress={() => router.push(`/cargo/${encodeURIComponent(activePurchase)}`)}
        />
      ) : null}
      <Tile
        title="Приёмка по закупке"
        subtitle="Грузоместа и товар в рамках закупки"
        accent={colors.success}
        onPress={() => router.push('/cargo')}
      />

      {activeBatch ? (
        <Tile
          title={`Грузоместа · пакет №${activeBatch}`}
          subtitle="Продолжить приёмку без закупки"
          accent={colors.warning}
          onPress={() => router.push(`/cargo-free/${encodeURIComponent(activeBatch)}`)}
        />
      ) : null}
      <Tile
        title="Грузоместа без закупки"
        subtitle="Принять коробки, затем товар — с отчётом по местам"
        accent={colors.success}
        onPress={() => router.push('/cargo-free')}
      />

      {activeReceipt ? (
        <Tile
          title="Продолжить приёмку"
          subtitle={`Сессия ${activeReceipt}`}
          accent={colors.warning}
          onPress={() => router.push(`/receipt/${encodeURIComponent(activeReceipt)}`)}
        />
      ) : null}
      <Tile
        title="Приёмка без закупки"
        subtitle="Сразу товар на склад (без грузомест)"
        accent={colors.muted}
        onPress={() => router.push('/receipt')}
      />

      <Tile
        title="ШК упаковок"
        subtitle="Скан товара — печать этикетки с штрихкодом коробки"
        accent={colors.primary}
        onPress={() => router.push('/packaging-print')}
      />
      <Tile
        title="Ячейка → ячейка"
        subtitle="Товар внутри склада: из одной ячейки в другую"
        accent={colors.primary}
        onPress={() => router.push('/address-moves')}
      />
      <Tile
        title="На другой склад"
        subtitle="Скан ячейки — документ перемещения (ПМ)"
        accent={colors.warning}
        onPress={() => router.push('/address-transfer-out')}
      />
      <Tile
        title="С другого склада"
        subtitle="Скан ячейки куда — принять перемещение"
        accent={colors.success}
        onPress={() => router.push('/address-transfer')}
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

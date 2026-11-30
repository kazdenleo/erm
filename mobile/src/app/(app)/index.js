import { useLayoutEffect } from 'react';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { router, useNavigation } from 'expo-router';
import { useAuth } from '../../context/AuthContext';
import { colors } from '../../ui/theme';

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

export default function HomeScreen() {
  const navigation = useNavigation();
  const { user, organization } = useAuth();
  const name = user?.firstName || user?.fullName || user?.email || 'Сотрудник';
  const orgTitle = organization?.name || 'Организация не выбрана';

  useLayoutEffect(() => {
    navigation.setOptions({
      title: orgTitle,
      headerTitleStyle: { fontWeight: '700', fontSize: 17 },
      headerRight: () => (
        <Pressable
          onPress={() => router.push('/settings')}
          hitSlop={12}
          style={({ pressed }) => [styles.settingsBtn, pressed && { opacity: 0.6 }]}
          accessibilityRole="button"
          accessibilityLabel="Настройки"
        >
          <Text style={styles.settingsIcon}>⚙</Text>
        </Pressable>
      ),
    });
  }, [navigation, orgTitle]);

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.hello}>Здравствуйте, {name}</Text>

      <Tile
        title="Заказы"
        subtitle="Все заказы, отправка на сборку и сборка"
        accent={colors.primary}
        onPress={() => router.push('/orders')}
      />
      <Tile
        title="Склад"
        subtitle="Приёмка, грузоместа, перемещения, ШК упаковок"
        accent={colors.success}
        onPress={() => router.push('/warehouse')}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, gap: 14 },
  hello: { fontSize: 20, fontWeight: '600', color: colors.text, paddingVertical: 4 },
  settingsBtn: { paddingHorizontal: 12, paddingVertical: 4 },
  settingsIcon: { fontSize: 22, color: colors.text, lineHeight: 26 },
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

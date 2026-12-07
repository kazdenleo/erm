import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Tabs, router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AccountSwitcher from '../../../components/AccountSwitcher';
import { colors } from '../../../ui/theme';

const TABS = {
  'home/index': { label: 'Главная', icon: 'home' },
  home: { label: 'Главная', icon: 'home' },
  'orders/index': { label: 'Заказ', icon: 'order' },
  orders: { label: 'Заказ', icon: 'order' },
  'warehouse/index': { label: 'Склад', icon: 'warehouse' },
  warehouse: { label: 'Склад', icon: 'warehouse' },
  'questions/index': { label: 'Вопросы', icon: 'questions' },
  questions: { label: 'Вопросы', icon: 'questions' },
};

function OrderIcon({ color }) {
  return (
    <View style={[icons.sheet, { borderColor: color }]}>
      <View style={[icons.line, { backgroundColor: color }]} />
      <View style={[icons.line, { backgroundColor: color, width: 12 }]} />
      <View style={[icons.line, { backgroundColor: color, width: 8 }]} />
    </View>
  );
}

function WarehouseIcon({ color }) {
  return (
    <View style={[icons.box, { borderColor: color }]}>
      <View style={[icons.lid, { backgroundColor: color }]} />
      <View style={icons.cells}>
        <View style={[icons.cell, icons.cellSplit, { borderColor: color }]} />
        <View style={[icons.cell, { borderColor: color }]} />
      </View>
    </View>
  );
}

function HomeIcon({ color }) {
  return (
    <View style={icons.home}>
      <View style={[icons.roof, { borderBottomColor: color }]} />
      <View style={[icons.homeBody, { borderColor: color }]} />
    </View>
  );
}

function QuestionsIcon({ color }) {
  return (
    <View style={icons.bubbleWrap}>
      <View style={[icons.bubble, { borderColor: color }]}>
        <View style={[icons.dot, { backgroundColor: color }]} />
        <View style={[icons.dot, { backgroundColor: color }]} />
        <View style={[icons.dot, { backgroundColor: color }]} />
      </View>
    </View>
  );
}

function TabIcon({ name, color }) {
  if (name === 'home') return <HomeIcon color={color} />;
  if (name === 'warehouse') return <WarehouseIcon color={color} />;
  if (name === 'questions') return <QuestionsIcon color={color} />;
  return <OrderIcon color={color} />;
}

function AccountHeaderTitle() {
  return <AccountSwitcher />;
}

function SettingsButton() {
  return (
    <Pressable
      onPress={() => router.push('/settings')}
      hitSlop={12}
      style={({ pressed }) => [styles.settingsBtn, pressed && { opacity: 0.6 }]}
      accessibilityRole="button"
      accessibilityLabel="Настройки"
    >
      <Text style={styles.settingsIcon}>⚙</Text>
    </Pressable>
  );
}

function MainTabBar({ state, navigation }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.bar, { paddingBottom: Math.max(insets.bottom, 10) }]}>
      {state.routes.map((route, index) => {
        const focused = state.index === index;
        const tab = TABS[route.name] || { label: route.name, icon: 'order' };
        const color = focused ? colors.primary : colors.muted;
        return (
          <Pressable
            key={route.key}
            accessibilityRole="button"
            accessibilityState={{ selected: focused }}
            onPress={() => {
              const event = navigation.emit({
                type: 'tabPress',
                target: route.key,
                canPreventDefault: true,
              });
              if (!focused && !event.defaultPrevented) navigation.navigate(route.name);
            }}
            style={[styles.btn, focused && styles.btnOn]}
          >
            <TabIcon name={tab.icon} color={color} />
            <Text style={[styles.label, focused && styles.labelOn]}>{tab.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export const unstable_settings = {
  initialRouteName: 'home/index',
};

export default function MainTabs() {
  return (
    <Tabs
      initialRouteName="home/index"
      tabBar={(props) => <MainTabBar {...props} />}
      screenOptions={{
        headerStyle: { backgroundColor: colors.card },
        headerTintColor: colors.text,
        headerTitle: AccountHeaderTitle,
        headerTitleAlign: 'center',
        headerTitleStyle: { fontWeight: '700', fontSize: 17 },
        headerRight: () => <SettingsButton />,
      }}
    >
      <Tabs.Screen name="home/index" options={{ title: 'Главная' }} />
      <Tabs.Screen name="orders/index" options={{ title: 'Заказы FBS' }} />
      <Tabs.Screen name="warehouse/index" options={{ title: 'Склад' }} />
      <Tabs.Screen name="questions/index" options={{ title: 'Вопросы' }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  settingsBtn: { paddingHorizontal: 14, paddingVertical: 4 },
  settingsIcon: { fontSize: 22, color: colors.text, lineHeight: 26 },
  bar: {
    flexDirection: 'row',
    gap: 6,
    paddingHorizontal: 8,
    paddingTop: 8,
    backgroundColor: colors.card,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  btn: {
    flex: 1,
    minHeight: 52,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    backgroundColor: 'transparent',
  },
  btnOn: { backgroundColor: colors.primarySoft },
  label: { fontSize: 11, fontWeight: '600', color: colors.muted },
  labelOn: { color: colors.primary, fontWeight: '700' },
});

const icons = StyleSheet.create({
  sheet: {
    width: 22,
    height: 22,
    borderWidth: 1.6,
    borderRadius: 4,
    paddingHorizontal: 3,
    paddingTop: 4,
    gap: 2,
  },
  line: { height: 1.6, width: 14, borderRadius: 1 },
  box: {
    width: 22,
    height: 22,
    borderWidth: 1.6,
    borderRadius: 4,
    overflow: 'hidden',
  },
  lid: { height: 5 },
  cells: { flex: 1, flexDirection: 'row' },
  cell: { flex: 1, borderTopWidth: 1.6 },
  cellSplit: { borderRightWidth: 1.6 },
  home: { width: 22, height: 20, alignItems: 'center' },
  roof: {
    width: 0,
    height: 0,
    borderLeftWidth: 11,
    borderRightWidth: 11,
    borderBottomWidth: 8,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
  },
  homeBody: { width: 16, height: 11, borderWidth: 1.6, borderTopWidth: 0, marginTop: -1 },
  bubbleWrap: { width: 22, height: 20, alignItems: 'center', justifyContent: 'center' },
  bubble: {
    width: 22,
    height: 16,
    borderWidth: 1.6,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  dot: { width: 3, height: 3, borderRadius: 2 },
});

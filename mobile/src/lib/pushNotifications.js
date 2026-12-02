import { Platform } from 'react-native';
import Constants from 'expo-constants';

const CHANNELS = [
  { id: 'orders', name: 'Новые заказы' },
  { id: 'returns', name: 'Новые возвраты' },
  { id: 'questions', name: 'Новые вопросы' },
];

export async function registerPushToken() {
  if (Platform.OS === 'web') return null;
  const Notifications = await import('expo-notifications');
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
      shouldShowBanner: true,
      shouldShowList: true,
    }),
  });
  const existing = await Notifications.getPermissionsAsync();
  let status = existing.status;
  if (status !== 'granted') {
    const asked = await Notifications.requestPermissionsAsync();
    status = asked.status;
  }
  if (status !== 'granted') return null;
  if (Platform.OS === 'android') {
    for (const channel of CHANNELS) {
      await Notifications.setNotificationChannelAsync(channel.id, {
        name: channel.name,
        importance: Notifications.AndroidImportance.HIGH,
        sound: 'default',
      });
    }
  }
  const projectId = Constants.expoConfig?.extra?.eas?.projectId || Constants.easConfig?.projectId;
  const token = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
  return token?.data || null;
}

export function listenForNotificationOpens(onOpen) {
  if (Platform.OS === 'web') return () => {};
  let sub = null;
  let cancelled = false;
  import('expo-notifications').then((Notifications) => {
    if (cancelled) return;
    sub = Notifications.addNotificationResponseReceivedListener((response) => {
      const type = response?.notification?.request?.content?.data?.type;
      if (type) onOpen(String(type));
    });
  }).catch(() => {});
  return () => {
    cancelled = true;
    sub?.remove?.();
  };
}

import { Platform, StyleSheet, View } from 'react-native';
import { colors } from './theme';

/** В браузере показывает приложение в рамке телефона. На устройстве не меняет вёрстку. */
export default function PhoneFrame({ children }) {
  if (Platform.OS !== 'web') return children;
  return (
    <View style={styles.stage}>
      <View style={styles.device}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  stage: {
    flex: 1,
    width: '100%',
    height: '100%',
    backgroundColor: '#c5ced8',
    alignItems: 'center',
    justifyContent: 'center',
  },
  device: {
    width: 390,
    maxWidth: '100%',
    height: '100%',
    maxHeight: 844,
    backgroundColor: colors.bg,
    overflow: 'hidden',
    borderRadius: 28,
    borderWidth: 8,
    borderColor: '#1B2430',
  },
});

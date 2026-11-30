/**
 * Старый путь — редирект на «Заказы».
 */
import { Redirect } from 'expo-router';

export default function SendToAssemblyRedirect() {
  return <Redirect href="/orders" />;
}

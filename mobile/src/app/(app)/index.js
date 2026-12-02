import { Redirect } from 'expo-router';

/** После входа открываем сводку. */
export default function HomeRedirect() {
  return <Redirect href="/home" />;
}

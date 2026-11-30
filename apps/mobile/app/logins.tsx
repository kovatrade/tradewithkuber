import { Redirect } from 'expo-router';
import { useAuth } from '@/auth';
import { isPlatformAdmin } from '@/roles';

/** Keep old deep links working for administrators; other accounts have no login-history screen. */
export default function Logins() {
  const { me, ready } = useAuth();
  if (!ready) return null;
  return <Redirect href={isPlatformAdmin(me?.role) ? '/admin-tools/logins' : '/'} />;
}

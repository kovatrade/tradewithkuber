import { Redirect, useLocalSearchParams } from 'expo-router';
import { homeFor, useAuth } from '@/auth';
import { isPlatformAdmin } from '@/roles';
import { AdminUserScreen } from '@/admin-screens';

export default function AdminUser() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { me, ready } = useAuth();
  if (!ready) return null;
  if (!me) return <Redirect href="/login" />;
  if (!isPlatformAdmin(me.role)) return <Redirect href={homeFor(me.role)} />;
  return <AdminUserScreen id={id} />;
}

import { redirect } from 'next/navigation';
import { serverSupabase } from '@/lib/supabase/server';
import { LoginClient } from './LoginClient';

export const dynamic = 'force-dynamic';

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ mode?: string | string[]; auth?: string | string[] }>;
}) {
  const supabase = await serverSupabase();
  const { data } = await supabase.auth.getUser();
  if (data.user && !data.user.is_anonymous) {
    redirect('/dashboard');
  }
  const params = await searchParams;
  const firstParam = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  const rawAuth = (firstParam(params.auth) ?? '').toLowerCase();
  const rawMode = (firstParam(params.mode) ?? rawAuth).toLowerCase();
  const initialMode = rawMode === 'signup' || rawMode === 'register' ? 'signup' : 'signin';
  const initialAuthParam =
    rawAuth === 'expired' || rawAuth === 'cancelled' ? rawAuth : undefined;
  return <LoginClient initialMode={initialMode} initialAuthParam={initialAuthParam} />;
}

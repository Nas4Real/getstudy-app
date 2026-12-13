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
  const rawMode = (firstParam(params.mode) ?? firstParam(params.auth) ?? '').toLowerCase();
  const initialMode = rawMode === 'signup' || rawMode === 'register' ? 'signup' : 'signin';
  return <LoginClient initialMode={initialMode} />;
}

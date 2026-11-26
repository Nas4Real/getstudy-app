import { redirect } from 'next/navigation';
import { serverSupabase } from '@/lib/supabase/server';

export default async function ResetPasswordPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const supabase = await serverSupabase();
  const { data } = await supabase.auth.getClaims();
  if (!data?.claims.sub) redirect('/login');
  const { error } = await searchParams;

  async function reset(formData: FormData) {
    'use server';
    const password = String(formData.get('password') ?? '');
    const client = await serverSupabase();
    const { data: session } = await client.auth.getClaims();
    if (!session?.claims.sub) redirect('/login');
    if (password.length < 12) redirect('/reset-password?error=1');
    const result = await client.auth.updateUser({ password });
    if (result.error) redirect('/reset-password?error=1');
    redirect('/dashboard');
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-baseBlack p-5 text-white">
      <form action={reset} className="grid w-full max-w-sm gap-4 rounded-2xl border border-borderPanel bg-panel p-6">
        <h1 className="text-2xl font-bold">Choose a new password</h1>
        {error && <p role="alert" className="text-sm text-rose-300">Could not update the password. Use at least 12 characters or request a new reset link.</p>}
        <label className="grid gap-2 text-sm">New password
          <input type="password" name="password" required minLength={12} autoComplete="new-password" className="rounded-xl border border-borderPanel bg-cardBg px-3 py-2.5" />
        </label>
        <button className="rounded-full bg-white py-2.5 font-semibold text-black">Save password</button>
      </form>
    </main>
  );
}

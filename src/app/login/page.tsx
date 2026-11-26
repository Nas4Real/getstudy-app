'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { browserSupabase } from '@/lib/supabase/client';

type Mode = 'login' | 'signup' | 'recover';

export default function LoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>('login');
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('auth') === 'expired') {
      setError('This link expired or was opened in a different browser. Request a new link to continue.');
    }
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = new FormData(event.currentTarget);
    const email = String(input.get('email') ?? '').trim();
    const password = String(input.get('password') ?? '');
    setPending(true);
    setError('');
    setStatus('');
    try {
      const supabase = browserSupabase();
      const origin = window.location.origin;
      if (mode === 'signup') {
        const result = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: origin + '/auth/callback' } });
        if (result.error) throw result.error;
        setStatus('Check your email and open the confirmation link in this browser.');
      } else if (mode === 'recover') {
        const result = await supabase.auth.resetPasswordForEmail(email, { redirectTo: origin + '/auth/recovery' });
        if (result.error) throw result.error;
        setStatus('If the account exists, a recovery link will arrive by email.');
      } else {
        const result = await supabase.auth.signInWithPassword({ email, password });
        if (result.error) throw result.error;
        router.replace('/dashboard');
        router.refresh();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not complete this request.');
    } finally {
      setPending(false);
    }
  }

  function changeMode(next: Mode) {
    setMode(next);
    setError('');
    setStatus('');
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-baseBlack p-5 text-white">
      <div className="w-full max-w-sm rounded-2xl border border-borderPanel bg-panel p-6">
        <h1 className="text-2xl font-bold">{mode === 'signup' ? 'Create a GetStudy account' : mode === 'recover' ? 'Reset your password' : 'Sign in to GetStudy'}</h1>
        <form onSubmit={submit} className="mt-6 grid gap-4">
          <label className="grid gap-2 text-sm">Email
            <input name="email" type="email" required autoComplete="email" className="rounded-xl border border-borderPanel bg-cardBg px-3 py-2.5" />
          </label>
          {mode !== 'recover' && <label className="grid gap-2 text-sm">Password
            <input name="password" type="password" required minLength={mode === 'signup' ? 12 : undefined} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} className="rounded-xl border border-borderPanel bg-cardBg px-3 py-2.5" />
          </label>}
          {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
          {status && <p role="status" className="text-sm text-cyan-300">{status}</p>}
          <button disabled={pending} className="rounded-full bg-white py-2.5 font-semibold text-black disabled:opacity-60">
            {pending ? 'Working…' : mode === 'signup' ? 'Create account' : mode === 'recover' ? 'Send reset email' : 'Sign in'}
          </button>
        </form>
        <div className="mt-5 flex flex-wrap gap-4 text-sm text-cyan-300">
          {mode !== 'login' && <button type="button" onClick={() => changeMode('login')}>Sign in</button>}
          {mode !== 'signup' && <button type="button" onClick={() => changeMode('signup')}>Create an account</button>}
          {mode !== 'recover' && <button type="button" onClick={() => changeMode('recover')}>Forgot password</button>}
        </div>
      </div>
    </main>
  );
}

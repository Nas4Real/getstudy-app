'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { ShieldCheck, LogOut, Loader2 } from 'lucide-react';
import { browserSupabase } from '@/lib/supabase/client';
import { isSafePostAuthNextPath } from '@/lib/auth/session-assurance';

interface MfaChallengeViewProps {
  readonly nextPath: string;
  readonly email: string;
}

export function MfaChallengeView({ nextPath, email }: MfaChallengeViewProps) {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const safeNext = isSafePostAuthNextPath(nextPath, '/dashboard');

  async function handleVerify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    const digits = code.trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(digits)) {
      setError('Enter the 6-digit code from your authenticator app.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      const supabase = browserSupabase();
      const { data: factorsData, error: factorsErr } = await supabase.auth.mfa.listFactors();
      if (factorsErr || !factorsData) {
        setError('Could not load your authenticator factor. Please try again.');
        return;
      }
      const verifiedTotp = factorsData.totp.find((factor) => factor.status === 'verified');
      if (!verifiedTotp) {
        router.replace(safeNext);
        router.refresh();
        return;
      }

      const { error: verifyErr } = await supabase.auth.mfa.challengeAndVerify({
        factorId: verifiedTotp.id,
        code: digits,
      });
      if (verifyErr) {
        setError('Invalid verification code. Please check your authenticator app and try again.');
        return;
      }

      router.replace(safeNext);
      router.refresh();
    } catch {
      setError('Verification failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSignOut() {
    setSubmitting(true);
    try {
      await browserSupabase().auth.signOut();
    } finally {
      router.replace('/login');
      router.refresh();
    }
  }

  return (
    <main className="min-h-screen flex items-center justify-center bg-neutral-50 px-4 py-12 dark:bg-neutral-950">
      <div className="w-full max-w-md rounded-2xl border border-neutral-200 bg-white p-8 shadow-sm dark:border-neutral-800 dark:bg-neutral-900">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-neutral-900 dark:text-neutral-100">
              Two-factor verification
            </h1>
            <p className="text-xs text-neutral-500 dark:text-neutral-400">
              {email ? `Signed in as ${email}` : 'Authenticator confirmation required'}
            </p>
          </div>
        </div>

        <p className="mb-5 text-sm text-neutral-600 dark:text-neutral-300">
          Enter the 6-digit code from your authenticator app to complete sign-in.
        </p>

        <form onSubmit={handleVerify} className="space-y-4">
          <div>
            <label
              htmlFor="mfa-totp-code"
              className="mb-1.5 block text-xs font-medium text-neutral-700 dark:text-neutral-300"
            >
              Authenticator code
            </label>
            <input
              id="mfa-totp-code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, '').slice(0, 6))}
              placeholder="000000"
              disabled={submitting}
              autoFocus
              className="w-full rounded-xl border border-neutral-300 bg-white px-4 py-2.5 text-center font-mono text-xl tracking-[0.35em] text-neutral-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
            />
          </div>

          {error && (
            <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/50 dark:text-red-300">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting || code.length !== 6}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
            Verify and continue
          </button>
        </form>

        <div className="mt-6 border-t border-neutral-200 pt-4 dark:border-neutral-800">
          <button
            type="button"
            onClick={handleSignOut}
            disabled={submitting}
            className="flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-xs font-medium text-neutral-600 transition hover:bg-neutral-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign out instead
          </button>
        </div>
      </div>
    </main>
  );
}

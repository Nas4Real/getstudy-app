import { Dialog } from '../../common/Dialog';
import { TurnstileWidget } from '../../common/TurnstileWidget';
import { getClientTurnstileSiteKey } from '@/lib/security/turnstile';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import {
  X,
  Eye,
  EyeOff,
  ArrowRight,
  ArrowLeft,
  Check,
  Mail,
  Lock,
  User,
} from 'lucide-react';

let supabaseClientPromise: Promise<typeof import('@/lib/supabase/client')> | null = null;

function preloadBrowserSupabase() {
  if (!supabaseClientPromise) {
    supabaseClientPromise = import('@/lib/supabase/client').catch((err) => {
      supabaseClientPromise = null;
      throw err;
    });
  }
  return supabaseClientPromise;
}

export type AuthMode = 'signin' | 'signup' | 'forgot';

interface AlulaAuthModalProps {
  isOpen: boolean;
  initialMode?: 'signin' | 'signup';
  initialAuthParam?: 'expired' | 'cancelled';
  inline?: boolean;
  onClose: () => void;
  onSuccess: (mode: 'signin' | 'signup') => void;
}

function authParamErrorMessage(authParam: string | null | undefined): string {
  if (authParam === 'expired') {
    return 'This link expired or was opened in a different browser. Request a new link and open it here.';
  }
  if (authParam === 'cancelled') {
    return 'Google sign-in was cancelled. You can try again or continue with email.';
  }
  return '';
}

export const AlulaAuthModal: React.FC<AlulaAuthModalProps> = React.memo(({
  isOpen,
  initialMode = 'signin',
  initialAuthParam,
  inline = false,
  onClose,
  onSuccess,
}) => {
  const router = useRouter();
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [oauthLoading, setOauthLoading] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [error, setError] = useState(() => authParamErrorMessage(initialAuthParam));
  const [confirmation, setConfirmation] = useState(false);
  const googleAuthEnabled = process.env.NEXT_PUBLIC_GOOGLE_OAUTH_ENABLED === '1';
  const turnstileSiteKey = getClientTurnstileSiteKey();
  const [captchaToken, setCaptchaToken] = useState<string | null>(null);
  const [captchaResetKey, setCaptchaResetKey] = useState(0);
  const modalSyncKey = `${isOpen ? 'open' : 'closed'}:${initialMode}`;
  const [prevModalSyncKey, setPrevModalSyncKey] = useState(modalSyncKey);
  const inlineDialogRef = useRef<HTMLDivElement>(null);
  const HeadingTag: 'h1' | 'h2' = inline ? 'h1' : 'h2';

  useEffect(() => {
    if (!isOpen || initialAuthParam) return;
    const message = authParamErrorMessage(new URLSearchParams(window.location.search).get('auth'));
    if (!message) return;
    let active = true;
    queueMicrotask(() => {
      if (active) setError((prev) => prev || message);
    });
    return () => {
      active = false;
    };
  }, [isOpen, initialAuthParam]);

  if (prevModalSyncKey !== modalSyncKey) {
    setPrevModalSyncKey(modalSyncKey);
    if (!isOpen) {
      setConfirmation(false);
      setResetSent(false);
      setPassword('');
      setShowPassword(false);
      setIsLoading(false);
      setOauthLoading(false);
      setError('');
      setCaptchaToken(null);
      setCaptchaResetKey((k) => k + 1);
    } else {
      setMode(initialMode);
      setConfirmation(false);
      setResetSent(false);
      setPassword('');
      setShowPassword(false);
      setIsLoading(false);
      setOauthLoading(false);
      setCaptchaToken(null);
      setCaptchaResetKey((k) => k + 1);
    }
  }

  useEffect(() => {
    if (!isOpen) return;
    const handlePageShow = () => {
      setIsLoading(false);
      setOauthLoading(false);
    };
    window.addEventListener('pageshow', handlePageShow);
    return () => window.removeEventListener('pageshow', handlePageShow);
  }, [isOpen]);

  const warmAuthClient = useCallback(() => {
    void preloadBrowserSupabase().catch(() => {});
  }, []);

  const switchMode = (newMode: AuthMode) => {
    if (isLoading || newMode === mode) return;
    setError('');
    setPassword('');
    setShowPassword(false);
    setResetSent(false);
    setConfirmation(false);
    setCaptchaToken(null);
    setCaptchaResetKey((k) => k + 1);
    setMode(newMode);
  };

  const close = useCallback(() => {
    if (!isLoading) onClose();
  }, [isLoading, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = overflow; };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !inline) return;
    const dialogEl = inlineDialogRef.current;
    const target = dialogEl?.querySelector<HTMLElement>('[data-autofocus]');
    target?.focus();
  }, [isOpen, inline, mode]);

  useEffect(() => {
    if (!isOpen || !inline) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, inline, close]);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (isLoading || confirmation) return;
    const address = email.trim();
    if (turnstileSiteKey && !captchaToken) {
      setError('Please complete the human verification check and try again.');
      return;
    }
    const tokenForRequest = captchaToken ?? undefined;
    setError('');
    setIsLoading(true);
    try {
      const { browserSupabase } = await preloadBrowserSupabase();
      const { auth } = browserSupabase();
      const origin = window.location.origin;
      if (mode === 'forgot') {
        const result = await auth.resetPasswordForEmail(address, {
          redirectTo: origin + '/auth/recovery',
          ...(tokenForRequest ? { captchaToken: tokenForRequest } : {}),
        });
        if (result.error) throw result.error;
        setResetSent(true);
      } else if (mode === 'signup') {
        if (!name.trim()) { setError('Enter your name.'); return; }
        const result = await auth.signUp({
          email: address,
          password,
          options: {
            data: { full_name: name.trim() },
            emailRedirectTo: origin + '/auth/callback',
            ...(tokenForRequest ? { captchaToken: tokenForRequest } : {}),
          },
        });
        if (result.error) throw result.error;
        if (result.data.session) onSuccess('signup');
        else { setPassword(''); setConfirmation(true); }
      } else {
        const result = await auth.signInWithPassword({
          email: address,
          password,
          ...(tokenForRequest ? { options: { captchaToken: tokenForRequest } } : {}),
        });
        if (result.error || !result.data.session) { setError('Check your email and password, and confirm your email before signing in.'); return; }
        const { data: aalData } = await auth.mfa.getAuthenticatorAssuranceLevel().catch(() => ({ data: null }));
        if (aalData?.nextLevel === 'aal2' && aalData.currentLevel !== 'aal2') {
          router.push('/auth/mfa?next=%2Fdashboard');
          return;
        }
        onSuccess('signin');
      }
    } catch {
      setError('Could not complete this request. Check your details and try again.');
    } finally {
      if (turnstileSiteKey) {
        setCaptchaToken(null);
        setCaptchaResetKey((k) => k + 1);
      }
      setIsLoading(false);
    }
  }

  async function handleGoogleAuth() {
    if (!googleAuthEnabled || isLoading || confirmation) return;
    setError('');
    setIsLoading(true);
    setOauthLoading(true);
    try {
      const { browserSupabase } = await preloadBrowserSupabase();
      const { auth } = browserSupabase();
      const next = mode === 'signup' ? '/onboarding' : '/dashboard';
      const redirectTo = `${window.location.origin}/auth/callback?next=${encodeURIComponent(next)}`;
      const { data, error: oauthError } = await auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo,
          queryParams: {
            prompt: 'select_account',
          },
        },
      });
      if (oauthError) throw oauthError;
      if (!data?.url) {
        setIsLoading(false);
        setOauthLoading(false);
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message.toLowerCase() : '';
      if (message.includes('provider is not enabled') || message.includes('unsupported provider')) {
        setError('Google sign-in is not enabled on this Supabase project yet.');
      } else {
        setError('Could not start Google sign-in. Please try again.');
      }
      setIsLoading(false);
      setOauthLoading(false);
    }
  }

  if (!isOpen) return null;

  const modalBody = (
    <div
      ref={inline ? inlineDialogRef : undefined}
      role={inline ? 'dialog' : undefined}
      aria-modal={inline ? 'true' : undefined}
      aria-label={inline ? 'Account access' : undefined}
      data-landing="true"
      data-lenis-prevent
      onFocusCapture={warmAuthClient}
      onKeyDownCapture={warmAuthClient}
      onPointerEnter={warmAuthClient}
      className="fixed inset-0 z-[120] flex items-center justify-center p-3 sm:p-5 md:p-6 overflow-y-auto"
    >
      {/* Ambient Deep Frosted Backdrop (Obsidian Black) */}
      <div
        onClick={close}
        className="fixed inset-0 bg-black/90 transition-opacity duration-150 motion-reduce:transition-none"
        aria-hidden="true"
      />

      {/* Elevated & Spacious Modal Card (Pure Obsidian Black - CSS Composited) */}
      <div
        className="relative w-full max-w-[500px] rounded-3xl bg-black border border-white/[0.1] shadow-[0_32px_96px_rgba(0,0,0,0.98),inset_0_1px_0_0_rgba(255,255,255,0.08)] transform-gpu p-6 sm:p-8 md:p-10 z-10 overflow-hidden my-auto text-center font-jakarta animate-fade-in motion-reduce:animate-none"
      >
            {/* Top Specular Rim Reflection */}
            <div className="absolute top-0 inset-x-0 h-px bg-gradient-to-r from-transparent via-white/20 to-transparent pointer-events-none" />

            {/* Soft Ambient Glow at top */}
            <div className="absolute top-0 left-1/2 -translate-x-1/2 w-64 h-32 bg-white/[0.03] blur-3xl pointer-events-none rounded-full transform-gpu" />

            {/* Close Button */}
            <button
              type="button"
              onClick={close}
              aria-label="Close modal"
              className="absolute top-5 right-5 w-9 h-9 rounded-full bg-white/[0.04] hover:bg-white/[0.08] text-zinc-400 hover:text-white border border-white/[0.08] hover:border-white/25 focus-visible:outline-none focus-visible:border-white/40 focus-visible:ring-1 focus-visible:ring-white/20 flex items-center justify-center transition-all duration-150 cursor-pointer active:scale-95 z-30"
            >
              <X className="w-4 h-4" />
            </button>

            {error && <p role="alert" className="my-4 text-sm text-rose-300">{error}</p>}
            {confirmation && <p role="status" className="my-4 text-sm text-emerald-300">Check your email and open the confirmation link in this browser.</p>}
            <div className="relative w-full overflow-hidden">
                <div
                  key={mode}
                  className="w-full flex flex-col text-center animate-fade-in motion-reduce:animate-none"
                >
                  {/* === SIGN IN VIEW === */}
                  {mode === 'signin' && (
                    <>
                      {/* Editorial Title */}
                      <HeadingTag
                        className="text-2xl sm:text-3xl md:text-[34px] font-extrabold text-white tracking-tight leading-[1.2] mb-3 pt-1 sm:pt-2 font-jakarta"
                      >
                        Welcome back to your <br />
                        <span className="font-serif italic font-bold text-[#facc15]">
                          second brain.
                        </span>
                      </HeadingTag>

                      {/* Editorial Subtitle */}
                      <p
                        className="text-[14.5px] sm:text-[15.5px] text-zinc-300 font-normal leading-relaxed mb-6 max-w-sm sm:max-w-md mx-auto font-jakarta"
                      >
                        All your thoughts, right where you left them.
                      </p>

                      {/* Full-Width Google OAuth Button */}
                      <div className="mb-6">
                        <button
                          type="button"
                          onClick={() => void handleGoogleAuth()}
                          disabled={!googleAuthEnabled || isLoading || confirmation}
                          aria-disabled={!googleAuthEnabled || isLoading || confirmation}
                          title={googleAuthEnabled ? undefined : 'Google sign-in is coming soon'}
                          className={`min-h-13 sm:min-h-14 w-full rounded-2xl border px-4 py-2 text-[15px] sm:text-base font-semibold font-jakarta transition-all duration-150 inline-flex flex-wrap items-center justify-center gap-2.5 sm:gap-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_1px_3px_rgba(0,0,0,0.5)] group ${
                            googleAuthEnabled
                              ? 'bg-white/[0.04] hover:bg-white/[0.08] border-white/[0.1] hover:border-white/25 focus-visible:outline-none focus-visible:border-white/40 focus-visible:ring-1 focus-visible:ring-white/20 text-white cursor-pointer active:scale-[0.99] disabled:opacity-50 hover:shadow-[0_4px_20px_rgba(255,255,255,0.06)]'
                              : 'bg-white/[0.02] border-white/[0.08] text-zinc-400 cursor-not-allowed opacity-65'
                          }`}
                        >
                          {oauthLoading ? (
                            <div className="w-4.5 h-4.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                          ) : (
                            <GoogleIcon />
                          )}
                          <span className={`font-jakarta font-semibold ${googleAuthEnabled ? 'group-hover:text-white transition-colors duration-150' : ''}`}>
                            Continue with Google
                          </span>
                          {!googleAuthEnabled && (
                            <span className="whitespace-nowrap rounded-full border border-white/[0.12] bg-white/[0.06] px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-zinc-300">
                              Coming soon
                            </span>
                          )}
                        </button>
                      </div>

                      {/* Hairline Divider */}
                      <div className="relative mb-6 flex items-center justify-center">
                        <div className="absolute inset-0 flex items-center">
                          <div className="w-full border-t border-white/[0.08]" />
                        </div>
                        <span
                          className="relative bg-black px-4 text-sm sm:text-[14.5px] text-zinc-400 font-medium font-jakarta"
                        >
                          or continue with email
                        </span>
                      </div>

                      {/* Sign In Form */}
                      <form onSubmit={handleSubmit} className="flex flex-col gap-4 text-left font-jakarta">
                        {/* Email Field */}
                        <div className="group">
                          <label
                            htmlFor="signin-email"
                            className="block text-[14.5px] sm:text-[15.5px] font-bold text-zinc-300 group-focus-within:text-white group-hover:text-zinc-200 mb-2.5 font-jakarta tracking-tight transition-colors duration-150"
                          >
                            Email address
                          </label>
                          <div className="relative flex items-center">
                            <Mail className="absolute left-4 w-5 h-5 text-zinc-500 group-hover:text-zinc-300 group-focus-within:text-white transition-colors duration-150 pointer-events-none" />
                            <input
                              id="signin-email"
                              type="email" autoComplete="email" data-autofocus
                              required
                              value={email}
                              onChange={(e) => setEmail(e.target.value)}
                              placeholder="name@example.com"
                              className="auth-input w-full h-13 sm:h-14 rounded-2xl bg-black border border-white/[0.1] hover:border-white/25 hover:bg-white/[0.01] focus:border-white/50 focus:bg-white/[0.02] focus:ring-1 focus:ring-white/20 pl-12 pr-4 text-[15px] sm:text-base text-white placeholder:text-zinc-500 font-medium font-jakarta outline-none transition-all duration-150 shadow-[inset_0_1.5px_3px_rgba(0,0,0,0.5)]"
                            />
                          </div>
                        </div>

                        {/* Password Field */}
                        <div className="group">
                          <div className="flex items-center justify-between mb-2.5">
                            <label
                              htmlFor="signin-password"
                              className="block text-[14.5px] sm:text-[15.5px] font-bold text-zinc-300 group-focus-within:text-white group-hover:text-zinc-200 font-jakarta tracking-tight transition-colors duration-150"
                            >
                              Password
                            </label>
                            <button
                              type="button"
                              onClick={() => switchMode('forgot')}
                              className="text-xs sm:text-[13.5px] font-medium text-zinc-400 hover:text-white focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30 rounded px-1 transition-colors duration-150 cursor-pointer font-jakarta"
                            >
                              Forgot password?
                            </button>
                          </div>
                          <div className="relative flex items-center">
                            <Lock className="absolute left-4 w-5 h-5 text-zinc-500 group-hover:text-zinc-300 group-focus-within:text-white transition-colors duration-150 pointer-events-none" />
                            <input
                              id="signin-password" aria-label="Password" autoComplete="current-password"
                              type={showPassword ? 'text' : 'password'}
                              required
                              value={password}
                              onChange={(e) => setPassword(e.target.value)}
                              placeholder="Enter your password"
                              className="auth-input w-full h-13 sm:h-14 rounded-2xl bg-black border border-white/[0.1] hover:border-white/25 hover:bg-white/[0.01] focus:border-white/50 focus:bg-white/[0.02] focus:ring-1 focus:ring-white/20 pl-12 pr-12 text-[15px] sm:text-base text-white placeholder:text-zinc-500 font-medium font-jakarta outline-none transition-all duration-150 shadow-[inset_0_1.5px_3px_rgba(0,0,0,0.5)]"
                            />
                            <button
                              type="button"
                              onClick={() => setShowPassword(!showPassword)}
                              aria-label={showPassword ? 'Hide secret' : 'Show secret'}
                              className="absolute right-3.5 p-2 rounded-xl text-zinc-400 hover:text-white hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30 transition-all duration-150 cursor-pointer"
                            >
                              {showPassword ? (
                                <EyeOff className="w-5 h-5" />
                              ) : (
                                <Eye className="w-5 h-5" />
                              )}
                            </button>
                          </div>
                        </div>

                        {turnstileSiteKey && (
                          <TurnstileWidget
                            siteKey={turnstileSiteKey}
                            action="signin"
                            resetKey={captchaResetKey}
                            onToken={setCaptchaToken}
                            className="mt-1"
                          />
                        )}

                        {/* Primary Sign In Button */}
                        <button
                          type="submit"
                          disabled={isLoading || confirmation || Boolean(turnstileSiteKey && !captchaToken)}
                          className="group mt-2.5 h-13 sm:h-14 w-full rounded-2xl bg-white hover:bg-zinc-100 text-zinc-950 font-bold text-[15.5px] sm:text-[16.5px] font-jakarta transition-all duration-150 cursor-pointer inline-flex items-center justify-center gap-2.5 active:scale-[0.99] disabled:opacity-50 shadow-[0_4px_24px_rgba(255,255,255,0.16)] hover:shadow-[0_6px_28px_rgba(255,255,255,0.22)] border border-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                        >
                          {isLoading && !oauthLoading ? (
                            <div className="w-4.5 h-4.5 border-2 border-zinc-950 border-t-transparent rounded-full animate-spin" />
                          ) : (
                            <>
                              <span className="font-jakarta font-bold">
                                Sign in
                              </span>
                              <ArrowRight className="w-4.5 h-4.5 stroke-[2.4] text-zinc-950 group-hover:translate-x-0.5 transition-transform duration-150" />
                            </>
                          )}
                        </button>
                      </form>

                      {/* Footer Switch */}
                      <div className="mt-6 pt-5 border-t border-white/[0.08] text-center">
                        <p
                          className="text-sm sm:text-[14.5px] text-zinc-300 font-jakarta"
                        >
                          Don&apos;t have an account?{' '}
                          <button
                            type="button"
                            onClick={() => switchMode('signup')}
                            className="font-bold text-white hover:text-zinc-200 hover:underline underline-offset-4 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30 rounded px-1 transition-all cursor-pointer font-jakarta"
                          >
                            Create an account →
                          </button>
                        </p>
                      </div>
                    </>
                  )}

                  {/* === SIGN UP VIEW === */}
                  {mode === 'signup' && (
                    <>
                      {/* Editorial Title */}
                      <HeadingTag
                        className="text-2xl sm:text-3xl md:text-[34px] font-extrabold text-white tracking-tight leading-[1.2] mb-3 pt-1 sm:pt-2 font-jakarta"
                      >
                        Build your personal <br />
                        <span className="font-serif italic font-bold text-[#facc15]">
                          cognitive OS.
                        </span>
                      </HeadingTag>

                      {/* Editorial Subtitle */}
                      <p
                        className="text-[14.5px] sm:text-[15.5px] text-zinc-300 font-normal leading-relaxed mb-6 max-w-sm sm:max-w-md mx-auto font-jakarta"
                      >
                        Your thoughts, memory, and schedule in sync.
                      </p>

                      {!confirmation && (
                        <>
                          {/* Full-Width Google OAuth Button */}
                          <div className="mb-6">
                            <button
                              type="button"
                              onClick={() => void handleGoogleAuth()}
                              disabled={!googleAuthEnabled || isLoading || confirmation}
                              aria-disabled={!googleAuthEnabled || isLoading || confirmation}
                              title={googleAuthEnabled ? undefined : 'Google sign-in is coming soon'}
                              className={`min-h-13 sm:min-h-14 w-full rounded-2xl border px-4 py-2 text-[15px] sm:text-base font-semibold font-jakarta transition-all duration-150 inline-flex flex-wrap items-center justify-center gap-2.5 sm:gap-3 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_1px_3px_rgba(0,0,0,0.5)] group ${
                                googleAuthEnabled
                                  ? 'bg-white/[0.04] hover:bg-white/[0.08] border-white/[0.1] hover:border-white/25 focus-visible:outline-none focus-visible:border-white/40 focus-visible:ring-1 focus-visible:ring-white/20 text-white cursor-pointer active:scale-[0.99] disabled:opacity-50 hover:shadow-[0_4px_20px_rgba(255,255,255,0.06)]'
                                  : 'bg-white/[0.02] border-white/[0.08] text-zinc-400 cursor-not-allowed opacity-65'
                              }`}
                            >
                              {oauthLoading ? (
                                <div className="w-4.5 h-4.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                              ) : (
                                <GoogleIcon />
                              )}
                              <span className={`font-jakarta font-semibold ${googleAuthEnabled ? 'group-hover:text-white transition-colors duration-150' : ''}`}>
                                Continue with Google
                              </span>
                              {!googleAuthEnabled && (
                                <span className="whitespace-nowrap rounded-full border border-white/[0.12] bg-white/[0.06] px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wider text-zinc-300">
                                  Coming soon
                                </span>
                              )}
                            </button>
                          </div>

                          {/* Hairline Divider */}
                          <div className="relative mb-6 flex items-center justify-center">
                            <div className="absolute inset-0 flex items-center">
                              <div className="w-full border-t border-white/[0.08]" />
                            </div>
                            <span
                              className="relative bg-black px-4 text-sm sm:text-[14.5px] text-zinc-400 font-medium font-jakarta"
                            >
                              or continue with email
                            </span>
                          </div>

                          <form onSubmit={handleSubmit} className="flex flex-col gap-4 text-left font-jakarta">
                        {/* Full Name Field */}
                        <div className="group">
                          <label
                            htmlFor="signup-name"
                            className="block text-[14.5px] sm:text-[15.5px] font-bold text-zinc-300 group-focus-within:text-white group-hover:text-zinc-200 mb-2.5 font-jakarta tracking-tight transition-colors duration-150"
                          >
                            Full name
                          </label>
                          <div className="relative flex items-center">
                            <User className="absolute left-4 w-5 h-5 text-zinc-500 group-hover:text-zinc-300 group-focus-within:text-white transition-colors duration-150 pointer-events-none" />
                            <input
                              id="signup-name" maxLength={80} autoComplete="name" data-autofocus
                              type="text"
                              required
                              value={name}
                              onChange={(e) => setName(e.target.value)}
                              placeholder="Alex Morgan"
                              className="auth-input w-full h-13 sm:h-14 rounded-2xl bg-black border border-white/[0.1] hover:border-white/25 hover:bg-white/[0.01] focus:border-white/50 focus:bg-white/[0.02] focus:ring-1 focus:ring-white/20 pl-12 pr-4 text-[15px] sm:text-base text-white placeholder:text-zinc-500 font-medium font-jakarta outline-none transition-all duration-150 shadow-[inset_0_1.5px_3px_rgba(0,0,0,0.5)]"
                            />
                          </div>
                        </div>

                        {/* Email Field */}
                        <div className="group">
                          <label
                            htmlFor="signup-email"
                            className="block text-[14.5px] sm:text-[15.5px] font-bold text-zinc-300 group-focus-within:text-white group-hover:text-zinc-200 mb-2.5 font-jakarta tracking-tight transition-colors duration-150"
                          >
                            Email address
                          </label>
                          <div className="relative flex items-center">
                            <Mail className="absolute left-4 w-5 h-5 text-zinc-500 group-hover:text-zinc-300 group-focus-within:text-white transition-colors duration-150 pointer-events-none" />
                            <input
                              id="signup-email"
                              type="email" autoComplete="email" data-autofocus
                              required
                              value={email}
                              onChange={(e) => setEmail(e.target.value)}
                              placeholder="name@university.edu"
                              className="auth-input w-full h-13 sm:h-14 rounded-2xl bg-black border border-white/[0.1] hover:border-white/25 hover:bg-white/[0.01] focus:border-white/50 focus:bg-white/[0.02] focus:ring-1 focus:ring-white/20 pl-12 pr-4 text-[15px] sm:text-base text-white placeholder:text-zinc-500 font-medium font-jakarta outline-none transition-all duration-150 shadow-[inset_0_1.5px_3px_rgba(0,0,0,0.5)]"
                            />
                          </div>
                        </div>

                        {/* Password Field */}
                        <div className="group">
                          <label
                            htmlFor="signup-password"
                            className="block text-[14.5px] sm:text-[15.5px] font-bold text-zinc-300 group-focus-within:text-white group-hover:text-zinc-200 mb-2.5 font-jakarta tracking-tight transition-colors duration-150"
                          >
                            Password
                          </label>
                          <div className="relative flex items-center">
                            <Lock className="absolute left-4 w-5 h-5 text-zinc-500 group-hover:text-zinc-300 group-focus-within:text-white transition-colors duration-150 pointer-events-none" />
                            <input
                              id="signup-password" minLength={12} autoComplete="new-password"
                              type={showPassword ? 'text' : 'password'}
                              required
                              value={password}
                              onChange={(e) => setPassword(e.target.value)}
                              placeholder="At least 12 characters"
                              className="auth-input w-full h-13 sm:h-14 rounded-2xl bg-black border border-white/[0.1] hover:border-white/25 hover:bg-white/[0.01] focus:border-white/50 focus:bg-white/[0.02] focus:ring-1 focus:ring-white/20 pl-12 pr-12 text-[15px] sm:text-base text-white placeholder:text-zinc-500 font-medium font-jakarta outline-none transition-all duration-150 shadow-[inset_0_1.5px_3px_rgba(0,0,0,0.5)]"
                            />
                            <button
                              type="button"
                              onClick={() => setShowPassword(!showPassword)}
                              aria-label={showPassword ? 'Hide secret' : 'Show secret'}
                              className="absolute right-3.5 p-2 rounded-xl text-zinc-400 hover:text-white hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30 transition-all duration-150 cursor-pointer"
                            >
                              {showPassword ? (
                                <EyeOff className="w-5 h-5" />
                              ) : (
                                <Eye className="w-5 h-5" />
                              )}
                            </button>
                          </div>
                        </div>

                        {turnstileSiteKey && (
                          <TurnstileWidget
                            siteKey={turnstileSiteKey}
                            action="signup"
                            resetKey={captchaResetKey}
                            onToken={setCaptchaToken}
                            className="mt-1"
                          />
                        )}

                        {/* Primary Sign Up Button */}
                        <button
                          type="submit"
                          disabled={isLoading || confirmation || Boolean(turnstileSiteKey && !captchaToken)}
                          className="group mt-2.5 h-13 sm:h-14 w-full rounded-2xl bg-white hover:bg-zinc-100 text-zinc-950 font-bold text-[15.5px] sm:text-[16.5px] font-jakarta transition-all duration-150 cursor-pointer inline-flex items-center justify-center gap-2.5 active:scale-[0.99] disabled:opacity-50 shadow-[0_4px_24px_rgba(255,255,255,0.16)] hover:shadow-[0_6px_28px_rgba(255,255,255,0.22)] border border-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                        >
                          {isLoading && !oauthLoading ? (
                            <div className="w-4.5 h-4.5 border-2 border-zinc-950 border-t-transparent rounded-full animate-spin" />
                          ) : (
                            <>
                              <span className="font-jakarta font-bold">
                                Create account & get started
                              </span>
                              <ArrowRight className="w-4.5 h-4.5 stroke-[2.4] text-zinc-950 group-hover:translate-x-0.5 transition-transform duration-150" />
                            </>
                          )}
                        </button>
                      </form>
                        </>
                      )}

                      {/* Footer Switch */}
                      <div className="mt-6 pt-5 border-t border-white/[0.08] text-center">
                        <p
                          className="text-sm sm:text-[14.5px] text-zinc-300 font-jakarta"
                        >
                          Already have an account?{' '}
                          <button
                            type="button"
                            onClick={() => switchMode('signin')}
                            className="font-bold text-white hover:text-zinc-200 hover:underline underline-offset-4 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30 rounded px-1 transition-all cursor-pointer font-jakarta"
                          >
                            Sign in →
                          </button>
                        </p>
                      </div>
                    </>
                  )}

                  {/* === FORGOT PASSWORD VIEW === */}
                  {mode === 'forgot' && (
                    <>
                      {/* Editorial Title */}
                      <HeadingTag
                        className="text-2xl sm:text-3xl md:text-[34px] font-extrabold text-white tracking-tight leading-[1.2] mb-3 pt-1 sm:pt-2 font-jakarta"
                      >
                        Recover your <br />
                        <span className="font-serif italic font-bold text-[#facc15]">
                          workspace.
                        </span>
                      </HeadingTag>

                      {/* Editorial Subtitle */}
                      <p
                        className="text-[14.5px] sm:text-[15.5px] text-zinc-300 font-normal leading-relaxed mb-6 max-w-sm sm:max-w-md mx-auto font-jakarta"
                      >
                        Enter your email to receive a secure recovery link.
                      </p>

                      {resetSent ? (
                        <SuccessResetMessage
                          email={email}
                          onBack={() => {
                            setResetSent(false);
                            switchMode('signin');
                          }}
                        />
                      ) : (
                        <form onSubmit={handleSubmit} className="flex flex-col gap-4 text-left font-jakarta">
                          {/* Email Field */}
                          <div className="group">
                            <label
                              htmlFor="forgot-email"
                              className="block text-[14.5px] sm:text-[15.5px] font-bold text-zinc-300 group-focus-within:text-white group-hover:text-zinc-200 mb-2.5 font-jakarta tracking-tight transition-colors duration-150"
                            >
                              Email address
                            </label>
                            <div className="relative flex items-center">
                              <Mail className="absolute left-4 w-5 h-5 text-zinc-500 group-hover:text-zinc-300 group-focus-within:text-white transition-colors duration-150 pointer-events-none" />
                              <input
                                id="forgot-email"
                                type="email" autoComplete="email" data-autofocus
                                required
                                value={email}
                                onChange={(e) => setEmail(e.target.value)}
                                placeholder="name@example.com"
                                className="auth-input w-full h-13 sm:h-14 rounded-2xl bg-black border border-white/[0.1] hover:border-white/25 hover:bg-white/[0.01] focus:border-white/50 focus:bg-white/[0.02] focus:ring-1 focus:ring-white/20 pl-12 pr-4 text-[15px] sm:text-base text-white placeholder:text-zinc-500 font-medium font-jakarta outline-none transition-all duration-150 shadow-[inset_0_1.5px_3px_rgba(0,0,0,0.5)]"
                              />
                            </div>
                          </div>

                          {turnstileSiteKey && (
                            <TurnstileWidget
                              siteKey={turnstileSiteKey}
                              action="forgot"
                              resetKey={captchaResetKey}
                              onToken={setCaptchaToken}
                              className="mt-1"
                            />
                          )}

                          {/* Primary Submit Button */}
                          <button
                            type="submit"
                            disabled={isLoading || confirmation || Boolean(turnstileSiteKey && !captchaToken)}
                            className="group mt-2.5 h-13 sm:h-14 w-full rounded-2xl bg-white hover:bg-zinc-100 text-zinc-950 font-bold text-[15.5px] sm:text-[16.5px] font-jakarta transition-all duration-150 cursor-pointer inline-flex items-center justify-center gap-2.5 active:scale-[0.99] disabled:opacity-50 shadow-[0_4px_24px_rgba(255,255,255,0.16)] hover:shadow-[0_6px_28px_rgba(255,255,255,0.22)] border border-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                          >
                            {isLoading ? (
                              <div className="w-4.5 h-4.5 border-2 border-zinc-950 border-t-transparent rounded-full animate-spin" />
                            ) : (
                              <>
                                <span className="font-jakarta font-bold">
                                  Send reset link
                                </span>
                                <ArrowRight className="w-4.5 h-4.5 stroke-[2.4] text-zinc-950 group-hover:translate-x-0.5 transition-transform duration-150" />
                              </>
                            )}
                          </button>
                        </form>
                      )}

                      {/* Footer Back Link */}
                      {!resetSent && (
                        <div className="mt-6 pt-5 border-t border-white/[0.08] text-center">
                          <button
                            type="button"
                            onClick={() => switchMode('signin')}
                            className="text-sm sm:text-[14.5px] text-zinc-300 hover:text-white font-medium cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/30 rounded px-2 py-1 transition-colors inline-flex items-center gap-1.5 font-jakarta"
                          >
                            <ArrowLeft className="w-4 h-4" />
                            <span>Back to sign in</span>
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
            </div>
          </div>
        </div>
  );

  if (inline) return modalBody;

  return (
    <Dialog label="Account access" onClose={close}>
      {modalBody}
    </Dialog>
  );
});

/* --- Helper Sub-components --- */

const SuccessResetMessage: React.FC<{ email: string; onBack: () => void }> = ({
  email,
  onBack,
}) => (
  <div className="flex flex-col items-center text-center py-6 font-jakarta">
    <div className="w-12 h-12 rounded-full bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 flex items-center justify-center mb-4">
      <Check className="w-6 h-6 stroke-[2.5]" />
    </div>
    <h3 className="text-base font-bold text-white mb-1.5 font-jakarta">
      Check your inbox
    </h3>
    <p className="text-xs text-zinc-400 max-w-xs mb-6 font-jakarta">
      If an account exists, a recovery link will arrive at{' '}
      <span className="text-zinc-200 font-medium">{email}</span>.
    </p>
    <button
      type="button"
      onClick={onBack}
      className="inline-flex items-center gap-1.5 text-xs text-zinc-300 hover:text-white font-medium cursor-pointer transition-colors font-jakarta"
    >
      <ArrowLeft className="w-3.5 h-3.5" />
      <span>Back to Sign In</span>
    </button>
  </div>
);

const GoogleIcon: React.FC = () => (
  <svg
    width="20"
    height="20"
    viewBox="0 0 24 24"
    className="w-5 h-5 shrink-0"
    style={{ width: 20, height: 20 }}
    aria-hidden="true"
  >
    <path
      fill="#EA4335"
      d="M12 5c1.6 0 3 .6 4.1 1.6l3.1-3.1C17.3 1.8 14.8 1 12 1 7.5 1 3.7 3.6 1.9 7.3l3.7 2.9C6.5 7.4 9 5 12 5z"
    />
    <path
      fill="#4285F4"
      d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.8-2.4 3.7l3.7 2.9c2.2-2 3.7-5 3.7-8.8z"
    />
    <path
      fill="#FBBC05"
      d="M5.6 14.8c-.2-.7-.4-1.5-.4-2.3s.2-1.6.4-2.3L1.9 7.3C.7 9.7 0 12 0 14.5s.7 4.8 1.9 7.2l3.7-2.9z"
    />
    <path
      fill="#34A853"
      d="M12 23c3.2 0 6-1.1 8-3l-3.7-2.9c-1.1.7-2.5 1.2-4.3 1.2-3 0-5.5-2-6.4-4.8L1.9 16.4C3.7 20.4 7.5 23 12 23z"
    />
  </svg>
);

AlulaAuthModal.displayName = 'AlulaAuthModal';
export default AlulaAuthModal;

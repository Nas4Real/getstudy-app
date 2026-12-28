'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bell, HardDrive, KeyRound, LogOut, ShieldCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { NotificationPreferencesModal, type NotificationSettings } from '../modals/NotificationPreferencesModal';
import { NotificationBell } from '../notifications/NotificationBell';
import { TurnstileWidget } from '../common/TurnstileWidget';
import { getClientTurnstileSiteKey } from '@/lib/security/turnstile';
import { useResource } from '../workspace/useResource';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { browserSupabase } from '@/lib/supabase/client';
import { check } from '@/lib/workspace/data';
import type { TablesUpdate } from '@backend/database.types';
import { GoogleDriveSection } from './GoogleDriveSection';

const preferenceFields = {
  exam48h: 'exam_48h', examMorning: 'exam_morning', class15m: 'class_15m',
  assignment24h: 'assignment_24h', assignment2h: 'assignment_2h',
  driveSync: 'drive_sync', soundEffects: 'sound_effects',
} as const satisfies Record<keyof NotificationSettings, string>;
const preferenceKeys = Object.keys(preferenceFields) as (keyof NotificationSettings)[];

export function SettingsView({ openNotificationPreferences = false }: { openNotificationPreferences?: boolean }) {
  const router = useRouter();
  const { user, zone, refreshZone, refreshReminders, invalidateCache, notify, signOut } = useWorkspace();
  const [showPreferences, setShowPreferences] = useState(openNotificationPreferences);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [zoneError, setZoneError] = useState('');
  const [totpFactorId, setTotpFactorId] = useState<string | null>(null);
  const [totpLoading, setTotpLoading] = useState(true);
  const [totpEnroll, setTotpEnroll] = useState<{ factorId: string; qrCode: string; secret: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpNotice, setTotpNotice] = useState<string | null>(null);
  const turnstileSiteKey = getClientTurnstileSiteKey();
  const [showRecoveryCaptcha, setShowRecoveryCaptcha] = useState(false);
  const [recoveryCaptchaToken, setRecoveryCaptchaToken] = useState<string | null>(null);
  const [recoveryCaptchaResetKey, setRecoveryCaptchaResetKey] = useState(0);

  const loadMfaFactors = useCallback(async (showSpinner = true) => {
    if (showSpinner) setTotpLoading(true);
    try {
      const { data, error: mfaErr } = await browserSupabase().auth.mfa.listFactors();
      if (!mfaErr && data) {
        const verified = data.totp.find((f) => f.status === 'verified') ?? null;
        setTotpFactorId(verified ? verified.id : null);
      }
    } catch {
      // MFA may not be enabled on this Auth instance
    } finally {
      setTotpLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (active) void loadMfaFactors(false);
    });
    return () => {
      active = false;
    };
  }, [loadMfaFactors]);

  function startTotpEnroll() {
    setTotpNotice(null);
    void perform('mfa-enroll', async () => {
      const { data, error: enrollErr } = await browserSupabase().auth.mfa.enroll({
        factorType: 'totp',
        friendlyName: 'GetStudy Authenticator',
      });
      if (enrollErr || !data) {
        const msg = enrollErr?.message ?? 'Authenticator 2FA is not enabled on this project yet.';
        setTotpNotice(msg);
        return;
      }
      setTotpEnroll({
        factorId: data.id,
        qrCode: data.totp.qr_code,
        secret: data.totp.secret,
      });
      setTotpCode('');
    });
  }

  function verifyTotpEnroll(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!totpEnroll) return;
    const code = totpCode.trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(code)) {
      setTotpNotice('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setTotpNotice(null);
    void perform('mfa-verify', async () => {
      const { error: verifyErr } = await browserSupabase().auth.mfa.challengeAndVerify({
        factorId: totpEnroll.factorId,
        code,
      });
      if (verifyErr) {
        setTotpNotice(verifyErr.message);
        return;
      }
      setTotpEnroll(null);
      setTotpCode('');
      await loadMfaFactors();
      notify('Two-factor authentication enabled.');
    });
  }

  function disableTotp() {
    if (!totpFactorId) return;
    setTotpNotice(null);
    void perform('mfa-unenroll', async () => {
      const { error: unenrollErr } = await browserSupabase().auth.mfa.unenroll({
        factorId: totpFactorId,
      });
      if (unenrollErr) {
        setTotpNotice(unenrollErr.message);
        return;
      }
      // Invalidate sibling sessions and refresh current JWT so pre-unenrollment aal2 tokens cannot linger (Q06).
      await browserSupabase().auth.signOut({ scope: 'others' }).catch(() => undefined);
      await browserSupabase().auth.refreshSession().catch(() => undefined);
      setTotpFactorId(null);
      notify('Two-factor authentication disabled.');
    });
  }
  const load = useCallback(async () => check(await browserSupabase().from('notification_preferences')
    .select('*').eq('owner_id', user.id).maybeSingle()), [user.id]);
  const savedPrefs = useResource(load, version, {
    ownerId: user.id,
    key: 'settings:notificationPrefs',
    staleTimeMs: 60_000,
  });

  async function perform(action: string, operation: () => Promise<void>) {
    if (busy) return;
    setBusy(action);
    setError('');
    setZoneError('');
    try {
      await operation();
    } catch (cause) {
      const setMessage = action === 'zone' ? setZoneError : setError;
      setMessage(cause instanceof Error ? cause.message : 'Could not save your settings.');
    } finally {
      setBusy('');
    }
  }

  function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') ?? '').trim();
    void perform('profile', async () => {
      if (!name) throw new Error('Enter a display name.');
      const { error } = await browserSupabase().auth.updateUser({ data: { full_name: name } });
      if (error) throw error;
      notify('Profile changes saved successfully');
      router.refresh();
    });
  }

  function saveZone(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const timeZone = String(new FormData(event.currentTarget).get('zone') ?? '').trim();
    void perform('zone', async () => {
      try { new Intl.DateTimeFormat('en', { timeZone }); }
      catch { throw new Error('Enter an IANA time zone, such as Africa/Tunis.'); }
      const client = browserSupabase();
      const updated = check(await client.from('profiles').update({ time_zone: timeZone })
        .eq('id', user.id).select('id').maybeSingle());
      if (!updated) check(await client.from('profiles').insert({ time_zone: timeZone }));
      refreshZone();
      notify('Time zone saved.');
    });
  }

  async function savePreferences(values: NotificationSettings) {
    const update: TablesUpdate<'notification_preferences'> = {};
    for (const key of preferenceKeys) update[preferenceFields[key]] = values[key];
    const client = browserSupabase();
    if (savedPrefs.value) check(await client.from('notification_preferences').update(update).eq('owner_id', user.id));
    else check(await client.from('notification_preferences').insert(update));
    invalidateCache(['settings:notificationPrefs']);
    refreshReminders();
    setVersion((current) => current + 1);
    notify('Notification preferences saved.');
  }

  function recoverPassword() {
    if (turnstileSiteKey && !showRecoveryCaptcha) {
      setRecoveryCaptchaToken(null);
      setRecoveryCaptchaResetKey((k) => k + 1);
      setShowRecoveryCaptcha(true);
      return;
    }
    if (turnstileSiteKey && !recoveryCaptchaToken) {
      setError('Complete the human verification check before requesting a reset link.');
      return;
    }
    const token = recoveryCaptchaToken ?? undefined;
    void perform('recovery', async () => {
      try {
        const { error } = await browserSupabase().auth.resetPasswordForEmail(user.email, {
          redirectTo: window.location.origin + '/auth/recovery',
          ...(token ? { captchaToken: token } : {}),
        });
        if (error) throw error;
        setShowRecoveryCaptcha(false);
        notify('Password reset link sent to your email');
      } finally {
        if (turnstileSiteKey) {
          setRecoveryCaptchaToken(null);
          setRecoveryCaptchaResetKey((k) => k + 1);
        }
      }
    });
  }

  const saved = savedPrefs.value;
  const initialPreferences: Partial<NotificationSettings> = {};
  if (saved) {
    for (const key of preferenceKeys) initialPreferences[key] = saved[preferenceFields[key]];
  }

  return (
    <div id="page-settings" className="flex flex-col h-full w-full overflow-hidden relative">
      <header className="flex items-center justify-between gap-4 border-b border-borderPanel px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 bg-panel/80 backdrop-blur-md sticky top-0 z-30">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">Settings</h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">Manage your account preferences, storage, and cloud integrations.</p>
        </div>
        <NotificationBell />
      </header>

      <div className="flex-1 overflow-y-auto p-4 sm:p-8 pt-6 sm:pt-10 pb-20 md:pb-10">
        <div className="max-w-3xl mx-auto flex flex-col gap-8 sm:gap-10">
          {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}

          {/* Profile */}
          <section>
            <h2 className="text-[13px] font-bold text-zinc-400 uppercase tracking-wider mb-4">Profile</h2>
            <form onSubmit={saveName} className="rounded-2xl border border-borderPanel bg-[#0c0c0e] p-4 sm:p-6 shadow-sm">
              <div className="flex flex-col sm:flex-row items-center sm:items-start gap-5 sm:gap-6">
                <span aria-hidden="true" className="flex items-center justify-center shrink-0 w-20 h-20 rounded-full border-4 border-[#18181b] bg-zinc-800 text-2xl font-semibold text-white">
                  {user.name.slice(0, 1).toUpperCase()}
                </span>
                <div className="flex-1 w-full">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 sm:gap-5">
                    <div>
                      <label htmlFor="profile-full-name" className="block text-[13px] font-semibold text-zinc-400 mb-2">Full Name</label>
                      <input
                        id="profile-full-name"
                        type="text"
                        name="name"
                        required
                        maxLength={120}
                        defaultValue={user.name}
                        className="w-full h-11 bg-cardBg border border-borderPanel rounded-xl px-4 text-[14px] font-medium text-white focus:border-white focus:outline-none transition-colors shadow-inner"
                      />
                    </div>
                    <div>
                      <label htmlFor="profile-email" className="block text-[13px] font-semibold text-zinc-400 mb-2">Email Address</label>
                      <input
                        id="profile-email"
                        type="email"
                        value={user.email}
                        className="w-full h-11 bg-cardBg border border-borderPanel rounded-xl px-4 text-[14px] font-medium text-white focus:border-white focus:outline-none transition-colors shadow-inner opacity-60 cursor-not-allowed"
                        readOnly
                      />
                    </div>
                  </div>
                </div>
              </div>
              <div className="mt-6 flex justify-end">
                <button
                  type="submit"
                  disabled={Boolean(busy)}
                  className="w-full sm:w-auto px-6 py-2.5 bg-white text-black rounded-full text-[13px] font-bold hover:bg-zinc-200 active:scale-95 transition-all shadow-sm"
                >
                  Save Changes
                </button>
              </div>
            </form>
          </section>

          {/* Cloud Storage & Google Drive Integration */}
          <GoogleDriveSection
            initialConnected={false}
            connectionAvailable={false}
          />

          {/* Preferences */}
          <section>
            <h2 className="text-[13px] font-bold text-zinc-400 uppercase tracking-wider mb-4">Preferences</h2>
            <div className="rounded-2xl border border-borderPanel bg-[#0c0c0e] shadow-sm overflow-hidden flex flex-col">

              {/* Notifications */}
              <div className="p-4 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-borderPanel">
                <div className="flex items-start gap-4">
                  <div className="mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-borderPanel bg-cardBg text-zinc-300">
                    <Bell className="w-[18px] h-[18px]" aria-hidden="true" />
                  </div>
                  <div>
                    <h3 className="text-[15px] font-bold text-white">Notification Preferences</h3>
                    <p className="text-[13px] text-zinc-400 mt-1 max-w-sm">Choose what updates you want to receive about your tasks and revision sessions.</p>
                    {showPreferences && savedPrefs.pending && <p role="status" className="mt-1 text-xs text-zinc-400">Loading preferences…</p>}
                    {showPreferences && savedPrefs.error && <p role="alert" className="mt-1 text-xs text-rose-300">{savedPrefs.error} <button type="button" onClick={() => setVersion((current) => current + 1)}>Retry</button></p>}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setZoneError('');
                    setShowPreferences(true);
                  }}
                  className="self-start sm:self-center shrink-0 px-5 py-2.5 border border-borderPanel bg-cardBg text-white rounded-full text-[13px] font-bold hover:bg-cardHover transition-colors shadow-sm active:scale-95"
                >
                  Manage
                </button>
              </div>

              {/* Local storage */}
              <div className="p-4 sm:p-6 flex flex-col gap-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-4">
                    <div className="mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-borderPanel bg-cardBg text-zinc-300">
                      <HardDrive className="w-[18px] h-[18px]" aria-hidden="true" />
                    </div>
                    <div>
                      <h3 className="text-[15px] font-bold text-white">Browser storage</h3>
                      <p className="text-[13px] text-zinc-400 mt-1 max-w-sm">Calendar day reminders stay in this browser and clear when you sign out. Flashcards, notes, tasks, and documents sync to your account.</p>
                    </div>
                  </div>
                </div>
              </div>

            </div>
          </section>

          {/* Security */}
          <section>
            <h2 className="text-[13px] font-bold text-zinc-400 uppercase tracking-wider mb-4">Security</h2>
            <div className="rounded-2xl border border-borderPanel bg-[#0c0c0e] shadow-sm overflow-hidden">
              <div className="p-4 sm:p-6 flex flex-col gap-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-start gap-4">
                    <div className="mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-borderPanel bg-cardBg text-zinc-300">
                      <ShieldCheck className="w-[18px] h-[18px]" aria-hidden="true" />
                    </div>
                    <div>
                      <h3 className="text-[15px] font-bold text-white">Change Password</h3>
                      <p className="text-[13px] text-zinc-400 mt-1 max-w-sm">Update your password to keep your account secure from unauthorized access.</p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={recoverPassword}
                    disabled={Boolean(busy)}
                    className="self-start sm:self-center shrink-0 px-5 py-2.5 border border-borderPanel bg-cardBg text-white rounded-full text-[13px] font-bold hover:bg-cardHover transition-colors shadow-sm active:scale-95"
                  >
                    Update Password
                  </button>
                </div>

                {turnstileSiteKey && showRecoveryCaptcha && (
                  <div className="rounded-xl border border-white/[0.12] bg-black p-4 flex flex-col gap-3">
                    <p className="text-xs text-zinc-300">
                      Complete human verification to send a password reset link to <span className="text-white font-semibold">{user.email}</span>.
                    </p>
                    <TurnstileWidget
                      siteKey={turnstileSiteKey}
                      action="settings_recovery"
                      resetKey={recoveryCaptchaResetKey}
                      onToken={setRecoveryCaptchaToken}
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={recoverPassword}
                        disabled={Boolean(busy) || !recoveryCaptchaToken}
                        className="h-10 px-4 rounded-xl bg-white text-black text-xs font-bold hover:bg-zinc-200 transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        Send Reset Link
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowRecoveryCaptcha(false);
                          setRecoveryCaptchaToken(null);
                        }}
                        className="h-10 px-3 rounded-xl border border-white/[0.14] text-xs font-semibold text-zinc-300 hover:text-white cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="p-4 sm:p-6 border-t border-borderPanel flex flex-col gap-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-start gap-4">
                    <div className="mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-borderPanel bg-cardBg text-zinc-300">
                      <KeyRound className="w-[18px] h-[18px]" aria-hidden="true" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2.5">
                        <h3 className="text-[15px] font-bold text-white">Two-Factor Authentication (TOTP)</h3>
                        {!totpLoading && (
                          <span
                            className={`text-xs font-bold ${
                              totpFactorId ? 'text-emerald-400' : 'text-zinc-400'
                            }`}
                          >
                            {totpFactorId ? 'Enabled' : 'Off'}
                          </span>
                        )}
                      </div>
                      <p className="text-[13px] text-zinc-400 mt-1 max-w-sm">
                        Protect your account with a 6-digit authenticator app code on sign-in.
                      </p>
                      {totpNotice && (
                        <p role="status" className="text-xs font-medium text-amber-300 mt-1.5">
                          {totpNotice}
                        </p>
                      )}
                    </div>
                  </div>
                  {totpFactorId ? (
                    <button
                      type="button"
                      onClick={disableTotp}
                      disabled={Boolean(busy) || totpLoading}
                      className="self-start sm:self-center shrink-0 px-5 py-2.5 border border-red-500/35 bg-red-500/10 text-red-300 rounded-full text-[13px] font-bold hover:bg-red-500/20 transition-colors active:scale-95 disabled:opacity-50"
                    >
                      Disable 2FA
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={startTotpEnroll}
                      disabled={Boolean(busy) || totpLoading || Boolean(totpEnroll)}
                      className="self-start sm:self-center shrink-0 px-5 py-2.5 border border-borderPanel bg-cardBg text-white rounded-full text-[13px] font-bold hover:bg-cardHover transition-colors shadow-sm active:scale-95 disabled:opacity-50"
                    >
                      Enable 2FA
                    </button>
                  )}
                </div>

                {totpEnroll && (
                  <form
                    onSubmit={verifyTotpEnroll}
                    className="rounded-xl border border-white/[0.12] bg-black p-4 flex flex-col sm:flex-row items-start sm:items-center gap-4"
                  >
                    <img
                      src={totpEnroll.qrCode}
                      alt="Scan QR code with your authenticator app"
                      className="w-28 h-28 rounded-lg bg-white p-1.5 shrink-0"
                    />
                    <div className="flex-1 space-y-2.5 w-full">
                      <p className="text-xs text-zinc-300">
                        Scan this QR code in your authenticator app or enter secret:{' '}
                        <code className="font-mono text-white select-all">{totpEnroll.secret}</code>
                      </p>
                      <div className="flex flex-wrap items-center gap-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]{6}"
                          maxLength={6}
                          value={totpCode}
                          onChange={(e) => setTotpCode(e.target.value)}
                          placeholder="6-digit code"
                          aria-label="6-digit verification code"
                          className="h-10 w-36 rounded-xl border border-white/[0.14] bg-[#0c0c0e] px-3 text-sm font-mono text-white focus:border-white focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={Boolean(busy)}
                          className="h-10 px-4 rounded-xl bg-white text-black text-xs font-bold hover:bg-zinc-200 transition-colors"
                        >
                          Verify &amp; Enable
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setTotpEnroll(null);
                            setTotpCode('');
                          }}
                          className="h-10 px-3 rounded-xl border border-white/[0.14] text-xs font-semibold text-zinc-300 hover:text-white"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  </form>
                )}
              </div>
            </div>
          </section>

          {/* Account Session */}
          <section className="mb-12">
            <h2 className="text-[13px] font-bold text-zinc-400 uppercase tracking-wider mb-4">Account Session</h2>
            <div className="rounded-2xl border border-borderPanel bg-[#0c0c0e] shadow-sm overflow-hidden flex flex-col">
              <div className="p-4 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-4">
                  <div className="mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-red-500/20 bg-red-500/10 text-red-400">
                    <LogOut className="w-[18px] h-[18px]" aria-hidden="true" />
                  </div>
                  <div>
                    <h3 className="text-[15px] font-bold text-white">Sign Out</h3>
                    <p className="text-[13px] text-zinc-400 mt-1 max-w-sm">Sign out of your account on this device safely.</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void signOut()}
                  className="self-start sm:self-center shrink-0 px-5 py-2.5 border border-red-500/30 bg-red-500/10 text-red-400 hover:bg-red-500/20 rounded-full text-[13px] font-bold transition-colors active:scale-95 cursor-pointer"
                >
                  Sign Out
                </button>
              </div>
            </div>
          </section>

        </div>
      </div>

      {showPreferences && savedPrefs.value !== undefined && (
        <NotificationPreferencesModal isOpen onClose={() => setShowPreferences(false)}
          initialSettings={initialPreferences} onSave={savePreferences}
          workspaceSettings={(
            <form onSubmit={saveZone} className="grid gap-2">
              <label htmlFor="workspace-time-zone" className="text-[12px] font-bold uppercase tracking-wider text-zinc-400">Workspace time zone</label>
              <div className="flex flex-wrap gap-2">
                <input id="workspace-time-zone" key={zone} name="zone" required maxLength={64} defaultValue={zone} placeholder="Africa/Tunis"
                  className="min-w-[9rem] flex-1 rounded-xl border border-borderPanel bg-cardBg px-3 py-2 text-sm text-white" />
                <button type="submit" disabled={Boolean(busy)} className="rounded-full border border-borderPanel bg-cardBg px-4 py-2 text-[13px] font-bold text-white">Save time zone</button>
              </div>
              {zoneError && <p role="alert" className="text-sm text-rose-300">{zoneError}</p>}
            </form>
          )} />
      )}
    </div>
  );
}

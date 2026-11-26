'use client';

import { useCallback, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { NotificationPreferencesModal, type NotificationSettings } from '../modals/NotificationPreferencesModal';
import { useResource } from '../workspace/useResource';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { browserSupabase } from '@/lib/supabase/client';
import { check } from '@/lib/workspace/data';
import type { TablesUpdate } from '@backend/database.types';
import { GoogleDriveSection } from './GoogleDriveSection';

const preferenceFields = {
  exam48h: 'exam_48h', examMorning: 'exam_morning', class15m: 'class_15m',
  assignment24h: 'assignment_24h', assignment2h: 'assignment_2h', aiDigest: 'ai_digest',
  driveSync: 'drive_sync', soundEffects: 'sound_effects',
} as const satisfies Record<keyof NotificationSettings, string>;
const preferenceKeys = Object.keys(preferenceFields) as (keyof NotificationSettings)[];

export function SettingsView({ openNotificationPreferences = false }: { openNotificationPreferences?: boolean }) {
  const router = useRouter();
  const { user, zone, refreshZone, notify, signOut } = useWorkspace();
  const [showPreferences, setShowPreferences] = useState(openNotificationPreferences);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [zoneError, setZoneError] = useState('');
  const load = useCallback(async () => check(await browserSupabase().from('notification_preferences')
    .select('*').eq('owner_id', user.id).maybeSingle()), [user.id]);
  const savedPrefs = useResource(load, version);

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
    setVersion((current) => current + 1);
    notify('Notification preferences saved.');
  }

  function recoverPassword() {
    void perform('recovery', async () => {
      const { error } = await browserSupabase().auth.resetPasswordForEmail(user.email, {
        redirectTo: window.location.origin + '/auth/recovery',
      });
      if (error) throw error;
      notify('Password reset link sent to your email');
    });
  }

  const saved = savedPrefs.value;
  const initialPreferences: Partial<NotificationSettings> = {};
  if (saved) {
    for (const key of preferenceKeys) initialPreferences[key] = saved[preferenceFields[key]];
  }
  const cacheMB = 0;

  return (
    <div id="page-settings" className="flex flex-col h-full w-full overflow-hidden relative">
      <header className="flex items-center justify-between border-b border-borderPanel px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 bg-panel/80 backdrop-blur-md">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight leading-none mb-1.5 sm:mb-2">Settings</h1>
          <p className="text-sm font-medium text-textMuted">Manage your account preferences, storage, and cloud integrations.</p>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 sm:p-8 pt-6 sm:pt-10 pb-20 md:pb-10">
        <div className="max-w-3xl mx-auto flex flex-col gap-8 sm:gap-10">
          {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}

          {/* Profile */}
          <section>
            <h2 className="text-[13px] font-bold text-zinc-400 uppercase tracking-wider mb-4">Profile</h2>
            <form onSubmit={saveName} className="rounded-2xl border border-borderPanel bg-[#0c0c0e] p-4 sm:p-6 shadow-sm">
              <div className="flex flex-col sm:flex-row items-center sm:items-start gap-5 sm:gap-6">
                <div className="relative shrink-0">
                  <img
                    src="https://api.dicebear.com/7.x/notionists/svg?seed=Jane&backgroundColor=e4e4e7"
                    className="w-20 h-20 rounded-full border-4 border-[#18181b] bg-zinc-800"
                    alt="Profile"
                  />
                  <button
                    type="button"
                    disabled
                    aria-label="Change profile photo"
                    title="Change profile photo"
                    className="absolute bottom-0 right-0 p-2 min-w-[32px] min-h-[32px] bg-cardHover border border-borderPanel rounded-full text-white hover:bg-zinc-700 transition-colors shadow-lg flex items-center justify-center cursor-pointer"
                  >
                    <iconify-icon icon="lucide:camera" width="14" />
                  </button>
                </div>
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
                    <iconify-icon icon="lucide:bell" width="18" />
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

              {/* Local Storage & Cache */}
              <div className="p-4 sm:p-6 flex flex-col gap-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-start gap-4">
                    <div className="mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-borderPanel bg-cardBg text-zinc-300">
                      <iconify-icon icon="lucide:hard-drive" width="18" />
                    </div>
                    <div>
                      <h3 className="text-[15px] font-bold text-white">Local Offline Cache</h3>
                      <p className="text-[13px] text-zinc-400 mt-1 max-w-sm">High-speed local cache for quick offline chapter reading and quick thumbnail previews.</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5 self-start sm:self-center">
                    <span className="text-[13px] font-bold text-zinc-300 bg-cardBg border border-borderPanel px-3 py-1 rounded-lg">
                      {cacheMB} MB / 2 GB Cache
                    </span>
                    <span className="text-[12px] font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-2.5 py-1 rounded-lg">
                      Clean
                    </span>
                  </div>
                </div>

                <div className="ml-0 sm:ml-14 max-w-md">
                  <div className="w-full h-2.5 bg-[#18181f] rounded-full overflow-hidden border border-borderPanel">
                    <div
                      className="h-full bg-white rounded-full transition-all duration-500"
                      style={{ width: `${Math.round((cacheMB / 2000) * 100)}%` }}
                    />
                  </div>
                </div>
              </div>

            </div>
          </section>

          {/* Security */}
          <section>
            <h2 className="text-[13px] font-bold text-zinc-400 uppercase tracking-wider mb-4">Security</h2>
            <div className="rounded-2xl border border-borderPanel bg-[#0c0c0e] shadow-sm overflow-hidden">
              <div className="p-4 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-4">
                  <div className="mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-borderPanel bg-cardBg text-zinc-300">
                    <iconify-icon icon="lucide:shield-check" width="18" />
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
            </div>
          </section>

          {/* Account Session */}
          <section className="mb-12">
            <h2 className="text-[13px] font-bold text-zinc-400 uppercase tracking-wider mb-4">Account Session</h2>
            <div className="rounded-2xl border border-borderPanel bg-[#0c0c0e] shadow-sm overflow-hidden flex flex-col">
              <div className="p-4 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start gap-4">
                  <div className="mt-1 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-red-500/20 bg-red-500/10 text-red-400">
                    <iconify-icon icon="lucide:log-out" width="18" />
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

'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, Check, Copy, X } from 'lucide-react';
import { AdminDropdown } from './AdminDropdown';
import type { AdminUserRow, UserSessionItem } from './AdminUserDetailView';

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] sm:text-[28px] font-extrabold tracking-[-0.025em] text-white leading-tight';

const COMMON_TIMEZONES: readonly { readonly value: string; readonly label: string; readonly meta: string }[] = [
  { value: 'Africa/Tunis', label: 'Africa/Tunis', meta: 'UTC+1' },
  { value: 'Africa/Casablanca', label: 'Africa/Casablanca', meta: 'UTC+1' },
  { value: 'Africa/Algiers', label: 'Africa/Algiers', meta: 'UTC+1' },
  { value: 'Africa/Cairo', label: 'Africa/Cairo', meta: 'UTC+2' },
  { value: 'Europe/Paris', label: 'Europe/Paris', meta: 'UTC+1' },
  { value: 'Europe/London', label: 'Europe/London', meta: 'UTC+0' },
  { value: 'Europe/Berlin', label: 'Europe/Berlin', meta: 'UTC+1' },
  { value: 'Europe/Madrid', label: 'Europe/Madrid', meta: 'UTC+1' },
  { value: 'Europe/Brussels', label: 'Europe/Brussels', meta: 'UTC+1' },
  { value: 'Europe/Zurich', label: 'Europe/Zurich', meta: 'UTC+1' },
  { value: 'Asia/Riyadh', label: 'Asia/Riyadh', meta: 'UTC+3' },
  { value: 'Asia/Dubai', label: 'Asia/Dubai', meta: 'UTC+4' },
  { value: 'America/New_York', label: 'America/New_York', meta: 'UTC-5' },
  { value: 'America/Toronto', label: 'America/Toronto', meta: 'UTC-5' },
  { value: 'America/Chicago', label: 'America/Chicago', meta: 'UTC-6' },
  { value: 'America/Los_Angeles', label: 'America/Los_Angeles', meta: 'UTC-8' },
  { value: 'Asia/Singapore', label: 'Asia/Singapore', meta: 'UTC+8' },
  { value: 'Asia/Tokyo', label: 'Asia/Tokyo', meta: 'UTC+9' },
  { value: 'UTC', label: 'UTC', meta: 'UTC+0' },
];

export interface AdminUserAccountSectionProps {
  readonly user: AdminUserRow;
  readonly editName: string;
  readonly setEditName: (next: string) => void;
  readonly editEmailConfirmed: boolean;
  readonly setEditEmailConfirmed: (updater: boolean | ((prev: boolean) => boolean)) => void;
  readonly editTimeZone: string;
  readonly setEditTimeZone: (next: string) => void;
  readonly editTags: readonly string[];
  readonly newTagInput: string;
  readonly setNewTagInput: (next: string) => void;
  readonly onAddTag: (raw?: string) => void;
  readonly onRemoveTag: (tag: string) => void;
  readonly editAdminNote: string;
  readonly setEditAdminNote: (next: string) => void;
  readonly editSessions: readonly UserSessionItem[];
  readonly onRevokeSession: (sessionId: string) => void;
  readonly onSignOutAllSessions: () => void;
  readonly editSuspended: boolean;
  readonly setEditSuspended: (updater: boolean | ((prev: boolean) => boolean)) => void;
  readonly editMfaEnabled: boolean;
  readonly setEditMfaEnabled: (updater: boolean | ((prev: boolean) => boolean)) => void;
  readonly confirmAction: 'clear_memory' | 'sign_out' | 'delete_account' | null;
  readonly setConfirmAction: (next: 'clear_memory' | 'sign_out' | 'delete_account' | null) => void;
  readonly onStartViewAs: (user: AdminUserRow) => void;
  readonly onDeleteUser: (user: AdminUserRow) => void;
  readonly onNotify: (notice: { readonly kind: 'ok' | 'error'; readonly text: string }) => void;
}

export function AdminUserAccountSection({
  user,
  editName,
  setEditName,
  editEmailConfirmed,
  setEditEmailConfirmed,
  editTimeZone,
  setEditTimeZone,
  editTags,
  newTagInput,
  setNewTagInput,
  onAddTag,
  onRemoveTag,
  editAdminNote,
  setEditAdminNote,
  editSessions,
  onRevokeSession,
  onSignOutAllSessions,
  editSuspended,
  setEditSuspended,
  editMfaEnabled,
  setEditMfaEnabled,
  confirmAction,
  setConfirmAction,
  onStartViewAs,
  onDeleteUser,
  onNotify,
}: AdminUserAccountSectionProps) {
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [copiedFingerprint, setCopiedFingerprint] = useState(false);
  const [mfaModalOpen, setMfaModalOpen] = useState(false);
  const [confirmRemoveMfa, setConfirmRemoveMfa] = useState(false);
  const selectedSession =
    selectedSessionId ? (editSessions.find(s => s.id === selectedSessionId) ?? null) : null;

  const timeZoneOptions = COMMON_TIMEZONES.some(tz => tz.value === editTimeZone)
    ? COMMON_TIMEZONES
    : editTimeZone.trim()
      ? [{ value: editTimeZone, label: editTimeZone, meta: 'Custom' }, ...COMMON_TIMEZONES]
      : COMMON_TIMEZONES;

  const [prevSelectedSessionId, setPrevSelectedSessionId] = useState(selectedSessionId);
  if (prevSelectedSessionId !== selectedSessionId) {
    setPrevSelectedSessionId(selectedSessionId);
    setCopiedFingerprint(false);
  }

  const [prevUserId, setPrevUserId] = useState(user.id);
  if (prevUserId !== user.id) {
    setPrevUserId(user.id);
    setSelectedSessionId(null);
    setMfaModalOpen(false);
    setConfirmRemoveMfa(false);
  }

  function handleConfirmRemoveMfa() {
    setEditMfaEnabled(false);
    setConfirmRemoveMfa(false);
    setMfaModalOpen(false);
    onNotify({
      kind: 'ok',
      text: `Removed 2FA for ${user.name}. Save changes to apply.`,
    });
  }

  function handleCopyFingerprint(fp: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(fp).catch(() => {});
    }
    setCopiedFingerprint(true);
    window.setTimeout(() => setCopiedFingerprint(false), 1600);
  }

  useEffect(() => {
    if (!selectedSession && !mfaModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (mfaModalOpen) {
          setMfaModalOpen(false);
          setConfirmRemoveMfa(false);
        } else {
          setSelectedSessionId(null);
        }
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [selectedSession, mfaModalOpen]);

  return (
    <div className="space-y-9">
      {/* ==================== 1. PROFILE ==================== */}
      <div id="user-profile-panel" className="space-y-4 scroll-mt-4">
        <h2 className={SECTION_HEADING_CLS}>Profile</h2>

        <div className={CARD_CLS}>
          {/* Top Identity Strip */}
          <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 space-y-0.5">
              <div className="text-[20px] font-extrabold text-white truncate">{user.email}</div>
              <div className="text-[15.5px] font-bold text-zinc-300">
                {user.authProvider} · Joined <span className="font-num">{user.joined}</span>
              </div>
            </div>

            <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setEditEmailConfirmed(true)}
                className={`px-4 py-2 rounded-lg text-[15.5px] font-extrabold transition-colors cursor-pointer ${
                  editEmailConfirmed ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Verified
              </button>
              <button
                type="button"
                onClick={() => setEditEmailConfirmed(false)}
                className={`px-4 py-2 rounded-lg text-[15.5px] font-extrabold transition-colors cursor-pointer ${
                  !editEmailConfirmed ? 'bg-amber-500/25 text-amber-300' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Unverified
              </button>
            </div>
          </div>

          {/* Profile Editable Fields */}
          <div className="p-7 grid gap-6 sm:grid-cols-2">
            <div className="space-y-2.5">
              <label htmlFor="user-display-name" className="block text-[17px] font-extrabold text-white">
                Full Name
              </label>
              <input
                id="user-display-name"
                type="text"
                value={editName}
                onChange={e => setEditName(e.target.value)}
                className="w-full h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-3 text-[17.5px] font-bold text-white focus:border-white/55 focus:outline-none"
              />
            </div>

            <div className="space-y-2.5">
              <label htmlFor="user-timezone" className="block text-[17px] font-extrabold text-white">
                Time Zone
              </label>
              <AdminDropdown
                id="user-timezone"
                ariaLabel="Time Zone"
                value={editTimeZone}
                onChange={setEditTimeZone}
                fullWidth
                roundedClass="rounded-xl"
                options={timeZoneOptions}
              />
            </div>

            <div className="space-y-2.5">
              <label htmlFor="user-cohort-tags" className="block text-[17px] font-extrabold text-white">
                Tags
              </label>
              <div className="min-h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-3.5 py-2.5 flex flex-wrap items-center gap-2 focus-within:border-white/55">
                {editTags.map(tag => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.16] bg-white/[0.08] px-3 py-1 text-[15px] font-bold text-white"
                  >
                    <span>{tag}</span>
                    <button
                      type="button"
                      onClick={() => onRemoveTag(tag)}
                      aria-label={`Remove tag ${tag}`}
                      className="text-zinc-200 hover:text-white cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </span>
                ))}
                <input
                  id="user-cohort-tags"
                  type="text"
                  value={newTagInput}
                  onChange={e => setNewTagInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ',') {
                      e.preventDefault();
                      onAddTag();
                    } else if (e.key === 'Backspace' && !newTagInput && editTags.length > 0) {
                      onRemoveTag(editTags[editTags.length - 1]);
                    }
                  }}
                  placeholder={editTags.length > 0 ? 'Add tag...' : 'Type tag + Enter...'}
                  className="flex-1 min-w-[120px] bg-transparent text-[16px] font-semibold text-white placeholder:text-zinc-400 focus:outline-none py-0.5"
                />
                {newTagInput.trim() && (
                  <button
                    type="button"
                    onClick={() => onAddTag()}
                    className="rounded-lg bg-white hover:bg-zinc-200 px-3 py-1 text-[14px] font-extrabold text-black cursor-pointer"
                  >
                    Add
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-2.5">
              <label htmlFor="user-admin-note" className="block text-[17px] font-extrabold text-red-400">
                Staff Note
              </label>
              <input
                id="user-admin-note"
                type="text"
                value={editAdminNote}
                onChange={e => setEditAdminNote(e.target.value)}
                placeholder="Internal admin note..."
                className="w-full h-[52px] rounded-xl border border-red-500/35 bg-[#120709] px-4 py-3 text-[17px] font-semibold text-red-100 placeholder:text-red-300/50 focus:border-red-400/70 focus:outline-none"
              />
            </div>
          </div>
        </div>
      </div>

      {/* ==================== 2. ACTIVE SESSIONS ==================== */}
      <div id="user-active-sessions" className="space-y-4 scroll-mt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-baseline gap-3">
            <h2 className={SECTION_HEADING_CLS}>Active Sessions</h2>
            <span className="text-[18px] font-bold font-num text-zinc-200">
              {editSessions.length} {editSessions.length === 1 ? 'device' : 'devices'}
            </span>
          </div>

          {editSessions.length > 0 &&
            (confirmAction === 'sign_out' ? (
              <div className="inline-flex items-center gap-3">
                <button
                  type="button"
                  onClick={onSignOutAllSessions}
                  className="h-11 rounded-xl border border-red-400/55 bg-red-500/25 px-5 text-[15.5px] font-extrabold text-red-100 cursor-pointer"
                >
                  Confirm Sign-Out All
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmAction(null)}
                  className="text-[15.5px] font-bold text-zinc-200 hover:text-white cursor-pointer px-1"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmAction('sign_out')}
                className="h-11 rounded-xl border border-amber-400/45 bg-amber-500/12 hover:bg-amber-500/20 px-5 text-[15.5px] font-extrabold text-amber-300 transition-colors cursor-pointer"
              >
                Sign Out All
              </button>
            ))}
        </div>

        <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
          {editSessions.length === 0 ? (
            <div className="px-7 py-6 text-[17px] font-semibold text-zinc-200">
              No active sessions — signed out on all devices.
            </div>
          ) : (
            editSessions.map(session => (
              <div
                key={session.id}
                role="button"
                tabIndex={0}
                onClick={() => setSelectedSessionId(session.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedSessionId(session.id);
                  }
                }}
                className="group px-7 py-5 flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.03] transition-colors cursor-pointer focus:outline-none focus-visible:bg-white/[0.05]"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-[19px] font-extrabold text-white">{session.device}</span>
                    {session.current && (
                      <span className="rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-0.5 text-[14px] font-extrabold text-emerald-300">
                        Current
                      </span>
                    )}
                    <span className="text-[14.5px] font-bold text-zinc-300">{session.deviceType}</span>
                  </div>
                  <div className="text-[15.5px] font-semibold text-zinc-200">
                    {session.location} · <span className="font-num">{session.ipAddress}</span> ·{' '}
                    <span className="font-num">{session.lastSeen}</span>
                  </div>
                </div>

                <div className="flex items-center gap-2.5 shrink-0">
                  <button
                    type="button"
                    onClick={e => {
                      e.stopPropagation();
                      setSelectedSessionId(session.id);
                    }}
                    className="inline-flex items-center gap-1.5 h-11 rounded-xl border border-white/[0.15] bg-[#000000] group-hover:border-white/[0.3] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-zinc-100 hover:text-white transition-colors cursor-pointer"
                  >
                    <span>Details</span>
                    <ArrowUpRight className="w-4 h-4 text-zinc-300" />
                  </button>
                  <button
                    type="button"
                    onClick={e => {
                      e.stopPropagation();
                      if (selectedSessionId === session.id) setSelectedSessionId(null);
                      onRevokeSession(session.id);
                    }}
                    className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:border-red-400/45 hover:bg-red-500/15 hover:text-red-300 px-5 text-[15.5px] font-extrabold text-zinc-100 transition-colors cursor-pointer"
                  >
                    Revoke
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* ==================== 3. SUPPORT & SECURITY (Locked: Rows) ==================== */}
      <div id="user-security-panel" className="space-y-4 scroll-mt-4">
        <h2 className={SECTION_HEADING_CLS}>Support &amp; Security</h2>

        <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
          {/* Row 1: Two-Factor Auth */}
          <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <div className="flex flex-wrap items-baseline gap-3">
                <span className="text-[19px] font-extrabold text-white">Two-Factor Auth</span>
                <span
                  className={`text-[16.5px] font-extrabold ${
                    editMfaEnabled ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {editMfaEnabled ? 'Enabled' : 'Not set'}
                </span>
              </div>
              {editMfaEnabled ? (
                <div className="text-[15.5px] font-semibold text-zinc-200">
                  {user.mfaMethod ?? 'Authenticator app (TOTP)'} · Enrolled{' '}
                  <span className="font-num">{user.mfaEnrolledAt ?? '—'}</span> ·{' '}
                  <span className="font-num">{user.mfaRecoveryCodesLeft} / 8</span> backup codes
                </div>
              ) : user.mfaEnabled ? (
                <div className="text-[15.5px] font-semibold text-amber-300">
                  2FA marked for removal — save changes to apply.
                </div>
              ) : (
                <div className="text-[15.5px] font-semibold text-zinc-300">
                  Password sign-in only · No authenticator app enrolled
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              {editMfaEnabled ? (
                confirmRemoveMfa ? (
                  <div className="inline-flex items-center gap-3">
                    <button
                      type="button"
                      onClick={handleConfirmRemoveMfa}
                      className="h-11 rounded-xl border border-red-400/60 bg-red-500/25 px-5 text-[15.5px] font-extrabold text-red-100 cursor-pointer"
                    >
                      Confirm Remove
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRemoveMfa(false)}
                      className="text-[15.5px] font-bold text-zinc-200 hover:text-white cursor-pointer px-1"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmRemoveMfa(false);
                        setMfaModalOpen(true);
                      }}
                      className="inline-flex items-center gap-1.5 h-11 rounded-xl border border-white/[0.15] bg-[#000000] hover:border-white/[0.3] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-zinc-100 hover:text-white transition-colors cursor-pointer"
                    >
                      <span>Details</span>
                      <ArrowUpRight className="w-4 h-4 text-zinc-300" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRemoveMfa(true)}
                      className="h-11 rounded-xl border border-red-400/45 bg-red-500/15 hover:bg-red-500/25 px-5 text-[15.5px] font-extrabold text-red-300 transition-colors cursor-pointer"
                    >
                      Remove 2FA
                    </button>
                  </>
                )
              ) : user.mfaEnabled ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditMfaEnabled(true);
                    setConfirmRemoveMfa(false);
                    onNotify({ kind: 'ok', text: `Restored 2FA for ${user.name}.` });
                  }}
                  className="h-11 rounded-xl border border-white/[0.18] bg-[#000000] hover:border-white/[0.35] hover:bg-white/[0.08] px-5 text-[15.5px] font-extrabold text-white transition-colors cursor-pointer"
                >
                  Undo Removal
                </button>
              ) : (
                <span className="text-[15.5px] font-bold text-zinc-400 px-1">Not enrolled</span>
              )}
            </div>
          </div>

          <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
            <div className="text-[19px] font-extrabold text-white">Support Tools</div>
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => onStartViewAs(user)}
                className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:border-white/[0.34] hover:bg-white/[0.06] px-4 text-[15.5px] font-extrabold text-white cursor-pointer transition-colors whitespace-nowrap"
              >
                View As Student
              </button>
              <button
                type="button"
                onClick={() =>
                  onNotify({ kind: 'ok', text: `Sent password reset email to ${user.email}.` })
                }
                className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:border-white/[0.34] hover:bg-white/[0.06] px-4 text-[15.5px] font-extrabold text-white cursor-pointer transition-colors whitespace-nowrap"
              >
                Reset Password
              </button>
              <button
                type="button"
                onClick={() =>
                  onNotify({ kind: 'ok', text: `Prepared account data export for ${user.email}.` })
                }
                className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:border-white/[0.34] hover:bg-white/[0.06] px-4 text-[15.5px] font-extrabold text-white cursor-pointer transition-colors whitespace-nowrap"
              >
                Export Data
              </button>
            </div>
          </div>

          <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-baseline gap-3">
              <span className="text-[19px] font-extrabold text-white">Account Access</span>
              <span
                className={`text-[16.5px] font-extrabold ${
                  editSuspended ? 'text-red-400' : 'text-emerald-400'
                }`}
              >
                {editSuspended ? 'Suspended' : 'Active'}
              </span>
            </div>
            <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setEditSuspended(false)}
                className={`px-5 py-2 rounded-lg text-[15.5px] font-extrabold transition-colors cursor-pointer ${
                  !editSuspended ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Active
              </button>
              <button
                type="button"
                onClick={() => setEditSuspended(true)}
                className={`px-5 py-2 rounded-lg text-[15.5px] font-extrabold transition-colors cursor-pointer ${
                  editSuspended ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                }`}
              >
                Suspended
              </button>
            </div>
          </div>

          {!user.isLiveSupabaseAccount && (
            <div className="px-7 py-5 bg-[#0C0607] flex flex-wrap items-center justify-between gap-4">
              <div className="text-[18.5px] font-extrabold text-red-400">Delete Account</div>
              {confirmAction === 'delete_account' ? (
                <div className="inline-flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => onDeleteUser(user)}
                    className="h-11 rounded-xl border border-red-400/60 bg-red-500/30 px-5 text-[15.5px] font-extrabold text-red-100 cursor-pointer"
                  >
                    Confirm Delete
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmAction(null)}
                    className="text-[15.5px] font-bold text-zinc-200 hover:text-white cursor-pointer px-1"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmAction('delete_account')}
                  className="h-11 rounded-xl border border-red-400/45 bg-red-500/15 hover:bg-red-500/25 px-5 text-[15.5px] font-extrabold text-red-300 transition-colors cursor-pointer"
                >
                  Delete Account
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ==================== 4. CHANGE HISTORY ==================== */}
      <div className="space-y-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className={SECTION_HEADING_CLS}>Change History</h2>
          <span className="text-[17px] font-bold font-num text-zinc-200">
            {user.auditHistory.length} {user.auditHistory.length === 1 ? 'entry' : 'entries'}
          </span>
        </div>

        <div className={`${CARD_CLS} divide-y divide-white/[0.08]`}>
          {user.auditHistory.length === 0 ? (
            <div className="px-7 py-6 text-[17px] font-semibold text-zinc-200">
              No admin changes recorded yet.
            </div>
          ) : (
            user.auditHistory.map(ev => (
              <div
                key={ev.id}
                className="px-7 py-5 flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="text-[17.5px] font-extrabold text-white">{ev.action}</div>
                  <div className="text-[15.5px] font-semibold text-zinc-200">
                    {ev.actor} · {ev.reason}
                  </div>
                </div>
                <span className="text-[15.5px] font-bold font-num text-zinc-200 whitespace-nowrap">
                  {ev.when}
                </span>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Session Details Modal (Portaled to document.body) */}
      {selectedSession &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Session details for ${selectedSession.device}`}
            onClick={() => setSelectedSessionId(null)}
            className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <div
              onClick={e => e.stopPropagation()}
              className="w-full max-w-[620px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
            >
              {/* Modal Header */}
              <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h3 className="text-[22px] font-extrabold tracking-[-0.02em] text-white leading-none">
                      {selectedSession.device}
                    </h3>
                    {selectedSession.current && (
                      <span className="rounded-lg border border-emerald-400/35 bg-emerald-500/15 px-2.5 py-0.5 text-[13.5px] font-extrabold text-emerald-300">
                        Current
                      </span>
                    )}
                  </div>
                  <div className="text-[15px] font-bold text-zinc-300">
                    {selectedSession.deviceType} · {selectedSession.location}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedSessionId(null)}
                  aria-label="Close session details"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white transition-colors cursor-pointer shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Modal Body — 3 Clean Grouped Fact Cards */}
              <div className="p-7 space-y-5">
                {/* Group 1: Device, Fingerprint & Trust */}
                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]">
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Browser</div>
                      <div className="text-[17.5px] font-extrabold font-num text-white">
                        {selectedSession.browser}
                      </div>
                    </div>
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Operating System</div>
                      <div className="text-[17.5px] font-extrabold font-num text-white">
                        {selectedSession.os}
                      </div>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]">
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Device Fingerprint</div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[17px] font-bold font-num text-white truncate">
                          {selectedSession.fingerprint}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopyFingerprint(selectedSession.fingerprint)}
                          className="inline-flex items-center gap-1 rounded-lg border border-white/[0.14] bg-[#000000] hover:bg-white/[0.08] px-2.5 py-1 text-[13px] font-bold text-zinc-200 hover:text-white transition-colors cursor-pointer shrink-0"
                        >
                          {copiedFingerprint ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                              <span className="text-emerald-300">Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Device Trust</div>
                      <div
                        className={`text-[17.5px] font-extrabold ${
                          selectedSession.deviceTrust === 'Trusted'
                            ? 'text-emerald-400'
                            : 'text-amber-400'
                        }`}
                      >
                        {selectedSession.deviceTrust}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Group 2: Network & Auth */}
                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]">
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">IP Address</div>
                      <div className="text-[17.5px] font-bold font-num text-white">
                        {selectedSession.ipAddress}
                      </div>
                    </div>
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Network / ISP</div>
                      <div className="text-[17px] font-extrabold text-white">
                        {selectedSession.network}
                      </div>
                    </div>
                  </div>
                  <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[15px] font-bold text-zinc-300">Sign-In Method</span>
                    <span className="text-[16.5px] font-extrabold text-white">
                      {selectedSession.authMethod}
                    </span>
                  </div>
                </div>

                {/* Group 3: Session Timeline */}
                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[15px] font-bold text-zinc-300">Last Active</span>
                    <span
                      className={`text-[16.5px] font-bold font-num ${
                        selectedSession.current ? 'text-emerald-400' : 'text-white'
                      }`}
                    >
                      {selectedSession.lastSeen}
                    </span>
                  </div>
                  <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[15px] font-bold text-zinc-300">Signed In</span>
                    <span className="text-[16.5px] font-bold font-num text-white">
                      {selectedSession.signedInAt}
                    </span>
                  </div>
                  <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[15px] font-bold text-zinc-300">Expires</span>
                    <span className="text-[16.5px] font-bold font-num text-white">
                      {selectedSession.expiresAt}
                    </span>
                  </div>
                  <div className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[15px] font-bold text-zinc-300">Session ID</span>
                    <span className="text-[16px] font-bold font-num text-zinc-200">
                      {selectedSession.id}
                    </span>
                  </div>
                </div>
              </div>

              {/* Modal Footer */}
              <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => setSelectedSessionId(null)}
                  className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-5 text-[15.5px] font-bold text-white transition-colors cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const id = selectedSession.id;
                    setSelectedSessionId(null);
                    onRevokeSession(id);
                  }}
                  className="h-11 rounded-xl border border-red-400/45 bg-red-500/15 hover:bg-red-500/25 px-5 text-[15.5px] font-extrabold text-red-200 transition-colors cursor-pointer"
                >
                  Revoke Session
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Two-Factor Auth Details Modal (Portaled to document.body) */}
      {mfaModalOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Two-Factor Authentication details for ${user.name}`}
            onClick={() => {
              setMfaModalOpen(false);
              setConfirmRemoveMfa(false);
            }}
            className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          >
            <div
              onClick={e => e.stopPropagation()}
              className="w-full max-w-[580px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
            >
              {/* Modal Header */}
              <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h3 className="text-[22px] font-extrabold tracking-[-0.02em] text-white leading-none">
                      Two-Factor Authentication
                    </h3>
                    <span
                      className={`rounded-lg border px-2.5 py-0.5 text-[13.5px] font-extrabold ${
                        editMfaEnabled
                          ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                          : 'border-amber-400/35 bg-amber-500/15 text-amber-300'
                      }`}
                    >
                      {editMfaEnabled ? 'Enabled' : 'Not set'}
                    </span>
                  </div>
                  <div className="text-[15px] font-bold text-zinc-300 truncate">{user.email}</div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setMfaModalOpen(false);
                    setConfirmRemoveMfa(false);
                  }}
                  aria-label="Close two-factor authentication details"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white transition-colors cursor-pointer shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Modal Body */}
              <div className="p-7 space-y-5">
                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]">
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Method</div>
                      <div className="text-[17px] font-extrabold text-white">
                        {user.mfaMethod ?? 'Authenticator app (TOTP)'}
                      </div>
                    </div>
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Status</div>
                      <div
                        className={`text-[17px] font-extrabold ${
                          editMfaEnabled ? 'text-emerald-400' : 'text-amber-400'
                        }`}
                      >
                        {editMfaEnabled ? 'Active' : 'Removed'}
                      </div>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08]">
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Enrolled</div>
                      <div className="text-[17px] font-bold font-num text-white">
                        {user.mfaEnrolledAt ?? '—'}
                      </div>
                    </div>
                    <div className="px-5 py-4 space-y-1">
                      <div className="text-[14px] font-bold text-zinc-300">Last Verified</div>
                      <div className="text-[17px] font-bold font-num text-emerald-400">
                        {user.mfaLastVerified ?? '—'}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[15px] font-bold text-zinc-300">Backup Codes Left</span>
                    <span
                      className={`text-[17px] font-bold font-num ${
                        user.mfaRecoveryCodesLeft <= 2
                          ? 'text-red-400'
                          : user.mfaRecoveryCodesLeft <= 4
                            ? 'text-amber-400'
                            : 'text-emerald-400'
                      }`}
                    >
                      {user.mfaRecoveryCodesLeft} / 8
                    </span>
                  </div>
                  <div className="px-5 py-4 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[15px] font-bold text-zinc-300">Sign-In Requirement</span>
                    <span className="text-[16.5px] font-extrabold text-white">
                      Required on new devices
                    </span>
                  </div>
                </div>
              </div>

              {/* Modal Footer */}
              <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setMfaModalOpen(false);
                    setConfirmRemoveMfa(false);
                  }}
                  className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-5 text-[15.5px] font-bold text-white transition-colors cursor-pointer"
                >
                  Close
                </button>

                {editMfaEnabled &&
                  (confirmRemoveMfa ? (
                    <div className="inline-flex items-center gap-3">
                      <button
                        type="button"
                        onClick={handleConfirmRemoveMfa}
                        className="h-11 rounded-xl border border-red-400/60 bg-red-500/25 px-5 text-[15.5px] font-extrabold text-red-100 cursor-pointer"
                      >
                        Confirm Remove 2FA
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveMfa(false)}
                        className="text-[15.5px] font-bold text-zinc-200 hover:text-white cursor-pointer px-1"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmRemoveMfa(true)}
                      className="h-11 rounded-xl border border-red-400/45 bg-red-500/15 hover:bg-red-500/25 px-5 text-[15.5px] font-extrabold text-red-200 transition-colors cursor-pointer"
                    >
                      Remove 2FA
                    </button>
                  ))}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

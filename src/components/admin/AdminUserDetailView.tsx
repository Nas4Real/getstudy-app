'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  X,
} from 'lucide-react';
import { AdminUserAccountSection } from './AdminUserAccountSection';
import { AdminUserMemorySection } from './AdminUserMemorySection';
import { AdminUserPlanSection } from './AdminUserPlanSection';
import { PROFILE_DEFINITIONS, type AiProfileId } from './aiStudioV83Helpers';
import {
  formatExactDisplayUsd,
  formatMicroUsdAsInputDollars,
  parseExactDollarsToMicroUsd,
} from './aiStudioTypes';

export type UserStatus = 'active' | 'ai_paused' | 'suspended';
export type UserAccountRole = 'student' | 'moderator' | 'owner';
export type TutorLanguage = 'auto' | 'fr' | 'en' | 'ar';
export type TutorDepth = 'adaptive' | 'concise' | 'standard' | 'detailed';
export type SubscriptionTier = 'free' | 'starter' | 'pro' | 'scholarship' | 'organisation';
export type AuthProviderKind = 'Email & Password' | 'Google';

export interface UserSessionItem {
  readonly id: string;
  readonly device: string;
  readonly deviceType: 'Desktop' | 'Mobile' | 'Tablet';
  readonly browser: string;
  readonly os: string;
  readonly fingerprint: string;
  readonly deviceTrust: 'Trusted' | 'New Device';
  readonly ipAddress: string;
  readonly network: string;
  readonly location: string;
  readonly authMethod: string;
  readonly signedInAt: string;
  readonly lastSeen: string;
  readonly expiresAt: string;
  readonly current: boolean;
}

export interface SavedMemoryNote {
  readonly id: string;
  readonly topic: string;
  readonly detail: string;
  readonly subject: string;
  readonly updatedAt: string;
}

export interface AdminUserMemory {
  readonly enabled: boolean;
  readonly entries: readonly SavedMemoryNote[];
  // Mirrors public.ai_tutor_preferences (TutorMemoryDrawer.tsx)
  readonly language: TutorLanguage;
  readonly depth: TutorDepth;
  readonly courseFirst: boolean;
  readonly studyGoal: string;
  readonly studyNotes: string;
}

export interface UserAuditItem {
  readonly id: string;
  readonly action: string;
  readonly actor: string;
  readonly reason: string;
  readonly when: string;
}

export interface AdminUserRow {
  readonly id: string;
  readonly name: string;
  readonly email: string;
  readonly role: UserAccountRole;
  readonly authProvider: AuthProviderKind;
  readonly emailConfirmed: boolean;
  readonly mfaEnabled: boolean;
  readonly mfaMethod: string | null;
  readonly mfaEnrolledAt: string | null;
  readonly mfaLastVerified: string | null;
  readonly mfaRecoveryCodesLeft: number;
  readonly onboardingCompleted: boolean;
  readonly driveConnected: boolean;
  readonly driveLastSync: string | null;
  readonly sessions: readonly UserSessionItem[];
  readonly timeZone: string;
  readonly tags: readonly string[];
  readonly adminNote: string;
  readonly joined: string;
  readonly lastActive: string;
  readonly subscriptionTier: SubscriptionTier;
  readonly trialEnds: string | null;
  readonly creditBonusMicroUsd: number;
  readonly queries: number;
  readonly spendMicroUsd: number;
  readonly capMicroUsd: number | null;
  readonly dailyQueryLimit: number | null;
  readonly betaAccess: boolean;
  readonly docsCount: number;
  readonly subjectsCount: number;
  readonly subjects: readonly string[];
  readonly flashcardsCount: number;
  readonly assignedProfile: AiProfileId;
  readonly status: UserStatus;
  readonly isLiveSupabaseAccount: boolean;
  readonly memory: AdminUserMemory;
  readonly auditHistory: readonly UserAuditItem[];
}

export type DetailSectionId = 'overview' | 'plan' | 'memory' | 'account';

interface AdminUserDetailViewProps {
  readonly user: AdminUserRow;
  readonly userIndex: number;
  readonly totalUsers: number;
  readonly canPrev: boolean;
  readonly canNext: boolean;
  readonly dataMode: 'sample' | 'live';
  readonly canManageBudgets: boolean;
  readonly onBack: () => void;
  readonly onStepUser: (direction: -1 | 1) => void;
  readonly onSaveUser: (
    updated: AdminUserRow,
    meta: { readonly reason: string; readonly stepUpConfirmed: boolean },
  ) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly onStartViewAs: (user: AdminUserRow) => void;
  readonly onDeleteUser: (user: AdminUserRow) => void;
}

const SECTIONS: readonly { readonly id: DetailSectionId; readonly label: string }[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'plan', label: 'Plan & Limits' },
  { id: 'memory', label: 'AI Memory' },
  { id: 'account', label: 'Account & Support' },
];

const TIER_LABELS: Record<SubscriptionTier, string> = {
  free: 'Free',
  starter: 'Starter ($9/mo)',
  pro: 'Pro ($16/mo)',
  scholarship: 'Free Pro (Scholarship)',
  organisation: 'Campus Seat',
};

const ROLE_LABELS: Record<UserAccountRole, string> = {
  student: 'Student',
  moderator: 'Moderator',
  owner: 'Owner',
};

function shortPlanLabel(profile: AiProfileId): string {
  return PROFILE_DEFINITIONS[profile].label
    .replace(' (Local-First)', '')
    .replace(' Studio Profile', '')
    .replace(' AI', '');
}

function formatCompactMoney(micro: number): string {
  if (micro <= 0) return '$0.00';
  const dollars = micro / 1_000_000;
  return dollars >= 0.01 ? `$${dollars.toFixed(2)}` : formatExactDisplayUsd(micro);
}

function StatusLabel({ status }: { readonly status: UserStatus }) {
  if (status === 'active') {
    return <span className="text-[18px] font-extrabold text-emerald-400">Active</span>;
  }
  if (status === 'ai_paused') {
    return <span className="text-[18px] font-extrabold text-amber-400">AI Off</span>;
  }
  return <span className="text-[18px] font-extrabold text-red-400">Suspended</span>;
}

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

export function AdminUserDetailView({
  user,
  userIndex,
  totalUsers,
  canPrev,
  canNext,
  dataMode,
  canManageBudgets,
  onBack,
  onStepUser,
  onSaveUser,
  onStartViewAs,
  onDeleteUser,
}: AdminUserDetailViewProps) {
  const [activeSection, setActiveSection] = useState<DetailSectionId>('overview');

  // Pure normal admin editable state
  const [editName, setEditName] = useState(user.name);
  const [editRole, setEditRole] = useState<UserAccountRole>(user.role);
  const [editEmailConfirmed, setEditEmailConfirmed] = useState(user.emailConfirmed);
  const [editMfaEnabled, setEditMfaEnabled] = useState(user.mfaEnabled);
  const [editTimeZone, setEditTimeZone] = useState(user.timeZone);
  const [editTags, setEditTags] = useState<readonly string[]>(user.tags);
  const [newTagInput, setNewTagInput] = useState('');
  const [editAdminNote, setEditAdminNote] = useState(user.adminNote);

  const [editTier, setEditTier] = useState<SubscriptionTier>(user.subscriptionTier);
  const [editTrialEnds, setEditTrialEnds] = useState<string>(user.trialEnds ?? '');
  const [editCreditUsd, setEditCreditUsd] = useState(
    user.creditBonusMicroUsd > 0 ? formatMicroUsdAsInputDollars(user.creditBonusMicroUsd) : '',
  );
  const [editProfile, setEditProfile] = useState<AiProfileId>(user.assignedProfile);
  const [editCapUsd, setEditCapUsd] = useState(
    user.capMicroUsd !== null ? formatMicroUsdAsInputDollars(user.capMicroUsd) : '',
  );
  const [editDailyLimitText, setEditDailyLimitText] = useState(
    user.dailyQueryLimit !== null ? String(user.dailyQueryLimit) : '',
  );
  const [editBetaAccess, setEditBetaAccess] = useState(user.betaAccess);

  const [editAiPaused, setEditAiPaused] = useState(user.status === 'ai_paused');
  const [editSuspended, setEditSuspended] = useState(user.status === 'suspended');
  const [editMemory, setEditMemory] = useState<AdminUserMemory>(user.memory);
  const [editSessions, setEditSessions] = useState<readonly UserSessionItem[]>(user.sessions);

  // Inline editors & safety confirmations
  const [editReason, setEditReason] = useState('');
  const [editStepUp, setEditStepUp] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ readonly kind: 'ok' | 'error'; readonly text: string } | null>(null);
  const [pendingNav, setPendingNav] = useState<'back' | -1 | 1 | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    'clear_memory' | 'sign_out' | 'delete_account' | null
  >(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [entryDraft, setEntryDraft] = useState({ topic: '', detail: '', subject: 'All subjects' });
  const [addingMemory, setAddingMemory] = useState(false);
  const [newMemoryDraft, setNewMemoryDraft] = useState({
    topic: '',
    detail: '',
    subject: 'All subjects',
  });

  const [prevSyncedUser, setPrevSyncedUser] = useState(user);
  if (prevSyncedUser !== user) {
    setPrevSyncedUser(user);
    setEditName(user.name);
    setEditRole(user.role);
    setEditEmailConfirmed(user.emailConfirmed);
    setEditMfaEnabled(user.mfaEnabled);
    setEditTimeZone(user.timeZone);
    setEditTags(user.tags);
    setNewTagInput('');
    setEditAdminNote(user.adminNote);
    setEditTier(user.subscriptionTier);
    setEditTrialEnds(user.trialEnds ?? '');
    setEditCreditUsd(
      user.creditBonusMicroUsd > 0 ? formatMicroUsdAsInputDollars(user.creditBonusMicroUsd) : '',
    );
    setEditProfile(user.assignedProfile);
    setEditCapUsd(user.capMicroUsd !== null ? formatMicroUsdAsInputDollars(user.capMicroUsd) : '');
    setEditDailyLimitText(user.dailyQueryLimit !== null ? String(user.dailyQueryLimit) : '');
    setEditBetaAccess(user.betaAccess);
    setEditAiPaused(user.status === 'ai_paused');
    setEditSuspended(user.status === 'suspended');
    setEditMemory(user.memory);
    setEditSessions(user.sessions);
    setEditReason('');
    setEditStepUp(false);
    setPendingNav(null);
    setConfirmAction(null);
    setConfirmRemoveId(null);
    setEditingEntryId(null);
    setAddingMemory(false);
    setNewMemoryDraft({ topic: '', detail: '', subject: 'All subjects' });
  }

  const initialCapInput =
    user.capMicroUsd !== null ? formatMicroUsdAsInputDollars(user.capMicroUsd) : '';
  const initialCreditInput =
    user.creditBonusMicroUsd > 0 ? formatMicroUsdAsInputDollars(user.creditBonusMicroUsd) : '';
  const initialDailyInput = user.dailyQueryLimit !== null ? String(user.dailyQueryLimit) : '';
  const initialTrialInput = user.trialEnds ?? '';

  const parsedCreditMicro = useMemo(() => {
    if (!editCreditUsd.trim()) return 0;
    return parseExactDollarsToMicroUsd(editCreditUsd) ?? user.creditBonusMicroUsd;
  }, [editCreditUsd, user.creditBonusMicroUsd]);

  const parsedDailyDisplay = useMemo(() => {
    const trimmed = editDailyLimitText.trim();
    if (!trimmed) return 'Unlimited';
    const num = Number(trimmed);
    return Number.isInteger(num) && num >= 0 ? `${num} / day` : trimmed;
  }, [editDailyLimitText]);

  const changedLabels = useMemo(() => {
    const items: string[] = [];
    if (editTier !== user.subscriptionTier) items.push('Subscription Plan');
    if (editTrialEnds.trim() !== initialTrialInput.trim()) items.push('Trial End Date');
    if (editCreditUsd.trim() !== initialCreditInput.trim()) items.push('Bonus Credit');
    if (editProfile !== user.assignedProfile) items.push('AI Plan');
    if (editCapUsd.trim() !== initialCapInput.trim()) items.push('Monthly AI Limit');
    if (editDailyLimitText.trim() !== initialDailyInput.trim()) items.push('Daily Question Limit');
    if (editBetaAccess !== user.betaAccess) items.push('Early Access');
    if (editAiPaused !== (user.status === 'ai_paused')) items.push('AI Access');
    if (editSuspended !== (user.status === 'suspended')) items.push('Account Status');
    if (
      editMemory.enabled !== user.memory.enabled ||
      editMemory.language !== user.memory.language ||
      editMemory.depth !== user.memory.depth ||
      editMemory.courseFirst !== user.memory.courseFirst ||
      editMemory.studyGoal !== user.memory.studyGoal ||
      editMemory.studyNotes !== user.memory.studyNotes ||
      JSON.stringify(editMemory.entries) !== JSON.stringify(user.memory.entries)
    ) {
      items.push('AI Memory');
    }
    if (editName.trim() !== user.name.trim()) items.push('Full Name');
    if (editRole !== user.role) items.push('Account Role');
    if (editEmailConfirmed !== user.emailConfirmed) items.push('Email Verification');
    if (editMfaEnabled !== user.mfaEnabled) items.push('Two-Factor Auth');
    if (editTimeZone.trim() !== user.timeZone.trim()) items.push('Time Zone');
    if (editTags.join(',') !== user.tags.join(',')) items.push('Tags');
    if (editAdminNote !== user.adminNote) items.push('Staff Note');
    return items;
  }, [
    user,
    initialCapInput,
    initialCreditInput,
    initialDailyInput,
    initialTrialInput,
    editTier,
    editTrialEnds,
    editCreditUsd,
    editProfile,
    editCapUsd,
    editDailyLimitText,
    editBetaAccess,
    editAiPaused,
    editSuspended,
    editMemory,
    editName,
    editRole,
    editEmailConfirmed,
    editMfaEnabled,
    editTimeZone,
    editTags,
    editAdminNote,
  ]);

  const dirtyBySection = useMemo(() => {
    const overviewDirty =
      editSuspended !== (user.status === 'suspended') ||
      editAiPaused !== (user.status === 'ai_paused') ||
      editMemory.enabled !== user.memory.enabled ||
      editRole !== user.role ||
      editEmailConfirmed !== user.emailConfirmed ||
      editMfaEnabled !== user.mfaEnabled;

    const planDirty =
      editTier !== user.subscriptionTier ||
      editTrialEnds.trim() !== initialTrialInput.trim() ||
      editCreditUsd.trim() !== initialCreditInput.trim() ||
      editProfile !== user.assignedProfile ||
      editCapUsd.trim() !== initialCapInput.trim() ||
      editDailyLimitText.trim() !== initialDailyInput.trim() ||
      editBetaAccess !== user.betaAccess ||
      editAiPaused !== (user.status === 'ai_paused');

    const memoryDirty =
      editMemory.enabled !== user.memory.enabled ||
      editMemory.language !== user.memory.language ||
      editMemory.depth !== user.memory.depth ||
      editMemory.courseFirst !== user.memory.courseFirst ||
      editMemory.studyGoal !== user.memory.studyGoal ||
      editMemory.studyNotes !== user.memory.studyNotes ||
      JSON.stringify(editMemory.entries) !== JSON.stringify(user.memory.entries);

    const accountDirty =
      editName.trim() !== user.name.trim() ||
      editRole !== user.role ||
      editEmailConfirmed !== user.emailConfirmed ||
      editMfaEnabled !== user.mfaEnabled ||
      editTimeZone.trim() !== user.timeZone.trim() ||
      editTags.join(',') !== user.tags.join(',') ||
      editAdminNote !== user.adminNote ||
      editSuspended !== (user.status === 'suspended');

    const total = [
      editTier !== user.subscriptionTier,
      editTrialEnds.trim() !== initialTrialInput.trim(),
      editCreditUsd.trim() !== initialCreditInput.trim(),
      editProfile !== user.assignedProfile,
      editCapUsd.trim() !== initialCapInput.trim(),
      editDailyLimitText.trim() !== initialDailyInput.trim(),
      editBetaAccess !== user.betaAccess,
      editAiPaused !== (user.status === 'ai_paused'),
      editSuspended !== (user.status === 'suspended'),
      editMemory.enabled !== user.memory.enabled,
      editMemory.language !== user.memory.language,
      editMemory.depth !== user.memory.depth,
      editMemory.courseFirst !== user.memory.courseFirst,
      editMemory.studyGoal !== user.memory.studyGoal,
      editMemory.studyNotes !== user.memory.studyNotes,
      JSON.stringify(editMemory.entries) !== JSON.stringify(user.memory.entries),
      editName.trim() !== user.name.trim(),
      editRole !== user.role,
      editEmailConfirmed !== user.emailConfirmed,
      editMfaEnabled !== user.mfaEnabled,
      editTimeZone.trim() !== user.timeZone.trim(),
      editTags.join(',') !== user.tags.join(','),
      editAdminNote !== user.adminNote,
    ].filter(Boolean).length;

    return {
      overview: overviewDirty,
      plan: planDirty,
      memory: memoryDirty,
      account: accountDirty,
      total,
    };
  }, [
    user,
    initialCapInput,
    initialCreditInput,
    initialDailyInput,
    initialTrialInput,
    editTier,
    editTrialEnds,
    editCreditUsd,
    editProfile,
    editCapUsd,
    editDailyLimitText,
    editBetaAccess,
    editAiPaused,
    editSuspended,
    editMemory,
    editName,
    editRole,
    editEmailConfirmed,
    editMfaEnabled,
    editTimeZone,
    editTags,
    editAdminNote,
  ]);

  const isDirty = dirtyBySection.total > 0;

  function requestNavigation(target: 'back' | -1 | 1) {
    if (saving) return;
    if (isDirty) {
      setPendingNav(target);
      return;
    }
    if (target === 'back') onBack();
    else onStepUser(target);
  }

  function confirmDiscardAndNavigate() {
    const target = pendingNav;
    setPendingNav(null);
    handleDiscard();
    if (target === 'back') onBack();
    else if (target === -1 || target === 1) onStepUser(target);
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (e.key === 'Escape' && !saving) {
        if (pendingNav !== null) {
          setPendingNav(null);
        } else if (addingMemory) {
          setAddingMemory(false);
        } else if (editingEntryId !== null) {
          setEditingEntryId(null);
        } else if (isDirty) {
          setPendingNav('back');
        } else {
          onBack();
        }
      } else if (!inEditable && e.key === 'ArrowUp' && canPrev) {
        e.preventDefault();
        if (isDirty) setPendingNav(-1);
        else onStepUser(-1);
      } else if (!inEditable && e.key === 'ArrowDown' && canNext) {
        e.preventDefault();
        if (isDirty) setPendingNav(1);
        else onStepUser(1);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [saving, isDirty, pendingNav, addingMemory, editingEntryId, canPrev, canNext, onBack, onStepUser]);
  const currentStatus: UserStatus = editSuspended ? 'suspended' : editAiPaused ? 'ai_paused' : 'active';
  const spendPct =
    user.capMicroUsd && user.capMicroUsd > 0
      ? Math.min(100, Math.round((user.spendMicroUsd / user.capMicroUsd) * 100))
      : 0;
  const spendBarTone =
    spendPct >= 90 ? 'bg-red-400' : spendPct >= 70 ? 'bg-amber-400' : 'bg-emerald-400';

  function handleDiscard() {
    setEditName(user.name);
    setEditRole(user.role);
    setEditEmailConfirmed(user.emailConfirmed);
    setEditMfaEnabled(user.mfaEnabled);
    setEditTimeZone(user.timeZone);
    setEditTags(user.tags);
    setNewTagInput('');
    setEditAdminNote(user.adminNote);
    setEditTier(user.subscriptionTier);
    setEditTrialEnds(initialTrialInput);
    setEditCreditUsd(initialCreditInput);
    setEditProfile(user.assignedProfile);
    setEditCapUsd(initialCapInput);
    setEditDailyLimitText(initialDailyInput);
    setEditBetaAccess(user.betaAccess);
    setEditAiPaused(user.status === 'ai_paused');
    setEditSuspended(user.status === 'suspended');
    setEditMemory(user.memory);
    setEditSessions(user.sessions);
    setEditReason('');
    setNotice(null);
    setPendingNav(null);
    setConfirmAction(null);
    setConfirmRemoveId(null);
    setEditingEntryId(null);
    setAddingMemory(false);
  }

  function jumpToSection(tab: DetailSectionId, anchorId?: string, focusId?: string) {
    setActiveSection(tab);
    if (anchorId || focusId) {
      window.setTimeout(() => {
        if (anchorId) {
          document.getElementById(anchorId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        if (focusId) {
          document.getElementById(focusId)?.focus();
        }
      }, 45);
    }
  }

  function handleRevokeSession(sessionId: string) {
    const target = editSessions.find(s => s.id === sessionId);
    if (!target) return;
    setEditSessions(prev => prev.filter(s => s.id !== sessionId));
    setNotice({ kind: 'ok', text: `Revoked ${target.device} session for ${user.name}.` });
  }

  function handleSignOutAllSessions() {
    setEditSessions([]);
    setConfirmAction(null);
    setNotice({ kind: 'ok', text: `Signed ${user.name} out of all devices.` });
  }

  function nudgeCreditUsd(deltaDollars: number) {
    const currentMicro = editCreditUsd.trim() ? (parseExactDollarsToMicroUsd(editCreditUsd) ?? 0) : 0;
    const nextMicro = Math.max(0, currentMicro + Math.round(deltaDollars * 1_000_000));
    setEditCreditUsd(nextMicro <= 0 ? '' : (nextMicro / 1_000_000).toFixed(2));
  }

  function handleAddTag(raw?: string) {
    const clean = (raw ?? newTagInput).trim().replace(/^,+|,+$/g, '');
    if (!clean) return;
    if (!editTags.some(t => t.toLowerCase() === clean.toLowerCase())) {
      setEditTags(prev => [...prev, clean]);
    }
    setNewTagInput('');
  }

  function handleRemoveTag(tag: string) {
    setEditTags(prev => prev.filter(t => t !== tag));
  }

  function handleClearAllMemory() {
    setEditMemory(prev => ({
      ...prev,
      entries: [],
      language: 'auto',
      depth: 'adaptive',
      courseFirst: true,
      studyGoal: '',
      studyNotes: '',
    }));
    setConfirmAction(null);
    setConfirmRemoveId(null);
    setEditingEntryId(null);
    setAddingMemory(false);
    setNotice({
      kind: 'ok',
      text: `Cleared all saved AI memory for ${user.name}. Save below to apply.`,
    });
  }

  function handleRemoveMemory(entryId: string) {
    const target = editMemory.entries.find(e => e.id === entryId);
    if (!target) return;
    setEditMemory(prev => ({
      ...prev,
      entries: prev.entries.filter(e => e.id !== entryId),
    }));
    setConfirmRemoveId(null);
    if (editingEntryId === entryId) setEditingEntryId(null);
    setNotice({ kind: 'ok', text: `Removed "${target.topic}" from AI memory.` });
  }

  function handleAddMemory() {
    const cleanTopic = newMemoryDraft.topic.trim();
    const cleanDetail = newMemoryDraft.detail.trim();
    if (!cleanTopic || !cleanDetail) {
      setNotice({ kind: 'error', text: 'Enter both a topic and what the AI should remember.' });
      return;
    }
    const created: SavedMemoryNote = {
      id: `mem-${Date.now()}`,
      topic: cleanTopic,
      detail: cleanDetail,
      subject: newMemoryDraft.subject.trim() || 'All subjects',
      updatedAt: 'Just now',
    };
    setEditMemory(prev => ({ ...prev, entries: [created, ...prev.entries] }));
    setNewMemoryDraft({ topic: '', detail: '', subject: 'All subjects' });
    setAddingMemory(false);
    setNotice({ kind: 'ok', text: `Added "${cleanTopic}" to AI memory. Save below to apply.` });
  }

  function handleApplyEntryEdit(entryId: string) {
    const cleanTopic = entryDraft.topic.trim();
    const cleanDetail = entryDraft.detail.trim();
    if (!cleanTopic || !cleanDetail) {
      setNotice({ kind: 'error', text: 'Topic and saved note cannot be empty.' });
      return;
    }
    setEditMemory(prev => ({
      ...prev,
      entries: prev.entries.map(item =>
        item.id === entryId
          ? {
              ...item,
              topic: cleanTopic,
              detail: cleanDetail,
              subject: entryDraft.subject.trim() || 'All subjects',
              updatedAt: 'Edited',
            }
          : item,
      ),
    }));
    setEditingEntryId(null);
    setNotice(null);
  }

  async function handleSave() {
    if (saving) return;

    let parsedCap: number | null = null;
    if (editCapUsd.trim()) {
      const micro = parseExactDollarsToMicroUsd(editCapUsd);
      if (micro === null) {
        setNotice({ kind: 'error', text: 'Enter a valid monthly AI spend limit (e.g. 2.50), or leave empty for Unlimited.' });
        return;
      }
      parsedCap = micro;
    }

    let parsedCredit = 0;
    if (editCreditUsd.trim()) {
      const micro = parseExactDollarsToMicroUsd(editCreditUsd);
      if (micro === null) {
        setNotice({ kind: 'error', text: 'Enter a valid bonus credit amount in dollars (e.g. 1.00 or 2.50).' });
        return;
      }
      parsedCredit = micro;
    }

    let parsedDaily: number | null = null;
    if (editDailyLimitText.trim()) {
      const num = Number(editDailyLimitText.trim());
      if (!Number.isInteger(num) || num < 0) {
        setNotice({ kind: 'error', text: 'Daily question limit must be a whole number (0 or higher), or leave empty for Unlimited.' });
        return;
      }
      parsedDaily = num;
    }

    const reason =
      editReason.trim() ||
      (changedLabels.length > 0
        ? `Updated ${changedLabels.slice(0, 3).join(', ')}${changedLabels.length > 3 ? ` +${changedLabels.length - 3} more` : ''}`
        : 'Admin account update');

    const updated: AdminUserRow = {
      ...user,
      name: editName.trim() || user.name,
      role: editRole,
      emailConfirmed: editEmailConfirmed,
      mfaEnabled: editMfaEnabled,
      mfaMethod: editMfaEnabled ? user.mfaMethod : null,
      mfaEnrolledAt: editMfaEnabled ? user.mfaEnrolledAt : null,
      mfaLastVerified: editMfaEnabled ? user.mfaLastVerified : null,
      mfaRecoveryCodesLeft: editMfaEnabled ? user.mfaRecoveryCodesLeft : 0,
      timeZone: editTimeZone.trim() || user.timeZone,
      tags: editTags,
      adminNote: editAdminNote.trim(),
      subscriptionTier: editTier,
      trialEnds: editTrialEnds.trim() || null,
      creditBonusMicroUsd: parsedCredit,
      assignedProfile: editProfile,
      capMicroUsd: parsedCap,
      dailyQueryLimit: parsedDaily,
      betaAccess: editBetaAccess,
      status: currentStatus,
      sessions: editSessions,
      memory: editMemory,
      auditHistory: [
        {
          id: `aud-${Date.now()}`,
          action: `Updated ${dirtyBySection.total} setting${dirtyBySection.total === 1 ? '' : 's'}`,
          actor: 'Owner',
          reason,
          when: 'Just now',
        },
        ...user.auditHistory,
      ],
    };

    setSaving(true);
    setNotice(null);
    try {
      const result = await onSaveUser(updated, { reason, stepUpConfirmed: editStepUp });
      if (result.ok) {
        setEditReason('');
        setNotice({ kind: 'ok', text: result.message });
      } else {
        setNotice({ kind: 'error', text: result.message });
      }
    } finally {
      setSaving(false);
    }
  }

  const renderSwitch = (
    checked: boolean,
    onToggle: () => void,
    labels: readonly [string, string],
    offTone: 'neutral' | 'amber' | 'red' = 'neutral',
  ) => {
    const offClass =
      offTone === 'red'
        ? 'border-red-400/40 bg-red-500/15 text-red-300'
        : offTone === 'amber'
          ? 'border-amber-400/40 bg-amber-500/15 text-amber-300'
          : 'border-white/[0.14] bg-white/[0.04] text-zinc-200';
    return (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={onToggle}
        className={`min-w-[104px] rounded-xl border px-4 py-2 text-[15.5px] font-extrabold text-center transition-colors cursor-pointer shrink-0 ${
          checked ? 'border-emerald-400/40 bg-emerald-400/15 text-emerald-300' : offClass
        }`}
      >
        {checked ? labels[0] : labels[1]}
      </button>
    );
  };

  const spendTextTone =
    spendPct >= 90 ? 'text-red-400' : spendPct >= 70 ? 'text-amber-400' : 'text-emerald-400';

  const capStatusMeta = (() => {
    const t = editCapUsd.trim();
    if (!t) return { label: 'Unlimited', cls: 'text-emerald-400' };
    const n = Number(t);
    if (!Number.isNaN(n) && n === 0) return { label: 'Blocked ($0)', cls: 'text-red-400' };
    return { label: `$${t} / mo`, cls: 'text-white' };
  })();

  const dailyStatusMeta = (() => {
    const t = editDailyLimitText.trim();
    if (!t) return { label: 'Unlimited', cls: 'text-emerald-400' };
    const n = Number(t);
    if (!Number.isNaN(n) && n === 0) return { label: 'Blocked (0)', cls: 'text-red-400' };
    return { label: `${t} / day`, cls: 'text-white' };
  })();

  // ==================== SECTION 1: OVERVIEW ====================
  const renderOverviewSection = () => {
    const sessionCount = editSessions.length;
    const driveSubtext = user.driveConnected
      ? user.driveLastSync
        ? `Synced ${user.driveLastSync}`
        : 'Folder connected'
      : 'No folder synced';
    const mfaSubtext = editMfaEnabled
      ? (user.mfaMethod ?? 'Authenticator app')
      : 'Password only';

    return (
      <div className="space-y-8">
        {/* Zone 1: Bigger, Clearer Usage Pulse Ledger (Actionable Tiles Jump to Plan & Limits) */}
        <div className="space-y-3">
          <h2 className="text-[24px] sm:text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
            Usage Pulse
          </h2>
          <div className={CARD_CLS}>
            <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-white/[0.09]">
              <button
                type="button"
                onClick={() => jumpToSection('plan', 'user-usage-limits')}
                className="group px-6 py-6 flex flex-col justify-between gap-3 min-h-[156px] text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
              >
                <div className="w-full flex items-center justify-between gap-2">
                  <span className="text-[17px] font-bold text-zinc-100">Monthly Spend</span>
                  <ArrowUpRight className="w-4 h-4 text-zinc-400 group-hover:text-white transition-colors shrink-0" />
                </div>
                <div
                  className={`text-[40px] sm:text-[42px] font-bold font-num leading-none ${spendTextTone}`}
                >
                  {formatCompactMoney(user.spendMicroUsd)}
                </div>
                <div className="w-full space-y-2">
                  {user.capMicroUsd !== null && user.capMicroUsd > 0 ? (
                    <>
                      <div className="h-2 rounded-full bg-white/[0.09] overflow-hidden">
                        <div
                          className={`h-full rounded-full ${spendBarTone}`}
                          style={{ width: `${Math.max(5, spendPct)}%` }}
                        />
                      </div>
                      <div className="text-[15.5px] font-bold text-zinc-200 tabular-nums">
                        {spendPct}% of {formatCompactMoney(user.capMicroUsd)}
                        {parsedCreditMicro > 0 ? (
                          <span className="text-emerald-400">
                            {' '}· +{formatCompactMoney(parsedCreditMicro)}
                          </span>
                        ) : null}
                      </div>
                    </>
                  ) : (
                    <div className="text-[15.5px] font-extrabold text-emerald-400">
                      Unlimited
                      {parsedCreditMicro > 0 ? ` · +${formatCompactMoney(parsedCreditMicro)}` : ''}
                    </div>
                  )}
                </div>
              </button>

              <button
                type="button"
                onClick={() => jumpToSection('plan', 'user-usage-limits')}
                className="group px-6 py-6 flex flex-col justify-between gap-3 min-h-[156px] text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
              >
                <div className="w-full flex items-center justify-between gap-2">
                  <span className="text-[17px] font-bold text-zinc-100">Questions</span>
                  <ArrowUpRight className="w-4 h-4 text-zinc-400 group-hover:text-white transition-colors shrink-0" />
                </div>
                <div className="text-[40px] sm:text-[42px] font-bold font-num text-white leading-none">
                  {user.queries}
                </div>
                <div className="text-[15.5px] font-bold text-zinc-200">
                  Daily: <strong className={dailyStatusMeta.cls}>{dailyStatusMeta.label}</strong>
                </div>
              </button>

              <button
                type="button"
                onClick={() => jumpToSection('plan', 'user-subscription-plan')}
                className="group px-6 py-6 flex flex-col justify-between gap-3 min-h-[156px] text-left hover:bg-white/[0.03] transition-colors cursor-pointer"
              >
                <div className="w-full flex items-center justify-between gap-2">
                  <span className="text-[17px] font-bold text-zinc-100">Plan</span>
                  <ArrowUpRight className="w-4 h-4 text-zinc-400 group-hover:text-white transition-colors shrink-0" />
                </div>
                <div className="text-[32px] font-extrabold tracking-[-0.025em] text-white leading-none">
                  {TIER_LABELS[editTier].split(' ')[0]}
                </div>
                <div className="text-[15.5px] font-bold text-zinc-200">
                  AI Plan: <strong className="text-white">{shortPlanLabel(editProfile)}</strong>
                </div>
              </button>

              <div className="px-6 py-6 flex flex-col justify-between gap-3 min-h-[156px]">
                <div className="text-[17px] font-bold text-zinc-100">Study Files</div>
                <div className="text-[40px] sm:text-[42px] font-bold font-num text-white leading-none">
                  {user.docsCount}
                </div>
                <div className="text-[15.5px] font-bold text-zinc-200 tabular-nums">
                  {user.subjectsCount} subjects · {user.flashcardsCount} cards
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Zone 2: Locked Quick Controls — Cards Variant */}
        <div className="space-y-3">
          <h2 className="text-[24px] sm:text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
            Quick Controls
          </h2>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* Account Card */}
            <div className={`${CARD_CLS} p-6 flex flex-col justify-between gap-4`}>
              <div className="space-y-1.5">
                <div className="text-[16.5px] font-bold text-zinc-200">Account</div>
                <div
                  className={`text-[28px] font-extrabold tracking-[-0.025em] leading-none ${
                    editSuspended ? 'text-red-400' : 'text-emerald-400'
                  }`}
                >
                  {editSuspended ? 'Suspended' : 'Active'}
                </div>
              </div>
              <div className="grid grid-cols-2 rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
                <button
                  type="button"
                  onClick={() => setEditSuspended(false)}
                  className={`py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                    !editSuspended ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Active
                </button>
                <button
                  type="button"
                  onClick={() => setEditSuspended(true)}
                  className={`py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                    editSuspended ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Suspended
                </button>
              </div>
            </div>

            {/* AI Access Card */}
            <div className={`${CARD_CLS} p-6 flex flex-col justify-between gap-4`}>
              <div className="space-y-1.5">
                <div className="text-[16.5px] font-bold text-zinc-200">AI Access</div>
                <div
                  className={`text-[28px] font-extrabold tracking-[-0.025em] leading-none ${
                    editAiPaused ? 'text-amber-400' : 'text-emerald-400'
                  }`}
                >
                  {editAiPaused ? 'AI Off' : 'Enabled'}
                </div>
              </div>
              <div className="grid grid-cols-2 rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
                <button
                  type="button"
                  onClick={() => setEditAiPaused(false)}
                  className={`py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                    !editAiPaused ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Enabled
                </button>
                <button
                  type="button"
                  onClick={() => setEditAiPaused(true)}
                  className={`py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                    editAiPaused ? 'bg-amber-500/25 text-amber-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  AI Off
                </button>
              </div>
            </div>

            {/* AI Memory Card */}
            <div className={`${CARD_CLS} p-6 flex flex-col justify-between gap-4`}>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[16.5px] font-bold text-zinc-200">AI Memory</span>
                  <button
                    type="button"
                    onClick={() => jumpToSection('memory')}
                    className="inline-flex items-center gap-1 text-[14.5px] font-bold text-zinc-200 hover:text-white transition-colors cursor-pointer"
                  >
                    <span>Manage</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div
                  className={`text-[28px] font-extrabold tracking-[-0.025em] leading-none ${
                    editMemory.enabled ? 'text-emerald-400' : 'text-red-400'
                  }`}
                >
                  {editMemory.enabled
                    ? `${editMemory.entries.length} ${editMemory.entries.length === 1 ? 'note' : 'notes'}`
                    : 'Off'}
                </div>
              </div>
              <div className="grid grid-cols-2 rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
                <button
                  type="button"
                  onClick={() => setEditMemory(p => ({ ...p, enabled: true }))}
                  className={`py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                    editMemory.enabled ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Enabled
                </button>
                <button
                  type="button"
                  onClick={() => setEditMemory(p => ({ ...p, enabled: false }))}
                  className={`py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                    !editMemory.enabled ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Off
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Zone 3: Locked Account Summary — Cards Variant */}
        <div className="space-y-3">
          <h2 className="text-[24px] sm:text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
            Account Summary
          </h2>

          <div className="space-y-4">
            {/* Top Tier: 2 Standalone Control Cards (Email + 1-Click Role) */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              <div className={`${CARD_CLS} lg:col-span-7 p-6 flex flex-wrap items-center justify-between gap-4`}>
                <div className="min-w-0 space-y-1">
                  <div className="text-[15px] font-bold text-zinc-300">Email</div>
                  <div className="text-[20px] font-extrabold text-white truncate">{user.email}</div>
                  <div className="text-[14.5px] font-bold text-zinc-300">{editTimeZone}</div>
                </div>
                {renderSwitch(
                  editEmailConfirmed,
                  () => setEditEmailConfirmed(p => !p),
                  ['Verified', 'Unverified'],
                  'amber',
                )}
              </div>

              <div className={`${CARD_CLS} lg:col-span-5 p-6 flex flex-col justify-between gap-3`}>
                <div className="text-[15px] font-bold text-zinc-300">Role</div>
                <div
                  role="radiogroup"
                  aria-label="Account Role"
                  className="grid grid-cols-3 rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1"
                >
                  {(Object.keys(ROLE_LABELS) as UserAccountRole[]).map(r => {
                    const active = editRole === r;
                    return (
                      <button
                        key={r}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        onClick={() => setEditRole(r)}
                        className={`py-2 rounded-lg text-[14.5px] font-extrabold transition-colors cursor-pointer ${
                          active
                            ? 'bg-white text-black'
                            : 'text-zinc-300 hover:bg-white/[0.06] hover:text-white'
                        }`}
                      >
                        {ROLE_LABELS[r]}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Bottom Tier: 4 Separate Status Tiles */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <button
                type="button"
                onClick={() => jumpToSection('account', 'user-active-sessions')}
                className={`${CARD_CLS} group p-5 flex flex-col justify-between gap-2.5 text-left hover:border-white/[0.24] hover:bg-[#0B0B10] transition-colors cursor-pointer`}
              >
                <div className="w-full flex items-center justify-between gap-2">
                  <span className="text-[15px] font-bold text-zinc-300">Active Sessions</span>
                  <ArrowUpRight className="w-4 h-4 text-zinc-400 group-hover:text-white transition-colors shrink-0" />
                </div>
                <div className="text-[24px] font-bold font-num text-white leading-none">
                  {sessionCount} {sessionCount === 1 ? 'device' : 'devices'}
                </div>
                <div className="text-[14.5px] font-bold text-zinc-300">{user.authProvider}</div>
              </button>

              <button
                type="button"
                onClick={() => jumpToSection('account', 'user-security-panel')}
                className={`${CARD_CLS} group p-5 flex flex-col justify-between gap-2.5 text-left hover:border-white/[0.24] hover:bg-[#0B0B10] transition-colors cursor-pointer`}
              >
                <div className="w-full flex items-center justify-between gap-2">
                  <span className="text-[15px] font-bold text-zinc-300">2FA Security</span>
                  <ArrowUpRight className="w-4 h-4 text-zinc-400 group-hover:text-white transition-colors shrink-0" />
                </div>
                <div
                  className={`text-[24px] font-extrabold leading-none ${
                    editMfaEnabled ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {editMfaEnabled ? 'Enabled' : 'Not set'}
                </div>
                <div className="text-[14.5px] font-bold text-zinc-300">{mfaSubtext}</div>
              </button>

              <div className={`${CARD_CLS} p-5 flex flex-col justify-between gap-2.5`}>
                <div className="text-[15px] font-bold text-zinc-300">Onboarding</div>
                <div
                  className={`text-[24px] font-extrabold leading-none ${
                    user.onboardingCompleted ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {user.onboardingCompleted ? 'Completed' : 'Incomplete'}
                </div>
                <div className="text-[14.5px] font-bold text-zinc-300">Joined {user.joined}</div>
              </div>

              <div className={`${CARD_CLS} p-5 flex flex-col justify-between gap-2.5`}>
                <div className="text-[15px] font-bold text-zinc-300">Google Drive</div>
                <div
                  className={`text-[24px] font-extrabold leading-none ${
                    user.driveConnected ? 'text-emerald-400' : 'text-zinc-300'
                  }`}
                >
                  {user.driveConnected ? 'Connected' : 'Not linked'}
                </div>
                <div className="text-[14.5px] font-bold text-zinc-300">{driveSubtext}</div>
              </div>
            </div>

            {editAdminNote.trim() && (
              <button
                type="button"
                onClick={() => jumpToSection('account', 'user-profile-panel', 'user-admin-note')}
                className="group w-full rounded-2xl border border-red-500/35 bg-[#120709] hover:border-red-400/55 hover:bg-[#190A0D] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9)] px-6 py-4 flex flex-wrap items-center justify-between gap-3 transition-colors text-left cursor-pointer"
              >
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 min-w-0">
                  <span className="text-[15px] font-extrabold text-red-400 shrink-0">Staff Note</span>
                  <span className="text-[16.5px] font-bold text-red-100">{editAdminNote}</span>
                </div>
                <span className="inline-flex items-center gap-1 text-[14.5px] font-extrabold text-red-400 group-hover:text-red-200 shrink-0 transition-colors">
                  <span>Edit</span>
                  <ArrowUpRight className="w-4 h-4" />
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  // ==================== SECTION 2: PLAN & LIMITS ====================
  const renderPlanSection = () => (
    <AdminUserPlanSection
      editTier={editTier}
      setEditTier={setEditTier}
      editProfile={editProfile}
      setEditProfile={setEditProfile}
      editCreditUsd={editCreditUsd}
      setEditCreditUsd={setEditCreditUsd}
      parsedCreditMicro={parsedCreditMicro}
      nudgeCreditUsd={nudgeCreditUsd}
      editTrialEnds={editTrialEnds}
      setEditTrialEnds={setEditTrialEnds}
      editCapUsd={editCapUsd}
      setEditCapUsd={setEditCapUsd}
      capStatusMeta={capStatusMeta}
      editDailyLimitText={editDailyLimitText}
      setEditDailyLimitText={setEditDailyLimitText}
      dailyStatusMeta={dailyStatusMeta}
      editAiPaused={editAiPaused}
      setEditAiPaused={setEditAiPaused}
      editBetaAccess={editBetaAccess}
      setEditBetaAccess={setEditBetaAccess}
    />
  );

  // ==================== SECTION 3: AI MEMORY ====================
  const renderMemorySection = () => (
    <AdminUserMemorySection
      availableSubjects={user.subjects}
      editMemory={editMemory}
      setEditMemory={setEditMemory}
      confirmAction={confirmAction}
      setConfirmAction={setConfirmAction}
      confirmRemoveId={confirmRemoveId}
      setConfirmRemoveId={setConfirmRemoveId}
      addingMemory={addingMemory}
      setAddingMemory={setAddingMemory}
      newMemoryDraft={newMemoryDraft}
      setNewMemoryDraft={setNewMemoryDraft}
      editingEntryId={editingEntryId}
      setEditingEntryId={setEditingEntryId}
      entryDraft={entryDraft}
      setEntryDraft={setEntryDraft}
      onClearAllMemory={handleClearAllMemory}
      onAddMemory={handleAddMemory}
      onApplyEntryEdit={handleApplyEntryEdit}
      onRemoveMemory={handleRemoveMemory}
    />
  );

  // ==================== SECTION 4: ACCOUNT & SUPPORT ====================
  const renderAccountSection = () => (
    <AdminUserAccountSection
      user={user}
      editName={editName}
      setEditName={setEditName}
      editEmailConfirmed={editEmailConfirmed}
      setEditEmailConfirmed={setEditEmailConfirmed}
      editMfaEnabled={editMfaEnabled}
      setEditMfaEnabled={setEditMfaEnabled}
      editTimeZone={editTimeZone}
      setEditTimeZone={setEditTimeZone}
      editTags={editTags}
      newTagInput={newTagInput}
      setNewTagInput={setNewTagInput}
      onAddTag={handleAddTag}
      onRemoveTag={handleRemoveTag}
      editAdminNote={editAdminNote}
      setEditAdminNote={setEditAdminNote}
      editSessions={editSessions}
      onRevokeSession={handleRevokeSession}
      onSignOutAllSessions={handleSignOutAllSessions}
      editSuspended={editSuspended}
      setEditSuspended={setEditSuspended}
      confirmAction={confirmAction}
      setConfirmAction={setConfirmAction}
      onStartViewAs={onStartViewAs}
      onDeleteUser={onDeleteUser}
      onNotify={setNotice}
    />
  );

  const renderSectionById = (id: DetailSectionId) => {
    if (id === 'overview') return renderOverviewSection();
    if (id === 'plan') return renderPlanSection();
    if (id === 'memory') return renderMemorySection();
    return renderAccountSection();
  };

  const renderTopBanners = () => (
    <>
      {pendingNav !== null && (
        <div
          role="alert"
          className="rounded-2xl border border-amber-400/45 bg-amber-500/12 px-5 py-4 flex flex-wrap items-center justify-between gap-4 text-[15.5px] font-semibold text-amber-100"
        >
          <span>
            You have {dirtyBySection.total} unsaved {dirtyBySection.total === 1 ? 'change' : 'changes'}. Save below or discard before leaving?
          </span>
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setPendingNav(null)}
              className="rounded-full bg-white hover:bg-zinc-200 px-4 py-1.5 text-[14px] font-extrabold text-black cursor-pointer"
            >
              Keep Editing
            </button>
            <button
              type="button"
              onClick={confirmDiscardAndNavigate}
              className="rounded-full border border-amber-300/40 bg-black/50 hover:bg-black/80 px-4 py-1.5 text-[14px] font-bold text-amber-200 cursor-pointer"
            >
              Discard &amp; Continue
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-2xl border px-5 py-4 flex items-center justify-between gap-4 text-[15.5px] font-semibold ${
            notice.kind === 'error'
              ? 'border-red-400/40 bg-red-500/12 text-red-200'
              : 'border-emerald-400/35 bg-emerald-500/10 text-emerald-200'
          }`}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notice"
            className="text-zinc-300 hover:text-white cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </>
  );

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      {/* Locked Solid Pinned Header */}
      <header className="px-5 sm:px-7 py-4 shrink-0 flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.08] bg-[#000000] sticky top-0 z-20">
        <div className="flex items-center gap-4 min-w-0">
          <button
            type="button"
            onClick={() => requestNavigation('back')}
            className="inline-flex items-center gap-2 rounded-xl border border-white/[0.16] bg-[#07070A] hover:bg-white/[0.08] px-3.5 py-2 text-[15px] font-bold text-white transition-colors cursor-pointer shrink-0"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Directory</span>
          </button>

          <div className="min-w-0">
            <div className="flex items-center gap-3 flex-wrap">
              <h1 className="text-[26px] sm:text-[28px] font-extrabold tracking-[-0.025em] text-white leading-none truncate">
                {user.name}
              </h1>
              <StatusLabel status={currentStatus} />
            </div>
            <p className="text-[15px] font-semibold text-zinc-200 truncate mt-1">
              {user.email} · Last active {user.lastActive}
            </p>
          </div>
        </div>

        <div className="inline-flex items-center rounded-xl border border-white/[0.16] bg-[#07070A] divide-x divide-white/[0.10] overflow-hidden shrink-0">
          <span className="px-3.5 py-2 text-[14.5px] font-bold text-zinc-200 tabular-nums">
            {userIndex >= 0 ? `${userIndex + 1} / ${totalUsers}` : '—'}
          </span>
          <button
            type="button"
            onClick={() => requestNavigation(-1)}
            disabled={!canPrev}
            aria-label="Previous user"
            title="Previous user (↑)"
            className="w-9 h-10 flex items-center justify-center text-white hover:bg-white/[0.08] disabled:opacity-30 cursor-pointer"
          >
            <ChevronUp className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => requestNavigation(1)}
            disabled={!canNext}
            aria-label="Next user"
            title="Next user (↓)"
            className="w-9 h-10 flex items-center justify-center text-white hover:bg-white/[0.08] disabled:opacity-30 cursor-pointer"
          >
            <ChevronDown className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* LOCKED LEDGER FRAME — 4 Equal-Width Table-Header Columns Directly Attached to Content */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-7 py-5 pb-10 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1120px] space-y-4">
          {renderTopBanners()}

          <div className="rounded-2xl border border-white/[0.12] bg-[#040406] shadow-[0_24px_50px_-18px_rgba(0,0,0,0.95)] overflow-hidden">
            <nav
              aria-label="User settings sections"
              className="grid grid-cols-2 sm:grid-cols-4 divide-x divide-white/[0.09] border-b border-white/[0.11] bg-[#09090D]"
            >
              {SECTIONS.map(sec => {
                const active = activeSection === sec.id;
                const secDirty = dirtyBySection[sec.id];
                return (
                  <button
                    key={sec.id}
                    type="button"
                    onClick={() => setActiveSection(sec.id)}
                    className={`flex items-center justify-center gap-2 px-4 py-4 text-[16px] whitespace-nowrap transition-colors cursor-pointer focus:outline-none ${
                      active
                        ? 'bg-[#040406] font-extrabold text-white shadow-[inset_0_2px_0_0_rgba(255,255,255,0.9)]'
                        : 'font-bold text-zinc-300 hover:bg-white/[0.04] hover:text-white'
                    }`}
                  >
                    <span>{sec.label}</span>
                    {secDirty && (
                      <span className="w-2 h-2 rounded-full bg-amber-400 shrink-0" aria-label="Unsaved changes" />
                    )}
                  </button>
                );
              })}
            </nav>

            <div className="p-6 sm:p-7">{renderSectionById(activeSection)}</div>
          </div>
        </div>
      </div>

      {/* Contextual Bottom Save Bar — Appears ONLY When Unsaved Changes Exist! */}
      {isDirty && (
        <footer className="px-5 sm:px-7 py-3.5 border-t border-white/[0.12] bg-[#040406] shrink-0">
          <div className="mx-auto w-full max-w-[1440px] flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-4 text-[15px] font-extrabold tabular-nums shrink-0">
              <span className="text-amber-400">
                {dirtyBySection.total} unsaved {dirtyBySection.total === 1 ? 'change' : 'changes'}
              </span>
              <button
                type="button"
                onClick={handleDiscard}
                className="text-zinc-100 hover:text-white underline underline-offset-4 cursor-pointer"
              >
                Discard
              </button>
            </div>

            <div className="flex-1 min-w-[240px] flex flex-wrap sm:flex-nowrap items-center gap-3">
              <input
                id="user-edit-reason"
                type="text"
                value={editReason}
                onChange={e => {
                  setEditReason(e.target.value);
                  if (notice?.kind === 'error') setNotice(null);
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSave();
                  }
                }}
                placeholder="Optional note for change history..."
                aria-label="Optional note for change history"
                className="flex-1 min-w-[200px] h-11 rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[15.5px] font-medium text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none transition-colors"
              />
              {user.isLiveSupabaseAccount && canManageBudgets && dataMode === 'live' && (
                <label className="flex items-center gap-2 text-[15px] font-bold text-zinc-100 whitespace-nowrap cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editStepUp}
                    onChange={e => setEditStepUp(e.target.checked)}
                    className="h-4 w-4 accent-white"
                  />
                  <span>2FA check</span>
                </label>
              )}
            </div>

            <button
              type="button"
              onClick={() => void handleSave()}
              disabled={saving}
              className="rounded-xl bg-white hover:bg-zinc-200 px-6 py-2.5 text-[15.5px] font-extrabold text-black transition-colors cursor-pointer shrink-0 disabled:opacity-50"
            >
              {saving
                ? 'Saving...'
                : `Save ${dirtyBySection.total} ${dirtyBySection.total === 1 ? 'Change' : 'Changes'}`}
            </button>
          </div>
        </footer>
      )}
    </div>
  );
}

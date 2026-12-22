'use client';

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useSearchParams } from 'next/navigation';
import {
  ArrowUpRight,
  Check,
  Copy,
  Download,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { canRolePerform } from '@/lib/ai/studio';
import { AdminMetricStrip, type AdminLayoutVariant, type AdminMetricItem } from './AdminMetricStrip';
import { AdminDropdown } from './AdminDropdown';
import {
  AdminUserDetailView,
  type AdminUserRow,
  type UserStatus,
} from './AdminUserDetailView';
import { AI_PROFILE_IDS, PROFILE_DEFINITIONS, type AiProfileId } from './aiStudioV83Helpers';
import { formatExactDisplayUsd } from './aiStudioTypes';

export type UsersSectionTab = 'directory' | 'access' | 'feedback';

interface AdminUsersSectionProps {
  readonly variant: AdminLayoutVariant;
  readonly activeTab?: UsersSectionTab;
  readonly onChangeTab?: (tab: UsersSectionTab) => void;
  readonly hideHeader?: boolean;
  readonly actorRole: string;
  readonly actorId: string;
  readonly actorEmail: string;
  readonly actorName: string;
  readonly fetchedAtUtc: string;
}

type StatusFilter = 'all' | 'active' | 'ai_paused' | 'suspended';
type PlanFilter = 'all' | AiProfileId;

const SAMPLE_USERS: readonly AdminUserRow[] = [
  {
    id: 'usr-01',
    name: 'Amine Ben Salem',
    email: 'amine.bs@getstudy.app',
    role: 'student',
    authProvider: 'Google',
    emailConfirmed: true,
    mfaEnabled: true,
    mfaMethod: 'Authenticator app (TOTP)',
    mfaEnrolledAt: 'Dec 04, 2026',
    mfaLastVerified: 'Today',
    mfaRecoveryCodesLeft: 6,
    onboardingCompleted: true,
    driveConnected: true,
    driveLastSync: '2h ago',
    sessions: [
      {
        id: 'ses-a1',
        device: 'Chrome · macOS',
        deviceType: 'Desktop',
        browser: 'Chrome 131.0',
        os: 'macOS 15.2',
        fingerprint: 'fp_9c4e7b2a81f0',
        deviceTrust: 'Trusted',
        ipAddress: '197.14.228.41',
        network: 'Tunisie Telecom Fiber',
        location: 'Tunis, TN',
        authMethod: 'Google OAuth',
        signedInAt: 'Dec 21, 2026 · 09:14 UTC',
        lastSeen: 'Active now',
        expiresAt: 'Dec 28, 2026 · 09:14 UTC',
        current: true,
      },
      {
        id: 'ses-a2',
        device: 'Safari · iPhone',
        deviceType: 'Mobile',
        browser: 'Safari 18.2',
        os: 'iOS 18.2',
        fingerprint: 'fp_3a8d1f604e2b',
        deviceTrust: 'Trusted',
        ipAddress: '197.26.104.19',
        network: 'Ooredoo TN 4G',
        location: 'Tunis, TN',
        authMethod: 'Google OAuth',
        signedInAt: 'Dec 19, 2026 · 18:42 UTC',
        lastSeen: '3h ago',
        expiresAt: 'Dec 26, 2026 · 18:42 UTC',
        current: false,
      },
    ],
    timeZone: 'Africa/Tunis',
    tags: ['prepa-mp', 'exam-cohort'],
    adminNote: 'Active INSAT Prepa student testing step hints.',
    joined: 'Dec 02, 2026',
    lastActive: 'Today',
    subscriptionTier: 'starter',
    trialEnds: null,
    creditBonusMicroUsd: 0,
    queries: 64,
    spendMicroUsd: 92400,
    capMicroUsd: 2000000,
    dailyQueryLimit: 150,
    betaAccess: true,
    docsCount: 14,
    subjectsCount: 6,
    subjects: ['Analysis II', 'Linear Algebra', 'Mechanics', 'Electromagnetism', 'Thermodynamics', 'Computer Science'],
    flashcardsCount: 184,
    assignedProfile: 'affordable',
    status: 'active',
    isLiveSupabaseAccount: false,
    memory: {
      enabled: true,
      entries: [
        {
          id: 'mem-1',
          topic: 'Hint style',
          detail: 'Give guided hints before showing the full proof',
          subject: 'Analysis II',
          updatedAt: 'Today',
        },
        {
          id: 'mem-2',
          topic: 'Units',
          detail: 'Keep SI units explicit on every intermediate step',
          subject: 'All subjects',
          updatedAt: '2 days ago',
        },
        {
          id: 'mem-3',
          topic: 'Exam focus',
          detail: 'Fourier series convergence and linear ODEs',
          subject: 'Exam prep',
          updatedAt: 'Yesterday',
        },
        {
          id: 'mem-4',
          topic: 'Step-by-step',
          detail: 'Show every algebraic sign transition clearly',
          subject: 'Chapter 4 · ODEs',
          updatedAt: 'Dec 12',
        },
      ],
      language: 'fr',
      depth: 'detailed',
      courseFirst: true,
      studyGoal: 'Prepare for Prepa MP Analysis II & Linear ODE final exams',
      studyNotes: 'Always highlight domain conditions and sign conventions before integrating.',
    },
    auditHistory: [
      {
        id: 'aud-1',
        action: 'Enabled Early Access (Beta)',
        actor: 'Owner',
        reason: 'Beta cohort opt-in',
        when: 'Dec 14, 2026',
      },
    ],
  },
  {
    id: 'usr-02',
    name: 'Sarah Chen',
    email: 'sarah.chen@getstudy.app',
    role: 'moderator',
    authProvider: 'Email & Password',
    emailConfirmed: true,
    mfaEnabled: true,
    mfaMethod: 'Authenticator app (TOTP)',
    mfaEnrolledAt: 'Nov 18, 2026',
    mfaLastVerified: 'Yesterday',
    mfaRecoveryCodesLeft: 8,
    onboardingCompleted: true,
    driveConnected: true,
    driveLastSync: 'Yesterday',
    sessions: [
      {
        id: 'ses-s1',
        device: 'Arc · macOS',
        deviceType: 'Desktop',
        browser: 'Arc 1.74',
        os: 'macOS 15.1',
        fingerprint: 'fp_7e2c9a15b4d8',
        deviceTrust: 'Trusted',
        ipAddress: '82.64.112.90',
        network: 'Free SAS Fiber',
        location: 'Paris, FR',
        authMethod: 'Email & Password + 2FA',
        signedInAt: 'Dec 20, 2026 · 14:20 UTC',
        lastSeen: 'Yesterday',
        expiresAt: 'Dec 27, 2026 · 14:20 UTC',
        current: true,
      },
      {
        id: 'ses-s2',
        device: 'Chrome · iPadOS',
        deviceType: 'Tablet',
        browser: 'Chrome 131.0',
        os: 'iPadOS 18.1',
        fingerprint: 'fp_51b0e8d39a7c',
        deviceTrust: 'Trusted',
        ipAddress: '82.64.112.90',
        network: 'Free SAS Fiber',
        location: 'Paris, FR',
        authMethod: 'Email & Password + 2FA',
        signedInAt: 'Dec 18, 2026 · 20:05 UTC',
        lastSeen: '2 days ago',
        expiresAt: 'Dec 25, 2026 · 20:05 UTC',
        current: false,
      },
      {
        id: 'ses-s3',
        device: 'Safari · iPhone',
        deviceType: 'Mobile',
        browser: 'Safari 18.1',
        os: 'iOS 18.1',
        fingerprint: 'fp_d40a2c7f61e9',
        deviceTrust: 'New Device',
        ipAddress: '92.184.98.12',
        network: 'Orange Mobile FR',
        location: 'Lyon, FR',
        authMethod: 'Email & Password + 2FA',
        signedInAt: 'Dec 16, 2026 · 08:33 UTC',
        lastSeen: '4 days ago',
        expiresAt: 'Dec 23, 2026 · 08:33 UTC',
        current: false,
      },
    ],
    timeZone: 'Europe/Paris',
    tags: ['pro-annual', 'beta'],
    adminNote: 'Heavy photo & diagram solver user.',
    joined: 'Nov 19, 2026',
    lastActive: 'Yesterday',
    subscriptionTier: 'pro',
    trialEnds: null,
    creditBonusMicroUsd: 5_000_000,
    queries: 112,
    spendMicroUsd: 384000,
    capMicroUsd: 5000000,
    dailyQueryLimit: 400,
    betaAccess: true,
    docsCount: 28,
    subjectsCount: 8,
    subjects: ['Signals & Systems', 'Quantum Mechanics', 'Linear Algebra', 'Probability', 'Digital Electronics', 'Control Theory', 'Algorithms', 'Physics Lab'],
    flashcardsCount: 342,
    assignedProfile: 'premium',
    status: 'active',
    isLiveSupabaseAccount: false,
    memory: {
      enabled: true,
      entries: [
        {
          id: 'mem-s1',
          topic: 'Theorem citations',
          detail: 'Always cite exact theorem names and conditions',
          subject: 'All subjects',
          updatedAt: 'Yesterday',
        },
        {
          id: 'mem-s2',
          topic: 'Physics notation',
          detail: 'Use Dirac bra-ket notation in Quantum Mechanics',
          subject: 'Physics III',
          updatedAt: '3 days ago',
        },
        {
          id: 'mem-s3',
          topic: 'Answer length',
          detail: 'Keep replies short during flashcard drills',
          subject: 'Flashcards',
          updatedAt: 'Dec 14',
        },
      ],
      language: 'en',
      depth: 'detailed',
      courseFirst: true,
      studyGoal: 'Master Signals, Systems & Quantum Mechanics problem sets',
      studyNotes: 'Cite exact boundary conditions and course slide page numbers.',
    },
    auditHistory: [
      {
        id: 'aud-2',
        action: 'Added +$5.00 bonus credit',
        actor: 'Owner',
        reason: 'Finals week top-up',
        when: 'Dec 10, 2026',
      },
    ],
  },
  {
    id: 'usr-03',
    name: 'Youssef Trabelsi',
    email: 'youssef.t@getstudy.app',
    role: 'student',
    authProvider: 'Email & Password',
    emailConfirmed: false,
    mfaEnabled: false,
    mfaMethod: null,
    mfaEnrolledAt: null,
    mfaLastVerified: null,
    mfaRecoveryCodesLeft: 0,
    onboardingCompleted: false,
    driveConnected: false,
    driveLastSync: null,
    sessions: [
      {
        id: 'ses-y1',
        device: 'Edge · Windows',
        deviceType: 'Desktop',
        browser: 'Edge 131.0',
        os: 'Windows 11',
        fingerprint: 'fp_8b6f03e9c14a',
        deviceTrust: 'New Device',
        ipAddress: '41.226.15.83',
        network: 'Topnet ADSL',
        location: 'Sfax, TN',
        authMethod: 'Email & Password',
        signedInAt: 'Dec 21, 2026 · 11:05 UTC',
        lastSeen: 'Today',
        expiresAt: 'Dec 28, 2026 · 11:05 UTC',
        current: true,
      },
    ],
    timeZone: 'Africa/Tunis',
    tags: ['new-signup'],
    adminNote: '',
    joined: 'Dec 15, 2026',
    lastActive: 'Today',
    subscriptionTier: 'free',
    trialEnds: '2026-12-29',
    creditBonusMicroUsd: 0,
    queries: 15,
    spendMicroUsd: 19500,
    capMicroUsd: 1000000,
    dailyQueryLimit: 40,
    betaAccess: false,
    docsCount: 4,
    subjectsCount: 3,
    subjects: ['Calculus I', 'Physics I', 'Chemistry'],
    flashcardsCount: 26,
    assignedProfile: 'affordable',
    status: 'active',
    isLiveSupabaseAccount: false,
    memory: {
      enabled: false,
      entries: [],
      language: 'fr',
      depth: 'standard',
      courseFirst: true,
      studyGoal: '',
      studyNotes: '',
    },
    auditHistory: [],
  },
  {
    id: 'usr-04',
    name: 'Lina Mansour',
    email: 'lina.m@getstudy.app',
    role: 'student',
    authProvider: 'Google',
    emailConfirmed: true,
    mfaEnabled: false,
    mfaMethod: null,
    mfaEnrolledAt: null,
    mfaLastVerified: null,
    mfaRecoveryCodesLeft: 0,
    onboardingCompleted: true,
    driveConnected: true,
    driveLastSync: '1 day ago',
    sessions: [
      {
        id: 'ses-l1',
        device: 'Chrome · Windows',
        deviceType: 'Desktop',
        browser: 'Chrome 131.0',
        os: 'Windows 11',
        fingerprint: 'fp_2f91c4a08e5d',
        deviceTrust: 'Trusted',
        ipAddress: '197.15.42.108',
        network: 'ENIT Campus Wi-Fi',
        location: 'Tunis, TN',
        authMethod: 'Google OAuth',
        signedInAt: 'Dec 19, 2026 · 10:12 UTC',
        lastSeen: '2 days ago',
        expiresAt: 'Dec 26, 2026 · 10:12 UTC',
        current: true,
      },
    ],
    timeZone: 'Africa/Tunis',
    tags: ['enit-campus', 'scholarship'],
    adminNote: 'Sponsored Free Pro student seat.',
    joined: 'Nov 28, 2026',
    lastActive: '2 days ago',
    subscriptionTier: 'scholarship',
    trialEnds: null,
    creditBonusMicroUsd: 0,
    queries: 88,
    spendMicroUsd: 148000,
    capMicroUsd: 2000000,
    dailyQueryLimit: 200,
    betaAccess: true,
    docsCount: 19,
    subjectsCount: 5,
    subjects: ['Thermodynamics', 'Algorithms', 'Data Structures', 'Discrete Math', 'Databases'],
    flashcardsCount: 215,
    assignedProfile: 'adaptive',
    status: 'active',
    isLiveSupabaseAccount: false,
    memory: {
      enabled: true,
      entries: [
        {
          id: 'mem-l1',
          topic: 'Formula sheets',
          detail: 'Bullet-point formula sheets with 1 worked example',
          subject: 'All subjects',
          updatedAt: '2 days ago',
        },
        {
          id: 'mem-l2',
          topic: 'Code language',
          detail: 'Reply in French but keep C keywords in English',
          subject: 'C Programming',
          updatedAt: 'Dec 11',
        },
      ],
      language: 'fr',
      depth: 'concise',
      courseFirst: true,
      studyGoal: 'Fast exam revision sheets for Thermodynamics & Algorithms',
      studyNotes: 'Keep derivations compact; skip trivial arithmetic steps.',
    },
    auditHistory: [
      {
        id: 'aud-4',
        action: 'Approved Free Pro scholarship',
        actor: 'Owner',
        reason: 'Verified ENIT hardship application',
        when: 'Nov 30, 2026',
      },
    ],
  },
  {
    id: 'usr-05',
    name: 'Omar Gharbi',
    email: 'omar.g@getstudy.app',
    role: 'student',
    authProvider: 'Email & Password',
    emailConfirmed: true,
    mfaEnabled: false,
    mfaMethod: null,
    mfaEnrolledAt: null,
    mfaLastVerified: null,
    mfaRecoveryCodesLeft: 0,
    onboardingCompleted: true,
    driveConnected: false,
    driveLastSync: null,
    sessions: [
      {
        id: 'ses-o1',
        device: 'Firefox · Linux',
        deviceType: 'Desktop',
        browser: 'Firefox 133.0',
        os: 'Ubuntu 24.04',
        fingerprint: 'fp_6e10d8b27c3f',
        deviceTrust: 'Trusted',
        ipAddress: '41.224.89.14',
        network: 'Orange TN Fiber',
        location: 'Sousse, TN',
        authMethod: 'Email & Password',
        signedInAt: 'Dec 16, 2026 · 16:48 UTC',
        lastSeen: '5 days ago',
        expiresAt: 'Dec 23, 2026 · 16:48 UTC',
        current: true,
      },
    ],
    timeZone: 'Africa/Tunis',
    tags: ['limit-reached'],
    adminNote: 'Reached $0.50 monthly limit; AI currently paused.',
    joined: 'Nov 11, 2026',
    lastActive: '5 days ago',
    subscriptionTier: 'free',
    trialEnds: null,
    creditBonusMicroUsd: 0,
    queries: 41,
    spendMicroUsd: 500000,
    capMicroUsd: 500000,
    dailyQueryLimit: 30,
    betaAccess: false,
    docsCount: 9,
    subjectsCount: 4,
    subjects: ['Analog Circuits', 'Circuit Analysis', 'Electromagnetism', 'Calculus II'],
    flashcardsCount: 64,
    assignedProfile: 'lean',
    status: 'ai_paused',
    isLiveSupabaseAccount: false,
    memory: {
      enabled: true,
      entries: [
        {
          id: 'mem-o1',
          topic: 'Step-by-step',
          detail: 'Break circuit nodal equations into numbered steps',
          subject: 'Circuits',
          updatedAt: '6 days ago',
        },
      ],
      language: 'fr',
      depth: 'concise',
      courseFirst: true,
      studyGoal: 'Pass Analog Circuits midterm',
      studyNotes: '',
    },
    auditHistory: [],
  },
  {
    id: 'usr-06',
    name: 'Leo Bergstrom',
    email: 'leo.b@getstudy.app',
    role: 'student',
    authProvider: 'Email & Password',
    emailConfirmed: true,
    mfaEnabled: false,
    mfaMethod: null,
    mfaEnrolledAt: null,
    mfaLastVerified: null,
    mfaRecoveryCodesLeft: 0,
    onboardingCompleted: false,
    driveConnected: false,
    driveLastSync: null,
    sessions: [],
    timeZone: 'Europe/London',
    tags: ['review'],
    adminNote: 'Suspended for repeated policy abuse.',
    joined: 'Oct 29, 2026',
    lastActive: '12 days ago',
    subscriptionTier: 'free',
    trialEnds: null,
    creditBonusMicroUsd: 0,
    queries: 9,
    spendMicroUsd: 11000,
    capMicroUsd: 0,
    dailyQueryLimit: 0,
    betaAccess: false,
    docsCount: 2,
    subjectsCount: 2,
    subjects: ['Mathematics', 'Physics'],
    flashcardsCount: 12,
    assignedProfile: 'lean',
    status: 'suspended',
    isLiveSupabaseAccount: false,
    memory: {
      enabled: false,
      entries: [],
      language: 'en',
      depth: 'standard',
      courseFirst: true,
      studyGoal: '',
      studyNotes: '',
    },
    auditHistory: [
      {
        id: 'aud-6',
        action: 'Suspended account & set limit to $0.00',
        actor: 'Owner',
        reason: 'Repeated policy abuse',
        when: 'Dec 09, 2026',
      },
    ],
  },
];

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

function shortPlanLabel(profile: AiProfileId): string {
  return PROFILE_DEFINITIONS[profile].label.replace(' (Local-First)', '').replace(' AI', '');
}

function formatCompactMoney(micro: number): string {
  if (micro <= 0) return '$0.00';
  const dollars = micro / 1_000_000;
  return dollars >= 0.01 ? `$${dollars.toFixed(2)}` : formatExactDisplayUsd(micro);
}

function StatusText({ status }: { readonly status: UserStatus }) {
  if (status === 'active') {
    return <span className="text-[17.5px] font-extrabold text-emerald-400">Active</span>;
  }
  if (status === 'ai_paused') {
    return <span className="text-[17.5px] font-extrabold text-amber-400">AI Off</span>;
  }
  return <span className="text-[17.5px] font-extrabold text-red-400">Suspended</span>;
}

export function AdminUsersSection({
  activeTab = 'directory',
  onChangeTab,
  hideHeader = false,
  actorRole,
  actorId,
  actorEmail,
  actorName,
  fetchedAtUtc,
}: AdminUsersSectionProps) {
  const searchParams = useSearchParams();
  const urlTab = searchParams?.get('tab');
  const resolvedUrlTab: UsersSectionTab =
    urlTab === 'access' || urlTab === 'feedback' ? urlTab : activeTab;
  const currentTab: UsersSectionTab = onChangeTab ? activeTab : resolvedUrlTab;

  // Audited View-As Support Banner & Waitlist/Auth + Feedback local state
  const [impersonatingUser, setImpersonatingUser] = useState<AdminUserRow | null>(null);
  const [registrationMode, setRegistrationMode] = useState<'open' | 'invite_only' | 'waitlist' | 'closed'>('open');
  const [googleAuthOn, setGoogleAuthOn] = useState(true);
  const [emailConfirmOn, setEmailConfirmOn] = useState(true);
  const [staffMfaRequired, setStaffMfaRequired] = useState(true);
  const [allowedDomains, setAllowedDomains] = useState('*.edu, *.tn, getstudy.app');
  const [blockedDomains, setBlockedDomains] = useState('tempmail.com, guerrillamail.com');
  const [inviteCodes, setInviteCodes] = useState<
    readonly { id: string; code: string; used: number; maxUses: number | null; active: boolean; createdAt: string }[]
  >([
    { id: 'ic-1', code: 'BETA-ENIT-26', used: 12, maxUses: 30, active: true, createdAt: 'Dec 02, 2026' },
    { id: 'ic-2', code: 'PREPA-VIP', used: 5, maxUses: 15, active: true, createdAt: 'Dec 11, 2026' },
    { id: 'ic-3', code: 'INSAT-EARLY', used: 18, maxUses: 20, active: false, createdAt: 'Nov 19, 2026' },
  ]);
  const [newCodeLimit, setNewCodeLimit] = useState('25');
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [feedbackSearch, setFeedbackSearch] = useState('');
  const [feedbackTypeFilter, setFeedbackTypeFilter] = useState<'all' | 'Correction' | 'Thumbs Down' | 'Scholarship'>('all');
  const [feedbackStatusFilter, setFeedbackStatusFilter] = useState<'all' | 'open' | 'resolved'>('all');
  const [selectedFeedbackId, setSelectedFeedbackId] = useState<string | null>(null);
  const [feedbackInbox, setFeedbackInbox] = useState<
    readonly {
      id: string;
      user: string;
      email: string;
      runId: string;
      kind: 'Thumbs Down' | 'Correction' | 'Scholarship';
      summary: string;
      detail: string;
      submittedAt: string;
      proposed: boolean;
      dismissed?: boolean;
      adminNote?: string;
    }[]
  >([
    {
      id: 'fb-1',
      user: 'Amine Ben Salem',
      email: 'amine.bs@getstudy.app',
      runId: 'run-8834',
      kind: 'Correction',
      summary: "Sign error on boundary condition y'(0)=0 in ODE step 3.",
      detail: "Student flagged that step 3 flipped C2 sign when substituting y'(0)=0 for the homogeneous second-order ODE.",
      submittedAt: '2h ago',
      proposed: false,
    },
    {
      id: 'fb-2',
      user: 'Sarah Chen',
      email: 'sarah.chen@getstudy.app',
      runId: 'run-8829',
      kind: 'Thumbs Down',
      summary: 'Handwritten integral photo cropped last term on page 4.',
      detail: 'OCR pipeline clipped the right-hand boundary term of the definite integral on a rotated phone scan.',
      submittedAt: 'Yesterday',
      proposed: false,
    },
    {
      id: 'fb-3',
      user: 'Mehdi Gharbi',
      email: 'mehdi.g@getstudy.app',
      runId: '—',
      kind: 'Scholarship',
      summary: 'Hardship Pro grant request — Prepa MP student (INSAT).',
      detail: 'Verified INSAT student ID attached. Requesting 6-month Pro fee waiver for concours preparation.',
      submittedAt: 'Dec 18, 2026',
      proposed: false,
    },
  ]);

  const canReadAccounts = canRolePerform(actorRole, 'ai.usage.account.read');
  const canExportUsage = canRolePerform(actorRole, 'ai.usage.export');
  const canManageBudgets = canRolePerform(actorRole, 'ai.budget.manage');

  const periodInput = fetchedAtUtc.slice(0, 7);
  const [dataMode, setDataMode] = useState<'sample' | 'live'>('sample');
  const [liveRows, setLiveRows] = useState<readonly AdminUserRow[] | null>(null);
  const [sampleRows, setSampleRows] = useState<readonly AdminUserRow[]>(() => [
    {
      id: actorId,
      name: `${actorName} (You)`,
      email: actorEmail,
      role: 'owner',
      authProvider: 'Email & Password',
      emailConfirmed: true,
      mfaEnabled: true,
      mfaMethod: 'Authenticator app (TOTP)',
      mfaEnrolledAt: 'Oct 01, 2026',
      mfaLastVerified: 'Active now',
      mfaRecoveryCodesLeft: 8,
      onboardingCompleted: true,
      driveConnected: true,
      driveLastSync: 'Just now',
      sessions: [
        {
          id: 'ses-own-1',
          device: 'Chrome · Windows',
          deviceType: 'Desktop',
          browser: 'Chrome 131.0',
          os: 'Windows 11',
          fingerprint: 'fp_1a7d9e40c6b2',
          deviceTrust: 'Trusted',
          ipAddress: '197.14.210.12',
          network: 'Tunisie Telecom Fiber',
          location: 'Tunis, TN',
          authMethod: 'Email & Password + 2FA',
          signedInAt: 'Dec 21, 2026 · 08:00 UTC',
          lastSeen: 'Active now',
          expiresAt: 'Dec 28, 2026 · 08:00 UTC',
          current: true,
        },
        {
          id: 'ses-own-2',
          device: 'Safari · iPhone',
          deviceType: 'Mobile',
          browser: 'Safari 18.2',
          os: 'iOS 18.2',
          fingerprint: 'fp_4c08b7e15a9d',
          deviceTrust: 'Trusted',
          ipAddress: '197.26.88.54',
          network: 'Ooredoo TN 4G',
          location: 'Tunis, TN',
          authMethod: 'Email & Password + 2FA',
          signedInAt: 'Dec 20, 2026 · 19:30 UTC',
          lastSeen: '1h ago',
          expiresAt: 'Dec 27, 2026 · 19:30 UTC',
          current: false,
        },
      ],
      timeZone: 'Africa/Tunis',
      tags: ['owner'],
      adminNote: 'Primary GetStudy owner account.',
      joined: 'Owner',
      lastActive: 'Online',
      subscriptionTier: 'pro',
      trialEnds: null,
      creditBonusMicroUsd: 0,
      queries: 0,
      spendMicroUsd: 0,
      capMicroUsd: 0,
      dailyQueryLimit: 500,
      betaAccess: true,
      docsCount: 0,
      subjectsCount: 4,
      subjects: ['Mathematics', 'Physics', 'Computer Science', 'Statistics'],
      flashcardsCount: 38,
      assignedProfile: 'affordable',
      status: 'active',
      isLiveSupabaseAccount: true,
      memory: {
        enabled: true,
        entries: [
          {
            id: 'mem-owner-1',
            topic: 'Answer style',
            detail: 'Clear, concise walkthroughs with exact references',
            subject: 'All subjects',
            updatedAt: 'Today',
          },
        ],
        language: 'en',
        depth: 'detailed',
        courseFirst: true,
        studyGoal: '',
        studyNotes: '',
      },
      auditHistory: [],
    },
    ...SAMPLE_USERS,
  ]);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [planFilter, setPlanFilter] = useState<PlanFilter>('all');
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ readonly kind: 'ok' | 'error'; readonly text: string } | null>(null);

  const activeRows = dataMode === 'live' && liveRows !== null ? liveRows : sampleRows;
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);

  // Close full-panel user detail when switching to Waitlist & Auth or Feedback via sidebar
  const [prevTab, setPrevTab] = useState(currentTab);
  if (prevTab !== currentTab) {
    setPrevTab(currentTab);
    if (currentTab !== 'directory' && detailOpen) {
      setDetailOpen(false);
    }
  }

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return activeRows.filter(u => {
      if (statusFilter !== 'all' && u.status !== statusFilter) return false;
      if (planFilter !== 'all' && u.assignedProfile !== planFilter) return false;
      if (!q) return true;
      return u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q);
    });
  }, [activeRows, searchQuery, statusFilter, planFilter]);

  const selectedUser = selectedUserId
    ? activeRows.find(u => u.id === selectedUserId) ?? null
    : null;
  const selectedIdx = selectedUser ? filteredUsers.findIndex(u => u.id === selectedUser.id) : -1;

  function openUserDetail(u: AdminUserRow) {
    setSelectedUserId(u.id);
    setFeedback(null);
    setDetailOpen(true);
  }

  async function loadLiveAccounts() {
    if (!canReadAccounts) return;
    setBusy('load');
    setFeedback(null);
    try {
      // Try full Phase-1 platform users RPC first; fall back seamlessly to AI Studio ledger accounts
      const richRes = await fetch('/api/admin/users?limit=50', { cache: 'no-store' });
      const richJson = (await richRes.json().catch(() => null)) as {
        live?: boolean;
        items?: Array<{
          id: string;
          email: string;
          name: string;
          role: string;
          emailConfirmed: boolean;
          bannedUntil: string | null;
          joinedAt: string;
          lastSignInAt: string | null;
          timeZone: string;
          mfaEnabled: boolean;
          subjectsCount: number;
          subjects: string[];
          docsCount: number;
          flashcardsCount: number;
          aiPaused: boolean;
          capMicroUsd: number | null;
          queries: number;
          spendMicroUsd: number;
        }>;
      } | null;

      if (richRes.ok && richJson?.live && Array.isArray(richJson.items) && richJson.items.length > 0) {
        const mappedRich: AdminUserRow[] = richJson.items.map(u => ({
          id: u.id,
          name: u.id === actorId ? `${u.name} (You)` : u.name,
          email: u.email,
          role: u.role === 'owner' ? 'owner' : u.role === 'student' ? 'student' : 'moderator',
          authProvider: 'Email & Password',
          emailConfirmed: u.emailConfirmed,
          mfaEnabled: u.mfaEnabled,
          mfaMethod: u.mfaEnabled ? 'Authenticator app (TOTP)' : null,
          mfaEnrolledAt: null,
          mfaLastVerified: null,
          mfaRecoveryCodesLeft: 0,
          onboardingCompleted: true,
          driveConnected: false,
          driveLastSync: null,
          sessions: [],
          timeZone: u.timeZone || 'UTC',
          tags: [],
          adminNote: '',
          joined: u.joinedAt ? u.joinedAt.slice(0, 10) : periodInput,
          lastActive: u.lastSignInAt ? u.lastSignInAt.slice(0, 10) : 'Never',
          subscriptionTier: 'free',
          trialEnds: null,
          creditBonusMicroUsd: 0,
          queries: u.queries,
          spendMicroUsd: u.spendMicroUsd,
          capMicroUsd: u.capMicroUsd,
          dailyQueryLimit: 120,
          betaAccess: false,
          docsCount: u.docsCount,
          subjectsCount: u.subjectsCount,
          subjects: Array.isArray(u.subjects) ? u.subjects : [],
          flashcardsCount: u.flashcardsCount,
          assignedProfile: 'affordable',
          status: u.bannedUntil ? 'suspended' : u.aiPaused ? 'ai_paused' : 'active',
          isLiveSupabaseAccount: true,
          memory: {
            enabled: true,
            entries: [],
            language: 'fr',
            depth: 'standard',
            courseFirst: true,
            studyGoal: '',
            studyNotes: '',
          },
          auditHistory: [],
        }));
        setLiveRows(mappedRich);
        setDataMode('live');
        setFeedback({ kind: 'ok', text: `Loaded ${mappedRich.length} live accounts from Postgres.` });
        return;
      }

      const res = await fetch('/api/admin/ai/analytics/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ periodKey: periodInput, limit: 50 }),
      });
      const json = (await res.json().catch(() => null)) as {
        items?: Array<{
          accountId: string;
          attemptCount: number;
          committedExposureMicroUsd: number;
          effectiveCapMicroUsd: number | null;
          aiPaused: boolean;
        }>;
        error?: string;
      } | null;

      if (!res.ok || !json || !Array.isArray(json.items)) {
        setFeedback({ kind: 'error', text: `Could not load live ledger (${json?.error ?? res.status}).` });
        return;
      }

      const mapped: AdminUserRow[] = json.items.map(acc => ({
        id: acc.accountId,
        name: acc.accountId === actorId ? `${actorName} (You)` : `User ${acc.accountId.slice(0, 8)}`,
        email: acc.accountId === actorId ? actorEmail : `${acc.accountId.slice(0, 12)}…`,
        role: acc.accountId === actorId ? 'owner' : 'student',
        authProvider: 'Email & Password',
        emailConfirmed: true,
        mfaEnabled: acc.accountId === actorId,
        mfaMethod: acc.accountId === actorId ? 'Authenticator app (TOTP)' : null,
        mfaEnrolledAt: acc.accountId === actorId ? periodInput : null,
        mfaLastVerified: acc.accountId === actorId ? 'Recently' : null,
        mfaRecoveryCodesLeft: acc.accountId === actorId ? 8 : 0,
        onboardingCompleted: true,
        driveConnected: false,
        driveLastSync: null,
        sessions: acc.attemptCount > 0
          ? [
              {
                id: `ses-live-${acc.accountId.slice(0, 6)}`,
                device: 'Web Session',
                deviceType: 'Desktop',
                browser: 'Modern Browser',
                os: 'Active Client',
                fingerprint: `fp_${acc.accountId.replace(/-/g, '').slice(0, 12)}`,
                deviceTrust: 'Trusted',
                ipAddress: 'Verified via Supabase Auth',
                network: 'TLS Session',
                location: 'Active',
                authMethod: 'Supabase Auth',
                signedInAt: periodInput,
                lastSeen: 'Recently',
                expiresAt: '7d rolling',
                current: true,
              },
            ]
          : [],
        timeZone: 'Africa/Tunis',
        tags: [],
        adminNote: '',
        joined: periodInput,
        lastActive: acc.attemptCount > 0 ? 'Active' : 'No calls yet',
        subscriptionTier: 'free',
        trialEnds: null,
        creditBonusMicroUsd: 0,
        queries: acc.attemptCount,
        spendMicroUsd: acc.committedExposureMicroUsd,
        capMicroUsd: acc.effectiveCapMicroUsd,
        dailyQueryLimit: 120,
        betaAccess: false,
        docsCount: 0,
        subjectsCount: 0,
        subjects: [],
        flashcardsCount: 0,
        assignedProfile: 'affordable',
        status: acc.aiPaused ? 'ai_paused' : 'active',
        isLiveSupabaseAccount: true,
        memory: {
          enabled: true,
          entries: [],
          language: 'fr',
          depth: 'standard',
          courseFirst: true,
          studyGoal: '',
          studyNotes: '',
        },
        auditHistory: [],
      }));
      setLiveRows(mapped);
      setDataMode('live');
      setFeedback({
        kind: 'ok',
        text: `Loaded ${mapped.length} live account record${mapped.length === 1 ? '' : 's'}.`,
      });
    } catch {
      setFeedback({ kind: 'error', text: 'Network error loading live accounts.' });
    } finally {
      setBusy(null);
    }
  }

  async function exportUsersCsv() {
    if (!canExportUsage) return;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(periodInput)) {
      setFeedback({ kind: 'error', text: 'Invalid billing period format.' });
      return;
    }
    setBusy('export');
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/admin/ai/analytics/accounts/export?period=${encodeURIComponent(periodInput)}`,
        {
          method: 'POST',
          cache: 'no-store',
        },
      );
      if (!res.ok) {
        setFeedback({ kind: 'error', text: `Export failed (${res.status}).` });
        return;
      }
      const csv = await res.text();
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `getstudy-users-${periodInput}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setFeedback({ kind: 'ok', text: `Exported users CSV (${periodInput}).` });
    } catch {
      setFeedback({ kind: 'error', text: 'Network error exporting CSV.' });
    } finally {
      setBusy(null);
    }
  }

  async function handleSaveDetailedUser(
    updated: AdminUserRow,
    meta: { readonly reason: string; readonly stepUpConfirmed: boolean },
  ): Promise<{ readonly ok: boolean; readonly message: string }> {
    if (updated.isLiveSupabaseAccount && canManageBudgets && dataMode === 'live') {
      if (updated.capMicroUsd === null) {
        return {
          ok: false,
          message: 'Live Supabase quota overrides require a numeric monthly cap ($0 or higher).',
        };
      }
      try {
        const res = await fetch(`/api/admin/ai/analytics/accounts/${encodeURIComponent(updated.id)}/quota`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            periodKey: periodInput,
            capMicroUsd: updated.capMicroUsd,
            aiPaused: updated.status === 'ai_paused',
            expiresAt: null,
            stepUpConfirmed: meta.stepUpConfirmed,
            reason: meta.reason,
          }),
        });
        const json = (await res.json().catch(() => null)) as { error?: string } | null;
        if (!res.ok || json?.error) {
          return { ok: false, message: `Save failed: ${json?.error ?? res.status}` };
        }
        setLiveRows(prev => (prev ? prev.map(r => (r.id === updated.id ? updated : r)) : prev));
        return { ok: true, message: `Saved live settings for ${updated.name}.` };
      } catch {
        return { ok: false, message: 'Network error saving user settings.' };
      }
    }

    setSampleRows(prev => prev.map(r => (r.id === updated.id ? updated : r)));
    return { ok: true, message: `Saved changes for ${updated.name}.` };
  }

  const counts = useMemo(() => {
    const total = activeRows.length;
    const active = activeRows.filter(u => u.status === 'active').length;
    const paused = activeRows.filter(u => u.status === 'ai_paused').length;
    const suspended = activeRows.filter(u => u.status === 'suspended').length;
    return { total, active, paused, suspended };
  }, [activeRows]);

  const hasFilters = searchQuery.trim().length > 0 || statusFilter !== 'all' || planFilter !== 'all';

  const kpiItems: readonly AdminMetricItem[] = [
    {
      label: 'Total Users',
      value: String(counts.total),
      note: dataMode === 'live' ? `Live ledger (${periodInput})` : '1 owner · 6 sample accounts',
      help: 'Total accounts currently visible in the directory. Click Load Live Usage in the top bar to query live Supabase account ledgers.',
      tone: 'neutral',
      onClick: () => setStatusFilter('all'),
    },
    {
      label: 'Active',
      value: String(counts.active),
      note: 'Full AI & workspace access',
      help: 'Accounts with normal login and AI permissions enabled according to their assigned AI plan and monthly limit.',
      tone: 'green',
      onClick: () => setStatusFilter('active'),
    },
    {
      label: 'AI Paused',
      value: String(counts.paused),
      note: 'Free $0 local search only',
      help: 'Students whose external AI access is paused or capped. They can still access their documents, tasks, calendar, and flashcards.',
      tone: counts.paused > 0 ? 'yellow' : 'neutral',
      onClick: () => setStatusFilter('ai_paused'),
    },
    {
      label: 'Suspended',
      value: String(counts.suspended),
      note: 'Blocked from signing in',
      help: 'Accounts locked out of GetStudy completely until an owner re-enables them.',
      tone: counts.suspended > 0 ? 'red' : 'neutral',
      onClick: () => setStatusFilter('suspended'),
    },
  ];

  const selectedFeedback = selectedFeedbackId
    ? (feedbackInbox.find(f => f.id === selectedFeedbackId) ?? null)
    : null;

  const filteredFeedback = useMemo(() => {
    const q = feedbackSearch.trim().toLowerCase();
    return feedbackInbox.filter(item => {
      if (feedbackTypeFilter !== 'all' && item.kind !== feedbackTypeFilter) return false;
      const isDone = item.proposed || Boolean(item.dismissed);
      if (feedbackStatusFilter === 'open' && isDone) return false;
      if (feedbackStatusFilter === 'resolved' && !isDone) return false;
      if (!q) return true;
      return (
        item.user.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        item.runId.toLowerCase().includes(q)
      );
    });
  }, [feedbackInbox, feedbackSearch, feedbackTypeFilter, feedbackStatusFilter]);

  useEffect(() => {
    if (!selectedFeedback) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setSelectedFeedbackId(null);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [selectedFeedback]);

  function handleCopyInvite(code: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopiedCode(code);
    window.setTimeout(() => setCopiedCode(null), 1600);
  }

  function handleGenerateInvite() {
    const code = `STUDY-${Math.floor(1000 + Math.random() * 9000)}`;
    const parsed = Number.parseInt(newCodeLimit.trim(), 10);
    const maxUses = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    setInviteCodes(prev => [
      { id: `ic-${Date.now()}`, code, used: 0, maxUses, active: true, createdAt: 'Just now' },
      ...prev,
    ]);
    setFeedback({ kind: 'ok', text: `Created invite code ${code}.` });
  }

  const accessKpis: readonly AdminMetricItem[] = [
    {
      label: 'Registration',
      value:
        registrationMode === 'open'
          ? 'Open'
          : registrationMode === 'invite_only'
            ? 'Invite Only'
            : registrationMode === 'waitlist'
              ? 'Waitlist'
              : 'Closed',
      note: 'Signup access mode',
      tone: registrationMode === 'closed' ? 'red' : registrationMode === 'open' ? 'green' : 'yellow',
    },
    {
      label: 'Google Sign-In',
      value: googleAuthOn ? 'Enabled' : 'Off',
      note: emailConfirmOn ? 'Email verify on' : 'Email verify off',
      tone: googleAuthOn ? 'green' : 'red',
    },
    {
      label: 'Active Invites',
      value: String(inviteCodes.filter(c => c.active).length),
      note: `${inviteCodes.reduce((acc, c) => acc + c.used, 0)} redemptions`,
      tone: 'neutral',
    },
    {
      label: 'Staff 2FA',
      value: staffMfaRequired ? 'Required' : 'Optional',
      note: 'Admin sign-in policy',
      tone: staffMfaRequired ? 'green' : 'yellow',
    },
  ];

  const feedbackKpis: readonly AdminMetricItem[] = [
    {
      label: 'Open Queue',
      value: String(feedbackInbox.filter(i => !i.proposed && !i.dismissed).length),
      note: `${feedbackInbox.length} total items`,
      tone: feedbackInbox.some(i => !i.proposed && !i.dismissed) ? 'yellow' : 'green',
      onClick: () => {
        setFeedbackTypeFilter('all');
        setFeedbackStatusFilter('open');
      },
    },
    {
      label: 'Corrections',
      value: String(feedbackInbox.filter(i => i.kind === 'Correction').length),
      note: 'Math & step flags',
      tone: 'yellow',
      onClick: () => setFeedbackTypeFilter('Correction'),
    },
    {
      label: 'Thumbs Down',
      value: String(feedbackInbox.filter(i => i.kind === 'Thumbs Down').length),
      note: 'Low-rated responses',
      tone: 'red',
      onClick: () => setFeedbackTypeFilter('Thumbs Down'),
    },
    {
      label: 'Scholarships',
      value: String(feedbackInbox.filter(i => i.kind === 'Scholarship').length),
      note: 'Hardship Pro grants',
      tone: 'green',
      onClick: () => setFeedbackTypeFilter('Scholarship'),
    },
  ];

  const blockCls =
    'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

  const detailNode =
    detailOpen && selectedUser ? (
      <AdminUserDetailView
        user={selectedUser}
        userIndex={selectedIdx}
        totalUsers={filteredUsers.length}
        canPrev={selectedIdx > 0}
        canNext={selectedIdx >= 0 && selectedIdx < filteredUsers.length - 1}
        dataMode={dataMode}
        canManageBudgets={canManageBudgets}
        onBack={() => setDetailOpen(false)}
        onStepUser={dir => {
          const nextIdx = selectedIdx + dir;
          if (nextIdx >= 0 && nextIdx < filteredUsers.length) {
            setSelectedUserId(filteredUsers[nextIdx].id);
          }
        }}
        onSaveUser={handleSaveDetailedUser}
        onStartViewAs={u => {
          setImpersonatingUser(u);
          setDetailOpen(false);
          setFeedback({ kind: 'ok', text: `Started audited read-only View-As preview for ${u.name}.` });
        }}
        onDeleteUser={u => {
          setSampleRows(prev => prev.filter(r => r.id !== u.id));
          setDetailOpen(false);
          setSelectedUserId(null);
          setFeedback({ kind: 'ok', text: `Retired preview account ${u.name}.` });
        }}
      />
    ) : null;

  const mainBody = (
    <div className="space-y-10">
      {impersonatingUser && (
        <div
          role="alert"
          className="rounded-2xl border border-red-400/40 bg-red-500/15 px-6 py-4 flex flex-wrap items-center justify-between gap-4 text-[15.5px] font-bold text-red-100"
        >
          <span>
            Audited Support Mode — Viewing as {impersonatingUser.name} ({impersonatingUser.email}) · Read-only session logged
          </span>
          <button
            type="button"
            onClick={() => setImpersonatingUser(null)}
            className="rounded-full bg-white hover:bg-zinc-200 px-4 py-1.5 text-[14px] font-extrabold text-black cursor-pointer"
          >
            Exit View-As
          </button>
        </div>
      )}

      {feedback && (
        <div
          role="status"
          className={`rounded-2xl border px-6 py-4 flex items-center justify-between gap-4 text-[15.5px] font-semibold ${
            feedback.kind === 'ok'
              ? 'border-emerald-400/35 bg-emerald-500/10 text-emerald-200'
              : 'border-red-400/35 bg-red-500/10 text-red-200'
          }`}
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            aria-label="Dismiss notification"
            className="text-zinc-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* ==================== TAB 1: DIRECTORY ==================== */}
      {currentTab === 'directory' && (
        <>
          <AdminMetricStrip items={kpiItems} title="User Overview" />

          <section className="space-y-3.5">
            <div className="flex flex-wrap items-baseline justify-between gap-4">
              <div className="flex items-baseline gap-3">
                <h2 className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
                  User Directory
                </h2>
                <span className="text-[20px] font-bold text-zinc-300 tabular-nums">
                  {filteredUsers.length}
                </span>
              </div>

              <span className="text-[15.5px] font-semibold text-zinc-200">
                {dataMode === 'live'
                  ? `Showing live Supabase accounts (${periodInput})`
                  : 'Showing preview directory · click any row to manage'}
              </span>
            </div>

            <div className="rounded-2xl border border-white/[0.08] bg-[#060609] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-visible">
              {/* Locked Seamless Command Search Strip */}
              <div className="rounded-t-2xl border-b border-white/[0.08] bg-[#040406] flex flex-wrap lg:flex-nowrap items-stretch">
                <div className="flex-1 min-w-[280px] flex items-center px-6 py-4 gap-3.5">
                  <Search className="w-[22px] h-[22px] text-white shrink-0 pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    placeholder="Type a student name or email to filter..."
                    aria-label="Search users"
                    className="flex-1 bg-transparent text-[18.5px] font-semibold text-white placeholder:text-zinc-400 focus:outline-none min-w-0"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      aria-label="Clear search"
                      className="p-1.5 rounded-lg text-zinc-300 hover:text-white hover:bg-white/[0.08] cursor-pointer shrink-0"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                <div className="border-t lg:border-t-0 lg:border-l border-white/[0.08] px-6 py-3.5 flex flex-wrap items-center gap-5 shrink-0">
                  <div className="flex items-center gap-3">
                    <span className="text-[17.5px] font-extrabold text-white tracking-[-0.015em]">
                      Status
                    </span>
                    <AdminDropdown
                      ariaLabel="Filter users by status"
                      value={statusFilter}
                      onChange={v => setStatusFilter(v as StatusFilter)}
                      roundedClass="rounded-xl"
                      menuMinWidthClass="min-w-[210px]"
                      options={[
                        { value: 'all', label: 'All', meta: String(counts.total) },
                        { value: 'active', label: 'Active', meta: String(counts.active) },
                        { value: 'ai_paused', label: 'AI Off', meta: String(counts.paused) },
                        { value: 'suspended', label: 'Suspended', meta: String(counts.suspended) },
                      ]}
                    />
                  </div>

                  <div className="flex items-center gap-3">
                    <span className="text-[17.5px] font-extrabold text-white tracking-[-0.015em]">
                      Plan
                    </span>
                    <AdminDropdown
                      ariaLabel="Filter users by AI plan"
                      value={planFilter}
                      onChange={v => setPlanFilter(v as PlanFilter)}
                      roundedClass="rounded-xl"
                      menuMinWidthClass="min-w-[220px]"
                      options={[
                        { value: 'all', label: 'All Plans' },
                        ...AI_PROFILE_IDS.map(id => ({
                          value: id,
                          label: shortPlanLabel(id),
                        })),
                      ]}
                    />
                  </div>
                </div>
              </div>

              {/* Clean Professional 6-Column Users Table */}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                      <th className="py-4 px-6">User</th>
                      <th className="py-4 px-4 whitespace-nowrap">AI Plan</th>
                      <th className="py-4 px-4 text-right whitespace-nowrap">Activity</th>
                      <th className="py-4 px-4 text-right whitespace-nowrap">Spend / Limit</th>
                      <th className="py-4 px-4 whitespace-nowrap">Status</th>
                      <th className="py-4 px-6 text-right whitespace-nowrap">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.07]">
                    {filteredUsers.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-14 px-6 text-center">
                          <div className="text-[19px] font-extrabold text-white">No matching accounts</div>
                          <p className="text-[16px] font-medium text-zinc-200 mt-1.5">
                            Try clearing your search or switching the status and plan filters.
                          </p>
                          {hasFilters && (
                            <button
                              type="button"
                              onClick={() => {
                                setSearchQuery('');
                                setStatusFilter('all');
                                setPlanFilter('all');
                              }}
                              className="mt-4 rounded-full border border-white/[0.16] bg-[#040406] hover:bg-white/[0.08] px-5 py-2.5 text-[15.5px] font-bold text-white cursor-pointer"
                            >
                              Reset filters
                            </button>
                          )}
                        </td>
                      </tr>
                    ) : (
                      filteredUsers.map(u => {
                        const atCap =
                          u.capMicroUsd !== null && u.capMicroUsd > 0 && u.spendMicroUsd >= u.capMicroUsd;
                        return (
                          <tr
                            key={u.id}
                            onClick={() => openUserDetail(u)}
                            className="group hover:bg-white/[0.03] transition-colors cursor-pointer"
                          >
                            <td className="py-6 px-6">
                              <div className="flex items-center gap-4 min-w-0">
                                <span className="w-11 h-11 rounded-full border border-white/[0.15] bg-white/[0.05] flex items-center justify-center text-[15px] font-extrabold text-white shrink-0">
                                  {getInitials(u.name)}
                                </span>
                                <div className="min-w-0">
                                  <div className="text-[19px] font-extrabold text-white tracking-[-0.015em] leading-snug truncate">
                                    {u.name}
                                  </div>
                                  <div className="text-[15.5px] font-medium text-zinc-200 mt-0.5 truncate">
                                    {u.email}
                                  </div>
                                </div>
                              </div>
                            </td>

                            <td className="py-6 px-4 whitespace-nowrap">
                              <div className="text-[18px] font-bold text-white leading-snug">
                                {shortPlanLabel(u.assignedProfile)}
                              </div>
                              <div className="text-[15px] font-medium text-zinc-200 mt-0.5">
                                {u.lastActive}
                              </div>
                            </td>

                            <td className="py-6 px-4 text-right whitespace-nowrap tabular-nums">
                              <div className="text-[18px] font-extrabold text-white leading-snug">
                                {u.queries} questions
                              </div>
                              <div className="text-[15px] font-medium text-zinc-200 mt-0.5">
                                {u.docsCount} files
                              </div>
                            </td>

                            <td className="py-6 px-4 text-right whitespace-nowrap tabular-nums">
                              <div
                                className={`text-[18.5px] font-extrabold leading-snug ${
                                  atCap ? 'text-red-400' : 'text-white'
                                }`}
                              >
                                {formatCompactMoney(u.spendMicroUsd)}
                              </div>
                              <div className="text-[15px] font-medium text-zinc-200 mt-0.5">
                                {u.capMicroUsd === null
                                  ? 'No limit'
                                  : `of ${formatCompactMoney(u.capMicroUsd)}`}
                              </div>
                            </td>

                            <td className="py-6 px-4 whitespace-nowrap">
                              <StatusText status={u.status} />
                            </td>

                            <td className="py-6 px-6 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation();
                                  openUserDetail(u);
                                }}
                                className="inline-flex items-center gap-1.5 text-[17px] font-bold text-zinc-100 group-hover:text-white transition-colors cursor-pointer"
                              >
                                <span>Manage</span>
                                <ArrowUpRight className="w-5 h-5 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* Clean Table Footer */}
              <div className="rounded-b-2xl px-6 py-4 border-t border-white/[0.08] bg-[#040406] flex flex-wrap items-center justify-between gap-3 text-[15.5px] font-semibold text-zinc-200">
                <span className="tabular-nums">
                  Showing {filteredUsers.length} of {activeRows.length} accounts
                </span>
                {hasFilters ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('');
                      setStatusFilter('all');
                      setPlanFilter('all');
                    }}
                    className="font-bold text-white hover:underline cursor-pointer"
                  >
                    Clear filters
                  </button>
                ) : (
                  <span className="text-zinc-300">Use ↑ / ↓ arrows inside Manage to step through users</span>
                )}
              </div>
            </div>
          </section>
        </>
      )}

      {/* ==================== TAB 2: WAITLIST & AUTH ==================== */}
      {currentTab === 'access' && (
        <div className="space-y-9">
          <AdminMetricStrip items={accessKpis} title="Access Policy" />

          <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
            <section className="xl:col-span-7 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <h2 className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
                  Signups &amp; Auth Rules
                </h2>
                {hideHeader && (
                  <button
                    type="button"
                    onClick={() => setFeedback({ kind: 'ok', text: 'Saved auth and domain access policy.' })}
                    className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black cursor-pointer transition-colors"
                  >
                    Save Access
                  </button>
                )}
              </div>

              <div className={`${blockCls} divide-y divide-white/[0.08]`}>
                <div className="p-7 space-y-3.5">
                  <div className="text-[18px] font-extrabold text-white">Registration Mode</div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    {(
                      [
                        { id: 'open', label: 'Open' },
                        { id: 'invite_only', label: 'Invite Only' },
                        { id: 'waitlist', label: 'Waitlist' },
                        { id: 'closed', label: 'Closed' },
                      ] as const
                    ).map(m => {
                      const active = registrationMode === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setRegistrationMode(m.id)}
                          className={`h-12 rounded-xl border px-4 text-[16px] font-extrabold cursor-pointer transition-colors ${
                            active
                              ? m.id === 'closed'
                                ? 'border-red-400/60 bg-red-500/20 text-red-200'
                                : 'border-white bg-white text-black'
                              : 'border-white/[0.14] bg-[#000000] text-zinc-200 hover:border-white/30 hover:text-white'
                          }`}
                        >
                          {m.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Clean 3-row Auth Controls */}
                <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-baseline gap-3">
                    <span className="text-[18.5px] font-extrabold text-white">Google OAuth Sign-In</span>
                    <span className={`text-[15.5px] font-extrabold ${googleAuthOn ? 'text-emerald-400' : 'text-red-400'}`}>
                      {googleAuthOn ? 'Enabled' : 'Off'}
                    </span>
                  </div>
                  <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setGoogleAuthOn(true)}
                      className={`px-5 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                        googleAuthOn ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      Enabled
                    </button>
                    <button
                      type="button"
                      onClick={() => setGoogleAuthOn(false)}
                      className={`px-5 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                        !googleAuthOn ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      Off
                    </button>
                  </div>
                </div>

                <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-baseline gap-3">
                    <span className="text-[18.5px] font-extrabold text-white">Email Verification</span>
                    <span className={`text-[15.5px] font-extrabold ${emailConfirmOn ? 'text-emerald-400' : 'text-amber-400'}`}>
                      {emailConfirmOn ? 'Required' : 'Optional'}
                    </span>
                  </div>
                  <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setEmailConfirmOn(true)}
                      className={`px-5 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                        emailConfirmOn ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      Required
                    </button>
                    <button
                      type="button"
                      onClick={() => setEmailConfirmOn(false)}
                      className={`px-5 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                        !emailConfirmOn ? 'bg-amber-500/25 text-amber-300' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      Optional
                    </button>
                  </div>
                </div>

                <div className="px-7 py-5 flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-baseline gap-3">
                    <span className="text-[18.5px] font-extrabold text-white">Staff 2FA Enforcement</span>
                    <span className={`text-[15.5px] font-extrabold ${staffMfaRequired ? 'text-emerald-400' : 'text-amber-400'}`}>
                      {staffMfaRequired ? 'Required' : 'Optional'}
                    </span>
                  </div>
                  <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setStaffMfaRequired(true)}
                      className={`px-5 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                        staffMfaRequired ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      Required
                    </button>
                    <button
                      type="button"
                      onClick={() => setStaffMfaRequired(false)}
                      className={`px-5 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                        !staffMfaRequired ? 'bg-amber-500/25 text-amber-300' : 'text-zinc-300 hover:text-white'
                      }`}
                    >
                      Optional
                    </button>
                  </div>
                </div>

                <div className="p-7 grid grid-cols-1 sm:grid-cols-2 gap-6">
                  <div className="space-y-2.5">
                    <label htmlFor="auth-allowed-domains" className="block text-[17px] font-extrabold text-white">
                      Auto-Approve Domains
                    </label>
                    <input
                      id="auth-allowed-domains"
                      type="text"
                      value={allowedDomains}
                      onChange={e => setAllowedDomains(e.target.value)}
                      className="w-full h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16.5px] font-semibold font-num text-white focus:border-white/55 focus:outline-none"
                    />
                  </div>
                  <div className="space-y-2.5">
                    <label htmlFor="auth-blocked-domains" className="block text-[17px] font-extrabold text-red-400">
                      Blocked Domains
                    </label>
                    <input
                      id="auth-blocked-domains"
                      type="text"
                      value={blockedDomains}
                      onChange={e => setBlockedDomains(e.target.value)}
                      className="w-full h-[52px] rounded-xl border border-red-500/35 bg-[#120709] px-4 text-[16.5px] font-semibold font-num text-red-100 focus:border-red-400/70 focus:outline-none"
                    />
                  </div>
                </div>
              </div>
            </section>

            <section className="xl:col-span-5 space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-3">
                <h2 className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
                  Invite Codes
                </h2>
                <span className="text-[17px] font-bold font-num text-zinc-300">
                  {inviteCodes.length} codes
                </span>
              </div>

              <div className={blockCls}>
                {/* Fused Code Generator Bar */}
                <div className="p-5 bg-[#09090D] border-b border-white/[0.09]">
                  <div className="flex items-stretch h-12 rounded-xl border border-white/[0.16] bg-[#000000] overflow-hidden">
                    <div className="flex-1 flex items-center px-4 gap-2 min-w-0">
                      <span className="text-[14.5px] font-bold text-zinc-400 whitespace-nowrap">Max uses</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        value={newCodeLimit}
                        onChange={e => setNewCodeLimit(e.target.value.replace(/[^0-9]/g, ''))}
                        placeholder="∞"
                        aria-label="Invite code max uses"
                        className="w-full bg-transparent text-[17px] font-extrabold font-num text-white placeholder:text-zinc-500 focus:outline-none min-w-0"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => setNewCodeLimit('')}
                      className={`px-3.5 border-l border-white/[0.10] text-[14px] font-bold cursor-pointer transition-colors ${
                        newCodeLimit === '' ? 'bg-white text-black' : 'text-zinc-300 hover:text-white hover:bg-white/[0.05]'
                      }`}
                    >
                      Unlimited
                    </button>
                    <button
                      type="button"
                      onClick={handleGenerateInvite}
                      className="px-5 border-l border-white/[0.12] bg-white hover:bg-zinc-200 text-[15px] font-extrabold text-black cursor-pointer transition-colors whitespace-nowrap"
                    >
                      + Generate
                    </button>
                  </div>
                </div>

                <div className="divide-y divide-white/[0.08]">
                  {inviteCodes.map(ic => (
                    <div key={ic.id} className="px-6 py-5 flex flex-wrap items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2.5">
                          <span className="font-num text-[18.5px] font-extrabold text-white tracking-tight">
                            {ic.code}
                          </span>
                          <span className={`text-[14px] font-extrabold ${ic.active ? 'text-emerald-400' : 'text-zinc-400'}`}>
                            {ic.active ? 'Active' : 'Paused'}
                          </span>
                        </div>
                        <div className="text-[15px] font-semibold text-zinc-300 font-num">
                          {ic.used} / {ic.maxUses ?? '∞'} used · {ic.createdAt}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleCopyInvite(ic.code)}
                          className="inline-flex items-center gap-1.5 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] px-3.5 text-[14px] font-bold text-zinc-100 cursor-pointer transition-colors"
                        >
                          {copiedCode === ic.code ? (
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
                        <button
                          type="button"
                          onClick={() =>
                            setInviteCodes(prev =>
                              prev.map(x => (x.id === ic.id ? { ...x, active: !x.active } : x)),
                            )
                          }
                          className={`h-10 rounded-xl border px-3.5 text-[14px] font-extrabold cursor-pointer transition-colors ${
                            ic.active
                              ? 'border-amber-400/40 bg-amber-500/12 text-amber-300 hover:bg-amber-500/20'
                              : 'border-emerald-400/40 bg-emerald-500/12 text-emerald-300 hover:bg-emerald-500/20'
                          }`}
                        >
                          {ic.active ? 'Pause' : 'Resume'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setInviteCodes(prev => prev.filter(x => x.id !== ic.id));
                            setFeedback({ kind: 'ok', text: `Revoked invite code ${ic.code}.` });
                          }}
                          className="h-10 rounded-xl border border-white/[0.14] bg-[#000000] hover:border-red-400/45 hover:bg-red-500/15 hover:text-red-300 px-3.5 text-[14px] font-bold text-zinc-200 cursor-pointer transition-colors"
                        >
                          Revoke
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </div>
        </div>
      )}

      {/* ==================== TAB 3: TRACE-LINKED FEEDBACK & SUPPORT ==================== */}
      {currentTab === 'feedback' && (
        <div className="space-y-9">
          <AdminMetricStrip items={feedbackKpis} title="Feedback Queue" />

          <section className="space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-4">
              <div className="flex items-baseline gap-3">
                <h2 className="text-[26px] font-extrabold tracking-[-0.025em] text-white leading-tight">
                  Feedback &amp; Scholarships
                </h2>
                <span className="text-[20px] font-bold font-num text-zinc-300">
                  {filteredFeedback.length}
                </span>
              </div>
              <span className="text-[15.5px] font-semibold text-zinc-300">
                Click any row to inspect or resolve
              </span>
            </div>

            <div className="rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-visible">
              {/* Seamless Command Search + Filters */}
              <div className="rounded-t-2xl border-b border-white/[0.08] bg-[#040406] flex flex-wrap lg:flex-nowrap items-stretch">
                <div className="flex-1 min-w-[260px] flex items-center px-6 py-4 gap-3.5">
                  <Search className="w-5 h-5 text-white shrink-0 pointer-events-none" />
                  <input
                    type="text"
                    value={feedbackSearch}
                    onChange={e => setFeedbackSearch(e.target.value)}
                    placeholder="Search student, issue, or run ID..."
                    aria-label="Search feedback"
                    className="flex-1 bg-transparent text-[18px] font-semibold text-white placeholder:text-zinc-400 focus:outline-none min-w-0"
                  />
                  {feedbackSearch && (
                    <button
                      type="button"
                      onClick={() => setFeedbackSearch('')}
                      aria-label="Clear search"
                      className="p-1.5 rounded-lg text-zinc-300 hover:text-white hover:bg-white/[0.08] cursor-pointer"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>

                <div className="border-t lg:border-t-0 lg:border-l border-white/[0.08] px-6 py-3.5 flex flex-wrap items-center gap-5 shrink-0">
                  <div className="flex items-center gap-3">
                    <span className="text-[16.5px] font-extrabold text-white">Type</span>
                    <AdminDropdown
                      ariaLabel="Filter feedback by type"
                      value={feedbackTypeFilter}
                      onChange={v => setFeedbackTypeFilter(v as typeof feedbackTypeFilter)}
                      roundedClass="rounded-xl"
                      menuMinWidthClass="min-w-[190px]"
                      options={[
                        { value: 'all', label: 'All Types' },
                        { value: 'Correction', label: 'Correction' },
                        { value: 'Thumbs Down', label: 'Thumbs Down' },
                        { value: 'Scholarship', label: 'Scholarship' },
                      ]}
                    />
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-[16.5px] font-extrabold text-white">Status</span>
                    <AdminDropdown
                      ariaLabel="Filter feedback by status"
                      value={feedbackStatusFilter}
                      onChange={v => setFeedbackStatusFilter(v as typeof feedbackStatusFilter)}
                      roundedClass="rounded-xl"
                      menuMinWidthClass="min-w-[170px]"
                      options={[
                        { value: 'all', label: 'All' },
                        { value: 'open', label: 'Open' },
                        { value: 'resolved', label: 'Resolved' },
                      ]}
                    />
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/[0.08] bg-[#040406] text-[15px] font-bold text-zinc-200">
                      <th className="py-4 px-6 whitespace-nowrap">Student</th>
                      <th className="py-4 px-4 whitespace-nowrap">Type</th>
                      <th className="py-4 px-4">Summary</th>
                      <th className="py-4 px-4 whitespace-nowrap">Run Trace</th>
                      <th className="py-4 px-6 text-right whitespace-nowrap">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.07]">
                    {filteredFeedback.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-12 px-6 text-center text-[17px] font-bold text-zinc-300">
                          No matching items
                        </td>
                      </tr>
                    ) : (
                      filteredFeedback.map(item => (
                        <tr
                          key={item.id}
                          onClick={() => setSelectedFeedbackId(item.id)}
                          className="group hover:bg-white/[0.03] transition-colors cursor-pointer"
                        >
                          <td className="py-5 px-6 whitespace-nowrap">
                            <div className="text-[18px] font-extrabold text-white">{item.user}</div>
                            <div className="text-[14.5px] font-semibold font-num text-zinc-300 mt-0.5">
                              {item.submittedAt}
                            </div>
                          </td>
                          <td className="py-5 px-4 whitespace-nowrap">
                            <span
                              className={`text-[16px] font-extrabold ${
                                item.kind === 'Scholarship'
                                  ? 'text-emerald-400'
                                  : item.kind === 'Correction'
                                    ? 'text-amber-400'
                                    : 'text-red-400'
                              }`}
                            >
                              {item.kind}
                            </span>
                          </td>
                          <td className="py-5 px-4 text-[16.5px] font-semibold text-zinc-100 max-w-xl leading-snug">
                            {item.summary}
                          </td>
                          <td className="py-5 px-4 font-num text-[16px] font-bold text-zinc-200 whitespace-nowrap">
                            {item.runId}
                          </td>
                          <td className="py-5 px-6 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-2.5">
                              {item.proposed ? (
                                <span className="text-[15.5px] font-extrabold text-emerald-400">
                                  {item.kind === 'Scholarship' ? 'Granted ✓' : 'Proposed ✓'}
                                </span>
                              ) : item.dismissed ? (
                                <span className="text-[15.5px] font-bold text-zinc-400">Dismissed</span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={e => {
                                    e.stopPropagation();
                                    setFeedbackInbox(prev =>
                                      prev.map(x => (x.id === item.id ? { ...x, proposed: true } : x)),
                                    );
                                    setFeedback({
                                      kind: 'ok',
                                      text:
                                        item.kind === 'Scholarship'
                                          ? `Approved Pro scholarship for ${item.user}.`
                                          : `Added ${item.runId} to evaluation queue.`,
                                    });
                                  }}
                                  className="h-10 rounded-xl bg-white hover:bg-zinc-200 px-4 text-[14.5px] font-extrabold text-black cursor-pointer transition-colors"
                                >
                                  {item.kind === 'Scholarship' ? 'Grant Pro' : 'Propose Eval'}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation();
                                  setSelectedFeedbackId(item.id);
                                }}
                                className="inline-flex items-center gap-1 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] px-3.5 text-[14.5px] font-bold text-zinc-100 cursor-pointer transition-colors"
                              >
                                <span>Inspect</span>
                                <ArrowUpRight className="w-4 h-4 text-zinc-300" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* Portaled Feedback Details Modal */}
          {selectedFeedback &&
            typeof document !== 'undefined' &&
            createPortal(
              <div
                role="dialog"
                aria-modal="true"
                aria-label={`Feedback details from ${selectedFeedback.user}`}
                onClick={() => setSelectedFeedbackId(null)}
                className="fixed inset-0 z-[180] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
              >
                <div
                  onClick={e => e.stopPropagation()}
                  className="w-full max-w-[600px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden"
                >
                  <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <h3 className="text-[22px] font-extrabold tracking-[-0.02em] text-white leading-none">
                          {selectedFeedback.user}
                        </h3>
                        <span
                          className={`rounded-lg border px-2.5 py-0.5 text-[13.5px] font-extrabold ${
                            selectedFeedback.kind === 'Scholarship'
                              ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                              : selectedFeedback.kind === 'Correction'
                                ? 'border-amber-400/35 bg-amber-500/15 text-amber-300'
                                : 'border-red-400/35 bg-red-500/15 text-red-300'
                          }`}
                        >
                          {selectedFeedback.kind}
                        </span>
                      </div>
                      <div className="text-[15px] font-semibold text-zinc-300">
                        {selectedFeedback.email} · <span className="font-num">{selectedFeedback.submittedAt}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedFeedbackId(null)}
                      aria-label="Close feedback details"
                      className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer shrink-0"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>

                  <div className="p-7 space-y-5">
                    <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                      <div className="grid grid-cols-2 divide-x divide-white/[0.08]">
                        <div className="px-5 py-4 space-y-1">
                          <div className="text-[14px] font-bold text-zinc-300">Run Trace</div>
                          <div className="text-[17px] font-extrabold font-num text-white">
                            {selectedFeedback.runId}
                          </div>
                        </div>
                        <div className="px-5 py-4 space-y-1">
                          <div className="text-[14px] font-bold text-zinc-300">Status</div>
                          <div
                            className={`text-[17px] font-extrabold ${
                              selectedFeedback.proposed
                                ? 'text-emerald-400'
                                : selectedFeedback.dismissed
                                  ? 'text-zinc-400'
                                  : 'text-amber-400'
                            }`}
                          >
                            {selectedFeedback.proposed
                              ? selectedFeedback.kind === 'Scholarship'
                                ? 'Granted'
                                : 'Queued for Eval'
                              : selectedFeedback.dismissed
                                ? 'Dismissed'
                                : 'Open'}
                          </div>
                        </div>
                      </div>
                      <div className="px-5 py-4 space-y-1.5">
                        <div className="text-[14px] font-bold text-zinc-300">Report</div>
                        <div className="text-[17px] font-extrabold text-white">{selectedFeedback.summary}</div>
                        <div className="text-[15.5px] font-medium text-zinc-200 leading-relaxed">
                          {selectedFeedback.detail}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex flex-wrap items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => setSelectedFeedbackId(null)}
                      className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-5 text-[15.5px] font-bold text-white cursor-pointer"
                    >
                      Close
                    </button>

                    <div className="flex items-center gap-2.5">
                      {!selectedFeedback.dismissed && !selectedFeedback.proposed && (
                        <button
                          type="button"
                          onClick={() => {
                            const id = selectedFeedback.id;
                            setFeedbackInbox(prev =>
                              prev.map(x => (x.id === id ? { ...x, dismissed: true } : x)),
                            );
                            setSelectedFeedbackId(null);
                            setFeedback({ kind: 'ok', text: `Dismissed item from ${selectedFeedback.user}.` });
                          }}
                          className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:border-red-400/45 hover:bg-red-500/15 hover:text-red-200 px-5 text-[15.5px] font-bold text-zinc-200 cursor-pointer"
                        >
                          Dismiss
                        </button>
                      )}
                      {!selectedFeedback.proposed && (
                        <button
                          type="button"
                          onClick={() => {
                            const id = selectedFeedback.id;
                            setFeedbackInbox(prev =>
                              prev.map(x => (x.id === id ? { ...x, proposed: true, dismissed: false } : x)),
                            );
                            setSelectedFeedbackId(null);
                            setFeedback({
                              kind: 'ok',
                              text:
                                selectedFeedback.kind === 'Scholarship'
                                  ? `Approved Pro scholarship for ${selectedFeedback.user}.`
                                  : `Added ${selectedFeedback.runId} to evaluation queue.`,
                            });
                          }}
                          className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black cursor-pointer"
                        >
                          {selectedFeedback.kind === 'Scholarship' ? 'Grant Pro' : 'Propose Eval Case'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>,
              document.body,
            )}
        </div>
      )}
    </div>
  );

  // Embedded mode (legacy shell fallback)
  if (hideHeader) {
    return detailNode ? (
      <div className="min-h-[760px] rounded-2xl border border-white/[0.08] bg-black overflow-hidden">
        {detailNode}
      </div>
    ) : (
      mainBody
    );
  }

  // Full Main-Panel Structured User Detail Page (fills screen width - sidebar width cleanly)
  if (currentTab === 'directory' && detailNode) {
    return detailNode;
  }

  const headerMeta =
    currentTab === 'access'
      ? {
          title: 'Waitlist & Auth',
          subtitle: 'Control registration mode, Google sign-in, campus domains, and invite codes.',
        }
      : currentTab === 'feedback'
        ? {
            title: 'Feedback & Scholarships',
            subtitle: 'Review student corrections, thumbs-down reports, and hardship Pro grants.',
          }
        : {
            title: 'User Directory',
            subtitle: 'Manage student accounts, AI plans, monthly spend limits, and access.',
          };

  return (
    <div className="flex flex-col h-full w-full min-h-0 overflow-hidden">
      <header className="px-5 sm:px-8 pt-5 sm:pt-7 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            {headerMeta.title}
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            {headerMeta.subtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          {currentTab === 'directory' && canReadAccounts && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void loadLiveAccounts()}
              className="inline-flex items-center gap-2 rounded-full border border-white/[0.16] bg-[#050507] hover:bg-white/[0.08] px-5 py-2.5 text-[15px] font-bold text-white disabled:opacity-50 transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${busy === 'load' ? 'animate-spin' : ''}`} />
              <span>{dataMode === 'live' ? 'Refresh Live' : 'Load Live Usage'}</span>
            </button>
          )}
          {currentTab === 'directory' && canExportUsage && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void exportUsersCsv()}
              className="inline-flex items-center gap-2 rounded-full bg-white hover:bg-zinc-200 px-5 py-2.5 text-[15px] font-bold text-black disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>Export CSV</span>
            </button>
          )}
          {currentTab === 'access' && (
            <button
              type="button"
              onClick={() => setFeedback({ kind: 'ok', text: 'Saved auth and domain access policy.' })}
              className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-6 text-[15.5px] font-extrabold text-black transition-colors cursor-pointer"
            >
              Save Access
            </button>
          )}
        </div>
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-5 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
        <div className="mx-auto w-full max-w-[1440px]">{mainBody}</div>
      </div>
    </div>
  );
}

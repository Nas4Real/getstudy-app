'use client';

import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  CalendarClock,
  ChevronDown,
  Cpu,
  CreditCard,
  Gauge,
  Globe,
  Layers,
  LayoutGrid,
  Menu,
  Power,
  Search,
  Server,
  Shield,
  SlidersHorizontal,
  TrendingUp,
  Users,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';
import { canRolePerform } from '@/lib/ai/studio';
import type { AdminActorProfile } from '@/lib/admin/loadAdminDashboardData';
import type { AdminOverviewPayload } from './aiStudioTypes';
import { AdminVariantProvider } from './AdminVariantContext';

export type AdminWorkspaceId = 'platform' | 'ai' | 'business' | 'analytics';

export interface WorkspaceSubRouteItem {
  readonly href: string;
  readonly label: string;
  readonly tabParam?: string;
}

export interface WorkspaceRouteItem {
  readonly href: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly icon: LucideIcon;
  readonly exact?: boolean;
  readonly alertTone?: 'red' | 'yellow';
  readonly children?: readonly WorkspaceSubRouteItem[];
}

export interface WorkspaceDefinition {
  readonly id: AdminWorkspaceId;
  readonly label: string;
  readonly rootHref: string;
  readonly subtitle: string;
  readonly routes: readonly WorkspaceRouteItem[];
}

export const ADMIN_WORKSPACES: readonly WorkspaceDefinition[] = [
  {
    id: 'platform',
    label: 'Platform',
    rootHref: '/admin',
    subtitle: 'Daily Operations & Control',
    routes: [
      {
        href: '/admin',
        label: 'Overview',
        shortLabel: 'Overview',
        description: 'Live pulse, blockers, and exam forecast',
        icon: LayoutGrid,
        exact: true,
      },
      {
        href: '/admin/users',
        label: 'Users & Support',
        shortLabel: 'Users',
        description: 'Directory, access rules, and feedback inbox',
        icon: Users,
        children: [
          { href: '/admin/users', label: 'Directory' },
          { href: '/admin/users?tab=access', label: 'Waitlist & Auth', tabParam: 'access' },
          { href: '/admin/users?tab=feedback', label: 'Feedback', tabParam: 'feedback' },
        ],
      },
      {
        href: '/admin/workers',
        label: 'Workers & Backend',
        shortLabel: 'Workers',
        description: 'Live worker fleet, queues, cache, and services',
        icon: Server,
        alertTone: 'red',
      },
      {
        href: '/admin/product',
        label: 'Product & Website',
        shortLabel: 'Product',
        description: 'Student modules, study engines, and banners',
        icon: Globe,
      },
      {
        href: '/admin/safety',
        label: 'Safety & Team',
        shortLabel: 'Safety',
        description: 'Kill switches, roles, alerts, and audit log',
        icon: Shield,
      },
    ],
  },
  {
    id: 'ai',
    label: 'AI Studio',
    rootHref: '/admin/ai',
    subtitle: 'Prompts, Models & Traces',
    routes: [
      {
        href: '/admin/ai',
        label: 'Profiles & Prompts',
        shortLabel: 'Profiles',
        description: '5 profiles, 22 layers, and 13 deciders',
        icon: SlidersHorizontal,
        exact: true,
      },
      {
        href: '/admin/ai/models',
        label: 'Model Registry',
        shortLabel: 'Models',
        description: 'Approved models, pricing, and ZDR routing',
        icon: Cpu,
      },
      {
        href: '/admin/ai/releases',
        label: 'Releases & Rollout',
        shortLabel: 'Releases',
        description: 'Draft validation, diff, and publish history',
        icon: Layers,
      },
      {
        href: '/admin/ai/traces',
        label: 'Speed, Traces & Lab',
        shortLabel: 'Traces',
        description: 'TTFT, run waterfalls, failures, and dry-run',
        icon: Gauge,
      },
    ],
  },
  {
    id: 'business',
    label: 'Business',
    rootHref: '/admin/business',
    subtitle: 'Billing, Spend & Margin',
    routes: [
      {
        href: '/admin/business',
        label: 'Plans & Billing',
        shortLabel: 'Plans',
        description: 'Subscriptions, entitlements, coupons, and trials',
        icon: CreditCard,
        exact: true,
      },
      {
        href: '/admin/business/spend',
        label: 'AI Spend & Caps',
        shortLabel: 'Spend & Caps',
        description: 'Live spend, monthly caps, and settlements',
        icon: Wallet,
      },
      {
        href: '/admin/business/simulator',
        label: 'Margin & Simulator',
        shortLabel: 'Simulator',
        description: 'Plan gross margin and zero-spend estimator',
        icon: Activity,
      },
    ],
  },
  {
    id: 'analytics',
    label: 'Analytics',
    rootHref: '/admin/analytics',
    subtitle: 'Read-Only Insights',
    routes: [
      {
        href: '/admin/analytics',
        label: 'Growth & Retention',
        shortLabel: 'Growth',
        description: 'Signups, conversion funnel, and at-risk users',
        icon: TrendingUp,
        exact: true,
      },
      {
        href: '/admin/analytics/learning',
        label: 'Learning & Usage',
        shortLabel: 'Learning',
        description: 'Feature adoption, content totals, and OCR mix',
        icon: BookOpen,
      },
      {
        href: '/admin/analytics/forecast',
        label: 'Exam Demand',
        shortLabel: 'Forecast',
        description: 'Upcoming exam spikes and worker capacity',
        icon: CalendarClock,
        alertTone: 'yellow',
      },
    ],
  },
];

const CONTROL_COPY: Readonly<Record<string, { readonly title: string; readonly description: string }>> = {
  global_ai_disabled: {
    title: 'All AI Features',
    description: 'Master stop for every AI feature across GetStudy',
  },
  external_inference_disabled: {
    title: 'External AI Models',
    description: 'Blocks paid OpenRouter calls while local search stays active',
  },
  ingestion_disabled: {
    title: 'Document Indexing',
    description: 'Pauses background PDF extraction and OCR indexing',
  },
};

function resolveWorkspaceId(pathname: string): AdminWorkspaceId {
  if (pathname.startsWith('/admin/ai')) return 'ai';
  if (pathname.startsWith('/admin/business')) return 'business';
  if (pathname.startsWith('/admin/analytics')) return 'analytics';
  return 'platform';
}

function isRouteActive(pathname: string, item: WorkspaceRouteItem): boolean {
  if (item.exact) return pathname === item.href;
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

function getInitials(name: string): string {
  const cleaned = name.replace(/\([^)]*\)/g, '').trim();
  const parts = cleaned
    .split(/\s+/)
    .map(p => p.replace(/[^A-Za-z0-9]/g, ''))
    .filter(Boolean);
  if (parts.length === 0) return 'AD';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function GetStudyMonogram() {
  return (
    <svg width="21" height="21" viewBox="0 0 20 20" fill="none" aria-hidden="true" className="shrink-0">
      <rect x="2" y="2.5" width="6.5" height="15" rx="2" fill="currentColor" />
      <rect x="10.5" y="2.5" width="7.5" height="6.5" rx="2" fill="currentColor" fillOpacity="0.45" />
      <rect x="10.5" y="11" width="7.5" height="6.5" rx="2" fill="currentColor" />
    </svg>
  );
}

interface AdminWorkspaceShellProps {
  readonly actor: AdminActorProfile;
  readonly overview: AdminOverviewPayload;
  readonly children: ReactNode;
}

export function AdminWorkspaceShell(props: AdminWorkspaceShellProps) {
  return (
    <AdminVariantProvider>
      <AdminWorkspaceShellInner {...props} />
    </AdminVariantProvider>
  );
}

function AdminWorkspaceShellInner({ actor, overview, children }: AdminWorkspaceShellProps) {
  const pathname = usePathname() || '/admin';
  const searchParams = useSearchParams();
  const currentTabParam = searchParams?.get('tab') ?? null;
  const router = useRouter();
  const activeWorkspaceId = resolveWorkspaceId(pathname);

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState('');
  const [quickOpen, setQuickOpen] = useState(false);
  const [treeExpanded, setTreeExpanded] = useState<Readonly<Record<AdminWorkspaceId, boolean>>>(() => ({
    platform: activeWorkspaceId === 'platform',
    ai: activeWorkspaceId === 'ai',
    business: activeWorkspaceId === 'business',
    analytics: activeWorkspaceId === 'analytics',
  }));
  const [subTreeExpanded, setSubTreeExpanded] = useState<Readonly<Record<string, boolean>>>(() => ({
    '/admin/users': pathname === '/admin/users' || pathname.startsWith('/admin/users/'),
  }));
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);

  const [prevActiveWorkspaceId, setPrevActiveWorkspaceId] = useState(activeWorkspaceId);
  if (prevActiveWorkspaceId !== activeWorkspaceId) {
    setPrevActiveWorkspaceId(activeWorkspaceId);
    if (!treeExpanded[activeWorkspaceId]) {
      setTreeExpanded(prev => (prev[activeWorkspaceId] ? prev : { ...prev, [activeWorkspaceId]: true }));
    }
  }

  const [prevPathname, setPrevPathname] = useState(pathname);
  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    for (const ws of ADMIN_WORKSPACES) {
      for (const route of ws.routes) {
        if (route.children?.length && isRouteActive(pathname, route)) {
          setSubTreeExpanded(prev => (prev[route.href] ? prev : { ...prev, [route.href]: true }));
        }
      }
    }
  }

  // In-Place Global Quick Power Modal state (works from ANY of the 15 routes)
  const [powerModalOpen, setPowerModalOpen] = useState(false);
  const [switchReason, setSwitchReason] = useState('');
  const [stepUpChecked, setStepUpChecked] = useState(false);
  const [busySwitchKey, setBusySwitchKey] = useState<string | null>(null);
  const [switchFeedback, setSwitchFeedback] = useState<{ readonly kind: 'ok' | 'error'; readonly text: string } | null>(
    null,
  );

  const activeWorkspace =
    ADMIN_WORKSPACES.find(w => w.id === activeWorkspaceId) ?? ADMIN_WORKSPACES[0];
  const activeRouteItem =
    activeWorkspace.routes.find(item => isRouteActive(pathname, item)) ?? activeWorkspace.routes[0];

  const externalBlocked = useMemo(
    () =>
      overview.emergencyControls.some(
        c => (c.controlKey === 'global_ai_disabled' || c.controlKey === 'external_inference_disabled') && c.disabled,
      ),
    [overview.emergencyControls],
  );
  const ingestionBlocked = useMemo(
    () => overview.emergencyControls.some(c => c.controlKey === 'ingestion_disabled' && c.disabled),
    [overview.emergencyControls],
  );
  const disabledControlsCount = overview.emergencyControls.filter(c => c.disabled).length;

  const canDisable = canRolePerform(overview.actorRole, 'ai.emergency.disable');
  const canPublish = canRolePerform(overview.actorRole, 'ai.config.publish');

  const powerState: 'on' | 'partial' | 'off' = externalBlocked
    ? 'off'
    : ingestionBlocked
      ? 'partial'
      : 'on';

  const envName = overview.activeConfig.environment;
  const envBadgeStyle =
    envName === 'production'
      ? 'border-rose-500/45 bg-rose-500/15 text-rose-200'
      : envName === 'staging'
        ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
        : 'border-white/[0.20] bg-[#050507] text-white';

  const workspaceIconMap: Readonly<Record<AdminWorkspaceId, LucideIcon>> = {
    platform: LayoutGrid,
    ai: Cpu,
    business: Wallet,
    analytics: TrendingUp,
  };

  const allCommands = useMemo(() => {
    const routeCommands = ADMIN_WORKSPACES.flatMap(ws =>
      ws.routes.flatMap(r => [
        {
          id: r.href,
          title: r.label,
          category: ws.label,
          description: r.description,
          run: () => {
            setQuickOpen(false);
            setQuickQuery('');
            router.push(r.href);
          },
        },
        ...(r.children ?? [])
          .filter(sub => sub.href !== r.href)
          .map(sub => ({
            id: sub.href,
            title: `${r.shortLabel} · ${sub.label}`,
            category: ws.label,
            description: `Open ${sub.label} inside ${r.label}`,
            run: () => {
              setQuickOpen(false);
              setQuickQuery('');
              router.push(sub.href);
            },
          })),
      ]),
    );
    return [
      {
        id: 'quick-power',
        title: externalBlocked ? 'Turn On AI / Open Kill Switches' : 'AI Power Controls & Emergency Stop',
        category: 'Quick Action',
        description: 'Open kill switches in-place over current screen',
        run: () => {
          setQuickOpen(false);
          setQuickQuery('');
          setSwitchFeedback(null);
          setPowerModalOpen(true);
        },
      },
      ...routeCommands,
    ];
  }, [externalBlocked, router]);

  const filteredCommands = useMemo(() => {
    const q = quickQuery.trim().toLowerCase();
    if (!q) return allCommands.slice(0, 10);
    return allCommands.filter(
      c =>
        c.title.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q),
    );
  }, [allCommands, quickQuery]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setQuickOpen(true);
        searchInputRef.current?.focus();
      } else if (e.key === 'Escape') {
        setQuickOpen(false);
        if (!busySwitchKey) setPowerModalOpen(false);
      }
    };
    const onClick = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setQuickOpen(false);
      }
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [busySwitchKey]);

  async function handleToggleControl(controlKey: string, nextDisabled: boolean) {
    const trimmed = switchReason.trim();
    if (!trimmed) {
      setSwitchFeedback({ kind: 'error', text: 'Enter a short reason before changing a switch.' });
      return;
    }
    if (!nextDisabled && !stepUpChecked) {
      setSwitchFeedback({ kind: 'error', text: 'Check the owner 2-factor confirmation box to turn AI back on.' });
      return;
    }
    setBusySwitchKey(controlKey);
    setSwitchFeedback(null);
    try {
      const res = await fetch('/api/admin/ai/emergency-controls', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          controlKey,
          disabled: nextDisabled,
          stepUpConfirmed: nextDisabled ? false : stepUpChecked,
          reason: trimmed,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const msg =
          typeof data.error === 'string' && (data.error.includes('mfa') || data.error.includes('aal2'))
            ? 'Turning AI back on requires 2-factor authentication on your owner account.'
            : typeof data.error === 'string'
              ? data.error
              : 'Request failed. Try again.';
        setSwitchFeedback({ kind: 'error', text: msg });
        return;
      }
      setSwitchFeedback({
        kind: 'ok',
        text: `${CONTROL_COPY[controlKey]?.title ?? controlKey} is now ${nextDisabled ? 'Off' : 'On'}.`,
      });
      setSwitchReason('');
      router.refresh();
    } catch {
      setSwitchFeedback({ kind: 'error', text: 'Could not reach the server. Try again.' });
    } finally {
      setBusySwitchKey(null);
    }
  }

  // Locked to Webapp active-tab treatment — matches student webapp Sidebar.tsx verbatim
  const getActiveTabStyles = (active: boolean) => {
    if (!active) {
      return {
        container: 'border-transparent text-zinc-300 hover:text-white hover:bg-white/[0.04]',
        icon: 'text-zinc-300 group-hover:text-white',
        label: 'text-zinc-200 group-hover:text-white font-semibold',
      };
    }
    return {
      container: 'bg-white/[0.06] border-white/[0.08] text-white font-bold',
      icon: 'text-white',
      label: 'text-white font-bold',
    };
  };

  const shellStyle = {
    '--admin-font-family': '"Plus Jakarta Sans", sans-serif',
    fontFamily: '"Plus Jakarta Sans", sans-serif',
  } as CSSProperties;

  const isPinnedHeaderRoute = pathname.startsWith('/admin');

  return (
    <div
      data-admin-shell="true"
      style={shellStyle}
      className="h-[100dvh] w-screen bg-[#000000] text-white flex flex-col lg:flex-row p-0 sm:p-2 lg:p-3 gap-0 lg:gap-3 overflow-hidden antialiased selection:bg-white selection:text-black"
    >
      {/* ==================== MOBILE-ONLY HEADER (< lg); DESKTOP TOP BAR REMOVED ==================== */}
      <header className="lg:hidden shrink-0 z-30 border-b border-white/[0.08] bg-black/95">
        <div className="px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="w-10 h-10 rounded-xl border border-white/[0.12] bg-[#050507] flex items-center justify-center text-white shrink-0 cursor-pointer"
            >
              <Menu className="w-5 h-5" />
            </button>
            <Link href="/admin" className="inline-flex items-center gap-1.5 text-white shrink-0">
              <span className="font-extrabold text-xl tracking-tight">GetStudy</span>
              <span className="text-amber-400 text-base font-serif">✦</span>
            </Link>
          </div>

          <button
            type="button"
            onClick={() => {
              setSwitchFeedback(null);
              setPowerModalOpen(true);
            }}
            className={`inline-flex items-center gap-2 h-10 rounded-full border px-3.5 text-[14.5px] font-bold cursor-pointer whitespace-nowrap ${
              powerState === 'off'
                ? 'border-red-500/45 bg-red-500/15 text-red-200'
                : powerState === 'partial'
                  ? 'border-amber-500/45 bg-amber-500/15 text-amber-200'
                  : 'border-emerald-500/45 bg-emerald-500/15 text-emerald-200'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                powerState === 'off'
                  ? 'bg-red-400'
                  : powerState === 'partial'
                    ? 'bg-amber-400'
                    : 'bg-emerald-400'
              }`}
            />
            <span>{powerState === 'off' ? 'AI Off' : powerState === 'partial' ? 'AI Partial' : 'AI On'}</span>
          </button>
        </div>

        <div className="px-4 pb-3">
          <nav
            aria-label="Mobile admin workspaces"
            className="grid grid-cols-4 gap-1 rounded-full border border-white/[0.14] bg-[#050507] p-1"
          >
            {ADMIN_WORKSPACES.map(ws => {
              const active = ws.id === activeWorkspaceId;
              return (
                <Link
                  key={ws.id}
                  href={ws.rootHref}
                  aria-current={active ? 'page' : undefined}
                  className={`rounded-full px-1.5 py-1.5 text-center text-[14.5px] font-bold whitespace-nowrap transition-colors ${
                    active ? 'bg-white/[0.12] border border-white/[0.18] text-white' : 'text-zinc-200 hover:text-white'
                  }`}
                >
                  {ws.id === 'ai' ? 'AI' : ws.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </header>

      {/* ==================== DESKTOP FLOATING ISLAND SIDEBAR (EXACT WEBAPP STRUCTURE) ==================== */}
      <aside
        aria-label="Admin workspace tree navigation"
        className="hidden lg:flex w-[295px] xl:w-[320px] h-full flex-col justify-between p-5 bg-[#050507] border border-white/[0.08] rounded-2xl text-white shrink-0 select-none z-20"
      >
          <div className="flex flex-col gap-6 min-h-0 flex-1">
            {/* Brand Header — Matches webapp Sidebar.tsx wordmark + golden star ✦ */}
            <div className="px-2 pt-1 pb-1 flex items-center justify-between text-white shrink-0">
              <Link
                href="/admin"
                className="flex items-center gap-2 group cursor-pointer text-left select-none"
                aria-label="GetStudy Admin"
              >
                <span className="font-extrabold text-2xl tracking-tight text-white group-hover:text-zinc-100 transition-colors">
                  GetStudy
                </span>
                <span className="text-amber-400 text-lg font-serif select-none drop-shadow-[0_0_10px_rgba(251,191,36,0.6)] group-hover:rotate-12 transition-transform duration-200">
                  ✦
                </span>
                <span className="ml-1 px-2 py-0.5 rounded text-[11px] font-bold uppercase tracking-wider bg-white/[0.08] text-zinc-200 border border-white/[0.12]">
                  Admin
                </span>
              </Link>
            </div>

            {/* All 4 Collapsible Workspace Groups */}
            <div className="flex-1 overflow-y-auto scrollbar-hide pr-0.5">
              <nav aria-label="All workspaces tree" className="flex flex-col gap-3 text-white">
                {ADMIN_WORKSPACES.map(ws => {
                  const WsIcon = workspaceIconMap[ws.id];
                  const isCurrentWs = ws.id === activeWorkspaceId;
                  const open = Boolean(treeExpanded[ws.id]);
                  const hasAlert = ws.routes.some(
                    r => (r.href === '/admin/safety' && disabledControlsCount > 0) || r.alertTone === 'red',
                  );
                  return (
                    <div key={ws.id} className="flex flex-col">
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() =>
                          setTreeExpanded(prev => ({
                            ...prev,
                            [ws.id]: !open,
                          }))
                        }
                        className={`w-full flex items-center justify-between gap-3 px-3.5 py-3 rounded-xl border text-left transition-[background-color,border-color,color] duration-200 ease-out cursor-pointer ${
                          isCurrentWs
                            ? 'bg-white/[0.04] border-white/[0.08] text-white'
                            : 'border-transparent text-zinc-200 hover:text-white hover:bg-white/[0.04]'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <WsIcon
                            className={`w-5 h-5 shrink-0 transition-colors duration-200 ${isCurrentWs ? 'text-white' : 'text-zinc-300'}`}
                            strokeWidth={isCurrentWs ? 2.1 : 1.8}
                          />
                          <span className="text-lg font-bold tracking-tight whitespace-nowrap text-zinc-100">
                            {ws.label}
                          </span>
                          {hasAlert && <span className="w-2 h-2 rounded-full bg-rose-400 shrink-0" />}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="px-2.5 py-0.5 rounded-full text-xs font-mono bg-white/[0.06] text-zinc-200 border border-white/[0.08] font-bold">
                            {ws.routes.length}
                          </span>
                          <ChevronDown
                            className={`w-4 h-4 text-zinc-300 transition-transform duration-200 ease-out ${open ? 'rotate-180' : ''}`}
                          />
                        </div>
                      </button>

                      <div
                        aria-hidden={!open}
                        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                          open ? 'grid-rows-[1fr] opacity-100 mt-1.5' : 'grid-rows-[0fr] opacity-0 mt-0 pointer-events-none'
                        }`}
                      >
                        <div className="overflow-hidden">
                          <div
                            className={`ml-4 pl-3 border-l border-white/[0.08] flex flex-col gap-1 py-0.5 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                              open ? 'translate-y-0' : '-translate-y-1.5'
                            }`}
                          >
                            {ws.routes.map(item => {
                              const RouteIcon = item.icon;
                              const active = isRouteActive(pathname, item);
                              const tabStyles = getActiveTabStyles(active);
                              const hasChildren = Boolean(item.children && item.children.length > 0);
                              const subOpen = Boolean(subTreeExpanded[item.href]);
                              const dotColor =
                                item.href === '/admin/safety' && disabledControlsCount > 0
                                  ? 'bg-rose-400'
                                  : item.alertTone === 'red'
                                    ? 'bg-rose-400'
                                    : item.alertTone === 'yellow'
                                      ? 'bg-amber-400'
                                      : null;

                              if (hasChildren && item.children) {
                                return (
                                  <div key={item.href} className="flex flex-col">
                                    <button
                                      type="button"
                                      tabIndex={open ? undefined : -1}
                                      aria-expanded={subOpen}
                                      onClick={() => {
                                        if (!active) {
                                          setSubTreeExpanded(prev => ({ ...prev, [item.href]: true }));
                                          router.push(item.href);
                                        } else {
                                          setSubTreeExpanded(prev => ({ ...prev, [item.href]: !subOpen }));
                                        }
                                      }}
                                      className={`relative flex items-center gap-3.5 min-h-[50px] px-4 py-3.5 rounded-xl border transition-[background-color,border-color,color] duration-200 ease-out text-base text-left w-full group cursor-pointer ${
                                        active
                                          ? 'bg-white/[0.04] border-white/[0.08] text-white font-bold'
                                          : 'border-transparent text-zinc-300 hover:text-white hover:bg-white/[0.04]'
                                      }`}
                                    >
                                      <RouteIcon
                                        className={`w-[22px] h-[22px] shrink-0 transition-colors duration-200 ${
                                          active ? 'text-white' : 'text-zinc-300 group-hover:text-white'
                                        }`}
                                      />
                                      <span
                                        className={`flex-1 truncate transition-colors duration-200 ${
                                          active ? 'text-white font-bold' : 'text-zinc-200 group-hover:text-white font-semibold'
                                        }`}
                                      >
                                        {item.label}
                                      </span>
                                      <ChevronDown
                                        className={`w-4 h-4 text-zinc-300 shrink-0 transition-transform duration-200 ease-out ${
                                          subOpen ? 'rotate-180' : ''
                                        }`}
                                      />
                                    </button>

                                    <div
                                      aria-hidden={!subOpen}
                                      className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                                        subOpen
                                          ? 'grid-rows-[1fr] opacity-100 mt-1'
                                          : 'grid-rows-[0fr] opacity-0 mt-0 pointer-events-none'
                                      }`}
                                    >
                                      <div className="overflow-hidden">
                                        <div
                                          className={`ml-5 pl-3 border-l border-white/[0.08] flex flex-col gap-1 py-0.5 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                                            subOpen ? 'translate-y-0' : '-translate-y-1.5'
                                          }`}
                                        >
                                          {item.children.map(sub => {
                                            const subActive =
                                              active &&
                                              (sub.tabParam
                                                ? currentTabParam === sub.tabParam
                                                : !currentTabParam || currentTabParam === 'directory');
                                            const subStyles = getActiveTabStyles(subActive);
                                            return (
                                              <Link
                                                key={sub.href}
                                                href={sub.href}
                                                tabIndex={open && subOpen ? undefined : -1}
                                                aria-current={subActive ? 'page' : undefined}
                                                className={`flex items-center min-h-[42px] px-3.5 py-2.5 rounded-xl border text-[15px] text-left w-full transition-[background-color,border-color,color] duration-200 ease-out group ${subStyles.container}`}
                                              >
                                                <span className={`flex-1 truncate ${subStyles.label}`}>
                                                  {sub.label}
                                                </span>
                                              </Link>
                                            );
                                          })}
                                        </div>
                                      </div>
                                    </div>
                                  </div>
                                );
                              }

                              return (
                                <Link
                                  key={item.href}
                                  href={item.href}
                                  tabIndex={open ? undefined : -1}
                                  aria-current={active ? 'page' : undefined}
                                  className={`relative flex items-center gap-3.5 min-h-[50px] px-4 py-3.5 rounded-xl border transition-[background-color,border-color,color] duration-200 ease-out text-base text-left w-full group ${tabStyles.container}`}
                                >
                                  <RouteIcon
                                    className={`w-[22px] h-[22px] shrink-0 transition-colors duration-200 ${tabStyles.icon}`}
                                  />
                                  <span className={`flex-1 truncate transition-colors duration-200 ${tabStyles.label}`}>
                                    {item.label}
                                  </span>
                                  {dotColor && <span className={`w-2.5 h-2.5 rounded-full ${dotColor} shrink-0`} />}
                                </Link>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </nav>
            </div>
          </div>

          {/* Bottom Profile & Power Card — Matches webapp Sidebar.tsx bottom profile card */}
          <div className="pt-3.5 shrink-0 border-t border-white/[0.06]">
            <div className="w-full rounded-2xl border border-white/[0.06] bg-white/[0.02] hover:border-white/[0.12] hover:bg-white/[0.04] transition-all duration-200 overflow-hidden">
              <div className="w-full flex items-center justify-between p-3.5 bg-[#050507]">
                <button
                  type="button"
                  onClick={() => {
                    setSwitchFeedback(null);
                    setPowerModalOpen(true);
                  }}
                  aria-label="Open quick AI power controls"
                  className="flex items-center gap-3 overflow-hidden min-w-0 flex-1 text-left cursor-pointer group"
                >
                  <div className="w-11 h-11 rounded-full overflow-hidden shrink-0 border border-white/[0.15] group-hover:border-white/[0.30] transition-colors flex items-center justify-center bg-white/10 font-bold text-white text-sm">
                    {getInitials(actor.fullName)}
                  </div>
                  <div className="flex flex-col overflow-hidden min-w-0 flex-1">
                    <span className="text-base font-semibold text-zinc-100 truncate block group-hover:text-white transition-colors leading-tight">
                      {actor.fullName}
                    </span>
                    <div className="flex items-center gap-2 mt-1">
                      <span className="px-1.5 py-0.5 rounded text-[11px] font-bold uppercase tracking-wider bg-white/[0.08] text-zinc-200 border border-white/[0.12] capitalize">
                        {overview.actorRole}
                      </span>
                      <span
                        className={`text-xs font-bold flex items-center gap-1.5 truncate ${
                          powerState === 'off'
                            ? 'text-rose-400'
                            : powerState === 'partial'
                              ? 'text-amber-400'
                              : 'text-emerald-400'
                        }`}
                      >
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            powerState === 'off'
                              ? 'bg-rose-400'
                              : powerState === 'partial'
                                ? 'bg-amber-400'
                                : 'bg-emerald-400'
                          }`}
                        />
                        {powerState === 'off' ? 'AI Off' : powerState === 'partial' ? 'Partial' : 'AI On'}
                      </span>
                    </div>
                  </div>
                </button>

                <Link
                  href="/dashboard"
                  title="Back to Student App"
                  aria-label="Back to Student App"
                  className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-all shrink-0 ml-2"
                >
                  <ArrowLeft className="w-5 h-5" />
                </Link>
              </div>
            </div>
          </div>
        </aside>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div role="dialog" aria-modal="true" aria-label="Admin navigation" className="lg:hidden fixed inset-0 z-50 flex">
            <div className="fixed inset-0 bg-black/90" onClick={() => setMobileMenuOpen(false)} aria-hidden="true" />
            <aside className="relative z-10 w-[315px] max-w-[85vw] h-full bg-[#050507] border-r border-white/[0.06] p-5 flex flex-col justify-between">
              <div className="space-y-6 overflow-y-auto">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="font-extrabold text-2xl tracking-tight text-white">GetStudy</span>
                    <span className="text-amber-400 text-lg font-serif select-none drop-shadow-[0_0_10px_rgba(251,191,36,0.6)]">
                      ✦
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setMobileMenuOpen(false)}
                    aria-label="Close navigation"
                    className="w-9 h-9 rounded-lg flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/10"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <nav className="space-y-1.5">
                  {activeWorkspace.routes.map(item => {
                    const Icon = item.icon;
                    const active = isRouteActive(pathname, item);
                    const tabStyles = getActiveTabStyles(active);
                    return (
                      <div key={item.href} className="space-y-1">
                        <Link
                          href={item.href}
                          onClick={() => setMobileMenuOpen(false)}
                          className={`relative flex items-center gap-3.5 min-h-[50px] px-4 py-3.5 rounded-xl border transition-all text-base w-full group ${tabStyles.container}`}
                        >
                          <Icon className={`w-[22px] h-[22px] shrink-0 ${tabStyles.icon}`} />
                          <span className={`flex-1 truncate ${tabStyles.label}`}>{item.label}</span>
                        </Link>
                        {item.children && (
                          <div className="ml-5 pl-3 border-l border-white/[0.08] space-y-1">
                            {item.children.map(sub => {
                              const subActive =
                                active &&
                                (sub.tabParam
                                  ? currentTabParam === sub.tabParam
                                  : !currentTabParam || currentTabParam === 'directory');
                              const subStyles = getActiveTabStyles(subActive);
                              return (
                                <Link
                                  key={sub.href}
                                  href={sub.href}
                                  onClick={() => setMobileMenuOpen(false)}
                                  className={`flex items-center min-h-[42px] px-3.5 py-2.5 rounded-xl border text-[15px] w-full ${subStyles.container}`}
                                >
                                  <span className={`flex-1 truncate ${subStyles.label}`}>{sub.label}</span>
                                </Link>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </nav>
              </div>

              <Link
                href="/dashboard"
                onClick={() => setMobileMenuOpen(false)}
                className="flex items-center justify-center gap-2 rounded-xl border border-white/[0.12] py-3.5 text-base font-bold text-white"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Back to App</span>
              </Link>
            </aside>
          </div>
        )}

      {/* ==================== FLOATING MAIN WORKSPACE PANEL (EXACT WEBAPP STRUCTURE) ==================== */}
      <main className="relative flex-1 min-w-0 min-h-0 bg-[#000000] rounded-none lg:rounded-2xl border-0 lg:border lg:border-white/[0.08] shadow-2xl flex flex-col h-full overflow-hidden">
        {/* Subtle Architectural Blueprint Grid (Contained inside Main Card, Matching Student DashboardView.tsx) */}
        <div className="absolute inset-0 pointer-events-none overflow-hidden z-0">
          <div
            className="absolute inset-0 opacity-[0.03]"
            style={{
              backgroundImage: `
                linear-gradient(to right, rgba(255, 255, 255, 0.08) 1px, transparent 1px),
                linear-gradient(to bottom, rgba(255, 255, 255, 0.08) 1px, transparent 1px)
              `,
              backgroundSize: '64px 64px',
            }}
          />
        </div>
        {isPinnedHeaderRoute ? (
          <div key={pathname} className="relative z-10 flex-1 min-h-0 flex flex-col overflow-hidden admin-tab-transition">
            {children}
          </div>
        ) : (
          <div className="relative z-10 flex-1 min-h-0 overflow-y-auto overflow-x-hidden scrollbar-hide px-5 sm:px-8 lg:px-10 pt-7 pb-16">
            <div key={pathname} className="mx-auto w-full max-w-[1440px] admin-tab-transition">
              {children}
            </div>
          </div>
        )}
      </main>

      {/* ==================== ⌘K COMMAND SEARCH PALETTE (KEYBOARD TRIGGERED) ==================== */}
      {quickOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Quick search"
            style={shellStyle}
            className="fixed inset-0 z-[100] flex items-start justify-center pt-24 p-4"
          >
            <div
              className="fixed inset-0 bg-black/80 backdrop-blur-sm"
              onClick={() => setQuickOpen(false)}
              aria-hidden="true"
            />
            <div
              ref={searchBoxRef}
              className="relative z-10 w-full max-w-xl rounded-2xl border border-white/[0.16] bg-[#060609] shadow-2xl overflow-hidden"
            >
              <div className="px-4 py-3 border-b border-white/[0.10] flex items-center gap-3">
                <Search className="w-5 h-5 text-zinc-200 shrink-0" />
                <input
                  ref={searchInputRef}
                  autoFocus
                  type="text"
                  value={quickQuery}
                  onChange={e => setQuickQuery(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Escape') {
                      setQuickOpen(false);
                    } else if (e.key === 'Enter' && filteredCommands.length > 0) {
                      filteredCommands[0].run();
                    }
                  }}
                  placeholder="Jump to any page or quick action..."
                  aria-label="Search all admin routes and actions"
                  className="flex-1 h-10 bg-transparent text-[16px] font-medium text-white placeholder:text-zinc-300 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => setQuickOpen(false)}
                  aria-label="Close search"
                  className="w-8 h-8 rounded-full hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              {filteredCommands.length === 0 ? (
                <div className="px-5 py-6 text-[15.5px] font-medium text-zinc-200">No matching pages or actions.</div>
              ) : (
                <div className="divide-y divide-white/[0.08] max-h-96 overflow-y-auto">
                  {filteredCommands.map(cmd => (
                    <button
                      key={cmd.id}
                      type="button"
                      onClick={cmd.run}
                      className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-white/[0.06] transition-colors cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-[16px] font-bold text-white">{cmd.title}</div>
                        <div className="text-[14.5px] font-medium text-zinc-200 mt-0.5">
                          {cmd.category} · {cmd.description}
                        </div>
                      </div>
                      <ArrowUpRight className="w-4 h-4 text-white shrink-0" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}

      {/* ==================== IN-PLACE GLOBAL QUICK POWER MODAL ==================== */}
      {powerModalOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="AI Power Controls"
            style={shellStyle}
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6"
          >
            <div
              className="fixed inset-0 bg-black/85 backdrop-blur-sm"
              onClick={() => {
                if (!busySwitchKey) setPowerModalOpen(false);
              }}
              aria-hidden="true"
            />
            <div className="relative z-10 w-full max-w-[600px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden">
              <div className="px-7 py-5 border-b border-white/[0.09] flex items-center justify-between gap-4 bg-[#09090D]">
                <div className="space-y-0.5">
                  <h2 className="text-[22px] font-extrabold tracking-[-0.02em] text-white leading-none">
                    Quick AI Power Controls
                  </h2>
                  <p className="text-[15px] font-semibold text-zinc-300">
                    Turn Off runs immediately · Turn On requires owner 2FA
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busySwitchKey !== null}
                  onClick={() => setPowerModalOpen(false)}
                  aria-label="Close power controls"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-7 space-y-5">
                {switchFeedback && (
                  <p
                    role={switchFeedback.kind === 'error' ? 'alert' : 'status'}
                    className={`rounded-xl border px-4 py-3 text-[15px] font-bold ${
                      switchFeedback.kind === 'ok'
                        ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                        : 'border-red-400/40 bg-red-500/15 text-red-200'
                    }`}
                  >
                    {switchFeedback.text}
                  </p>
                )}

                <div className="rounded-xl border border-white/[0.10] bg-[#040406] divide-y divide-white/[0.08]">
                  {overview.emergencyControls.map(ctrl => {
                    const copy = CONTROL_COPY[ctrl.controlKey] ?? {
                      title: ctrl.controlKey,
                      description: ctrl.reason,
                    };
                    const isOff = ctrl.disabled;
                    return (
                      <div key={ctrl.controlKey} className="px-5 py-4 flex items-center justify-between gap-4">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-baseline gap-2.5">
                            <span className="text-[17.5px] font-extrabold text-white">{copy.title}</span>
                            <span className={`text-[15px] font-extrabold ${isOff ? 'text-red-400' : 'text-emerald-400'}`}>
                              {isOff ? 'Off' : 'On'}
                            </span>
                          </div>
                          <p className="text-[14.5px] font-medium text-zinc-300 leading-snug">{copy.description}</p>
                        </div>
                        <button
                          type="button"
                          disabled={busySwitchKey !== null || (isOff ? !canPublish : !canDisable)}
                          onClick={() => void handleToggleControl(ctrl.controlKey, !isOff)}
                          className={`h-10 rounded-xl px-4 text-[14.5px] font-extrabold shrink-0 cursor-pointer disabled:opacity-50 transition-colors ${
                            isOff
                              ? 'border border-emerald-400/45 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200'
                              : 'border border-red-400/45 bg-red-500/15 hover:bg-red-500/25 text-red-200'
                          }`}
                        >
                          {busySwitchKey === ctrl.controlKey ? 'Saving...' : isOff ? 'Turn On' : 'Turn Off'}
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div className="space-y-3">
                  <label htmlFor="global-power-reason" className="block text-[15.5px] font-extrabold text-white">
                    Reason
                  </label>
                  <input
                    id="global-power-reason"
                    type="text"
                    value={switchReason}
                    onChange={e => setSwitchReason(e.target.value)}
                    placeholder="e.g. Pausing external AI during testing"
                    className="w-full h-12 rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16px] font-semibold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none"
                  />
                  <label className="flex items-center gap-3 text-[15px] font-bold text-zinc-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={stepUpChecked}
                      onChange={e => setStepUpChecked(e.target.checked)}
                      className="h-5 w-5 accent-white"
                    />
                    <span>Confirm owner 2FA check (required to turn On)</span>
                  </label>
                </div>
              </div>

              <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-4">
                  <Link
                    href="/admin/safety"
                    onClick={() => setPowerModalOpen(false)}
                    className="text-[15px] font-bold text-zinc-200 hover:text-white underline underline-offset-4"
                  >
                    Safety &amp; Team
                  </Link>
                  <Link
                    href="/admin/business/spend"
                    onClick={() => setPowerModalOpen(false)}
                    className="text-[15px] font-bold text-red-400 hover:text-red-300 underline underline-offset-4"
                  >
                    Freeze Cap ($0)
                  </Link>
                </div>
                <button
                  type="button"
                  onClick={() => setPowerModalOpen(false)}
                  className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-5 text-[15px] font-bold text-white cursor-pointer"
                >
                  Close
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Cpu,
  CreditCard,
  Gauge,
  Globe,
  LayoutGrid,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Shield,
  Sparkles,
  TrendingUp,
  Users,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { AdminActorProfile } from '@/lib/admin/loadAdminDashboardData';
import type {
  AdminOverviewPayload,
  StudioRevisionItem,
  StudioUncertainAttemptItem,
} from './aiStudioTypes';
import type { StudioAnalyticsSummary } from './AiStudioAnalyticsClient';
import {
  ADMIN_PROPOSALS,
  getVariantSpec,
  type AdminProposalId,
  type AdminUxCode,
} from './adminVariants';
import { AdminOverviewSection, type OverviewTarget } from './AdminOverviewSection';
import { AdminUsersSection, type UsersSectionTab } from './AdminUsersSection';
import { AdminRevenueFinOpsSection, type RevenueFinOpsTab } from './AdminRevenueFinOpsSection';
import { AdminWorkersBackendSection, type WorkersBackendTab } from './AdminWorkersBackendSection';
import { AdminAiTracesSection } from './AdminAiTracesSection';
import { AdminProductWebsiteSection, type ProductWebsiteTab } from './AdminProductWebsiteSection';
import { AdminGrowthSection } from './AdminGrowthSection';
import { AdminTeamSettingsSection } from './AdminTeamSettingsSection';
import { AiStudioProfilesClient } from './AiStudioProfilesClient';
import { AiStudioOperationsClient } from './AiStudioOperationsClient';
import { AiStudioGovernanceClient } from './AiStudioGovernanceClient';
import { AiStudioControlsClient } from './AiStudioControlsClient';
import { AiStudioAnalyticsClient } from './AiStudioAnalyticsClient';

export interface AdminDashboardShellProps {
  readonly initialSection?: 'overview' | 'ai_system';
  readonly actor: AdminActorProfile;
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly analyticsSummary: StudioAnalyticsSummary | null;
}

type UnifiedRouteId =
  | 'overview'
  | 'users'
  | 'revenue'
  | 'growth'
  | 'ai_system'
  | 'ai_traces'
  | 'workers'
  | 'product'
  | 'safety';

type AiTab = 'profiles' | 'models' | 'releases' | 'traces' | 'finops';
type SafetyTab = 'switches' | 'team' | 'logs';
type UsersBillingTab = 'users' | 'subscriptions' | 'growth';
type ProductSafetyTab = 'product' | 'safety' | 'team_logs';

interface NavEntry {
  readonly id: UnifiedRouteId;
  readonly label: string;
  readonly shortLabel: string;
  readonly icon: LucideIcon;
  readonly group?: string;
}

const NAV_PROPOSAL_1: readonly NavEntry[] = [
  { id: 'overview', label: 'Overview', shortLabel: 'Overview', icon: LayoutGrid },
  { id: 'users', label: 'Users & Access', shortLabel: 'Users', icon: Users },
  { id: 'revenue', label: 'Revenue & FinOps', shortLabel: 'Revenue', icon: CreditCard },
  { id: 'ai_system', label: 'AI System', shortLabel: 'AI System', icon: Sparkles },
  { id: 'workers', label: 'Workers & Storage', shortLabel: 'Workers', icon: Cpu },
  { id: 'product', label: 'Product & Website', shortLabel: 'Product', icon: Globe },
  { id: 'safety', label: 'Safety & Team', shortLabel: 'Safety', icon: Shield },
];

const NAV_PROPOSAL_2: readonly NavEntry[] = [
  { id: 'overview', label: 'Overview', shortLabel: 'Overview', icon: LayoutGrid, group: 'HOME' },
  { id: 'users', label: 'Users & Support', shortLabel: 'Users', icon: Users, group: 'CUSTOMERS & MONEY' },
  { id: 'revenue', label: 'Billing & FinOps', shortLabel: 'Billing', icon: CreditCard, group: 'CUSTOMERS & MONEY' },
  { id: 'growth', label: 'Growth & Analytics', shortLabel: 'Growth', icon: TrendingUp, group: 'CUSTOMERS & MONEY' },
  { id: 'ai_system', label: 'AI Studio', shortLabel: 'AI Studio', icon: Sparkles, group: 'AI & BACKEND' },
  { id: 'ai_traces', label: 'AI Speed & Traces', shortLabel: 'Traces', icon: Gauge, group: 'AI & BACKEND' },
  { id: 'workers', label: 'Workers & Infra', shortLabel: 'Workers', icon: Cpu, group: 'AI & BACKEND' },
  { id: 'product', label: 'App & Website', shortLabel: 'Product', icon: Globe, group: 'PLATFORM & SAFETY' },
  { id: 'safety', label: 'Safety & Logs', shortLabel: 'Safety', icon: Shield, group: 'PLATFORM & SAFETY' },
];

const NAV_PROPOSAL_3: readonly NavEntry[] = [
  { id: 'overview', label: 'Overview', shortLabel: 'Overview', icon: LayoutGrid },
  { id: 'users', label: 'Users & Billing', shortLabel: 'Users & Billing', icon: Users },
  { id: 'ai_system', label: 'AI & FinOps', shortLabel: 'AI & FinOps', icon: Sparkles },
  { id: 'workers', label: 'Workers & Backend', shortLabel: 'Workers', icon: Cpu },
  { id: 'product', label: 'Product & Safety', shortLabel: 'Product & Safety', icon: Shield },
];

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

export function AdminDashboardShell({
  initialSection = 'overview',
  actor,
  overview,
  revisions,
  uncertainAttempts,
  analyticsSummary,
}: AdminDashboardShellProps) {
  // Active 3×3 Proposal × UX Variant state (default: 1A · Balanced 7-Hub Editorial + Drawer)
  const [proposal, setProposal] = useState<AdminProposalId>('1');
  const [uxCode, setUxCode] = useState<AdminUxCode>('A');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const variantSpec = getVariantSpec(proposal, uxCode);
  const layoutVariant = variantSpec.legacyVariant;

  // Navigation & Sub-Tab State
  const [activeRoute, setActiveRoute] = useState<UnifiedRouteId>(
    initialSection === 'ai_system' ? 'ai_system' : 'overview',
  );
  const [usersTab, setUsersTab] = useState<UsersSectionTab>('directory');
  const [revenueTab, setRevenueTab] = useState<RevenueFinOpsTab>('subscriptions');
  const [aiTab, setAiTab] = useState<AiTab>('profiles');
  const [workersTab, setWorkersTab] = useState<WorkersBackendTab>('workers');
  const [productTab, setProductTab] = useState<ProductWebsiteTab>('modules');
  const [safetyTab, setSafetyTab] = useState<SafetyTab>('switches');

  // Proposal 3 combined hub tabs
  const [p3UsersBillingTab, setP3UsersBillingTab] = useState<UsersBillingTab>('users');
  const [p3ProductSafetyTab, setP3ProductSafetyTab] = useState<ProductSafetyTab>('product');

  const [timeframe, setTimeframe] = useState<'7d' | '30d' | '90d'>('30d');
  const [editTargetRevisionId, setEditTargetRevisionId] = useState<string | undefined>(undefined);
  const [reviewTargetRevisionId, setReviewTargetRevisionId] = useState<string | undefined>(undefined);

  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState('');
  const [quickOpen, setQuickOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);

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

  const navItems =
    proposal === '1' ? NAV_PROPOSAL_1 : proposal === '2' ? NAV_PROPOSAL_2 : NAV_PROPOSAL_3;

  // Normalize activeRoute when switching proposals so you never land on an invisible route
  function handleSwitchProposal(nextProp: AdminProposalId) {
    setProposal(nextProp);
    const allowed = new Set(
      (nextProp === '1' ? NAV_PROPOSAL_1 : nextProp === '2' ? NAV_PROPOSAL_2 : NAV_PROPOSAL_3).map(n => n.id),
    );
    if (!allowed.has(activeRoute)) {
      if (activeRoute === 'growth') {
        if (nextProp === '1') {
          setActiveRoute('revenue');
          setRevenueTab('growth');
        } else {
          setActiveRoute('users');
          setP3UsersBillingTab('growth');
        }
      } else if (activeRoute === 'ai_traces') {
        setActiveRoute('ai_system');
        setAiTab('traces');
      } else if (activeRoute === 'revenue' && nextProp === '3') {
        setActiveRoute('users');
        setP3UsersBillingTab('subscriptions');
      } else if (activeRoute === 'safety' && nextProp === '3') {
        setActiveRoute('product');
        setP3ProductSafetyTab('safety');
      } else {
        setActiveRoute('overview');
      }
    }
    if (nextProp === '2' && aiTab === 'traces') {
      setAiTab('profiles');
    }
    if (nextProp !== '3' && aiTab === 'finops') {
      setAiTab('profiles');
    }
    mainScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function jumpToTarget(target: OverviewTarget) {
    setQuickOpen(false);
    setQuickQuery('');
    setIsMobileMenuOpen(false);

    if (target === 'users') {
      setActiveRoute('users');
      setUsersTab('directory');
      setP3UsersBillingTab('users');
    } else if (target === 'revenue') {
      if (proposal === '3') {
        setActiveRoute('users');
        setP3UsersBillingTab('subscriptions');
      } else {
        setActiveRoute('revenue');
        setRevenueTab('subscriptions');
      }
    } else if (target === 'caps') {
      if (proposal === '3') {
        setActiveRoute('ai_system');
        setAiTab('finops');
      } else {
        setActiveRoute('revenue');
        setRevenueTab('finops');
      }
    } else if (target === 'ai_profiles') {
      setActiveRoute('ai_system');
      setAiTab('profiles');
    } else if (target === 'ai_models') {
      setActiveRoute('ai_system');
      setAiTab('models');
    } else if (target === 'ai_traces') {
      if (proposal === '2') {
        setActiveRoute('ai_traces');
      } else {
        setActiveRoute('ai_system');
        setAiTab('traces');
      }
    } else if (target === 'workers') {
      setActiveRoute('workers');
      setWorkersTab('workers');
    } else if (target === 'product') {
      setActiveRoute('product');
      setProductTab('modules');
      setP3ProductSafetyTab('product');
    } else if (target === 'safety') {
      if (proposal === '3') {
        setActiveRoute('product');
        setP3ProductSafetyTab('safety');
      } else {
        setActiveRoute('safety');
        setSafetyTab('switches');
      }
    } else if (target === 'logs') {
      if (proposal === '3') {
        setActiveRoute('product');
        setP3ProductSafetyTab('team_logs');
      } else {
        setActiveRoute('safety');
        setSafetyTab('logs');
      }
    }
    mainScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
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

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setQuickOpen(true);
        searchInputRef.current?.focus();
      } else if (!inEditable && e.key === '[') {
        setSidebarCollapsed(prev => !prev);
      }
    };
    const onPointer = (e: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target as Node)) {
        setQuickOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, []);

  const filteredQuick = useMemo(() => {
    const items = [
      { id: 'qa-workers', title: 'Live Workers & PDF/OCR Queue', category: 'Workers', target: 'workers' as const },
      { id: 'qa-users', title: 'Users Directory & Policy Debugger', category: 'Users', target: 'users' as const },
      { id: 'qa-plans', title: 'Subscriptions & Plan Entitlements Matrix', category: 'Revenue', target: 'revenue' as const },
      { id: 'qa-caps', title: 'Monthly AI Budget Caps & Settlements', category: 'FinOps', target: 'caps' as const },
      { id: 'qa-prompts', title: 'AI Profiles, 22 Layers & Pre-Prompts', category: 'AI System', target: 'ai_profiles' as const },
      { id: 'qa-traces', title: 'AI Speed (TTFT), Traces & Dry-Run Lab', category: 'AI System', target: 'ai_traces' as const },
      { id: 'qa-models', title: 'Registered Models & V8.3 Candidates', category: 'AI System', target: 'ai_models' as const },
      { id: 'qa-product', title: 'Workspace Modules, FSRS-5 & Website Banners', category: 'Product', target: 'product' as const },
      { id: 'qa-safety', title: 'Master AI Kill Switches (On / Off)', category: 'Safety', target: 'safety' as const },
      { id: 'qa-logs', title: 'Permanent Activity Log & Export CSV', category: 'Safety', target: 'logs' as const },
    ];
    const q = quickQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      item => item.title.toLowerCase().includes(q) || item.category.toLowerCase().includes(q),
    );
  }, [quickQuery]);

  const currentNav = navItems.find(n => n.id === activeRoute) ?? navItems[0];
  const hasSidebar = variantSpec.shellMode === 'sidebar_7' || variantSpec.shellMode === 'sidebar_grouped_9';
  const envLabel = overview.activeConfig.environment;

  const renderTabBar = <T extends string>(
    ariaLabel: string,
    tabs: readonly { readonly id: T; readonly label: string }[],
    current: T,
    onSelect: (id: T) => void,
  ) => (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={
        layoutVariant === 'editorial'
          ? 'flex items-center gap-7 border-b border-white/[0.13] overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
          : 'inline-flex items-center rounded-full border border-white/[0.14] bg-[#050507] p-1.5 gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden max-w-full'
      }
    >
      {tabs.map(t => {
        const selected = current === t.id;
        if (layoutVariant === 'editorial') {
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onSelect(t.id)}
              className={`relative pb-3.5 text-[16px] whitespace-nowrap cursor-pointer ${
                selected ? 'text-white font-bold' : 'text-zinc-400 hover:text-white font-semibold'
              }`}
            >
              {t.label}
              {selected && <span className="absolute left-0 right-0 bottom-0 h-[2px] bg-white" />}
            </button>
          );
        }
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onSelect(t.id)}
            className={`rounded-full px-5 py-2 text-[15px] font-bold whitespace-nowrap cursor-pointer ${
              selected ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
            }`}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );

  // Reusable Search + Env + AI Status + Role cluster for all headers
  const compactUtilityControls = variantSpec.shellMode === 'topnav_1row_5';
  const utilityControlsNode = (
    <div className="flex items-center gap-2 shrink-0">
      <div
        ref={searchBoxRef}
        className={`relative ${compactUtilityControls ? 'hidden 2xl:block w-[220px]' : 'hidden md:block w-[240px] xl:w-[300px]'}`}
      >
        <Search className="w-[17px] h-[17px] text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
        <input
          ref={searchInputRef}
          type="text"
          value={quickQuery}
          onFocus={() => setQuickOpen(true)}
          onChange={e => {
            setQuickQuery(e.target.value);
            setQuickOpen(true);
          }}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              setQuickOpen(false);
              searchInputRef.current?.blur();
            } else if (e.key === 'Enter' && filteredQuick.length > 0) {
              jumpToTarget(filteredQuick[0].target);
            }
          }}
          placeholder="Jump or run action..."
          aria-label="Search Admin Dashboard"
          className="w-full h-10 rounded-full border border-white/[0.15] bg-[#050507] pl-10 pr-12 text-[14.5px] font-medium text-white placeholder:text-zinc-400 focus:border-white/45 focus:outline-none"
        />
        <span className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[12.5px] font-bold text-zinc-400 pointer-events-none">
          ⌘K
        </span>

        {quickOpen && (
          <div className="absolute right-0 mt-2 w-[370px] rounded-2xl border border-white/[0.16] bg-[#050507] overflow-hidden z-50">
            {filteredQuick.length === 0 ? (
              <div className="px-5 py-5 text-[15px] text-zinc-300">No matching commands.</div>
            ) : (
              <div className="divide-y divide-white/[0.08] max-h-80 overflow-y-auto">
                {filteredQuick.map(item => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => jumpToTarget(item.target)}
                    className="w-full px-5 py-3.5 flex items-center justify-between gap-2 text-left hover:bg-white/[0.07] cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-[15px] font-bold text-white truncate">{item.title}</div>
                      <div className="text-[13.5px] font-medium text-zinc-400">{item.category}</div>
                    </div>
                    <ArrowUpRight className="w-4 h-4 text-zinc-300 shrink-0" />
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {compactUtilityControls && (
        <button
          type="button"
          onClick={() => setQuickOpen(prev => !prev)}
          aria-label="Quick search"
          className="2xl:hidden inline-flex items-center gap-1.5 h-10 rounded-full border border-white/[0.15] bg-[#050507] hover:border-white/35 px-3.5 text-[13.5px] font-bold text-zinc-200 cursor-pointer"
        >
          <Search className="w-4 h-4 text-zinc-300" />
          <span>⌘K</span>
        </button>
      )}

      <span className="hidden sm:inline-flex items-center h-10 rounded-full border border-white/[0.15] bg-[#050507] px-3 text-[13px] font-bold uppercase tracking-wider text-zinc-200">
        {envLabel}
      </span>

      <button
        type="button"
        onClick={() => jumpToTarget('safety')}
        className={`inline-flex items-center gap-2 h-10 rounded-full border px-4 text-[14.5px] font-bold cursor-pointer whitespace-nowrap ${
          externalBlocked
            ? 'border-rose-500/40 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
            : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200 hover:bg-emerald-500/25'
        }`}
      >
        <span className={`w-2.5 h-2.5 rounded-full ${externalBlocked ? 'bg-rose-400' : 'bg-emerald-400'}`} />
        <span>{externalBlocked ? 'AI Off' : 'AI On'}</span>
      </button>

      <button
        type="button"
        onClick={() => jumpToTarget('logs')}
        className="inline-flex items-center gap-2 h-10 rounded-full border border-white/[0.15] bg-[#050507] hover:border-white/[0.32] pl-1.5 pr-3.5 cursor-pointer"
      >
        <span className="w-7 h-7 rounded-full bg-white text-black flex items-center justify-center text-xs font-extrabold shrink-0">
          {getInitials(actor.fullName)}
        </span>
        <span className="hidden sm:inline text-[14.5px] font-bold text-white">{overview.actorRole}</span>
      </button>
    </div>
  );

  // Grouped sidebar renderer (Proposal 2) vs Flat 7-Hub sidebar renderer (Proposal 1)
  const renderSidebarNav = () => {
    if (variantSpec.shellMode === 'sidebar_grouped_9' && !sidebarCollapsed) {
      const groups = ['HOME', 'CUSTOMERS & MONEY', 'AI & BACKEND', 'PLATFORM & SAFETY'] as const;
      return (
        <nav aria-label="Admin grouped navigation" className="w-full space-y-5 overflow-y-auto pr-1">
          {groups.map(groupName => {
            const entries = NAV_PROPOSAL_2.filter(e => e.group === groupName);
            return (
              <div key={groupName} className="space-y-1">
                <div className="px-3.5 text-[12px] font-extrabold tracking-[0.08em] text-zinc-400">
                  {groupName}
                </div>
                {entries.map(item => {
                  const Icon = item.icon;
                  const active = activeRoute === item.id;
                  const hasAlert =
                    (item.id === 'safety' && disabledControlsCount > 0) || item.id === 'workers';
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setActiveRoute(item.id)}
                      aria-current={active ? 'page' : undefined}
                      className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-[15.5px] cursor-pointer ${
                        active
                          ? 'bg-white text-black font-extrabold'
                          : 'text-zinc-200 hover:text-white hover:bg-white/[0.07] font-semibold'
                      }`}
                    >
                      <Icon className="w-[19px] h-[19px] shrink-0" strokeWidth={active ? 2.3 : 1.9} />
                      <span className="truncate">{item.label}</span>
                      {hasAlert && <span className="ml-auto w-2 h-2 rounded-full bg-rose-500 shrink-0" />}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </nav>
      );
    }

    return (
      <nav
        aria-label="Admin sidebar navigation"
        className={`flex flex-col gap-1.5 ${sidebarCollapsed ? 'items-center' : 'w-full'}`}
      >
        {navItems.map(item => {
          const Icon = item.icon;
          const active = activeRoute === item.id;
          const hasAlert =
            (item.id === 'safety' && disabledControlsCount > 0) || item.id === 'workers';
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveRoute(item.id)}
              title={sidebarCollapsed ? item.label : undefined}
              aria-label={item.label}
              aria-current={active ? 'page' : undefined}
              className={`relative flex items-center cursor-pointer ${
                sidebarCollapsed
                  ? `w-11 h-11 rounded-xl justify-center ${
                      active ? 'bg-white text-black' : 'text-zinc-300 hover:text-white hover:bg-white/[0.08]'
                    }`
                  : `w-full gap-3 px-3.5 py-2.5 rounded-xl text-[15.5px] ${
                      active
                        ? 'bg-white text-black font-extrabold'
                        : 'text-zinc-200 hover:text-white hover:bg-white/[0.07] font-semibold'
                    }`
              }`}
            >
              <Icon className="w-[19px] h-[19px] shrink-0" strokeWidth={active ? 2.3 : 1.9} />
              {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
              {hasAlert && (
                <span
                  className={
                    sidebarCollapsed
                      ? 'absolute top-2 right-2 w-2 h-2 rounded-full bg-rose-500'
                      : 'ml-auto w-2 h-2 rounded-full bg-rose-500 shrink-0'
                  }
                />
              )}
            </button>
          );
        })}
      </nav>
    );
  };

  return (
    <div
      data-admin-shell="true"
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="h-[100dvh] w-screen bg-[#000000] text-zinc-100 font-jakarta flex flex-col overflow-hidden antialiased selection:bg-white selection:text-black"
    >
      {/* ==================== TOP 3×3 VARIANT SELECTOR BAR (Zero Overlap With Content!) ==================== */}
      <div
        role="region"
        aria-label="Compare 3 structures and 3 UX variants"
        className="shrink-0 z-40 bg-[#050507] border-b border-white/[0.14] px-4 sm:px-6 py-2 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-extrabold uppercase tracking-wider text-zinc-400 mr-1">
            Structure
          </span>
          <div className="inline-flex items-center rounded-full border border-white/[0.14] bg-[#000000] p-0.5 gap-0.5">
            {ADMIN_PROPOSALS.map(p => (
              <button
                key={p.id}
                type="button"
                aria-pressed={proposal === p.id}
                onClick={() => handleSwitchProposal(p.id)}
                className={`rounded-full px-3.5 py-1 text-[13.5px] font-bold whitespace-nowrap cursor-pointer ${
                  proposal === p.id ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <span className="text-[13px] font-extrabold uppercase tracking-wider text-zinc-400 ml-2 mr-1">
            UX
          </span>
          <div className="inline-flex items-center rounded-full border border-white/[0.14] bg-[#000000] p-0.5 gap-0.5">
            {(['A', 'B', 'C'] as const).map(code => {
              const spec = getVariantSpec(proposal, code);
              return (
                <button
                  key={code}
                  type="button"
                  aria-pressed={uxCode === code}
                  onClick={() => setUxCode(code)}
                  className={`rounded-full px-3.5 py-1 text-[13.5px] font-bold whitespace-nowrap cursor-pointer ${
                    uxCode === code ? 'bg-white text-black' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  {spec.shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        <span className="hidden 2xl:inline text-[13.5px] font-medium text-zinc-300 truncate max-w-md">
          {variantSpec.summary}
        </span>
      </div>

      {/* ==================== MAIN SHELL (SIDEBAR OR ZERO-SIDEBAR TOP-NAV) ==================== */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* LEFT SIDEBAR (Proposals 1A/1B and 2A/2B/2C) */}
        {hasSidebar && (
          <aside
            className={`hidden lg:flex shrink-0 flex-col justify-between py-5 border-r border-white/[0.12] bg-[#000000] select-none z-30 ${
              sidebarCollapsed ? 'w-[76px] items-center px-2.5' : 'w-[268px] px-3.5'
            }`}
          >
            <div className={`flex flex-col gap-5 min-h-0 flex-1 ${sidebarCollapsed ? 'items-center' : 'w-full'}`}>
              <div className={`flex items-center ${sidebarCollapsed ? 'justify-center' : 'justify-between px-2'}`}>
                <button
                  type="button"
                  onClick={() => setActiveRoute('overview')}
                  className="flex items-center gap-2.5 cursor-pointer"
                >
                  <span className="w-10 h-10 rounded-xl border border-white/[0.18] bg-[#050507] flex items-center justify-center shrink-0">
                    <Sparkles className="w-5 h-5 text-white" />
                  </span>
                  {!sidebarCollapsed && (
                    <span className="font-extrabold text-[19px] tracking-tight text-white">GetStudy</span>
                  )}
                </button>
                {!sidebarCollapsed && (
                  <button
                    type="button"
                    onClick={() => setSidebarCollapsed(true)}
                    title="Collapse sidebar ([)"
                    aria-label="Collapse sidebar"
                    className="w-8 h-8 rounded-lg hover:bg-white/[0.08] flex items-center justify-center text-zinc-400 hover:text-white cursor-pointer"
                  >
                    <PanelLeftClose className="w-4 h-4" />
                  </button>
                )}
              </div>

              {sidebarCollapsed && (
                <button
                  type="button"
                  onClick={() => setSidebarCollapsed(false)}
                  title="Expand sidebar ([)"
                  aria-label="Expand sidebar"
                  className="w-10 h-10 rounded-xl border border-white/[0.14] hover:bg-white/[0.08] flex items-center justify-center text-zinc-300 hover:text-white cursor-pointer"
                >
                  <PanelLeftOpen className="w-4 h-4" />
                </button>
              )}

              {renderSidebarNav()}
            </div>

            <div className={`pt-4 border-t border-white/[0.10] ${sidebarCollapsed ? '' : 'w-full'}`}>
              <Link
                href="/dashboard"
                aria-label="Back to Workspace"
                title="Back to Workspace"
                className={`flex items-center justify-center gap-2 rounded-xl border border-white/[0.15] hover:bg-white/[0.08] text-zinc-200 hover:text-white font-bold ${
                  sidebarCollapsed ? 'w-11 h-11' : 'w-full py-2.5 px-4 text-[14.5px]'
                }`}
              >
                <ArrowLeft className="w-4 h-4 shrink-0" />
                {!sidebarCollapsed && <span>Back to App</span>}
              </Link>
            </div>
          </aside>
        )}

        {/* Mobile Drawer */}
        {isMobileMenuOpen && (
          <div role="dialog" aria-modal="true" aria-label="Admin navigation" className="lg:hidden fixed inset-0 z-50 flex">
            <div className="fixed inset-0 bg-black/90" onClick={() => setIsMobileMenuOpen(false)} aria-hidden="true" />
            <aside className="relative z-10 w-[280px] max-w-[85vw] h-full bg-[#050507] border-r border-white/[0.14] p-5 flex flex-col justify-between">
              <div className="space-y-5 overflow-y-auto">
                <div className="flex items-center justify-between">
                  <span className="font-extrabold text-xl text-white">GetStudy Admin</span>
                  <button
                    type="button"
                    onClick={() => setIsMobileMenuOpen(false)}
                    aria-label="Close navigation"
                    className="w-10 h-10 rounded-full border border-white/[0.15] flex items-center justify-center text-white"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
                <nav className="space-y-1.5">
                  {navItems.map(item => {
                    const Icon = item.icon;
                    const active = activeRoute === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          setActiveRoute(item.id);
                          setIsMobileMenuOpen(false);
                        }}
                        className={`w-full flex items-center gap-3 px-4 py-3 rounded-xl text-[15.5px] font-bold ${
                          active ? 'bg-white text-black' : 'text-zinc-200 hover:bg-white/[0.07]'
                        }`}
                      >
                        <Icon className="w-5 h-5" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </nav>
              </div>
              <Link
                href="/dashboard"
                className="flex items-center justify-center gap-2 rounded-xl border border-white/[0.15] py-3 text-[15px] font-bold text-white"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Back to App</span>
              </Link>
            </aside>
          </div>
        )}

        {/* ==================== MAIN CANVAS ==================== */}
        <main className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#000000]">
          {/* TOP HEADER (Adapts to Sidebar Breadcrumb | Vercel 2-Tier Top-Nav | Single-Row 5-Hub Top-Nav) */}
          <header className="relative z-20 shrink-0 border-b border-white/[0.12] bg-[#000000]">
            {/* Row 1 */}
            <div className="px-5 sm:px-8 py-3 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => setIsMobileMenuOpen(true)}
                  aria-label="Open navigation"
                  className="lg:hidden w-10 h-10 rounded-xl border border-white/[0.15] bg-[#050507] flex items-center justify-center text-white cursor-pointer"
                >
                  <Menu className="w-5 h-5" />
                </button>

                {/* Proposal 3 (3A/3B/3C): Single-Row 5-Hub Top-Nav — fits 1280px cleanly! */}
                {variantSpec.shellMode === 'topnav_1row_5' ? (
                  <div className="flex items-center gap-4 min-w-0">
                    <button
                      type="button"
                      onClick={() => setActiveRoute('overview')}
                      className="flex items-center gap-2 font-extrabold text-[18px] text-white cursor-pointer shrink-0"
                    >
                      <Sparkles className="w-5 h-5 text-white" />
                      <span>GetStudy</span>
                    </button>
                    <nav aria-label="Primary top navigation" className="hidden lg:flex items-center gap-1">
                      {NAV_PROPOSAL_3.map(item => {
                        const active = activeRoute === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => setActiveRoute(item.id)}
                            className={`rounded-full px-3.5 py-2 text-[14px] font-bold whitespace-nowrap cursor-pointer ${
                              active ? 'bg-white text-black' : 'text-zinc-200 hover:text-white hover:bg-white/[0.08]'
                            }`}
                          >
                            {item.shortLabel}
                          </button>
                        );
                      })}
                    </nav>
                  </div>
                ) : variantSpec.shellMode === 'topnav_2tier' ? (
                  /* Proposal 1C: Vercel 2-Tier Header Row 1 = Brand + Back to App */
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setActiveRoute('overview')}
                      className="flex items-center gap-2.5 font-extrabold text-[19px] text-white cursor-pointer"
                    >
                      <Sparkles className="w-5 h-5 text-white" />
                      <span>GetStudy Admin</span>
                    </button>
                    <Link
                      href="/dashboard"
                      className="hidden sm:inline-flex items-center gap-1.5 rounded-full border border-white/[0.15] px-3.5 py-1 text-[13.5px] font-bold text-zinc-300 hover:text-white"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      <span>App</span>
                    </Link>
                  </div>
                ) : (
                  /* Sidebar Modes (1A, 1B, 2A, 2B, 2C): Crisp Breadcrumb */
                  <div className="flex items-center gap-2 text-[16px] font-semibold min-w-0">
                    <button
                      type="button"
                      onClick={() => setActiveRoute('overview')}
                      className="text-zinc-400 hover:text-white cursor-pointer"
                    >
                      Admin
                    </button>
                    <ChevronRight className="w-4 h-4 text-zinc-600 shrink-0" />
                    <span className="text-white font-bold truncate">{currentNav.label}</span>
                  </div>
                )}
              </div>

              {utilityControlsNode}
            </div>

            {/* Proposal 1C Row 2: Full-width crisp underline navigation for all 7 hubs (Zero wrap at 1280px!) */}
            {variantSpec.shellMode === 'topnav_2tier' && (
              <nav
                aria-label="7-hub navigation bar"
                className="hidden lg:flex items-center gap-6 px-8 border-t border-white/[0.09] bg-[#000000] overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              >
                {NAV_PROPOSAL_1.map(item => {
                  const active = activeRoute === item.id;
                  const hasAlert =
                    (item.id === 'safety' && disabledControlsCount > 0) || item.id === 'workers';
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setActiveRoute(item.id)}
                      className={`relative py-3 text-[15.5px] whitespace-nowrap inline-flex items-center gap-2 cursor-pointer ${
                        active ? 'text-white font-extrabold' : 'text-zinc-300 hover:text-white font-semibold'
                      }`}
                    >
                      <span>{item.label}</span>
                      {hasAlert && <span className="w-2 h-2 rounded-full bg-rose-500" />}
                      {active && <span className="absolute left-0 right-0 bottom-0 h-[2px] bg-white" />}
                    </button>
                  );
                })}
              </nav>
            )}
          </header>

          {/* ==================== SCROLLABLE WORKSPACE ==================== */}
          <div ref={mainScrollRef} className="flex-1 overflow-y-auto px-5 sm:px-8 pt-7 pb-14">
            <div className="mx-auto w-full max-w-[1440px]">
              {/* 1. OVERVIEW (All 3 Proposals) */}
              {activeRoute === 'overview' && (
                <AdminOverviewSection
                  variant={layoutVariant}
                  overview={overview}
                  revisions={revisions}
                  uncertainAttempts={uncertainAttempts}
                  externalBlocked={externalBlocked}
                  ingestionBlocked={ingestionBlocked}
                  onJump={jumpToTarget}
                />
              )}

              {/* 2. USERS (Proposals 1 & 2 = Users & Support; Proposal 3 = Users & Billing 3-tab Hub) */}
              {activeRoute === 'users' &&
                (proposal === '3' ? (
                  <div className="space-y-6">
                    <div>
                      <h1 className="text-[36px] sm:text-[40px] font-extrabold tracking-[-0.03em] text-white leading-tight">
                        Users &amp; Billing
                      </h1>
                      <p className="text-[16px] font-medium text-zinc-300 mt-1.5">
                        Student directory, policy debugger, subscriptions, plan entitlements, and retention growth.
                      </p>
                    </div>
                    {renderTabBar(
                      'Users and billing tabs',
                      [
                        { id: 'users', label: 'Users & Support' },
                        { id: 'subscriptions', label: 'Subscriptions & Plans' },
                        { id: 'growth', label: 'Growth & Retention' },
                      ],
                      p3UsersBillingTab,
                      setP3UsersBillingTab,
                    )}

                    {p3UsersBillingTab === 'users' && (
                      <AdminUsersSection
                        variant={layoutVariant}
                        hideHeader
                        activeTab={usersTab}
                        onChangeTab={setUsersTab}
                        actorRole={overview.actorRole}
                        actorId={actor.id}
                        actorEmail={actor.email}
                        actorName={actor.fullName}
                        fetchedAtUtc={overview.fetchedAtUtc}
                      />
                    )}
                    {p3UsersBillingTab === 'subscriptions' && (
                      <AdminRevenueFinOpsSection
                        variant={layoutVariant}
                        hideHeader
                        activeTab="subscriptions"
                        showGrowthTab={false}
                        actorRole={overview.actorRole}
                        fetchedAtUtc={overview.fetchedAtUtc}
                        endpoints={overview.endpoints}
                        budget={overview.budget}
                        uncertainAttempts={uncertainAttempts}
                        analyticsSummary={analyticsSummary}
                        externalBlocked={externalBlocked}
                        timeframe={timeframe}
                        onChangeTimeframe={setTimeframe}
                      />
                    )}
                    {p3UsersBillingTab === 'growth' && (
                      <AdminRevenueFinOpsSection
                        variant={layoutVariant}
                        hideHeader
                        activeTab="growth"
                        actorRole={overview.actorRole}
                        fetchedAtUtc={overview.fetchedAtUtc}
                        endpoints={overview.endpoints}
                        budget={overview.budget}
                        uncertainAttempts={uncertainAttempts}
                        analyticsSummary={analyticsSummary}
                        externalBlocked={externalBlocked}
                        timeframe={timeframe}
                        onChangeTimeframe={setTimeframe}
                      />
                    )}
                  </div>
                ) : (
                  <AdminUsersSection
                    variant={layoutVariant}
                    activeTab={usersTab}
                    onChangeTab={setUsersTab}
                    actorRole={overview.actorRole}
                    actorId={actor.id}
                    actorEmail={actor.email}
                    actorName={actor.fullName}
                    fetchedAtUtc={overview.fetchedAtUtc}
                  />
                ))}

              {/* 3. REVENUE & FINOPS (Proposals 1 & 2) */}
              {activeRoute === 'revenue' && (
                <AdminRevenueFinOpsSection
                  variant={layoutVariant}
                  activeTab={revenueTab}
                  onChangeTab={setRevenueTab}
                  showGrowthTab={proposal === '1'}
                  actorRole={overview.actorRole}
                  fetchedAtUtc={overview.fetchedAtUtc}
                  endpoints={overview.endpoints}
                  budget={overview.budget}
                  uncertainAttempts={uncertainAttempts}
                  analyticsSummary={analyticsSummary}
                  externalBlocked={externalBlocked}
                  timeframe={timeframe}
                  onChangeTimeframe={setTimeframe}
                />
              )}

              {/* 4. STANDALONE GROWTH & ANALYTICS (Proposal 2 Page 4) */}
              {activeRoute === 'growth' && (
                <div className="space-y-6">
                  <div>
                    <h1 className="text-[36px] sm:text-[40px] font-extrabold tracking-[-0.03em] text-white leading-tight">
                      Growth &amp; Analytics
                    </h1>
                    <p className="text-[16px] font-medium text-zinc-300 mt-1.5">
                      New signups, active students, onboarding conversion funnel, feature adoption, and at-risk retention.
                    </p>
                  </div>
                  <AdminGrowthSection
                    variant={layoutVariant}
                    timeframe={timeframe}
                    onChangeTimeframe={setTimeframe}
                  />
                </div>
              )}

              {/* 5. AI SYSTEM (Proposal 1 = 3 tabs, Proposal 2 = AI Studio 3 tabs, Proposal 3 = AI & FinOps 4 tabs) */}
              {activeRoute === 'ai_system' && (
                <div className="space-y-6">
                  <div>
                    <h1 className="text-[36px] sm:text-[40px] font-extrabold tracking-[-0.03em] text-white leading-tight">
                      {proposal === '3' ? 'AI & FinOps' : proposal === '2' ? 'AI Studio' : 'AI System'}
                    </h1>
                    <p className="text-[16px] font-medium text-zinc-300 mt-1.5">
                      Configure AI profiles, 22 layers &amp; pre-prompts, models, releases, traces, and spend caps.
                    </p>
                  </div>

                  {renderTabBar(
                    'AI System tabs',
                    proposal === '2'
                      ? [
                          { id: 'profiles', label: 'Profiles & Prompts' },
                          { id: 'models', label: `Models (${overview.endpoints.length})` },
                          { id: 'releases', label: `Releases (${revisions.length})` },
                        ]
                      : proposal === '3'
                        ? [
                            { id: 'profiles', label: 'Profiles & Prompts' },
                            { id: 'models', label: `Models (${overview.endpoints.length})` },
                            { id: 'releases', label: `Releases (${revisions.length})` },
                            { id: 'traces', label: 'Speed, Traces & Lab' },
                            { id: 'finops', label: 'Spend, Caps & Margin' },
                          ]
                        : [
                            { id: 'profiles', label: 'Profiles & Prompts' },
                            { id: 'models', label: `Models (${overview.endpoints.length})` },
                            { id: 'releases', label: `Releases (${revisions.length})` },
                            { id: 'traces', label: 'Speed, Traces & Lab' },
                          ],
                    aiTab,
                    setAiTab,
                  )}

                  {aiTab === 'profiles' && (
                    <AiStudioProfilesClient
                      variant={layoutVariant}
                      actorRole={overview.actorRole}
                      environment={overview.activeConfig.environment}
                      fetchedAtUtc={overview.fetchedAtUtc}
                      endpoints={overview.endpoints}
                      revisions={revisions}
                      externalBlocked={externalBlocked}
                      initialEditRevisionId={editTargetRevisionId}
                      onClearEditTarget={() => setEditTargetRevisionId(undefined)}
                      onSavedDraft={revId => {
                        setReviewTargetRevisionId(revId);
                        setAiTab('releases');
                      }}
                    />
                  )}

                  {aiTab === 'models' && (
                    <AiStudioOperationsClient
                      view="models"
                      variant={layoutVariant}
                      actorRole={overview.actorRole}
                      fetchedAtUtc={overview.fetchedAtUtc}
                      endpoints={overview.endpoints}
                      budget={overview.budget}
                      uncertainAttempts={uncertainAttempts}
                      externalBlocked={externalBlocked}
                    />
                  )}

                  {aiTab === 'releases' && (
                    <AiStudioGovernanceClient
                      variant={layoutVariant}
                      actorRole={overview.actorRole}
                      environment={overview.activeConfig.environment}
                      activeGeneration={overview.activeConfig.generation}
                      revisions={revisions}
                      endpoints={overview.endpoints}
                      initialSelectedRevisionId={reviewTargetRevisionId}
                      onEditRevision={revId => {
                        setEditTargetRevisionId(revId);
                        setAiTab('profiles');
                      }}
                    />
                  )}

                  {aiTab === 'traces' && <AdminAiTracesSection variant={layoutVariant} hideHeader />}

                  {aiTab === 'finops' && (
                    <div className="space-y-8">
                      <AiStudioAnalyticsClient
                        view="summary"
                        variant={layoutVariant}
                        actorRole={overview.actorRole}
                        initialSummary={analyticsSummary}
                        fetchedAtUtc={overview.fetchedAtUtc}
                      />
                      <AiStudioOperationsClient
                        view="budgets"
                        variant={layoutVariant}
                        actorRole={overview.actorRole}
                        fetchedAtUtc={overview.fetchedAtUtc}
                        endpoints={overview.endpoints}
                        budget={overview.budget}
                        uncertainAttempts={uncertainAttempts}
                        externalBlocked={externalBlocked}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* 6. STANDALONE AI SPEED & TRACES (Proposal 2 Page 6) */}
              {activeRoute === 'ai_traces' && <AdminAiTracesSection variant={layoutVariant} />}

              {/* 7. WORKERS, STORAGE & BACKEND (All 3 Proposals) */}
              {activeRoute === 'workers' && (
                <AdminWorkersBackendSection
                  variant={layoutVariant}
                  title={currentNav.label}
                  activeTab={workersTab}
                  onChangeTab={setWorkersTab}
                  ingestionBlocked={ingestionBlocked}
                  environment={overview.activeConfig.environment}
                  openRouterSlots={overview.budget.reservedMicroUsd > 0 ? 1 : 0}
                  onOpenSafety={() => jumpToTarget('safety')}
                />
              )}

              {/* 8. PRODUCT & WEBSITE (Proposal 1 & 2 = Product & Website; Proposal 3 = Product & Safety 3-tab hub) */}
              {activeRoute === 'product' &&
                (proposal === '3' ? (
                  <div className="space-y-6">
                    <div>
                      <h1 className="text-[36px] sm:text-[40px] font-extrabold tracking-[-0.03em] text-white leading-tight">
                        Product &amp; Safety
                      </h1>
                      <p className="text-[16px] font-medium text-zinc-300 mt-1.5">
                        Student modules, public website banners, master kill switches, admin alerts, and activity log.
                      </p>
                    </div>
                    {renderTabBar(
                      'Product and safety tabs',
                      [
                        { id: 'product', label: 'App & Website' },
                        { id: 'safety', label: `Kill Switches (${disabledControlsCount} Off)` },
                        { id: 'team_logs', label: 'Team, Alerts & Logs' },
                      ],
                      p3ProductSafetyTab,
                      setP3ProductSafetyTab,
                    )}

                    {p3ProductSafetyTab === 'product' && (
                      <AdminProductWebsiteSection
                        variant={layoutVariant}
                        hideHeader
                        activeTab={productTab}
                        onChangeTab={setProductTab}
                      />
                    )}
                    {p3ProductSafetyTab === 'safety' && (
                      <AiStudioControlsClient
                        view="safety"
                        safetySection="switches"
                        variant={layoutVariant}
                        actorRole={overview.actorRole}
                        environment={overview.activeConfig.environment}
                        fetchedAtUtc={overview.fetchedAtUtc}
                        activeGeneration={overview.activeConfig.generation}
                        emergencyControls={overview.emergencyControls}
                        revisions={revisions}
                        endpoints={overview.endpoints}
                        recentAudit={overview.recentAudit}
                      />
                    )}
                    {p3ProductSafetyTab === 'team_logs' && (
                      <div className="space-y-8">
                        <AdminTeamSettingsSection
                          variant={layoutVariant}
                          actorEmail={actor.email}
                          actorName={actor.fullName}
                          actorRole={overview.actorRole}
                          environment={overview.activeConfig.environment}
                        />
                        <AiStudioControlsClient
                          view="safety"
                          safetySection="logs"
                          variant={layoutVariant}
                          actorRole={overview.actorRole}
                          environment={overview.activeConfig.environment}
                          fetchedAtUtc={overview.fetchedAtUtc}
                          activeGeneration={overview.activeConfig.generation}
                          emergencyControls={overview.emergencyControls}
                          revisions={revisions}
                          endpoints={overview.endpoints}
                          recentAudit={overview.recentAudit}
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <AdminProductWebsiteSection
                    variant={layoutVariant}
                    activeTab={productTab}
                    onChangeTab={setProductTab}
                  />
                ))}

              {/* 9. SAFETY & TEAM (Proposals 1 & 2) */}
              {activeRoute === 'safety' && (
                <div className="space-y-6">
                  <div>
                    <h1 className="text-[36px] sm:text-[40px] font-extrabold tracking-[-0.03em] text-white leading-tight">
                      Safety &amp; Team
                    </h1>
                    <p className="text-[16px] font-medium text-zinc-300 mt-1.5">
                      Master On/Off kill switches, automated alert rules, abuse guardrails, and permanent activity logs.
                    </p>
                  </div>

                  {renderTabBar(
                    'Safety and team tabs',
                    [
                      {
                        id: 'switches',
                        label: `Kill Switches${disabledControlsCount > 0 ? ` (${disabledControlsCount} Off)` : ''}`,
                      },
                      { id: 'team', label: 'Team, Alerts & Abuse' },
                      { id: 'logs', label: `Activity Log (${overview.recentAudit.length})` },
                    ],
                    safetyTab,
                    setSafetyTab,
                  )}

                  {(safetyTab === 'switches' || safetyTab === 'logs') && (
                    <AiStudioControlsClient
                      view="safety"
                      safetySection={safetyTab}
                      variant={layoutVariant}
                      actorRole={overview.actorRole}
                      environment={overview.activeConfig.environment}
                      fetchedAtUtc={overview.fetchedAtUtc}
                      activeGeneration={overview.activeConfig.generation}
                      emergencyControls={overview.emergencyControls}
                      revisions={revisions}
                      endpoints={overview.endpoints}
                      recentAudit={overview.recentAudit}
                    />
                  )}

                  {safetyTab === 'team' && (
                    <AdminTeamSettingsSection
                      variant={layoutVariant}
                      actorEmail={actor.email}
                      actorName={actor.fullName}
                      actorRole={overview.actorRole}
                      environment={overview.activeConfig.environment}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}

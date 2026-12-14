'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  ChevronRight,
  Cpu,
  LayoutGrid,
  Menu,
  ShieldAlert,
  Wallet,
  X,
  type LucideIcon,
} from 'lucide-react';
import { canRolePerform } from '@/lib/ai/studio';
import { AiStudioControlsClient } from './AiStudioControlsClient';
import { AiStudioOperationsClient } from './AiStudioOperationsClient';
import { AiStudioGovernanceClient } from './AiStudioGovernanceClient';
import { AiStudioAnalyticsClient, type StudioAnalyticsSummary } from './AiStudioAnalyticsClient';
import { ModelProviderBadge } from './ModelProviderIcon';
import {
  formatMicroUsd,
  normalizeStudioConfig,
  type AdminOverviewPayload,
  type AiStudioSectionId,
  type ModelsRoutingSubTab,
  type SpendUsageSubTab,
  type StudioRevisionItem,
  type StudioUncertainAttemptItem,
} from './aiStudioTypes';

interface AiStudioShellClientProps {
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly analyticsSummary: StudioAnalyticsSummary | null;
}

interface HubItem {
  readonly id: AiStudioSectionId;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly heading: string;
  readonly subtitle: string;
}

const HUB_ITEMS: readonly HubItem[] = [
  {
    id: 'overview',
    label: 'Overview',
    icon: LayoutGrid,
    heading: 'AI Studio Overview',
    subtitle: 'Live release, budget cap, approved models, and safety switches.',
  },
  {
    id: 'models_routing',
    label: 'Models & Routing',
    icon: Cpu,
    heading: 'Models & Routing',
    subtitle: 'Manage models, assign tutor routing, and approve releases in one place.',
  },
  {
    id: 'spend_usage',
    label: 'Spend & Usage',
    icon: Wallet,
    heading: 'Spend & Usage',
    subtitle: 'Track AI costs, set monthly caps, and manage account limits.',
  },
  {
    id: 'safety',
    label: 'Safety & Audit',
    icon: ShieldAlert,
    heading: 'Safety & Audit',
    subtitle: 'Emergency stop switches and permanent admin activity log.',
  },
];

function humanControlTitle(controlKey: string): string {
  switch (controlKey) {
    case 'global_ai_disabled':
      return 'Global AI';
    case 'external_inference_disabled':
      return 'External AI Models';
    case 'ingestion_disabled':
      return 'Document Indexing';
    default:
      return controlKey;
  }
}

export function AiStudioShellClient({
  overview,
  revisions,
  uncertainAttempts,
  analyticsSummary,
}: AiStudioShellClientProps) {
  const [activeHub, setActiveHub] = useState<AiStudioSectionId>('overview');
  const [modelsTab, setModelsTab] = useState<ModelsRoutingSubTab>('models');
  const [spendTab, setSpendTab] = useState<SpendUsageSubTab>('summary');
  const [reviewTargetRevisionId, setReviewTargetRevisionId] = useState<string | undefined>(undefined);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  const mobileCloseButtonRef = useRef<HTMLButtonElement>(null);

  const canReadAccounts = canRolePerform(overview.actorRole, 'ai.usage.account.read');

  useEffect(() => {
    if (!isMobileMenuOpen) return;
    mobileCloseButtonRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsMobileMenuOpen(false);
        mobileMenuButtonRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isMobileMenuOpen]);

  const currentHub = HUB_ITEMS.find(item => item.id === activeHub) ?? HUB_ITEMS[0];
  const approvedEndpoints = overview.endpoints.filter(e => e.approvalStatus === 'approved');
  const activeRevision = overview.activeConfig.activeRevisionId
    ? revisions.find(r => r.revisionId === overview.activeConfig.activeRevisionId) ?? null
    : null;
  const activeRouting = activeRevision ? normalizeStudioConfig(activeRevision.configJson).routing : null;
  const disabledControlsCount = overview.emergencyControls.filter(c => c.disabled).length;
  const externalBlocked = overview.emergencyControls.some(
    c => (c.controlKey === 'external_inference_disabled' || c.controlKey === 'global_ai_disabled') && c.disabled,
  );

  function navigateTo(
    hub: AiStudioSectionId,
    opts?: { modelsTab?: ModelsRoutingSubTab; spendTab?: SpendUsageSubTab; revisionId?: string },
  ) {
    setActiveHub(hub);
    if (opts?.modelsTab) setModelsTab(opts.modelsTab);
    if (opts?.spendTab) setSpendTab(opts.spendTab);
    if (opts?.revisionId) setReviewTargetRevisionId(opts.revisionId);
    setIsMobileMenuOpen(false);
  }

  function getHubBadge(id: AiStudioSectionId): { count: number; tone: 'neutral' | 'red' | 'green' } | null {
    switch (id) {
      case 'models_routing':
        return overview.endpoints.length > 0
          ? { count: overview.endpoints.length, tone: approvedEndpoints.length > 0 ? 'green' : 'neutral' }
          : null;
      case 'spend_usage':
        return uncertainAttempts.length > 0 ? { count: uncertainAttempts.length, tone: 'red' } : null;
      case 'safety':
        return disabledControlsCount > 0 ? { count: disabledControlsCount, tone: 'red' } : null;
      default:
        return null;
    }
  }

  const renderSidebarContent = (isMobile = false) => (
    <div className="flex flex-col h-full justify-between gap-5 select-none">
      <div className="flex flex-col gap-6 min-h-0 flex-1">
        {/* Brand Header */}
        <div className="px-2 pt-1 flex items-center justify-between text-white shrink-0">
          <button
            type="button"
            onClick={() => navigateTo('overview')}
            className="flex items-center gap-2.5 group cursor-pointer text-left"
            aria-label="AI Studio Overview"
          >
            <span className="font-extrabold text-2xl tracking-tight text-white">GetStudy</span>
            <span className="rounded-lg bg-white/[0.08] border border-white/[0.14] px-2 py-0.5 text-xs font-bold uppercase tracking-wider text-zinc-200">
              AI Studio
            </span>
          </button>
          {isMobile && (
            <button
              ref={mobileCloseButtonRef}
              type="button"
              onClick={() => {
                setIsMobileMenuOpen(false);
                mobileMenuButtonRef.current?.focus();
              }}
              aria-label="Close AI Studio navigation"
              className="w-10 h-10 rounded-xl flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Clean 4-Hub Navigation */}
        <nav aria-label="AI Studio navigation" className="flex-1 overflow-y-auto space-y-2 pr-1 scrollbar-hide">
          {HUB_ITEMS.map(item => {
            const Icon = item.icon;
            const isActive = activeHub === item.id;
            const badge = getHubBadge(item.id);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTo(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex items-center gap-3.5 min-h-[50px] px-4 py-3 rounded-xl border transition-colors text-base text-left w-full group cursor-pointer ${
                  isActive
                    ? 'bg-white/[0.08] border-white/[0.16] text-white font-bold'
                    : 'border-transparent text-zinc-300 hover:text-white hover:bg-white/[0.04] font-semibold'
                }`}
              >
                <Icon
                  className={`w-5 h-5 shrink-0 transition-colors ${
                    isActive ? 'text-white' : 'text-zinc-400 group-hover:text-zinc-100'
                  }`}
                />
                <span className="flex-1 truncate">{item.label}</span>
                {badge && (
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-xs font-bold tabular-nums border ${
                      badge.tone === 'red'
                        ? 'bg-red-500/15 text-red-300 border-red-500/35'
                        : badge.tone === 'green'
                          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                          : 'bg-white/[0.08] text-zinc-200 border-white/[0.12]'
                    }`}
                  >
                    {badge.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Footer Return to Workspace */}
      <div className="rounded-xl border border-white/[0.12] bg-[#000000] p-4 space-y-3 shrink-0">
        <div className="flex items-center justify-between text-sm">
          <span className="text-zinc-400 font-medium">Environment</span>
          <span className="font-semibold text-white capitalize">{overview.activeConfig.environment}</span>
        </div>
        <Link
          href="/dashboard"
          className="flex items-center justify-center gap-2 w-full rounded-xl border border-white/[0.14] bg-white/[0.05] hover:bg-white/[0.10] px-3.5 py-2.5 text-sm font-bold text-white transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Workspace</span>
        </Link>
      </div>
    </div>
  );

  return (
    <div
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="h-[100dvh] w-screen bg-black text-zinc-100 font-jakarta flex flex-col lg:flex-row p-0 sm:p-2 lg:p-3 gap-0 lg:gap-3 antialiased overflow-hidden selection:bg-white selection:text-black"
    >
      {/* Mobile Header Bar */}
      <div className="lg:hidden flex items-center justify-between px-4 py-3.5 bg-[#000000] border-b border-white/[0.12] shrink-0 z-30">
        <div className="flex items-center gap-3 min-w-0">
          <button
            ref={mobileMenuButtonRef}
            type="button"
            onClick={() => setIsMobileMenuOpen(true)}
            aria-label="Open AI Studio navigation"
            aria-expanded={isMobileMenuOpen}
            className="w-10 h-10 rounded-xl border border-white/[0.14] bg-white/[0.06] flex items-center justify-center text-white cursor-pointer"
          >
            <Menu className="w-5 h-5" />
          </button>
          <span className="font-bold text-lg text-white truncate">{currentHub.label}</span>
        </div>
        <span className="rounded-full border border-white/[0.14] bg-white/[0.08] px-3 py-1 text-xs font-bold text-zinc-100">
          {overview.actorRole}
        </span>
      </div>

      {/* Mobile Navigation Drawer */}
      {isMobileMenuOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="AI Studio navigation"
          className="lg:hidden fixed inset-0 z-50 flex"
        >
          <div
            className="fixed inset-0 bg-black/80"
            onClick={() => {
              setIsMobileMenuOpen(false);
              mobileMenuButtonRef.current?.focus();
            }}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[280px] max-w-[85vw] h-full bg-[#050507] border-r border-white/[0.14] p-4 flex flex-col">
            {renderSidebarContent(true)}
          </aside>
        </div>
      )}

      {/* Desktop Left Sidebar */}
      <aside className="hidden lg:flex w-[272px] shrink-0 rounded-2xl border border-white/[0.14] bg-[#050507] p-4 flex-col overflow-hidden">
        {renderSidebarContent(false)}
      </aside>

      {/* Main Content Frame */}
      <main className="flex-1 flex flex-col min-w-0 rounded-none sm:rounded-2xl border-0 sm:border border-white/[0.14] bg-black relative overflow-hidden">
        {/* Clean Pinned Top Header */}
        <header className="px-5 sm:px-8 pt-6 pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.10] bg-black sticky top-0 z-20">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight leading-tight">
              {currentHub.heading}
            </h1>
            <p className="mt-1.5 text-sm sm:text-[15px] font-medium text-zinc-400">
              {currentHub.subtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-sm font-bold ${
                externalBlocked
                  ? 'border-red-500/40 bg-red-500/15 text-red-300'
                  : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${externalBlocked ? 'bg-red-400' : 'bg-emerald-400'}`}
                aria-hidden="true"
              />
              <span>{externalBlocked ? 'External AI Blocked' : 'External AI Live'}</span>
            </span>

            <span className="inline-flex items-center rounded-full border border-white/[0.16] bg-[#050507] px-3.5 py-1.5 text-sm font-bold text-zinc-100">
              {overview.actorRole}
            </span>
          </div>
        </header>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto px-5 sm:px-8 py-7 pb-16">
          <div className="mx-auto max-w-5xl space-y-8">
            {/* ==================== HUB 1: OVERVIEW ==================== */}
            {activeHub === 'overview' && (
              <>
                <section aria-label="Key AI status" className="grid gap-5 md:grid-cols-3">
                  <button
                    type="button"
                    onClick={() => navigateTo('models_routing', { modelsTab: 'routing' })}
                    className={`w-full text-left rounded-2xl border p-6 flex flex-col justify-between transition-colors cursor-pointer group min-h-[164px] bg-[#050507] ${
                      overview.activeConfig.versionNumber !== null
                        ? 'border-emerald-500/40 hover:border-emerald-400/70'
                        : 'border-white/[0.16] hover:border-white/35'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold text-zinc-300">Active Release</span>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                          overview.activeConfig.versionNumber !== null
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-white/[0.08] text-zinc-300'
                        }`}
                      >
                        {overview.activeConfig.versionNumber !== null ? 'Live' : 'Local Only'}
                      </span>
                    </div>
                    <div className="my-4">
                      <div className="text-2xl font-extrabold text-white tracking-tight">
                        {overview.activeConfig.versionNumber !== null
                          ? `Version ${overview.activeConfig.versionNumber}`
                          : 'Not configured'}
                      </div>
                      <div className="mt-1 text-sm text-zinc-400 truncate">
                        {activeRouting?.routineTutorEndpointId
                          ? `${activeRouting.routineTutorEndpointId}${
                              activeRouting.routineTutorBackupEndpointId
                                ? ` → ${activeRouting.routineTutorBackupEndpointId}`
                                : ''
                            }`
                          : `${revisions.length} saved revision${revisions.length === 1 ? '' : 's'}`}
                      </div>
                    </div>
                    <div className="flex items-center justify-between pt-3 border-t border-white/[0.08] text-sm font-bold text-zinc-200 group-hover:text-white">
                      <span>Configure Routing</span>
                      <ChevronRight className="w-4 h-4" />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => navigateTo('spend_usage', { spendTab: 'budgets' })}
                    className={`w-full text-left rounded-2xl border p-6 flex flex-col justify-between transition-colors cursor-pointer group min-h-[164px] bg-[#050507] ${
                      overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                        ? 'border-emerald-500/40 hover:border-emerald-400/70'
                        : 'border-white/[0.16] hover:border-white/35'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold text-zinc-300">
                        Budget ({overview.budget.periodKeyUtc})
                      </span>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                          overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-red-500/15 text-red-300'
                        }`}
                      >
                        {overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                          ? 'Active'
                          : '$0 Cap'}
                      </span>
                    </div>
                    <div className="my-4">
                      <div className="text-2xl font-extrabold text-white tracking-tight tabular-nums">
                        {overview.budget.policyConfigured
                          ? formatMicroUsd(overview.budget.globalCapMicroUsd)
                          : '$0.00'}
                      </div>
                      <div className="mt-1 text-sm text-zinc-400 tabular-nums">
                        {overview.budget.policyConfigured
                          ? `Spent & pending: ${formatMicroUsd(overview.budget.totalExposureMicroUsd)}`
                          : 'Not configured ($0.000000)'}
                      </div>
                    </div>
                    <div className="flex items-center justify-between pt-3 border-t border-white/[0.08] text-sm font-bold text-zinc-200 group-hover:text-white">
                      <span>Manage Budgets</span>
                      <ChevronRight className="w-4 h-4" />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => navigateTo('models_routing', { modelsTab: 'models' })}
                    className={`w-full text-left rounded-2xl border p-6 flex flex-col justify-between transition-colors cursor-pointer group min-h-[164px] bg-[#050507] ${
                      approvedEndpoints.length > 0
                        ? 'border-emerald-500/40 hover:border-emerald-400/70'
                        : 'border-white/[0.16] hover:border-white/35'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-bold text-zinc-300">Approved Models</span>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                          approvedEndpoints.length > 0
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-white/[0.08] text-zinc-300'
                        }`}
                      >
                        {approvedEndpoints.length > 0 ? 'Ready' : 'None Active'}
                      </span>
                    </div>
                    <div className="my-4 flex items-center gap-3.5">
                      <ModelProviderBadge
                        provider={approvedEndpoints[0]?.provider ?? overview.endpoints[0]?.provider}
                        modelRevision={approvedEndpoints[0]?.modelRevision ?? overview.endpoints[0]?.modelRevision}
                      />
                      <div>
                        <div className="text-2xl font-extrabold text-white tracking-tight tabular-nums">
                          {approvedEndpoints.length} active
                        </div>
                        <div className="mt-0.5 text-sm text-zinc-400">
                          {overview.endpoints.length} total registered
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center justify-between pt-3 border-t border-white/[0.08] text-sm font-bold text-zinc-200 group-hover:text-white">
                      <span>Open Models</span>
                      <ChevronRight className="w-4 h-4" />
                    </div>
                  </button>
                </section>

                {/* Safety Switches Summary Block */}
                <section
                  aria-labelledby="overview-switches-heading"
                  className={`rounded-2xl bg-[#050507] border overflow-hidden ${
                    disabledControlsCount > 0 ? 'border-red-500/40' : 'border-emerald-500/35'
                  }`}
                >
                  <div
                    className={`px-6 py-4 bg-[#000000] border-b flex flex-wrap items-center justify-between gap-3 ${
                      disabledControlsCount > 0 ? 'border-red-500/25' : 'border-emerald-500/25'
                    }`}
                  >
                    <h2
                      id="overview-switches-heading"
                      className={`text-base font-extrabold uppercase tracking-[0.06em] ${
                        disabledControlsCount > 0 ? 'text-red-400' : 'text-emerald-400'
                      }`}
                    >
                      {disabledControlsCount > 0
                        ? `Safety Switches · ${disabledControlsCount} Blocked`
                        : 'Safety Switches · All Active'}
                    </h2>
                    <button
                      type="button"
                      onClick={() => navigateTo('safety')}
                      className="rounded-full bg-white hover:bg-zinc-200 px-4 py-1.5 text-sm font-bold text-black transition-colors cursor-pointer"
                    >
                      Manage Switches
                    </button>
                  </div>

                  <div className="divide-y divide-white/[0.08]">
                    {overview.emergencyControls.map(ctrl => (
                      <div
                        key={ctrl.controlKey}
                        className="px-6 py-4 flex flex-wrap items-center justify-between gap-4"
                      >
                        <div>
                          <p className="text-base font-bold text-white">
                            {humanControlTitle(ctrl.controlKey)}
                          </p>
                          <p className="mt-0.5 text-sm text-zinc-400">{ctrl.reason}</p>
                        </div>
                        <span
                          className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1 text-sm font-bold shrink-0 ${
                            ctrl.disabled
                              ? 'border-red-500/40 bg-red-500/15 text-red-300'
                              : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                          }`}
                        >
                          <span
                            className={`w-2 h-2 rounded-full ${ctrl.disabled ? 'bg-red-400' : 'bg-emerald-400'}`}
                            aria-hidden="true"
                          />
                          {ctrl.disabled ? 'DISABLED (BLOCKED)' : 'ENABLED'}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>

                {/* Recent Activity Summary Block */}
                <section
                  aria-labelledby="overview-activity-heading"
                  className="rounded-2xl bg-[#050507] border border-white/[0.16] overflow-hidden"
                >
                  <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.12] flex flex-wrap items-center justify-between gap-3">
                    <h2
                      id="overview-activity-heading"
                      className="text-base font-extrabold uppercase tracking-[0.06em] text-white"
                    >
                      Recent Activity
                    </h2>
                    <button
                      type="button"
                      onClick={() => navigateTo('safety')}
                      className="rounded-xl border border-white/[0.16] bg-white/[0.05] hover:bg-white/[0.10] px-3.5 py-1.5 text-sm font-semibold text-white transition-colors cursor-pointer"
                    >
                      View Full Log
                    </button>
                  </div>

                  {overview.recentAudit.length === 0 ? (
                    <p className="px-6 py-6 text-base text-zinc-400">
                      No administrative changes recorded yet.
                    </p>
                  ) : (
                    <div className="divide-y divide-white/[0.08]">
                      {overview.recentAudit.slice(0, 5).map(ev => (
                        <div
                          key={ev.eventId}
                          className="px-6 py-4 flex flex-wrap items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
                        >
                          <div className="min-w-0">
                            <p className="text-[15px] font-bold text-white">
                              {ev.action}
                              <span className="ml-2.5 rounded-full bg-white/[0.08] px-2.5 py-0.5 text-xs font-semibold text-zinc-200">
                                {ev.actorRole}
                              </span>
                            </p>
                            <p className="mt-1 text-sm text-zinc-400">{ev.reason}</p>
                          </div>
                          <span className="font-mono text-xs text-zinc-400 shrink-0 tabular-nums">
                            {ev.createdAt.replace('T', ' ').slice(0, 19)} UTC
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            )}

            {/* ==================== HUB 2: MODELS & ROUTING ==================== */}
            {activeHub === 'models_routing' && (
              <>
                {/* TasksView-style Clean Underline Sub-Tabs */}
                <div className="border-b border-white/[0.10]" role="tablist" aria-label="Models and routing tabs">
                  <div className="flex items-center gap-8 sm:gap-10 overflow-x-auto scrollbar-hide">
                    {(
                      [
                        { id: 'models', label: 'Models', count: overview.endpoints.length, accent: 'text-emerald-400', bar: 'bg-emerald-400' },
                        { id: 'routing', label: 'Routing & Drafts', count: revisions.length, accent: 'text-white', bar: 'bg-white' },
                        { id: 'review', label: 'Release Review', count: null, accent: 'text-amber-300', bar: 'bg-amber-400' },
                      ] as const
                    ).map(tab => {
                      const isActive = modelsTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          onClick={() => setModelsTab(tab.id)}
                          className={`relative flex items-baseline gap-2.5 pt-1 pb-4 text-[17px] sm:text-[18px] tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isActive ? `${tab.accent} font-bold` : 'text-zinc-400 hover:text-zinc-100 font-medium'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {tab.count !== null && (
                            <span className="text-[15px] font-bold tabular-nums opacity-80">{tab.count}</span>
                          )}
                          <span
                            className={`absolute left-0 right-0 -bottom-[1px] h-[2.5px] rounded-full transition-opacity ${
                              isActive ? `${tab.bar} opacity-100` : 'opacity-0'
                            }`}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>

                {modelsTab === 'models' && (
                  <AiStudioOperationsClient
                    view="models"
                    actorRole={overview.actorRole}
                    fetchedAtUtc={overview.fetchedAtUtc}
                    endpoints={overview.endpoints}
                    budget={overview.budget}
                    uncertainAttempts={uncertainAttempts}
                  />
                )}

                {modelsTab === 'routing' && (
                  <AiStudioControlsClient
                    view="routing"
                    actorRole={overview.actorRole}
                    environment={overview.activeConfig.environment}
                    fetchedAtUtc={overview.fetchedAtUtc}
                    activeGeneration={overview.activeConfig.generation}
                    emergencyControls={overview.emergencyControls}
                    revisions={revisions}
                    endpoints={overview.endpoints}
                    recentAudit={overview.recentAudit}
                    onInspectRevision={revId =>
                      navigateTo('models_routing', { modelsTab: 'review', revisionId: revId })
                    }
                  />
                )}

                {modelsTab === 'review' && (
                  <AiStudioGovernanceClient
                    actorRole={overview.actorRole}
                    activeGeneration={overview.activeConfig.generation}
                    revisions={revisions}
                    initialSelectedRevisionId={reviewTargetRevisionId}
                  />
                )}
              </>
            )}

            {/* ==================== HUB 3: SPEND & USAGE ==================== */}
            {activeHub === 'spend_usage' && (
              <>
                <div className="border-b border-white/[0.10]" role="tablist" aria-label="Spend and usage tabs">
                  <div className="flex items-center gap-8 sm:gap-10 overflow-x-auto scrollbar-hide">
                    {(
                      [
                        { id: 'summary', label: 'Usage Summary', count: null, accent: 'text-white', bar: 'bg-white' },
                        {
                          id: 'budgets',
                          label: 'Budgets & Settlement',
                          count: uncertainAttempts.length > 0 ? uncertainAttempts.length : null,
                          accent: uncertainAttempts.length > 0 ? 'text-red-400' : 'text-emerald-400',
                          bar: uncertainAttempts.length > 0 ? 'bg-red-400' : 'bg-emerald-400',
                        },
                        ...(canReadAccounts
                          ? [
                              {
                                id: 'accounts' as const,
                                label: 'Accounts',
                                count: null,
                                accent: 'text-amber-300',
                                bar: 'bg-amber-400',
                              },
                            ]
                          : []),
                      ] as const
                    ).map(tab => {
                      const isActive = spendTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          onClick={() => setSpendTab(tab.id)}
                          className={`relative flex items-baseline gap-2.5 pt-1 pb-4 text-[17px] sm:text-[18px] tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isActive ? `${tab.accent} font-bold` : 'text-zinc-400 hover:text-zinc-100 font-medium'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {tab.count !== null && (
                            <span className="text-[15px] font-bold tabular-nums opacity-80">{tab.count}</span>
                          )}
                          <span
                            className={`absolute left-0 right-0 -bottom-[1px] h-[2.5px] rounded-full transition-opacity ${
                              isActive ? `${tab.bar} opacity-100` : 'opacity-0'
                            }`}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>

                {spendTab === 'summary' && (
                  <AiStudioAnalyticsClient
                    view="summary"
                    actorRole={overview.actorRole}
                    initialSummary={analyticsSummary}
                  />
                )}

                {spendTab === 'budgets' && (
                  <AiStudioOperationsClient
                    view="budgets"
                    actorRole={overview.actorRole}
                    fetchedAtUtc={overview.fetchedAtUtc}
                    endpoints={overview.endpoints}
                    budget={overview.budget}
                    uncertainAttempts={uncertainAttempts}
                  />
                )}

                {spendTab === 'accounts' && canReadAccounts && (
                  <AiStudioAnalyticsClient
                    view="accounts"
                    actorRole={overview.actorRole}
                    initialSummary={analyticsSummary}
                  />
                )}
              </>
            )}

            {/* ==================== HUB 4: SAFETY & AUDIT ==================== */}
            {activeHub === 'safety' && (
              <AiStudioControlsClient
                view="safety"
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
          </div>
        </div>
      </main>
    </div>
  );
}

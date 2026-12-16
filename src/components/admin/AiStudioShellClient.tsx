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
import { AiStudioV83PolicyPanel } from './AiStudioV83PolicyPanel';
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

  function getHubBadge(id: AiStudioSectionId): { count: number; tone: 'neutral' | 'red' } | null {
    switch (id) {
      case 'models_routing':
        return overview.endpoints.length > 0
          ? { count: overview.endpoints.length, tone: 'neutral' }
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
        <div className="px-2 pt-1 flex items-center justify-between text-white shrink-0">
          <button
            type="button"
            onClick={() => navigateTo('overview')}
            className="flex items-center gap-2.5 group cursor-pointer text-left"
            aria-label="AI Studio Overview"
          >
            <span className="font-extrabold text-2xl tracking-tight text-white">GetStudy</span>
            <span className="rounded-lg bg-black border border-white/[0.12] px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-zinc-300">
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
              className="w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] flex items-center justify-center text-white/85 hover:text-white hover:bg-white/[0.1] transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <nav aria-label="AI Studio navigation" className="flex-1 overflow-y-auto space-y-1.5 pr-1 scrollbar-hide">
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
                className={`flex items-center gap-3 min-h-[44px] px-3.5 py-2.5 rounded-xl border transition-colors text-[15px] text-left w-full group cursor-pointer ${
                  isActive
                    ? 'bg-white/[0.06] border-white/[0.08] text-white font-bold'
                    : 'border-transparent text-zinc-300 hover:text-white hover:bg-white/[0.04] font-semibold'
                }`}
              >
                <Icon
                  className={`w-[18px] h-[18px] shrink-0 transition-colors ${
                    isActive ? 'text-white' : 'text-zinc-400 group-hover:text-zinc-100'
                  }`}
                />
                <span className="flex-1 truncate">{item.label}</span>
                {badge && (
                  <span
                    className={`px-2 py-0.5 rounded-full text-xs font-space font-bold tabular-nums border ${
                      badge.tone === 'red'
                        ? 'bg-red-500/15 text-red-300 border-red-500/35'
                        : 'bg-white/[0.06] text-zinc-300 border-white/[0.10]'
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

      <div className="rounded-xl border border-white/[0.10] bg-[#000000] p-3.5 space-y-3 shrink-0">
        <div className="flex items-center justify-between text-xs">
          <span className="text-zinc-400 font-medium">Environment</span>
          <span className="font-semibold text-white capitalize">{overview.activeConfig.environment}</span>
        </div>
        <Link
          href="/dashboard"
          className="flex items-center justify-center gap-2 w-full rounded-full border border-white/[0.14] bg-[#050507] hover:bg-white/[0.08] px-3.5 py-2 text-xs font-bold text-white transition-colors"
        >
          <ArrowLeft className="w-3.5 h-3.5" />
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
      <div className="lg:hidden flex items-center justify-between px-4 py-3 bg-[#000000] border-b border-white/[0.08] shrink-0 z-30">
        <div className="flex items-center gap-3 min-w-0">
          <button
            ref={mobileMenuButtonRef}
            type="button"
            onClick={() => setIsMobileMenuOpen(true)}
            aria-label="Open AI Studio navigation"
            aria-expanded={isMobileMenuOpen}
            className="w-9 h-9 rounded-xl border border-white/[0.12] bg-[#050507] flex items-center justify-center text-white cursor-pointer"
          >
            <Menu className="w-4 h-4" />
          </button>
          <span className="font-bold text-base text-white truncate">{currentHub.label}</span>
        </div>
        <span className="rounded-full border border-white/[0.12] bg-[#050507] px-3 py-1 text-xs font-semibold text-zinc-200">
          {overview.actorRole}
        </span>
      </div>

      {isMobileMenuOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="AI Studio navigation"
          className="lg:hidden fixed inset-0 z-50 flex"
        >
          <div
            className="fixed inset-0 bg-black/85"
            onClick={() => {
              setIsMobileMenuOpen(false);
              mobileMenuButtonRef.current?.focus();
            }}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[272px] max-w-[85vw] h-full bg-[#050507] border-r border-white/[0.12] p-4 flex flex-col">
            {renderSidebarContent(true)}
          </aside>
        </div>
      )}

      <aside className="hidden lg:flex w-[264px] shrink-0 rounded-2xl border border-white/[0.10] bg-[#050507] p-4 flex-col overflow-hidden">
        {renderSidebarContent(false)}
      </aside>

      <main className="flex-1 flex flex-col min-w-0 rounded-none sm:rounded-2xl border-0 sm:border border-white/[0.10] bg-black relative overflow-hidden">
        <header className="px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight leading-none mb-1.5 sm:mb-2">
              {currentHub.heading}
            </h1>
            <p className="text-sm font-medium text-zinc-400">
              {currentHub.subtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <span
              className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-xs font-semibold ${
                externalBlocked
                  ? 'border-red-500/35 bg-red-500/10 text-red-300'
                  : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${externalBlocked ? 'bg-red-400' : 'bg-emerald-400'}`}
                aria-hidden="true"
              />
              <span>{externalBlocked ? 'External AI Blocked' : 'External AI Live'}</span>
            </span>

            <span className="inline-flex items-center rounded-full border border-white/[0.12] bg-[#050507] px-3.5 py-1.5 text-xs font-semibold text-zinc-200">
              {overview.actorRole}
            </span>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-16 scrollbar-hide">
          <div className="mx-auto max-w-5xl space-y-7">
            {activeHub === 'overview' && (
              <>
                <section aria-label="Key AI status" className="grid gap-5 md:grid-cols-3">
                  <button
                    type="button"
                    onClick={() => navigateTo('models_routing', { modelsTab: 'routing' })}
                    className="w-full text-left rounded-2xl border border-white/[0.12] hover:border-white/25 hover:bg-white/[0.02] p-6 flex flex-col justify-between transition-colors cursor-pointer group min-h-[164px] bg-[#050507]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">Active Release</span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                          overview.activeConfig.versionNumber !== null
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border-white/[0.12] bg-black text-zinc-400'
                        }`}
                      >
                        {overview.activeConfig.versionNumber !== null ? 'Live' : 'Local Only'}
                      </span>
                    </div>
                    <div className="my-4">
                      <div className="text-2xl font-bold font-space text-white tracking-tight">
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
                    <div className="flex items-center justify-between pt-3 border-t border-white/[0.06] text-sm font-semibold text-zinc-300 group-hover:text-white">
                      <span>Configure Routing</span>
                      <ChevronRight className="w-4 h-4" />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => navigateTo('spend_usage', { spendTab: 'budgets' })}
                    className="w-full text-left rounded-2xl border border-white/[0.12] hover:border-white/25 hover:bg-white/[0.02] p-6 flex flex-col justify-between transition-colors cursor-pointer group min-h-[164px] bg-[#050507]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                        Budget ({overview.budget.periodKeyUtc})
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                          overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border-red-500/35 bg-red-500/10 text-red-300'
                        }`}
                      >
                        {overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                          ? 'Active'
                          : '$0 Cap'}
                      </span>
                    </div>
                    <div className="my-4">
                      <div className="text-2xl font-bold font-space text-white tracking-tight tabular-nums">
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
                    <div className="flex items-center justify-between pt-3 border-t border-white/[0.06] text-sm font-semibold text-zinc-300 group-hover:text-white">
                      <span>Manage Budgets</span>
                      <ChevronRight className="w-4 h-4" />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => navigateTo('models_routing', { modelsTab: 'models' })}
                    className="w-full text-left rounded-2xl border border-white/[0.12] hover:border-white/25 hover:bg-white/[0.02] p-6 flex flex-col justify-between transition-colors cursor-pointer group min-h-[164px] bg-[#050507]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold uppercase tracking-wider text-zinc-400">Approved Models</span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                          approvedEndpoints.length > 0
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : 'border-white/[0.12] bg-black text-zinc-400'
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
                        <div className="text-2xl font-bold font-space text-white tracking-tight tabular-nums">
                          {approvedEndpoints.length} active
                        </div>
                        <div className="mt-0.5 text-sm text-zinc-400 tabular-nums">
                          {overview.endpoints.length} total registered
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center justify-between pt-3 border-t border-white/[0.06] text-sm font-semibold text-zinc-300 group-hover:text-white">
                      <span>Open Models</span>
                      <ChevronRight className="w-4 h-4" />
                    </div>
                  </button>
                </section>

                <section
                  aria-labelledby="overview-switches-heading"
                  className={`rounded-2xl bg-[#050507] border overflow-hidden ${
                    disabledControlsCount > 0 ? 'border-red-500/35' : 'border-white/[0.12]'
                  }`}
                >
                  <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
                    <h2
                      id="overview-switches-heading"
                      className={`text-[13px] font-bold uppercase tracking-wider ${
                        disabledControlsCount > 0 ? 'text-red-400' : 'text-zinc-300'
                      }`}
                    >
                      {disabledControlsCount > 0
                        ? `Safety Switches · ${disabledControlsCount} Blocked`
                        : 'Safety Switches · All Active'}
                    </h2>
                    <button
                      type="button"
                      onClick={() => navigateTo('safety')}
                      className="rounded-full bg-white hover:bg-zinc-200 px-4 py-1.5 text-xs font-bold text-black transition-colors cursor-pointer"
                    >
                      Manage Switches
                    </button>
                  </div>

                  <div className="divide-y divide-white/[0.06]">
                    {overview.emergencyControls.map(ctrl => (
                      <div
                        key={ctrl.controlKey}
                        className="px-6 py-4 flex flex-wrap items-center justify-between gap-4"
                      >
                        <div>
                          <p className="text-sm sm:text-[15px] font-semibold text-white">
                            {humanControlTitle(ctrl.controlKey)}
                          </p>
                          <p className="mt-0.5 text-xs sm:text-sm text-zinc-400">{ctrl.reason}</p>
                        </div>
                        <span
                          className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-semibold shrink-0 ${
                            ctrl.disabled
                              ? 'border-red-500/35 bg-red-500/10 text-red-300'
                              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${ctrl.disabled ? 'bg-red-400' : 'bg-emerald-400'}`}
                            aria-hidden="true"
                          />
                          {ctrl.disabled ? 'DISABLED (BLOCKED)' : 'ENABLED'}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>

                <AiStudioV83PolicyPanel
                  fetchedAtUtc={overview.fetchedAtUtc}
                  emergencyStopped={externalBlocked}
                />

                <section
                  aria-labelledby="overview-activity-heading"
                  className="rounded-2xl bg-[#050507] border border-white/[0.12] overflow-hidden"
                >
                  <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
                    <h2
                      id="overview-activity-heading"
                      className="text-[13px] font-bold uppercase tracking-wider text-zinc-300"
                    >
                      Recent Activity
                    </h2>
                    <button
                      type="button"
                      onClick={() => navigateTo('safety')}
                      className="rounded-full border border-white/[0.14] bg-[#050507] hover:bg-white/[0.08] px-4 py-1.5 text-xs font-semibold text-white transition-colors cursor-pointer"
                    >
                      View Full Log
                    </button>
                  </div>

                  {overview.recentAudit.length === 0 ? (
                    <p className="px-6 py-6 text-sm text-zinc-400">
                      No administrative changes recorded yet.
                    </p>
                  ) : (
                    <div className="divide-y divide-white/[0.06]">
                      {overview.recentAudit.slice(0, 5).map(ev => (
                        <div
                          key={ev.eventId}
                          className="px-6 py-4 flex flex-wrap items-center justify-between gap-3 hover:bg-white/[0.02] transition-colors"
                        >
                          <div className="min-w-0">
                            <p className="text-sm font-semibold text-white">
                              {ev.action}
                              <span className="ml-2 rounded-full border border-white/[0.10] bg-black px-2.5 py-0.5 text-xs font-medium text-zinc-300">
                                {ev.actorRole}
                              </span>
                            </p>
                            <p className="mt-1 text-xs sm:text-sm text-zinc-400">{ev.reason}</p>
                          </div>
                          <span className="font-mono text-xs text-zinc-500 shrink-0 tabular-nums">
                            {ev.createdAt.replace('T', ' ').slice(0, 19)} UTC
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            )}

            {activeHub === 'models_routing' && (
              <>
                <div className="border-b border-white/[0.08]" role="tablist" aria-label="Models and routing tabs">
                  <div className="flex items-center gap-8 overflow-x-auto scrollbar-hide">
                    {(
                      [
                        { id: 'models', label: 'Models', count: overview.endpoints.length },
                        { id: 'routing', label: 'Routing & Drafts', count: revisions.length },
                        { id: 'review', label: 'Release Review', count: null },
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
                          className={`relative flex items-baseline gap-2 pt-1 pb-3.5 text-[15px] sm:text-base tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isActive ? 'text-white font-bold' : 'text-zinc-400 hover:text-zinc-100 font-medium'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {tab.count !== null && (
                            <span className="text-sm font-space font-bold tabular-nums text-zinc-400">{tab.count}</span>
                          )}
                          <span
                            className={`absolute left-0 right-0 -bottom-[1px] h-[2px] rounded-full bg-white transition-opacity ${
                              isActive ? 'opacity-100' : 'opacity-0'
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

            {activeHub === 'spend_usage' && (
              <>
                <div className="border-b border-white/[0.08]" role="tablist" aria-label="Spend and usage tabs">
                  <div className="flex items-center gap-8 overflow-x-auto scrollbar-hide">
                    {(
                      [
                        { id: 'summary', label: 'Usage Summary', count: null, alert: false },
                        {
                          id: 'budgets',
                          label: 'Budgets & Settlement',
                          count: uncertainAttempts.length > 0 ? uncertainAttempts.length : null,
                          alert: uncertainAttempts.length > 0,
                        },
                        ...(canReadAccounts
                          ? [{ id: 'accounts' as const, label: 'Accounts', count: null, alert: false }]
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
                          className={`relative flex items-baseline gap-2 pt-1 pb-3.5 text-[15px] sm:text-base tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isActive
                              ? tab.alert ? 'text-red-400 font-bold' : 'text-white font-bold'
                              : 'text-zinc-400 hover:text-zinc-100 font-medium'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {tab.count !== null && (
                            <span className={`text-sm font-space font-bold tabular-nums ${tab.alert ? 'text-red-400' : 'text-zinc-400'}`}>
                              {tab.count}
                            </span>
                          )}
                          <span
                            className={`absolute left-0 right-0 -bottom-[1px] h-[2px] rounded-full transition-opacity ${
                              isActive ? `${tab.alert ? 'bg-red-400' : 'bg-white'} opacity-100` : 'opacity-0'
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

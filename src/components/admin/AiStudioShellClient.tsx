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
    subtitle: 'Manage models, assign tutor routing, and review releases.',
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
    subtitle: 'Emergency stop switches and permanent activity log.',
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
  const mainScrollRef = useRef<HTMLDivElement>(null);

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
    mainScrollRef.current?.scrollTo({ top: 0 });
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
    <div className="flex flex-col h-full justify-between gap-6 select-none">
      <div className="flex flex-col gap-8 min-h-0 flex-1">
        <div className="px-2 pt-1 flex items-center justify-between text-white shrink-0">
          <button
            type="button"
            onClick={() => navigateTo('overview')}
            className="flex items-baseline gap-2 cursor-pointer text-left"
            aria-label="AI Studio Overview"
          >
            <span className="font-semibold text-[21px] tracking-[-0.02em] text-white">GetStudy</span>
            <span className="text-sm font-medium text-zinc-400">Studio</span>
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
              className="w-9 h-9 rounded-lg border border-white/[0.12] bg-white/[0.04] flex items-center justify-center text-zinc-200 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <nav aria-label="AI Studio navigation" className="flex-1 overflow-y-auto space-y-1 scrollbar-hide">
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
                className={`flex items-center gap-3 min-h-[44px] px-3.5 py-2.5 rounded-xl transition-colors text-[15px] text-left w-full group cursor-pointer ${
                  isActive
                    ? 'bg-white/[0.09] text-white font-semibold'
                    : 'text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.04] font-medium'
                }`}
              >
                <Icon
                  className={`w-[18px] h-[18px] shrink-0 transition-colors ${
                    isActive ? 'text-white' : 'text-zinc-500 group-hover:text-zinc-200'
                  }`}
                />
                <span className="flex-1 truncate">{item.label}</span>
                {badge && (
                  <span
                    className={`text-[13px] font-medium tabular-nums ${
                      badge.tone === 'red' ? 'text-red-300' : 'text-zinc-400'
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

      <div className="border-t border-white/[0.08] pt-4 space-y-3 shrink-0 px-1">
        <div className="flex items-center justify-between text-sm px-1">
          <span className="text-zinc-500">Environment</span>
          <span className="font-medium text-zinc-200 capitalize">{overview.activeConfig.environment}</span>
        </div>
        <Link
          href="/dashboard"
          className="flex items-center justify-center gap-2 w-full rounded-xl border border-white/[0.12] bg-white/[0.03] hover:bg-white/[0.08] px-4 py-2.5 text-sm font-medium text-zinc-100 transition-colors"
        >
          <ArrowLeft className="w-4 h-4 text-zinc-400" />
          <span>Back to Workspace</span>
        </Link>
      </div>
    </div>
  );

  return (
    <div
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="h-[100dvh] w-screen bg-black text-zinc-100 font-jakarta flex flex-col lg:flex-row antialiased overflow-hidden selection:bg-white selection:text-black"
    >
      <div className="lg:hidden flex items-center justify-between px-4 py-3.5 bg-[#070709] border-b border-white/[0.08] shrink-0 z-30">
        <div className="flex items-center gap-3 min-w-0">
          <button
            ref={mobileMenuButtonRef}
            type="button"
            onClick={() => setIsMobileMenuOpen(true)}
            aria-label="Open AI Studio navigation"
            aria-expanded={isMobileMenuOpen}
            className="w-9 h-9 rounded-lg border border-white/[0.12] bg-white/[0.03] flex items-center justify-center text-white cursor-pointer"
          >
            <Menu className="w-4 h-4" />
          </button>
          <span className="font-semibold text-base text-white truncate">{currentHub.label}</span>
        </div>
        <span className="text-sm font-medium text-zinc-300">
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
            className="fixed inset-0 bg-black/80"
            onClick={() => {
              setIsMobileMenuOpen(false);
              mobileMenuButtonRef.current?.focus();
            }}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[264px] max-w-[85vw] h-full bg-[#070709] border-r border-white/[0.08] p-5 flex flex-col">
            {renderSidebarContent(true)}
          </aside>
        </div>
      )}

      <aside className="hidden lg:flex w-[256px] shrink-0 border-r border-white/[0.08] bg-[#070709] p-5 flex-col overflow-hidden">
        {renderSidebarContent(false)}
      </aside>

      <main className="flex-1 flex flex-col min-w-0 bg-black relative overflow-hidden">
        <header className="px-6 sm:px-10 py-6 sm:py-7 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
          <div>
            <h1 className="text-2xl sm:text-[28px] font-semibold text-white tracking-[-0.025em] leading-tight">
              {currentHub.heading}
            </h1>
            <p className="mt-1.5 text-[15px] text-zinc-400">
              {currentHub.subtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <span
              className={`inline-flex items-center gap-2 text-sm font-medium ${
                externalBlocked ? 'text-red-300' : 'text-emerald-300'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${externalBlocked ? 'bg-red-400' : 'bg-emerald-400'}`}
                aria-hidden="true"
              />
              <span>{externalBlocked ? 'External AI Blocked' : 'External AI Live'}</span>
            </span>

            <span className="rounded-lg border border-white/[0.12] bg-[#09090b] px-3 py-1.5 text-[13px] font-medium text-zinc-200">
              {overview.actorRole}
            </span>
          </div>
        </header>

        <div ref={mainScrollRef} className="flex-1 overflow-y-auto px-6 sm:px-10 py-8 sm:py-10 pb-20 scrollbar-hide">
          <div className="mx-auto max-w-5xl space-y-12">
            {activeHub === 'overview' && (
              <>
                <section
                  aria-label="Key AI status"
                  className="rounded-2xl border border-white/[0.09] bg-[#09090b] grid md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-white/[0.08] overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => navigateTo('models_routing', { modelsTab: 'routing' })}
                    className="w-full text-left p-6 sm:p-7 hover:bg-white/[0.025] flex flex-col justify-between gap-6 transition-colors cursor-pointer group"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-zinc-400">Active Release</span>
                      <span
                        className={`inline-flex items-center gap-1.5 text-[13px] font-medium ${
                          overview.activeConfig.versionNumber !== null ? 'text-emerald-300' : 'text-zinc-400'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            overview.activeConfig.versionNumber !== null ? 'bg-emerald-400' : 'bg-zinc-500'
                          }`}
                          aria-hidden="true"
                        />
                        {overview.activeConfig.versionNumber !== null ? 'Live' : 'Local Only'}
                      </span>
                    </div>
                    <div>
                      <div className="text-[26px] font-semibold text-white tracking-tight">
                        {overview.activeConfig.versionNumber !== null
                          ? `Version ${overview.activeConfig.versionNumber}`
                          : 'Not configured'}
                      </div>
                      <div className="mt-1.5 text-sm text-zinc-400 truncate">
                        {activeRouting?.routineTutorEndpointId
                          ? `${activeRouting.routineTutorEndpointId}${
                              activeRouting.routineTutorBackupEndpointId
                                ? ` → ${activeRouting.routineTutorBackupEndpointId}`
                                : ''
                            }`
                          : `${revisions.length} saved revision${revisions.length === 1 ? '' : 's'}`}
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-sm font-medium text-zinc-300 group-hover:text-white">
                      <span>Configure Routing</span>
                      <ChevronRight className="w-4 h-4 text-zinc-500 group-hover:text-white transition-colors" />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => navigateTo('spend_usage', { spendTab: 'budgets' })}
                    className="w-full text-left p-6 sm:p-7 hover:bg-white/[0.025] flex flex-col justify-between gap-6 transition-colors cursor-pointer group"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-zinc-400">
                        Budget · {overview.budget.periodKeyUtc}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1.5 text-[13px] font-medium ${
                          overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                            ? 'text-emerald-300'
                            : 'text-red-300'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                              ? 'bg-emerald-400'
                              : 'bg-red-400'
                          }`}
                          aria-hidden="true"
                        />
                        {overview.budget.policyConfigured && overview.budget.globalCapMicroUsd > 0
                          ? 'Active'
                          : '$0 Cap'}
                      </span>
                    </div>
                    <div>
                      <div className="text-[26px] font-semibold text-white tracking-tight tabular-nums">
                        {overview.budget.policyConfigured
                          ? formatMicroUsd(overview.budget.globalCapMicroUsd)
                          : '$0.00'}
                      </div>
                      <div className="mt-1.5 text-sm text-zinc-400 tabular-nums">
                        {overview.budget.policyConfigured
                          ? `Spent & pending: ${formatMicroUsd(overview.budget.totalExposureMicroUsd)}`
                          : 'Not configured ($0.000000)'}
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-sm font-medium text-zinc-300 group-hover:text-white">
                      <span>Manage Budgets</span>
                      <ChevronRight className="w-4 h-4 text-zinc-500 group-hover:text-white transition-colors" />
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => navigateTo('models_routing', { modelsTab: 'models' })}
                    className="w-full text-left p-6 sm:p-7 hover:bg-white/[0.025] flex flex-col justify-between gap-6 transition-colors cursor-pointer group"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-zinc-400">Approved Models</span>
                      <span
                        className={`inline-flex items-center gap-1.5 text-[13px] font-medium ${
                          approvedEndpoints.length > 0 ? 'text-emerald-300' : 'text-zinc-400'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            approvedEndpoints.length > 0 ? 'bg-emerald-400' : 'bg-zinc-500'
                          }`}
                          aria-hidden="true"
                        />
                        {approvedEndpoints.length > 0 ? 'Ready' : 'None Active'}
                      </span>
                    </div>
                    <div className="flex items-center gap-3.5">
                      <ModelProviderBadge
                        provider={approvedEndpoints[0]?.provider ?? overview.endpoints[0]?.provider}
                        modelRevision={approvedEndpoints[0]?.modelRevision ?? overview.endpoints[0]?.modelRevision}
                      />
                      <div>
                        <div className="text-[26px] font-semibold text-white tracking-tight tabular-nums">
                          {approvedEndpoints.length} active
                        </div>
                        <div className="mt-0.5 text-sm text-zinc-400 tabular-nums">
                          {overview.endpoints.length} total registered
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center justify-between text-sm font-medium text-zinc-300 group-hover:text-white">
                      <span>Open Models</span>
                      <ChevronRight className="w-4 h-4 text-zinc-500 group-hover:text-white transition-colors" />
                    </div>
                  </button>
                </section>

                <section aria-labelledby="overview-switches-heading" className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2
                        id="overview-switches-heading"
                        className="text-lg sm:text-[19px] font-semibold tracking-[-0.015em] text-white"
                      >
                        Safety Switches
                      </h2>
                      <p className="mt-1 text-sm text-zinc-400">
                        {disabledControlsCount > 0
                          ? `${disabledControlsCount} switch${disabledControlsCount === 1 ? '' : 'es'} currently blocking traffic.`
                          : 'All runtime switches are currently enabled.'}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => navigateTo('safety')}
                      className="rounded-xl bg-white hover:bg-zinc-200 px-4 py-2 text-sm font-semibold text-black transition-colors cursor-pointer"
                    >
                      Manage Switches
                    </button>
                  </div>

                  <div className="border-y border-white/[0.08] divide-y divide-white/[0.08]">
                    {overview.emergencyControls.map(ctrl => (
                      <div
                        key={ctrl.controlKey}
                        className="py-4 flex flex-wrap items-center justify-between gap-4"
                      >
                        <div className="space-y-0.5">
                          <p className="text-[15px] font-medium text-white">
                            {humanControlTitle(ctrl.controlKey)}
                          </p>
                          <p className="text-sm text-zinc-400">{ctrl.reason}</p>
                        </div>
                        <span
                          className={`inline-flex items-center gap-2 text-[13px] font-medium shrink-0 ${
                            ctrl.disabled ? 'text-red-300' : 'text-emerald-300'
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

                <AiStudioV83PolicyPanel
                  fetchedAtUtc={overview.fetchedAtUtc}
                  emergencyStopped={externalBlocked}
                />

                <section aria-labelledby="overview-activity-heading" className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h2
                      id="overview-activity-heading"
                      className="text-lg sm:text-[19px] font-semibold tracking-[-0.015em] text-white"
                    >
                      Recent Activity
                    </h2>
                    <button
                      type="button"
                      onClick={() => navigateTo('safety')}
                      className="rounded-xl border border-white/[0.12] bg-white/[0.03] hover:bg-white/[0.08] px-4 py-2 text-sm font-medium text-zinc-100 transition-colors cursor-pointer"
                    >
                      View Full Log
                    </button>
                  </div>

                  {overview.recentAudit.length === 0 ? (
                    <p className="border-y border-white/[0.08] py-5 text-sm text-zinc-400">
                      No administrative changes recorded yet.
                    </p>
                  ) : (
                    <div className="border-y border-white/[0.08] divide-y divide-white/[0.08]">
                      {overview.recentAudit.slice(0, 5).map(ev => (
                        <div
                          key={ev.eventId}
                          className="py-4 flex flex-wrap items-center justify-between gap-4"
                        >
                          <div className="min-w-0 space-y-0.5">
                            <p className="text-[15px] font-medium text-white flex flex-wrap items-center gap-2.5">
                              <span>{ev.action}</span>
                              <span className="text-[13px] font-normal text-zinc-400">
                                {ev.actorRole}
                              </span>
                            </p>
                            <p className="text-sm text-zinc-400">{ev.reason}</p>
                          </div>
                          <span className="font-mono text-[13px] text-zinc-500 shrink-0 tabular-nums">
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
              <div className="space-y-8">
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
                          className={`relative flex items-baseline gap-2 pt-1 pb-3.5 text-[15px] tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isActive ? 'text-white font-semibold' : 'text-zinc-400 hover:text-zinc-100 font-medium'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {tab.count !== null && (
                            <span className="text-[13px] font-medium tabular-nums text-zinc-500">{tab.count}</span>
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
              </div>
            )}

            {activeHub === 'spend_usage' && (
              <div className="space-y-8">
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
                          className={`relative flex items-baseline gap-2 pt-1 pb-3.5 text-[15px] tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isActive
                              ? tab.alert ? 'text-red-300 font-semibold' : 'text-white font-semibold'
                              : 'text-zinc-400 hover:text-zinc-100 font-medium'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {tab.count !== null && (
                            <span className={`text-[13px] font-medium tabular-nums ${tab.alert ? 'text-red-300' : 'text-zinc-500'}`}>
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
              </div>
            )}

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

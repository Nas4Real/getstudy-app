'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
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
import {
  AiStudioWorkflowVariants,
  WorkflowVariantSwitcherBar,
  type WorkflowUxVariant,
} from './AiStudioWorkflowVariants';
import {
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
    subtitle: 'Monitor release status, safety switches, and policy rules at a glance.',
  },
  {
    id: 'models_routing',
    label: 'Models & Routing',
    icon: Cpu,
    heading: 'Models & Routing',
    subtitle: 'Approve AI models, configure tutor routing, and review releases.',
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
    subtitle: 'Emergency kill switches and permanent activity history.',
  },
];

export function AiStudioShellClient({
  overview,
  revisions,
  uncertainAttempts,
  analyticsSummary,
}: AiStudioShellClientProps) {
  const [activeHub, setActiveHub] = useState<AiStudioSectionId>('overview');
  const [workflowVariant, setWorkflowVariant] = useState<WorkflowUxVariant>('pipeline');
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
      <div className="flex flex-col gap-9 min-h-0 flex-1">
        <div className="px-2 pt-1 flex items-center justify-between text-white shrink-0">
          <button
            type="button"
            onClick={() => navigateTo('overview')}
            className="flex items-baseline gap-2.5 cursor-pointer text-left"
            aria-label="AI Studio Overview"
          >
            <span className="font-extrabold text-[26px] tracking-tight text-white">GetStudy</span>
            <span className="text-[15px] font-bold text-[#38bdf8]">Studio</span>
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
              className="w-10 h-10 rounded-full border border-white/[0.12] bg-white/[0.04] flex items-center justify-center text-zinc-200 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        <nav aria-label="AI Studio navigation" className="flex-1 overflow-y-auto space-y-2 scrollbar-hide">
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
                className={`flex items-center gap-3.5 min-h-[54px] px-4 py-3.5 rounded-xl border transition-colors text-[17px] text-left w-full group cursor-pointer ${
                  isActive
                    ? 'bg-white/[0.08] border-white/[0.10] text-white font-bold'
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
                    className={`px-2.5 py-0.5 rounded-full text-sm font-space font-bold tabular-nums border ${
                      badge.tone === 'red'
                        ? 'bg-red-500/15 text-red-300 border-red-500/35'
                        : 'bg-white/[0.08] text-zinc-200 border-white/[0.10]'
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

      <div className="border-t border-white/[0.08] pt-5 space-y-4 shrink-0 px-1">
        <div className="flex items-center justify-between text-[15px] px-1">
          <span className="text-zinc-400 font-medium">Environment</span>
          <span className="font-bold text-white capitalize">{overview.activeConfig.environment}</span>
        </div>
        <Link
          href="/dashboard"
          className="flex items-center justify-center gap-2.5 w-full rounded-full border border-white/[0.14] bg-white/[0.04] hover:bg-white/[0.10] px-5 py-3 text-[15px] font-bold text-white transition-colors"
        >
          <ArrowLeft className="w-4 h-4 text-zinc-200" />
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
      <div className="lg:hidden flex items-center justify-between px-4 py-3.5 bg-[#060609] border-b border-white/[0.08] shrink-0 z-30">
        <div className="flex items-center gap-3 min-w-0">
          <button
            ref={mobileMenuButtonRef}
            type="button"
            onClick={() => setIsMobileMenuOpen(true)}
            aria-label="Open AI Studio navigation"
            aria-expanded={isMobileMenuOpen}
            className="w-10 h-10 rounded-full border border-white/[0.12] bg-white/[0.04] flex items-center justify-center text-white cursor-pointer"
          >
            <Menu className="w-4 h-4" />
          </button>
          <span className="font-bold text-lg text-white truncate">{currentHub.label}</span>
        </div>
        <span className="text-sm font-bold text-zinc-200">{overview.actorRole}</span>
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
          <aside className="relative z-10 w-[288px] max-w-[85vw] h-full bg-[#060609] border-r border-white/[0.08] p-6 flex flex-col">
            {renderSidebarContent(true)}
          </aside>
        </div>
      )}

      <aside className="hidden lg:flex w-[288px] shrink-0 border-r border-white/[0.08] bg-[#060609] p-6 flex-col overflow-hidden">
        {renderSidebarContent(false)}
      </aside>

      <main className="flex-1 flex flex-col min-w-0 bg-black relative overflow-hidden">
        {/* GetStudy signature subtle architectural blueprint grid */}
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

        <header className="relative z-20 px-6 sm:px-10 pt-7 sm:pt-9 pb-6 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0">
          <div>
            <h1 className="text-3xl sm:text-4xl font-extrabold text-white tracking-[-0.025em] leading-tight [text-wrap:balance] mb-2">
              {currentHub.heading}
            </h1>
            <p className="text-base sm:text-[17px] font-medium text-zinc-300 [text-wrap:pretty]">
              {currentHub.subtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`inline-flex items-center gap-2.5 rounded-full border px-4 py-2 text-[15px] font-bold ${
                externalBlocked
                  ? 'border-red-500/35 bg-red-500/10 text-red-300'
                  : 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              <span
                className={`w-2.5 h-2.5 rounded-full ${externalBlocked ? 'bg-red-400' : 'bg-emerald-400'}`}
                aria-hidden="true"
              />
              <span>{externalBlocked ? 'External AI Blocked' : 'External AI Live'}</span>
            </span>

            <span className="rounded-full border border-white/[0.14] bg-[#060609] px-4 py-2 text-[15px] font-bold text-zinc-200">
              {overview.actorRole}
            </span>
          </div>
        </header>

        <div
          ref={mainScrollRef}
          className="relative z-10 flex-1 overflow-y-auto px-6 sm:px-10 py-8 sm:py-10 pb-28 scrollbar-hide"
        >
          <div className="mx-auto max-w-6xl space-y-10">
            {activeHub === 'overview' && (
              <AiStudioWorkflowVariants
                variant={workflowVariant}
                overview={overview}
                revisions={revisions}
                activeRouting={activeRouting}
                externalBlocked={externalBlocked}
                disabledControlsCount={disabledControlsCount}
                onNavigate={navigateTo}
              />
            )}

            {activeHub === 'models_routing' && (
              <div className="space-y-8">
                <div className="border-b border-white/[0.09]" role="tablist" aria-label="Models and routing tabs">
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
                          className={`relative flex items-baseline gap-2.5 pt-1 pb-4 text-[17px] sm:text-lg tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isActive ? 'text-white font-bold' : 'text-zinc-400 hover:text-zinc-100 font-semibold'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {tab.count !== null && (
                            <span className="text-[15px] font-space font-bold tabular-nums text-zinc-400">{tab.count}</span>
                          )}
                          <span
                            className={`absolute left-0 right-0 -bottom-[1px] h-[2.5px] rounded-full bg-white transition-opacity ${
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
                <div className="border-b border-white/[0.09]" role="tablist" aria-label="Spend and usage tabs">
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
                          className={`relative flex items-baseline gap-2.5 pt-1 pb-4 text-[17px] sm:text-lg tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isActive
                              ? tab.alert ? 'text-red-400 font-bold' : 'text-white font-bold'
                              : 'text-zinc-400 hover:text-zinc-100 font-semibold'
                          }`}
                        >
                          <span>{tab.label}</span>
                          {tab.count !== null && (
                            <span className={`text-[15px] font-space font-bold tabular-nums ${tab.alert ? 'text-red-400' : 'text-zinc-400'}`}>
                              {tab.count}
                            </span>
                          )}
                          <span
                            className={`absolute left-0 right-0 -bottom-[1px] h-[2.5px] rounded-full transition-opacity ${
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

        {activeHub === 'overview' && (
          <WorkflowVariantSwitcherBar variant={workflowVariant} onChange={setWorkflowVariant} />
        )}
      </main>
    </div>
  );
}

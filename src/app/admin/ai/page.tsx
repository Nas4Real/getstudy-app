import { notFound } from 'next/navigation';
import { serverSupabase } from '@/lib/supabase/server';
import { canRolePerform } from '@/lib/ai/studio';
import {
  AiStudioControlsClient,
  type StudioEmergencyControlItem,
  type StudioRevisionItem,
} from '@/components/admin/AiStudioControlsClient';
import { AiStudioGovernanceClient } from '@/components/admin/AiStudioGovernanceClient';
import {
  AiStudioOperationsClient,
  type StudioBudgetItem,
  type StudioEndpointItem,
  type StudioUncertainAttemptItem,
} from '@/components/admin/AiStudioOperationsClient';
import {
  AiStudioAnalyticsClient,
  type StudioAnalyticsSummary,
} from '@/components/admin/AiStudioAnalyticsClient';

export const dynamic = 'force-dynamic';

interface ActiveConfigSummary {
  readonly environment: string;
  readonly generation: number;
  readonly activeRevisionId: string | null;
  readonly versionNumber: number | null;
  readonly status: string;
  readonly configSha256: string | null;
  readonly updatedAt: string | null;
}

interface AuditSummary {
  readonly eventId: string;
  readonly actorRole: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly reason: string;
  readonly createdAt: string;
}

interface AdminOverviewPayload {
  readonly actorRole: string;
  readonly fetchedAtUtc: string;
  readonly activeConfig: ActiveConfigSummary;
  readonly emergencyControls: readonly StudioEmergencyControlItem[];
  readonly endpoints: readonly StudioEndpointItem[];
  readonly budget: StudioBudgetItem;
  readonly recentAudit: readonly AuditSummary[];
}

interface AdminStudioInitialData {
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly analyticsSummary: StudioAnalyticsSummary | null;
}

function formatMicroUsd(microUsd: number): string {
  return `$${(microUsd / 1_000_000).toFixed(6)}`;
}

async function loadStudioInitialData(): Promise<AdminStudioInitialData | null> {
  try {
    const supabase = await serverSupabase(AbortSignal.timeout(4000));
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user || authData.user.is_anonymous) return null;

    const [overviewRes, revisionsRes, analyticsRes] = await Promise.all([
      supabase.rpc('course_ai_admin_overview', { p_environment: 'local' }),
      supabase.rpc('course_ai_admin_list_revisions', { p_environment: 'local', p_limit: 50 }),
      supabase.rpc('course_ai_admin_get_analytics_summary', { p_period_key: null }),
    ]);
    const overviewData = overviewRes.data;
    const revisionsData = revisionsRes.data;
    if (
      overviewRes.error ||
      !overviewData ||
      typeof overviewData !== 'object' ||
      Array.isArray(overviewData) ||
      'error' in overviewData ||
      revisionsRes.error ||
      !revisionsData ||
      typeof revisionsData !== 'object' ||
      Array.isArray(revisionsData) ||
      'error' in revisionsData
    ) {
      return null;
    }
    const overview = overviewData as unknown as AdminOverviewPayload;
    const revObj = revisionsData as { revisions?: unknown };
    let uncertainAttempts: readonly StudioUncertainAttemptItem[] = [];
    if (canRolePerform(overview.actorRole, 'ai.reconcile')) {
      const recRes = await supabase.rpc('course_ai_admin_list_uncertain_attempts', { p_limit: 50 });
      if (
        !recRes.error &&
        recRes.data &&
        typeof recRes.data === 'object' &&
        !Array.isArray(recRes.data) &&
        !('error' in recRes.data)
      ) {
        const recObj = recRes.data as { attempts?: unknown };
        if (Array.isArray(recObj.attempts)) {
          uncertainAttempts = recObj.attempts as StudioUncertainAttemptItem[];
        }
      }
    }
    const analyticsSummary =
      !analyticsRes.error &&
      analyticsRes.data &&
      typeof analyticsRes.data === 'object' &&
      !Array.isArray(analyticsRes.data) &&
      !('error' in analyticsRes.data)
        ? (analyticsRes.data as unknown as StudioAnalyticsSummary)
        : null;
    return {
      overview,
      revisions: Array.isArray(revObj.revisions) ? (revObj.revisions as StudioRevisionItem[]) : [],
      uncertainAttempts,
      analyticsSummary,
    };
  } catch {
    // Fail closed: auth/DB outages never reveal the admin surface.
    return null;
  }
}

export default async function AiStudioAdminPage() {
  const initial = await loadStudioInitialData();
  if (!initial) {
    notFound();
  }
  const { overview, revisions, uncertainAttempts, analyticsSummary } = initial;

  return (
    <main className="min-h-screen bg-black text-zinc-200 px-6 py-8">
      <div className="mx-auto max-w-6xl space-y-8">
        <header className="border-b border-zinc-800 pb-6 flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-xs uppercase tracking-widest text-zinc-400">GetStudy Internal Control Plane</p>
            <h1 className="mt-1 text-2xl font-semibold text-white">AI Studio Overview</h1>
          </div>
          <dl className="flex flex-wrap gap-6 text-sm text-zinc-400">
            <div>
              <dt className="text-xs uppercase text-zinc-400">Role</dt>
              <dd className="font-mono text-zinc-200">{overview.actorRole}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase text-zinc-400">Environment</dt>
              <dd className="font-mono text-zinc-200">{overview.activeConfig.environment}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase text-zinc-400">Snapshot (UTC)</dt>
              <dd className="font-mono text-zinc-200">{overview.fetchedAtUtc}</dd>
            </div>
          </dl>
        </header>

        <section aria-labelledby="release-heading" className="grid gap-4 md:grid-cols-3">
          <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-5">
            <h2 id="release-heading" className="text-sm font-medium text-zinc-400">Active Release</h2>
            <p className="mt-2 text-lg font-semibold text-white">
              {overview.activeConfig.versionNumber !== null
                ? `v${overview.activeConfig.versionNumber}`
                : 'Not configured'}
            </p>
            <p className="mt-1 text-xs text-zinc-400">
              Status: <span className="font-mono text-zinc-200">{overview.activeConfig.status}</span> · Generation{' '}
              <span className="font-mono text-zinc-200">{overview.activeConfig.generation}</span>
            </p>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-5">
            <h2 className="text-sm font-medium text-zinc-400">
              UTC Budget ({overview.budget.periodKeyUtc})
            </h2>
            <p className="mt-2 text-lg font-semibold text-white">
              {overview.budget.policyConfigured
                ? formatMicroUsd(overview.budget.globalCapMicroUsd)
                : 'Not configured ($0.000000)'}
            </p>
            <p className="mt-1 text-xs text-zinc-400">
              Exposure: <span className="font-mono text-zinc-200">{formatMicroUsd(overview.budget.totalExposureMicroUsd)}</span>{' '}
              (Settled {formatMicroUsd(overview.budget.settledMicroUsd)} · Reserved{' '}
              {formatMicroUsd(overview.budget.reservedMicroUsd)} · Uncertain{' '}
              {formatMicroUsd(overview.budget.uncertainMicroUsd)})
            </p>
          </div>

          <div className="rounded-lg border border-zinc-800 bg-zinc-950 p-5">
            <h2 className="text-sm font-medium text-zinc-400">Approved Endpoints</h2>
            <p className="mt-2 text-lg font-semibold text-white">
              {overview.endpoints.filter(e => e.approvalStatus === 'approved').length} active /{' '}
              {overview.endpoints.length} total
            </p>
            <p className="mt-1 text-xs text-zinc-400">
              Private response cache locked OFF · Zero unapproved dispatch
            </p>
          </div>
        </section>

        <AiStudioControlsClient
          actorRole={overview.actorRole}
          environment={overview.activeConfig.environment}
          activeGeneration={overview.activeConfig.generation}
          emergencyControls={overview.emergencyControls}
          revisions={revisions}
        />

        <AiStudioGovernanceClient
          actorRole={overview.actorRole}
          activeGeneration={overview.activeConfig.generation}
          revisions={revisions}
        />

        <AiStudioOperationsClient
          actorRole={overview.actorRole}
          endpoints={overview.endpoints}
          budget={overview.budget}
          uncertainAttempts={uncertainAttempts}
        />

        <AiStudioAnalyticsClient
          actorRole={overview.actorRole}
          initialSummary={analyticsSummary}
        />

        <section aria-labelledby="audit-heading" className="rounded-lg border border-zinc-800 bg-zinc-950 p-5">
          <h2 id="audit-heading" className="text-base font-medium text-white">Recent Immutable Audit Events</h2>
          {overview.recentAudit.length === 0 ? (
            <p className="mt-3 text-sm text-zinc-400">No administrative actions recorded yet.</p>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Most recent 20 append-only administrative audit events</caption>
                <thead className="border-b border-zinc-800 text-xs uppercase text-zinc-400">
                  <tr>
                    <th scope="col" className="py-2 pr-4">Timestamp</th>
                    <th scope="col" className="py-2 pr-4">Role</th>
                    <th scope="col" className="py-2 pr-4">Action</th>
                    <th scope="col" className="py-2 pr-4">Target</th>
                    <th scope="col" className="py-2">Reason</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-900">
                  {overview.recentAudit.map(ev => (
                    <tr key={ev.eventId}>
                      <td className="py-3 pr-4 font-mono text-xs text-zinc-400">{ev.createdAt}</td>
                      <td className="py-3 pr-4 font-mono text-xs text-zinc-200">{ev.actorRole}</td>
                      <td className="py-3 pr-4 font-mono text-xs text-zinc-200">{ev.action}</td>
                      <td className="py-3 pr-4 font-mono text-xs text-zinc-300">
                        {ev.targetType}:{ev.targetId}
                      </td>
                      <td className="py-3 text-zinc-300">{ev.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}

import { cache } from 'react';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { canRolePerform } from '@/lib/ai/studio';
import type { StudioAnalyticsSummary } from '@/components/admin/AiStudioAnalyticsClient';
import type {
  AdminOverviewPayload,
  StageMetricsSummaryPayload,
  StudioRevisionItem,
  StudioUncertainAttemptItem,
} from '@/components/admin/aiStudioTypes';

export interface AdminActorProfile {
  readonly id: string;
  readonly email: string;
  readonly fullName: string;
}

export interface AdminCoreOverviewData {
  readonly actor: AdminActorProfile;
  readonly overview: AdminOverviewPayload;
  readonly studioEnv: 'local' | 'staging' | 'production';
}

export interface AdminDashboardInitialData {
  readonly actor: AdminActorProfile;
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly analyticsSummary: StudioAnalyticsSummary | null;
  readonly stageMetrics: StageMetricsSummaryPayload | null;
}

export function resolveAdminEnvironment(): 'local' | 'staging' | 'production' | null {
  const rawEnv = (process.env.GETSTUDY_AI_ENVIRONMENT ?? '').trim();
  if (rawEnv === 'local' || rawEnv === 'staging' || rawEnv === 'production') {
    return rawEnv;
  }
  if (process.env.VERCEL === '1') {
    const vercelEnv = (process.env.VERCEL_ENV ?? '').trim();
    if (vercelEnv === 'production') return 'production';
    if (vercelEnv === 'preview') return 'staging';
    return null;
  }
  return 'local';
}

const loadAdminCoreWithClient = cache(async () => {
  try {
    const signal = AbortSignal.timeout(4000);
    const supabase = await serverSupabase(signal);
    const session = await requireVerifiedSession(supabase, { signal });
    if (!session.ok || !session.user.id) return null;

    const studioEnv = resolveAdminEnvironment();
    if (!studioEnv) return null;

    const overviewRes = await supabase.rpc('course_ai_admin_overview', { p_environment: studioEnv });
    const overviewData = overviewRes.data;
    if (
      overviewRes.error ||
      !overviewData ||
      typeof overviewData !== 'object' ||
      Array.isArray(overviewData) ||
      'error' in overviewData
    ) {
      return null;
    }

    const rawOverview = overviewData as unknown as AdminOverviewPayload;
    const ownerOnlyTargets = new Set(['account', 'account_quota', 'user']);
    const overview: AdminOverviewPayload =
      !canRolePerform(rawOverview.actorRole, 'ai.usage.account.read') && Array.isArray(rawOverview.recentAudit)
        ? {
            ...rawOverview,
            recentAudit: rawOverview.recentAudit.filter(
              (entry) => !ownerOnlyTargets.has(entry.targetType),
            ),
          }
        : rawOverview;
    const metaName =
      typeof session.user.user_metadata?.full_name === 'string' && session.user.user_metadata.full_name.trim()
        ? session.user.user_metadata.full_name.trim()
        : (session.user.email ?? 'Admin').split('@')[0];

    return {
      supabase,
      studioEnv,
      actor: {
        id: session.user.id,
        email: session.user.email ?? 'admin@getstudy.app',
        fullName: metaName,
      },
      overview,
    };
  } catch {
    return null;
  }
});

/**
 * Auth-first lightweight admin core loader (auth + single overview RPC).
 * Used by admin layout and overview-only admin routes so they skip unused
 * revisions, analytics summary, and uncertain-attempt RPCs.
 */
export const loadAdminCoreOverview = cache(async (): Promise<AdminCoreOverviewData | null> => {
  const core = await loadAdminCoreWithClient();
  if (!core) return null;
  return {
    actor: core.actor,
    overview: core.overview,
    studioEnv: core.studioEnv,
  };
});

/**
 * Full admin dashboard loader composed on top of the cached `loadAdminCoreWithClient()`
 * so `course_ai_admin_overview` executes at most once per request across layout + page.
 */
export const loadAdminDashboardData = cache(async (): Promise<AdminDashboardInitialData | null> => {
  try {
    const core = await loadAdminCoreWithClient();
    if (!core) return null;

    const { supabase, studioEnv, actor, overview } = core;
    const canReconcile = canRolePerform(overview.actorRole, 'ai.reconcile');
    const [revisionsRes, analyticsRes, stageMetricsRes, recRes] = await Promise.all([
      supabase.rpc('course_ai_admin_list_revisions', { p_environment: studioEnv, p_limit: 50 }),
      supabase.rpc('course_ai_admin_get_analytics_summary', {}),
      supabase.rpc('course_ai_admin_stage_metrics_summary', { p_window_days: 30 }),
      canReconcile
        ? supabase.rpc('course_ai_admin_list_uncertain_attempts', { p_limit: 50 })
        : Promise.resolve({ data: null, error: null }),
    ]);

    const revisionsData = revisionsRes.data;
    if (
      revisionsRes.error ||
      !revisionsData ||
      typeof revisionsData !== 'object' ||
      Array.isArray(revisionsData) ||
      'error' in revisionsData
    ) {
      return null;
    }

    const revObj = revisionsData as { revisions?: unknown };
    let uncertainAttempts: readonly StudioUncertainAttemptItem[] = [];
    if (
      canReconcile &&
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

    const analyticsSummary =
      !analyticsRes.error &&
      analyticsRes.data &&
      typeof analyticsRes.data === 'object' &&
      !Array.isArray(analyticsRes.data) &&
      !('error' in analyticsRes.data)
        ? (analyticsRes.data as unknown as StudioAnalyticsSummary)
        : null;

    const stageMetrics =
      !stageMetricsRes.error &&
      stageMetricsRes.data &&
      typeof stageMetricsRes.data === 'object' &&
      !Array.isArray(stageMetricsRes.data) &&
      !('error' in stageMetricsRes.data)
        ? (stageMetricsRes.data as unknown as StageMetricsSummaryPayload)
        : null;

    return {
      actor,
      overview,
      revisions: Array.isArray(revObj.revisions) ? (revObj.revisions as StudioRevisionItem[]) : [],
      uncertainAttempts,
      analyticsSummary,
      stageMetrics,
    };
  } catch {
    return null;
  }
});

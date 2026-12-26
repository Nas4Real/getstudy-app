import { cache } from 'react';
import { serverSupabase } from '@/lib/supabase/server';
import { canRolePerform } from '@/lib/ai/studio';
import type { StudioAnalyticsSummary } from '@/components/admin/AiStudioAnalyticsClient';
import type {
  AdminOverviewPayload,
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
    const supabase = await serverSupabase(AbortSignal.timeout(4000));
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user || authData.user.is_anonymous) return null;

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

    const overview = overviewData as unknown as AdminOverviewPayload;
    const metaName =
      typeof authData.user.user_metadata?.full_name === 'string' && authData.user.user_metadata.full_name.trim()
        ? authData.user.user_metadata.full_name.trim()
        : (authData.user.email ?? 'Admin').split('@')[0];

    return {
      supabase,
      studioEnv,
      actor: {
        id: authData.user.id,
        email: authData.user.email ?? 'admin@getstudy.app',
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
    const [revisionsRes, analyticsRes, recRes] = await Promise.all([
      supabase.rpc('course_ai_admin_list_revisions', { p_environment: studioEnv, p_limit: 50 }),
      supabase.rpc('course_ai_admin_get_analytics_summary', {}),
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

    return {
      actor,
      overview,
      revisions: Array.isArray(revObj.revisions) ? (revObj.revisions as StudioRevisionItem[]) : [],
      uncertainAttempts,
      analyticsSummary,
    };
  } catch {
    return null;
  }
});

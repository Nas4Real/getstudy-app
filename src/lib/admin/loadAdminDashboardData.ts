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

export const loadAdminDashboardData = cache(async (): Promise<AdminDashboardInitialData | null> => {
  try {
    const supabase = await serverSupabase(AbortSignal.timeout(4000));
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user || authData.user.is_anonymous) return null;

    const studioEnv = resolveAdminEnvironment();
    if (!studioEnv) return null;
    const [overviewRes, revisionsRes, analyticsRes] = await Promise.all([
      supabase.rpc('course_ai_admin_overview', { p_environment: studioEnv }),
      supabase.rpc('course_ai_admin_list_revisions', { p_environment: studioEnv, p_limit: 50 }),
      supabase.rpc('course_ai_admin_get_analytics_summary', {}),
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

    const metaName =
      typeof authData.user.user_metadata?.full_name === 'string' && authData.user.user_metadata.full_name.trim()
        ? authData.user.user_metadata.full_name.trim()
        : (authData.user.email ?? 'Admin').split('@')[0];

    return {
      actor: {
        id: authData.user.id,
        email: authData.user.email ?? 'admin@getstudy.app',
        fullName: metaName,
      },
      overview,
      revisions: Array.isArray(revObj.revisions) ? (revObj.revisions as StudioRevisionItem[]) : [],
      uncertainAttempts,
      analyticsSummary,
    };
  } catch {
    return null;
  }
});

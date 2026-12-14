import { notFound } from 'next/navigation';
import { serverSupabase } from '@/lib/supabase/server';
import { canRolePerform } from '@/lib/ai/studio';
import { AiStudioShellClient } from '@/components/admin/AiStudioShellClient';
import type { StudioAnalyticsSummary } from '@/components/admin/AiStudioAnalyticsClient';
import type {
  AdminOverviewPayload,
  StudioRevisionItem,
  StudioUncertainAttemptItem,
} from '@/components/admin/aiStudioTypes';

export const dynamic = 'force-dynamic';

interface AdminStudioInitialData {
  readonly overview: AdminOverviewPayload;
  readonly revisions: readonly StudioRevisionItem[];
  readonly uncertainAttempts: readonly StudioUncertainAttemptItem[];
  readonly analyticsSummary: StudioAnalyticsSummary | null;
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

  return (
    <AiStudioShellClient
      overview={initial.overview}
      revisions={initial.revisions}
      uncertainAttempts={initial.uncertainAttempts}
      analyticsSummary={initial.analyticsSummary}
    />
  );
}

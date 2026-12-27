import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { canRolePerform } from '@/lib/ai/studio';
import { verifySameOriginIfPresent } from '@/lib/ai/assistant-tools-http';
import { createZeroOracleNotFoundResponse } from '@/lib/observability-server';
import { zeroOracleMethodNotFound } from '@/lib/admin/zero-oracle-methods';

const ALLOWED_ENVS = new Set(['local', 'staging', 'production']);
const OWNER_ONLY_AUDIT_TARGETS = new Set(['account', 'account_quota', 'user']);

function jsonNoStore(status: number, body: unknown) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function GET(request: Request) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4000)]);
  try {
    const supabase = await serverSupabase(signal);
    const session = await requireVerifiedSession(supabase, { signal });
    if (!session.ok) {
      return createZeroOracleNotFoundResponse();
    }

    // Step 1 (ADM-01): Verify live admin membership via lightweight RPC BEFORE origin/query checks (#19).
    const { data: actorData, error: actorError } = await supabase.rpc('course_ai_admin_actor');
    if (
      actorError ||
      !actorData ||
      typeof actorData !== 'object' ||
      Array.isArray(actorData) ||
      typeof (actorData as { role?: unknown }).role !== 'string'
    ) {
      return createZeroOracleNotFoundResponse();
    }
    const actorRole = (actorData as { role: string }).role;

    // Step 2 (#19): Enforce strict same-origin/fetch-metadata check BEFORE calling course_ai_admin_overview.
    if (!verifySameOriginIfPresent(request)) {
      return jsonNoStore(403, { error: 'invalid_origin' });
    }

    const url = new URL(request.url);
    const env = url.searchParams.get('env') ?? 'local';
    if (!ALLOWED_ENVS.has(env)) {
      return jsonNoStore(400, { error: 'invalid_request' });
    }

    const { data, error } = await supabase.rpc('course_ai_admin_overview', {
      p_environment: env,
    });
    if (error || data === null || typeof data !== 'object' || Array.isArray(data)) {
      return createZeroOracleNotFoundResponse();
    }
    if ('error' in data) {
      return jsonNoStore(400, { error: 'invalid_request' });
    }

    // Defensive RBAC mirror of Postgres filtering (#5): strip owner-only per-account/user audit rows for non-owners.
    const payload = { ...(data as Record<string, unknown>) };
    if (!canRolePerform(actorRole, 'ai.usage.account.read') && Array.isArray(payload.recentAudit)) {
      payload.recentAudit = payload.recentAudit.filter((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const targetType = (entry as { targetType?: unknown }).targetType;
        return typeof targetType !== 'string' || !OWNER_ONLY_AUDIT_TARGETS.has(targetType);
      });
    }

    return jsonNoStore(200, payload);
  } catch {
    return createZeroOracleNotFoundResponse();
  }
}

export const POST = zeroOracleMethodNotFound;
export const PUT = zeroOracleMethodNotFound;
export const PATCH = zeroOracleMethodNotFound;
export const DELETE = zeroOracleMethodNotFound;
export const OPTIONS = zeroOracleMethodNotFound;
export const HEAD = zeroOracleMethodNotFound;

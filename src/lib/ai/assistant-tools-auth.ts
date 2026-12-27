import { serverSupabase } from '@/lib/supabase/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { toolProblem } from './assistant-tools-http';

type ServerSupabaseClient = Awaited<ReturnType<typeof serverSupabase>>;
type AuthenticatedUser = NonNullable<
  Awaited<ReturnType<ServerSupabaseClient['auth']['getUser']>>['data']['user']
>;

export type AuthenticatedStudentResult =
  | { readonly response: Response }
  | {
      readonly client: ServerSupabaseClient;
      readonly user: AuthenticatedUser;
      readonly aal: 'aal1' | 'aal2';
      readonly sessionId: string | null;
    };

export async function requireAuthenticatedStudent(
  signal: AbortSignal,
): Promise<AuthenticatedStudentResult> {
  const client = await serverSupabase(signal);
  const session = await requireVerifiedSession<AuthenticatedUser>(client, { signal });
  if (!session.ok) {
    if (session.reason === 'aborted') {
      return { response: toolProblem('request_timeout', 504) };
    }
    if (session.reason === 'unavailable') {
      return { response: toolProblem('temporarily_unavailable', 503) };
    }
    if (session.reason === 'mfa_aal2_required') {
      return { response: toolProblem('mfa_aal2_required', 403) };
    }
    return { response: toolProblem('sign_in_required', 401) };
  }
  return { client, user: session.user, aal: session.aal, sessionId: session.sessionId };
}

type DynamicRpcClient = {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
};

function isMissingGateRpcError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === '42883' ||
    err.code === 'PGRST202' ||
    Boolean(err.message && /could not find the function|function\s+[^\s]+\s+does not exist/i.test(err.message))
  );
}

/**
 * Enforces the shared consume_assistant_query rate limit (fail-closed on null/NaN; #20, Q10)
 * and the authoritative global_ai_disabled / account_ai_paused kill switch (#6, Q13).
 */
export async function enforceAssistantRateLimitAndGate(
  client: ServerSupabaseClient,
  signal: AbortSignal,
  options?: { readonly skipRateLimit?: boolean; readonly routeTemplate?: string },
): Promise<Response | null> {
  const rpcClient = client as unknown as DynamicRpcClient;

  if (!options?.skipRateLimit) {
    const { data: wait, error: waitErr } = await rpcClient.rpc('consume_assistant_query');
    if (signal.aborted) {
      return toolProblem('request_timeout', 504);
    }
    if (waitErr || typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0) {
      return toolProblem('temporarily_unavailable', 503);
    }
    if (wait > 0) {
      const serviceClient = getServiceRoleSupabase();
      if (serviceClient) {
        void Promise.resolve(
          serviceClient.rpc('record_ai_safety_event', {
            p_event_kind: 'rate_limit_429',
            p_route_template: options?.routeTemplate ?? '/api/assistant',
          }),
        ).catch(() => undefined);
      }
      return toolProblem('rate_limited', 429, { 'Retry-After': String(Math.ceil(wait)) });
    }
  }

  const { data: gateData, error: gateErr } = await rpcClient.rpc('check_ai_runtime_gate');
  if (signal.aborted) {
    return toolProblem('request_timeout', 504);
  }
  if (gateErr) {
    // Allow rolling deploy tolerance only in non-production when migration is pending; fail closed in prod.
    if (isMissingGateRpcError(gateErr) && process.env.VERCEL_ENV !== 'production') {
      return null;
    }
    return toolProblem('temporarily_unavailable', 503);
  }
  if (!gateData || typeof gateData !== 'object' || Array.isArray(gateData)) {
    return toolProblem('temporarily_unavailable', 503);
  }
  const gate = gateData as { allowed?: unknown; reason?: unknown };
  if (gate.allowed === true) {
    return null;
  }
  const reason = typeof gate.reason === 'string' ? gate.reason : 'ai_disabled';
  if (reason === 'sign_in_required') {
    return toolProblem('sign_in_required', 401);
  }
  if (reason === 'account_ai_paused') {
    return toolProblem('account_ai_paused', 403);
  }
  return toolProblem('ai_disabled', 503);
}

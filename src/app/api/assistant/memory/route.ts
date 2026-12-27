import {
  enforceAssistantRateLimitAndGate,
  requireAuthenticatedStudent,
} from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  mapProposalRpcErrorStatus,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { withServerApiTelemetry } from '@/lib/observability-server';
import type { ApiTelemetryContext } from '@/lib/observability';

export const maxDuration = 10;

const MAX_BODY_BYTES = 8192;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PREF_KEY_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/i;
const FORBIDDEN_SUMMARY_RE = /<\s*\/?\s*(?:untrusted_|script)|[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/i;

type DynamicRpcClient = {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
};

function isMissingRpcError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === 'PGRST202' ||
    err.code === '42883' ||
    Boolean(err.message && /could not find the function|function\s+[^\s]+\s+does not exist/i.test(err.message))
  );
}

async function handleGet(request: Request, telemetry: ApiTelemetryContext) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const rpcClient = auth.client as unknown as DynamicRpcClient;
    const { data, error } = await rpcClient.rpc('list_student_scoped_memory');
    if (error) {
      if (isMissingRpcError(error)) {
        return Response.json(
          { memoryEnabled: true, privacyEpoch: 0, items: [], migrationPending: true },
          { headers: NO_STORE_HEADERS },
        );
      }
      return toolProblem('temporarily_unavailable', 503);
    }
    if (data === null) return toolProblem('sign_in_required', 401);
    const obj = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    return Response.json(
      {
        memoryEnabled: obj.memoryEnabled !== false,
        privacyEpoch: typeof obj.privacyEpoch === 'number' ? obj.privacyEpoch : 0,
        items: Array.isArray(obj.items) ? obj.items : [],
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_memory_get_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

async function handlePost(request: Request, telemetry: ApiTelemetryContext) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const body = await readBoundedJsonBody(request, signal, MAX_BODY_BYTES);
  if (signal.aborted) return toolProblem('request_timeout', 504);
  if ('tooLarge' in body) return toolProblem('body_too_large', 413);
  if ('invalid' in body) return toolProblem('invalid_request', 400);

  const raw =
    body.value && typeof body.value === 'object' && !Array.isArray(body.value)
      ? (body.value as Record<string, unknown>)
      : null;
  if (!raw) return toolProblem('invalid_request', 400);

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;
    const rpcClient = auth.client as unknown as DynamicRpcClient;

    // Toggle global memory pause/resume
    if (raw.action === 'set_enabled') {
      if (typeof raw.enabled !== 'boolean') return toolProblem('invalid_request', 400);
      // Privacy opt-out (enabled === false) MUST remain operational during emergency shutdown;
      // re-enabling AI memory honors global_ai_disabled / account_ai_paused (Q12).
      if (raw.enabled === true) {
        const gateBlock = await enforceAssistantRateLimitAndGate(auth.client, signal, { skipRateLimit: true });
        if (gateBlock) return gateBlock;
      }
      const { data, error } = await rpcClient.rpc('set_student_memory_enabled', {
        p_enabled: raw.enabled,
      });
      if (error) {
        if (isMissingRpcError(error)) {
          if (!raw.enabled) {
            const legacy = await rpcClient.rpc('disable_ai_memory_privacy');
            if (!legacy.error) {
              return Response.json({ memoryEnabled: false, migrationPending: true }, { headers: NO_STORE_HEADERS });
            }
          }
          return toolProblem('memory_migration_required', 503);
        }
        return toolProblem('temporarily_unavailable', 503);
      }
      if (data === null) return toolProblem('sign_in_required', 401);
      const obj = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
      if (typeof obj.error === 'string') return toolProblem(obj.error, mapProposalRpcErrorStatus(obj.error));
      return Response.json(
        { memoryEnabled: raw.enabled, privacyEpoch: obj.privacyEpoch ?? 0 },
        { headers: NO_STORE_HEADERS },
      );
    }

    const gateBlock = await enforceAssistantRateLimitAndGate(auth.client, signal, { skipRateLimit: true });
    if (gateBlock) return gateBlock;

    // Save a subject-scoped or habit learning memory chip
    const prefKey = typeof raw.prefKey === 'string' ? raw.prefKey.trim() : '';
    const summary = typeof raw.summary === 'string' ? raw.summary.trim().replace(/\s+/g, ' ') : '';
    const subjectId =
      raw.subjectId === undefined || raw.subjectId === null || raw.subjectId === ''
        ? null
        : typeof raw.subjectId === 'string' && UUID_RE.test(raw.subjectId.trim())
          ? raw.subjectId.trim()
          : 'INVALID';
    const subjectLabel =
      raw.subjectLabel === undefined || raw.subjectLabel === null
        ? null
        : typeof raw.subjectLabel === 'string'
          ? raw.subjectLabel.trim().slice(0, 120) || null
          : 'INVALID';

    if (!PREF_KEY_RE.test(prefKey)) return toolProblem('invalid_pref_key', 400);
    if (summary.length < 2 || summary.length > 140 || FORBIDDEN_SUMMARY_RE.test(summary)) {
      return toolProblem('invalid_summary', 400);
    }
    if (
      subjectId === 'INVALID' ||
      subjectLabel === 'INVALID' ||
      (subjectLabel !== null && FORBIDDEN_SUMMARY_RE.test(subjectLabel))
    ) {
      return toolProblem('invalid_subject', 400);
    }

    const { data, error } = await rpcClient.rpc('save_student_scoped_memory', {
      p_pref_key: prefKey,
      p_summary: summary,
      p_subject_id: subjectId,
      p_subject_label: subjectLabel,
    });
    if (error) {
      if (isMissingRpcError(error)) {
        return toolProblem('memory_migration_required', 503);
      }
      return toolProblem('temporarily_unavailable', 503);
    }
    if (data === null) return toolProblem('sign_in_required', 401);
    const obj = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return toolProblem(obj.error, mapProposalRpcErrorStatus(obj.error));
    }
    return Response.json({ item: obj }, { status: 201, headers: NO_STORE_HEADERS });
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_memory_post_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

async function handleDelete(request: Request, telemetry: ApiTelemetryContext) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const url = new URL(request.url);
    const prefKey = (url.searchParams.get('prefKey') ?? '').trim();
    if (!PREF_KEY_RE.test(prefKey)) return toolProblem('invalid_pref_key', 400);

    const rpcClient = auth.client as unknown as DynamicRpcClient;
    const { data, error } = await rpcClient.rpc('delete_student_scoped_memory', {
      p_pref_key: prefKey,
    });
    if (error) {
      if (isMissingRpcError(error)) {
        const fallback = await rpcClient.rpc('revoke_ai_preference_key', {
          p_pref_key: prefKey,
          p_source_key: null,
        });
        if (!fallback.error) {
          return Response.json({ revoked: true, prefKey }, { headers: NO_STORE_HEADERS });
        }
      }
      return toolProblem('temporarily_unavailable', 503);
    }
    if (data === null) return toolProblem('sign_in_required', 401);
    const obj = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return toolProblem(obj.error, mapProposalRpcErrorStatus(obj.error));
    }
    return Response.json({ revoked: true, prefKey }, { headers: NO_STORE_HEADERS });
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_memory_delete_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

export const GET = withServerApiTelemetry('assistant.memory', 'list_memory', handleGet, {
  routeTemplate: '/api/assistant/memory',
});
export const POST = withServerApiTelemetry('assistant.memory', 'save_memory', handlePost, {
  routeTemplate: '/api/assistant/memory',
});
export const DELETE = withServerApiTelemetry('assistant.memory', 'delete_memory', handleDelete, {
  routeTemplate: '/api/assistant/memory',
});

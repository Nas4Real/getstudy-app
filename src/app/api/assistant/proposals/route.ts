import { randomUUID } from 'node:crypto';
import type { Json } from '@backend/database.types';
import {
  AccountProposalError,
  buildDraftActionProposalFromPrompt,
  todayDateInTimeZone,
  validateProposalInput,
} from '@/lib/ai/account-proposals';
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

const MAX_BODY_BYTES = 65536;

async function handleGet(request: Request, telemetry: ApiTelemetryContext) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const url = new URL(request.url);
    const rawLimit = url.searchParams.get('limit');
    const parsedLimit = rawLimit ? Number(rawLimit) : 20;
    const limit =
      Number.isSafeInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 50
        ? parsedLimit
        : 20;

    const { data, error } = await auth.client.rpc('list_ai_action_proposals', {
      p_limit: limit,
    });
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);
    const obj = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof obj.error === 'string') {
      return toolProblem(obj.error, mapProposalRpcErrorStatus(obj.error));
    }

    return Response.json(
      { items: Array.isArray(obj.items) ? obj.items : [] },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_proposals_get_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

/**
 * Creates a PENDING confirm-before-write account action proposal.
 * NEVER writes to tasks, calendar_events, or flashcards until the student
 * explicitly confirms the exact previewed payloadSha256 via POST .../confirm.
 */
async function handlePost(request: Request, telemetry: ApiTelemetryContext) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const body = await readBoundedJsonBody(request, signal, MAX_BODY_BYTES);
  if (signal.aborted) return toolProblem('request_timeout', 504);
  if ('tooLarge' in body) return toolProblem('body_too_large', 413);
  if ('invalid' in body) return toolProblem('invalid_request', 400);

  if (!body.value || typeof body.value !== 'object' || Array.isArray(body.value)) {
    return toolProblem('invalid_request', 400);
  }
  const raw = body.value as Record<string, unknown>;

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const gateBlock = await enforceAssistantRateLimitAndGate(auth.client, signal);
    if (gateBlock) return gateBlock;

    let warnings: readonly string[] = [];
    let proposalInputCandidate: unknown = raw;

    // Optional deterministic natural-language draft mode: { prompt, clientRequestId?, todayDate?, timeZone? }
    if (typeof raw.prompt === 'string' && raw.actionKind === undefined) {
      const [{ data: subjectsData }, { data: profileData }] = await Promise.all([
        auth.client.from('subjects').select('id,name').order('name', { ascending: true }),
        auth.client.from('profiles').select('time_zone').eq('id', auth.user.id).maybeSingle(),
      ]);
      const subjects = (subjectsData ?? []).map((s) => ({ id: String(s.id), name: String(s.name) }));
      const timeZone =
        typeof raw.timeZone === 'string' && raw.timeZone.trim().length > 0
          ? raw.timeZone.trim()
          : typeof profileData?.time_zone === 'string' && profileData.time_zone.trim().length > 0
            ? profileData.time_zone.trim()
            : 'UTC';
      let draft;
      try {
        const todayDate =
          typeof raw.todayDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.todayDate.trim())
            ? raw.todayDate.trim()
            : todayDateInTimeZone(timeZone);
        draft = buildDraftActionProposalFromPrompt(raw.prompt, {
          subjects,
          todayDate,
          timeZone,
        });
      } catch (err) {
        if (err instanceof AccountProposalError) {
          return toolProblem(err.code, 400);
        }
        return toolProblem('could_not_parse_action_prompt', 400);
      }
      if (!draft) {
        return toolProblem('could_not_parse_action_prompt', 400);
      }
      warnings = draft.warnings;
      proposalInputCandidate = {
        actionKind: draft.actionKind,
        payload: draft.payload,
        summary: draft.summary,
        clientRequestId:
          typeof raw.clientRequestId === 'string' && raw.clientRequestId.trim().length > 0
            ? raw.clientRequestId.trim()
            : `draft-${randomUUID()}`,
      };
    }

    let validated;
    try {
      validated = validateProposalInput(proposalInputCandidate);
    } catch (err) {
      if (err instanceof AccountProposalError) {
        return toolProblem(err.code, mapProposalRpcErrorStatus(err.code));
      }
      return toolProblem('invalid_request', 400);
    }

    const { data, error } = await auth.client.rpc('create_ai_action_proposal', {
      p_action_kind: validated.actionKind,
      p_payload: validated.payload as unknown as Json,
      p_summary: validated.summary,
      p_client_request_id: validated.clientRequestId,
    });
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof record.error === 'string') {
      return toolProblem(record.error, mapProposalRpcErrorStatus(record.error));
    }

    // Fail closed if server canonical digest ever diverges from TypeScript canonical digest.
    if (record.payloadSha256 !== validated.payloadSha256) {
      return toolProblem('payload_digest_mismatch', 500);
    }

    return Response.json(
      { proposal: record, warnings },
      { status: record.reused === true ? 200 : 201, headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_proposals_post_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

export const GET = withServerApiTelemetry('assistant.proposals', 'list_proposals', handleGet, {
  routeTemplate: '/api/assistant/proposals',
});
export const POST = withServerApiTelemetry('assistant.proposals', 'create_proposal', handlePost, {
  routeTemplate: '/api/assistant/proposals',
});

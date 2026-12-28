import {
  enforceAssistantRateLimitAndGate,
  requireAuthenticatedStudent,
} from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  UUID_PARAM_RE,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { issueConflictReplacementOffer } from '@/lib/ai/proactive-coach-adapter';
import type { ProactiveCoachActionKind, ProactiveSituationKind } from '@/lib/ai/proactive-study-coach';
import { emitServerMetric } from '@/lib/observability-server';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';

export const maxDuration = 10;

const MAX_BODY_BYTES = 512;
const ALLOWED_BODY_KEYS = new Set(['offerId', 'includeAttachment']);

function mapAcceptErrorStatus(code: string): number {
  switch (code) {
    case 'invalid_offer_id':
    case 'invalid_request':
    case 'subtask_limit_exceeded':
      return 400;
    case 'sign_in_required':
      return 401;
    case 'account_ai_paused':
    case 'mfa_aal2_required':
    case 'offer_integrity_mismatch':
      return 403;
    case 'offer_not_found':
    case 'subject_not_found':
      return 404;
    case 'slot_conflict':
    case 'duplicate_exam_same_day':
    case 'offer_dismissed':
    case 'target_task_unavailable':
      return 409;
    case 'offer_expired':
      return 410;
    case 'global_ai_disabled':
    case 'ai_disabled':
    case 'busy_retry':
    default:
      return 503;
  }
}

export async function POST(request: Request) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const botDenied = await verifyBotIdIfHosted('assistant.proactive.accept');
  if (botDenied) return botDenied;

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const body = await readBoundedJsonBody(request, signal, MAX_BODY_BYTES);
  if (signal.aborted) return toolProblem('request_timeout', 504);
  if ('tooLarge' in body) return toolProblem('body_too_large', 413);
  if ('invalid' in body) return toolProblem('invalid_request', 400);

  if (!body.value || typeof body.value !== 'object' || Array.isArray(body.value)) {
    return toolProblem('invalid_request', 400);
  }
  const raw = body.value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      return toolProblem('unexpected_field', 400);
    }
  }
  const offerId = typeof raw.offerId === 'string' ? raw.offerId.trim() : '';
  if (!UUID_PARAM_RE.test(offerId)) {
    return toolProblem('invalid_offer_id', 400);
  }
  if (raw.includeAttachment !== undefined && typeof raw.includeAttachment !== 'boolean') {
    return toolProblem('invalid_request', 400);
  }
  const includeAttachment = raw.includeAttachment !== false;

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const gateErr = await enforceAssistantRateLimitAndGate(auth.client, signal, {
      skipRateLimit: true,
      routeTemplate: '/api/assistant/proactive/accept',
    });
    if (gateErr) return gateErr;

    const { data, error } = await auth.client.rpc('accept_proactive_coach_offer', {
      p_offer_id: offerId,
      p_include_attachment: includeAttachment,
    });
    if (error) {
      const pgCode = (error as { code?: string }).code;
      if (pgCode === '40P01' || pgCode === '55P03') {
        return toolProblem('busy_retry', 503);
      }
      return toolProblem('temporarily_unavailable', 503);
    }
    if (data === null) return toolProblem('sign_in_required', 401);

    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof record.error === 'string') {
      if (record.error === 'slot_conflict') {
        emitServerMetric('ai.proactive.conflict', 1, {
          action: typeof record.actionKind === 'string' ? record.actionKind : 'unknown',
        });
        const alt =
          typeof record.situationKind === 'string' &&
          typeof record.actionKind === 'string' &&
          record.payload &&
          typeof record.payload === 'object' &&
          !Array.isArray(record.payload)
            ? await issueConflictReplacementOffer({
                client: auth.client,
                userId: auth.user.id,
                sessionId: auth.sessionId,
                jwtAal: auth.aal,
                conflictedOfferId: offerId,
                situationKind: record.situationKind as ProactiveSituationKind,
                actionKind: record.actionKind as ProactiveCoachActionKind,
                originalPayload: record.payload as Record<string, unknown>,
                attachDocumentId: typeof record.attachDocumentId === 'string' ? record.attachDocumentId : null,
              })
            : null;
        return Response.json(
          {
            error: { code: 'slot_conflict' },
            alternativeOffer: alt,
          },
          { status: 409, headers: NO_STORE_HEADERS },
        );
      }
      return toolProblem(record.error, mapAcceptErrorStatus(record.error));
    }

    emitServerMetric('ai.proactive.accepted', 1, {
      action: typeof record.actionKind === 'string' ? record.actionKind : 'unknown',
      replay: record.alreadyAccepted === true ? 'true' : 'false',
    });

    return Response.json(
      { receipt: record },
      { status: 200, headers: NO_STORE_HEADERS },
    );
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

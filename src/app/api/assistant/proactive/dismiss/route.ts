import { requireAuthenticatedStudent } from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  UUID_PARAM_RE,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { emitServerMetric } from '@/lib/observability-server';

export const maxDuration = 10;

const MAX_BODY_BYTES = 512;
const ALLOWED_BODY_KEYS = new Set(['offerId', 'navigationId', 'disableAll']);

/**
 * Dismisses a single proactive suggestion (idempotent per offerId/navigationId)
 * or disables proactive suggestions globally.
 * Intentionally exempt from the global AI kill switch (Guardrail B).
 */
export async function POST(request: Request) {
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
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_BODY_KEYS.has(key)) {
      return toolProblem('unexpected_field', 400);
    }
  }

  let offerId: string | null = null;
  if (raw.offerId !== undefined && raw.offerId !== null) {
    if (typeof raw.offerId !== 'string' || !UUID_PARAM_RE.test(raw.offerId.trim())) {
      return toolProblem('invalid_offer_id', 400);
    }
    offerId = raw.offerId.trim();
  }

  let navigationId: string | null = null;
  if (raw.navigationId !== undefined && raw.navigationId !== null) {
    if (typeof raw.navigationId !== 'string' || !UUID_PARAM_RE.test(raw.navigationId.trim())) {
      return toolProblem('invalid_navigation_id', 400);
    }
    navigationId = raw.navigationId.trim();
  }

  if (raw.disableAll !== undefined && typeof raw.disableAll !== 'boolean') {
    return toolProblem('invalid_request', 400);
  }
  const disableAll = raw.disableAll === true;

  if (!disableAll && !offerId && !navigationId) {
    return toolProblem('invalid_request', 400);
  }

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('dismiss_proactive_coach_offer', {
      p_offer_id: offerId,
      p_navigation_id: navigationId,
      p_disable_all: disableAll,
    });
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof record.error === 'string') {
      return toolProblem(record.error, record.error === 'offer_not_found' ? 404 : 400);
    }

    emitServerMetric('ai.proactive.dismissed', 1, {
      disable_all: disableAll ? 'true' : 'false',
      duplicate: record.alreadyDismissed === true ? 'true' : 'false',
    });

    return Response.json(record, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

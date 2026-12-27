import { requireAuthenticatedStudent } from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';

export const maxDuration = 10;

const MAX_BODY_BYTES = 256;

export async function GET(request: Request) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('get_proactive_coach_preferences');
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    return Response.json({ preferences: data }, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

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
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] !== 'enabled' || typeof raw.enabled !== 'boolean') {
    return toolProblem('invalid_request', 400);
  }

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('set_proactive_coach_enabled', {
      p_enabled: raw.enabled,
    });
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    return Response.json({ preferences: data }, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

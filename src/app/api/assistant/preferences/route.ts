import { requireAuthenticatedStudent } from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  mapProposalRpcErrorStatus,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import {
  PersonalizationError,
  normalizeStudentMemoryRow,
  validateTutorMemoryInput,
} from '@/lib/ai/personalization';

export const maxDuration = 10;

const MAX_BODY_BYTES = 16384;

export async function GET(request: Request) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('get_ai_tutor_preferences');
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    return Response.json(
      { preferences: normalizeStudentMemoryRow(data) },
      { headers: NO_STORE_HEADERS },
    );
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

export async function PUT(request: Request) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const body = await readBoundedJsonBody(request, signal, MAX_BODY_BYTES);
  if (signal.aborted) return toolProblem('request_timeout', 504);
  if ('tooLarge' in body) return toolProblem('body_too_large', 413);
  if ('invalid' in body) return toolProblem('invalid_request', 400);

  let validated;
  try {
    validated = validateTutorMemoryInput(body.value);
  } catch (err) {
    if (err instanceof PersonalizationError) {
      return toolProblem(err.code, 400);
    }
    return toolProblem('invalid_request', 400);
  }

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('save_ai_tutor_preferences', {
      p_language: validated.language,
      p_depth: validated.depth,
      p_course_first: validated.courseFirst,
      p_study_goal: validated.studyGoal,
      p_study_notes: validated.studyNotes,
    });
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);
    if (typeof data === 'object' && data !== null && 'error' in data && typeof (data as Record<string, unknown>).error === 'string') {
      const errCode = String((data as Record<string, unknown>).error);
      return toolProblem(errCode, mapProposalRpcErrorStatus(errCode));
    }

    return Response.json(
      { preferences: normalizeStudentMemoryRow(data) },
      { headers: NO_STORE_HEADERS },
    );
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

export async function DELETE(request: Request) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('clear_ai_tutor_preferences');
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    return Response.json(
      {
        cleared: true,
        preferences: normalizeStudentMemoryRow(record.preferences),
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

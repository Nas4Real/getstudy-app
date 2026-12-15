import { requireAuthenticatedStudent } from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  UUID_PARAM_RE,
  mapProposalRpcErrorStatus,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';

export const maxDuration = 10;

export async function POST(
  request: Request,
  context: { params: Promise<{ proposalId: string }> },
) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const { proposalId } = await context.params;
  if (!UUID_PARAM_RE.test(proposalId)) {
    return toolProblem('invalid_proposal_id', 400);
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('cancel_ai_action_proposal', {
      p_proposal_id: proposalId,
    });
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof record.error === 'string') {
      return toolProblem(record.error, mapProposalRpcErrorStatus(record.error));
    }

    return Response.json(
      { cancellation: record },
      { headers: NO_STORE_HEADERS },
    );
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

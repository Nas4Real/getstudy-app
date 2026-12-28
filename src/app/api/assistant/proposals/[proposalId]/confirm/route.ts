import {
  AccountProposalError,
  validateProposalConfirmInput,
} from '@/lib/ai/account-proposals';
import {
  enforceAssistantRateLimitAndGate,
  requireAuthenticatedStudent,
} from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  UUID_PARAM_RE,
  mapProposalRpcErrorStatus,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';

export const maxDuration = 10;

const MAX_BODY_BYTES = 1024;

export async function POST(
  request: Request,
  context: { params: Promise<{ proposalId: string }> },
) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const botDenied = await verifyBotIdIfHosted('assistant.proposals.confirm');
  if (botDenied) return botDenied;
  const { proposalId } = await context.params;
  if (!UUID_PARAM_RE.test(proposalId)) {
    return toolProblem('invalid_proposal_id', 400);
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const body = await readBoundedJsonBody(request, signal, MAX_BODY_BYTES);
  if (signal.aborted) return toolProblem('request_timeout', 504);
  if ('tooLarge' in body) return toolProblem('body_too_large', 413);
  if ('invalid' in body) return toolProblem('invalid_request', 400);

  let validated;
  try {
    validated = validateProposalConfirmInput(body.value);
  } catch (err) {
    if (err instanceof AccountProposalError) {
      return toolProblem(err.code, 400);
    }
    return toolProblem('invalid_request', 400);
  }

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const gateErr = await enforceAssistantRateLimitAndGate(auth.client, signal, { skipRateLimit: true });
    if (gateErr) return gateErr;

    const { data, error } = await auth.client.rpc('confirm_ai_action_proposal', {
      p_proposal_id: proposalId,
      p_expected_payload_sha256: validated.payloadSha256,
    });
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    if (typeof record.error === 'string') {
      return toolProblem(record.error, mapProposalRpcErrorStatus(record.error));
    }

    return Response.json(
      { confirmation: record },
      { headers: NO_STORE_HEADERS },
    );
  } catch {
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

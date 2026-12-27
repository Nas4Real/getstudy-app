import { AccountProposalError } from '@/lib/ai/account-proposals';
import {
  enforceAssistantRateLimitAndGate,
  requireAuthenticatedStudent,
} from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { runChatStudyWorkflow } from '@/lib/ai/chat-study-workflows';
import type { ChatWorkflowKind, ResolvedTutorLanguage } from '@/lib/ai/chat-intent-router';
import { withServerApiTelemetry } from '@/lib/observability-server';
import type { ApiTelemetryContext } from '@/lib/observability';

export const maxDuration = 10;

const MAX_BODY_BYTES = 16384;
const ALLOWED_WORKFLOWS = new Set<string>([
  'decompose_task',
  'exam_revision_plan',
  'chapter_flashcards',
  'weak_chapter_quiz',
  'import_timetable_subjects',
]);

/**
 * Backward-compatible thin HTTP wrapper delegating to `src/lib/ai/chat-study-workflows.ts`.
 * In the student UI, workflows now trigger automatically inside `/api/assistant/ask` chat.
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

  const raw =
    body.value && typeof body.value === 'object' && !Array.isArray(body.value)
      ? (body.value as Record<string, unknown>)
      : null;
  if (!raw || typeof raw.workflow !== 'string' || !ALLOWED_WORKFLOWS.has(raw.workflow)) {
    return toolProblem('unsupported_workflow', 400);
  }

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const gateBlock = await enforceAssistantRateLimitAndGate(auth.client, signal);
    if (gateBlock) return gateBlock;

    const language: ResolvedTutorLanguage =
      raw.language === 'fr' || raw.language === 'ar' || raw.language === 'en' ? raw.language : 'en';

    const result = await runChatStudyWorkflow({
      client: auth.client,
      userId: auth.user.id,
      workflow: raw.workflow as ChatWorkflowKind,
      question: typeof raw.topic === 'string' ? raw.topic : raw.workflow,
      language,
      timeZone: typeof raw.timeZone === 'string' ? raw.timeZone : undefined,
      explicitTaskId: typeof raw.taskId === 'string' ? raw.taskId : null,
      explicitSubjectId: typeof raw.subjectId === 'string' ? raw.subjectId : null,
      explicitTopic: typeof raw.topic === 'string' ? raw.topic : null,
    });

    if (result.status === 'action_proposals_batch') {
      return Response.json(
        { workflow: result.workflow, summary: result.summary, proposals: result.proposals, warnings: result.warnings },
        { status: 201, headers: NO_STORE_HEADERS },
      );
    }
    if (result.status === 'practice_drill') {
      return Response.json(
        { workflow: 'weak_chapter_quiz', mode: 'practice_drill', focusTopic: result.focusTopic, questions: result.questions },
        { status: 200, headers: NO_STORE_HEADERS },
      );
    }
    return Response.json(result, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err) {
    if (err instanceof AccountProposalError) return toolProblem(err.code, 400);
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_workflows_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

export const POST = withServerApiTelemetry('assistant.workflows', 'run_workflow', handlePost, {
  routeTemplate: '/api/assistant/workflows',
});

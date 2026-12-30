import { createHash, randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import {
  getLocalAssistantEmbeddingDetailed,
  resolveInteractiveEmbeddingTimeoutMs,
  warmRemoteEmbeddingService,
  type EmbeddingFallbackReason,
} from '@/lib/ai/local-embeddings';
import { verifySameOriginIfPresent } from '@/lib/ai/assistant-tools-http';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';
import {
  classifyClosedFailureCode,
  formatConversationalGreeting,
  matchConversationalGreeting,
  runLiveRoutedTutorForAsk,
  runLiveSemanticIntentClassificationForAsk,
  type LiveTutorServerTelemetry,
} from '@/lib/ai/live-tutor';
import { resolveConfiguredSchemaVersion } from '@/lib/ai/gateway/structured-schema-v2';
import {
  detectPromptLanguage,
  detectTurnCompositionCues,
  formatLocalProfileSelfReply,
  isDocumentReferentialWithoutScope,
  isWorkspaceContextRelevantQuestion,
  resolveConversationLanguage,
  routeStudentChatIntent,
  type PedagogicalSkillId,
} from '@/lib/ai/chat-intent-router';
import {
  buildCompactWorkspaceContextJson,
  loadWorkspaceReadSnapshot,
  tryDraftChatActionProposal,
} from '@/lib/ai/workspace-context';
import { runChatStudyWorkflow } from '@/lib/ai/chat-study-workflows';
import { runProactiveStudyCoach } from '@/lib/ai/proactive-coach-adapter';
import { classifyProactiveSituation } from '@/lib/ai/proactive-study-coach';
import {
  detectStudentContextFromChat,
  detectStudentContextFromWorkspace,
} from '@/lib/ai/student-context-detector';
import { detectLearnerSignal } from '@/lib/ai/learner-signal-detector';
import { runFailFastParallel } from '@/lib/ai/fail-fast';
import type { SuggestedMemoryChip } from '@/lib/workspace/assistant';
import {
  DEFAULT_STUDENT_TUTOR_MEMORY,
  normalizeStudentMemoryRow,
  toTutorPreferences,
  type StudentTutorMemory,
} from '@/lib/ai/personalization';
import { classifyErrorOutcome, logServerEvent } from '@/lib/observability';
import {
  captureServerError,
  emitServerMetric,
  statusClassOf,
} from '@/lib/observability-server';
import { parseAskInput, retrieveAssistantEvidence } from '@/lib/workspace/assistant';
import {
  ASK_WIRE_LIMITS,
  canonicalizeHistoryTurnText,
  extractCanonicalHistoryTurnText,
} from '@/lib/ai/ask-client-contract';
import {
  parseWorkingSetRpcSnapshot,
  resolveStructuredConversationContext,
  toClientWorkingSetSummary,
  type ClarificationKind,
  type ClientWorkingSetSummary,
  type ConversationFocusDomain,
  type ConversationWorkingSetSnapshot,
} from '@/lib/ai/conversation-context-resolver';
import {
  checkStaleWorkingSetPrecondition,
  commitTurnWorkingSetAndFocus,
  formatContextualClarificationReply,
  resolveTurnPlan,
  type WorkingSetRpcClientLike,
} from '@/lib/ai/turn-orchestrator';
import {
  isV6SemanticPlannerEnabled,
  reconcileSemanticProposalToTurnPlan,
  shouldInvokeSemanticPlanner,
} from '@/lib/ai/semantic-intent-planner';
import { classifyTelemetryIntentKind } from '@/lib/ai/router/adaptive-tier';
import {
  EXECUTION_ENVELOPE_DEFAULTS,
  createExecutionEnvelope,
  elapsedEnvelopeSeconds,
  remainingEnvelopeRouteMs,
} from '@/lib/ai/execution-envelope';
import { recordCanaryDebugTrace } from '@/lib/ai/canary-debug-trace';

export const maxDuration = 45;

const maxBodyBytes = ASK_WIRE_LIMITS.maxBodyBytes;
const PREMIUM_ROUTE_DEADLINE_MS = EXECUTION_ENVELOPE_DEFAULTS.adaptivePremiumHardCeilingMs;
const SEARCH_ROUTE_DEADLINE_MS = ASK_WIRE_LIMITS.serverSearchDeadlineMs;
const SETTLE_VERIFY_RESERVE_MS = EXECUTION_ENVELOPE_DEFAULTS.settleAndFence2ReserveMs;
const cacheHeaders = { 'Cache-Control': 'private, no-store' };
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function elapsedMsSince(startMonotonicMs: number): number {
  return Math.max(0, Math.round(performance.now() - startMonotonicMs));
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const IANA_TZ_RE = /^(?:UTC|Etc\/GMT(?:[+-]\d{1,2})?|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/;

function isValidIanaTimeZone(tz: string): boolean {
  if (!IANA_TZ_RE.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function problem(code: string, status: number, headers?: Record<string, string>) {
  return Response.json({ error: { code } }, { status, headers: { ...cacheHeaders, ...headers } });
}

function scheduleAfterResponse(task: () => Promise<void> | void): void {
  const safeTask = async () => {
    try {
      await task();
    } catch {
      // Never throw inside after()
    }
  };
  try {
    after(safeTask);
  } catch {
    // Fallback when invoked outside a Next.js request scope (e.g. unit tests)
    void safeTask();
  }
}

async function readBody(request: Request, signal: AbortSignal) {
  if (Number(request.headers.get('content-length')) > maxBodyBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return { invalid: true } as const;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const bytes = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > maxBodyBytes) {
        cancel();
        return null;
      }
      bytes.set(value, length);
      length += value.length;
    }
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))) as unknown };
  } catch {
    return { invalid: true } as const;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function resolveSkillForTurn(
  override: string | undefined,
  suggested: PedagogicalSkillId | undefined,
  memory: StudentTutorMemory,
): string {
  if (override && override !== 'auto') return override;
  if (suggested) return suggested;
  const mode = (memory as { teachingMode?: string }).teachingMode;
  if (mode === 'exam_rigor') return 'exam_rigor_v1';
  if (mode === 'guided_hints') return 'guided_hints_v1';
  if (mode === 'concept_first') return 'concept_intuition_v1';
  if (mode === 'direct') return 'direct_v1';
  return 'course_explainer_v1';
}

export async function POST(request: Request) {
  const requestId = randomUUID();
  const startedAtMs = performance.now();
  if (!verifySameOriginIfPresent(request)) {
    return problem('csrf_origin_mismatch', 403, { 'X-Request-Id': requestId });
  }
  const botDenied = await verifyBotIdIfHosted('assistant.ask', { correlationId: requestId });
  if (botDenied) return botDenied;
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return problem('unsupported_media_type', 415);
  }
  const rawHeaderIdemKey = request.headers.get('idempotency-key');
  if (rawHeaderIdemKey !== null && !IDEMPOTENCY_KEY_RE.test(rawHeaderIdemKey.trim())) {
    return problem('invalid_idempotency_key', 400);
  }
  const readSignal = AbortSignal.any([request.signal, AbortSignal.timeout(2500)]);
  const logAbortOrTimeout = (sig: AbortSignal) => {
    const classified = classifyErrorOutcome(undefined, sig);
    const durationMs = elapsedMsSince(startedAtMs);
    logServerEvent({
      level: classified.outcome === 'aborted' ? 'info' : 'error',
      scope: 'assistant.ask',
      event: 'ask_request',
      status: 504,
      durationMs,
      outcome: classified.outcome,
      errorCode: classified.errorCode,
      correlationId: requestId,
      entryPoint: 'http',
    });
    emitServerMetric('ai.ask.requests', 1, {
      scope: 'assistant.ask',
      route: '/api/assistant/ask',
      status_class: '5xx',
      outcome: classified.outcome,
    });
    emitServerMetric('ai.ask.duration_ms', durationMs, {
      scope: 'assistant.ask',
      route: '/api/assistant/ask',
      outcome: classified.outcome,
    });
    return problem('request_timeout', 504, { 'X-Request-Id': requestId });
  };
  if (readSignal.aborted) return logAbortOrTimeout(readSignal);
  const body = await readBody(request, readSignal);
  if (readSignal.aborted) return logAbortOrTimeout(readSignal);
  if (body === null) return problem('body_too_large', 413);
  const input = 'value' in body ? parseAskInput(body.value) : null;
  if (!input) return problem('invalid_request', 400);

  const idempotencyKey = rawHeaderIdemKey?.trim() || input.clientRequestId || null;

  const isAutoMode = input.mode === 'auto';
  // F13 / A09: Anchor the single monotonic ExecutionEnvelope strictly at HTTP request entry
  // (`startedAtMs = performance.now()` BEFORE BotID & readBody, while readBody remains bounded at 2500ms)
  // so outer ceiling, provider budget, backup failover, and settle/Fence-2 reserve share one un-resettable clock inside maxDuration=45s.
  const routeStartMs = startedAtMs;
  const routeBudgetMs = input.generate === true || isAutoMode ? PREMIUM_ROUTE_DEADLINE_MS : SEARCH_ROUTE_DEADLINE_MS;
  const executionEnvelope = createExecutionEnvelope({
    requestStartedAtMs: routeStartMs,
    hardCeilingMs: routeBudgetMs,
    settleAndFence2ReserveMs: SETTLE_VERIFY_RESERVE_MS,
  });
  const remainingRouteMs = () => remainingEnvelopeRouteMs(executionEnvelope);
  if (remainingRouteMs() < 250) return logAbortOrTimeout(AbortSignal.timeout(1));
  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(remainingRouteMs()),
  ]);

  try {
    const authStart = performance.now();
    const client = await serverSupabase(signal);
    const session = await requireVerifiedSession(client, { signal });
    const authMs = Math.max(0, Math.round((performance.now() - authStart) * 100) / 100);
    if (signal.aborted || (!session.ok && session.reason === 'aborted')) return logAbortOrTimeout(signal);
    if (!session.ok && session.reason === 'unavailable') {
      const durationMs = elapsedMsSince(startedAtMs);
      logServerEvent({
        level: 'error',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 503,
        durationMs,
        outcome: 'unavailable',
        errorCode: 'auth_dependency_unavailable',
        correlationId: requestId,
        entryPoint: 'http',
        stages: { authMs },
      });
      emitServerMetric('ai.ask.requests', 1, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        status_class: '5xx',
        outcome: 'unavailable',
      });
      return problem('temporarily_unavailable', 503, { 'X-Request-Id': requestId });
    }
    if (!session.ok) {
      const durationMs = elapsedMsSince(startedAtMs);
      const isMfa = session.reason === 'mfa_aal2_required';
      const errCode = isMfa ? 'mfa_aal2_required' : 'sign_in_required';
      const errStatus = isMfa ? 403 : 401;
      logServerEvent({
        level: 'warn',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: errStatus,
        durationMs,
        outcome: 'denied',
        errorCode: errCode,
        correlationId: requestId,
        entryPoint: 'http',
        stages: { authMs },
      });
      emitServerMetric('ai.ask.requests', 1, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        status_class: '4xx',
        outcome: 'denied',
      });
      return problem(errCode, errStatus, { 'X-Request-Id': requestId });
    }
    const data = { user: { ...session.user, id: session.user.id ?? '' } };

    const rateLimitStart = performance.now();
    const { data: wait } = await client.rpc('consume_assistant_query').throwOnError();
    const rateLimitMs = Math.max(0, Math.round((performance.now() - rateLimitStart) * 100) / 100);
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0) {
      return problem('temporarily_unavailable', 503, { 'X-Request-Id': requestId });
    }
    if (wait > 0) {
      // Non-blocking zero-PII safety telemetry via service_role inside after() (no-op when service key unset)
      scheduleAfterResponse(async () => {
        const serviceClient = getServiceRoleSupabase();
        if (!serviceClient) return;
        await serviceClient.rpc('record_ai_safety_event', {
          p_event_kind: 'rate_limit_429',
          p_route_template: '/api/assistant/ask',
        });
      });
      const durationMs = elapsedMsSince(startedAtMs);
      logServerEvent({
        level: 'warn',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 429,
        durationMs,
        outcome: 'denied',
        errorCode: 'rate_limited',
        correlationId: requestId,
        entryPoint: 'http',
        stages: { authMs, rateLimitMs },
      });
      emitServerMetric('ai.ask.requests', 1, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        status_class: '4xx',
        outcome: 'denied',
      });
      return problem('rate_limited', 429, { 'Retry-After': String(wait), 'X-Request-Id': requestId });
    }

    // Stage 2 (#6): Authoritative global_ai_disabled / account_ai_paused kill switch
    // immediately after auth + rate-limit, BEFORE intent routing, workflows, embeddings, retrieval, or memory writes.
    const dynGateRpc = client as unknown as {
      rpc: (
        fn: string,
        args?: Record<string, unknown>,
      ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
    };
    const { data: runtimeGateData, error: runtimeGateErr } = await dynGateRpc.rpc('check_ai_runtime_gate');
    if (signal.aborted) return logAbortOrTimeout(signal);
    if (runtimeGateErr) {
      const missingGate =
        runtimeGateErr.code === '42883' ||
        runtimeGateErr.code === 'PGRST202' ||
        Boolean(runtimeGateErr.message && /could not find the function|does not exist/i.test(runtimeGateErr.message));
      if (!missingGate || process.env.VERCEL_ENV === 'production') {
        return problem('temporarily_unavailable', 503, { 'X-Request-Id': requestId });
      }
    } else if (!runtimeGateData || typeof runtimeGateData !== 'object' || Array.isArray(runtimeGateData)) {
      return problem('temporarily_unavailable', 503, { 'X-Request-Id': requestId });
    } else if ((runtimeGateData as { allowed?: unknown }).allowed !== true) {
      const gateReason =
        typeof (runtimeGateData as { reason?: unknown }).reason === 'string'
          ? (runtimeGateData as { reason: string }).reason
          : 'ai_disabled';
      const gateStatus = gateReason === 'sign_in_required' ? 401 : gateReason === 'account_ai_paused' ? 403 : 503;
      return problem(gateReason === 'global_ai_disabled' ? 'ai_disabled' : gateReason, gateStatus, {
        'X-Request-Id': requestId,
      });
    }

    const detectedLanguage = detectPromptLanguage(input.question);
    const wantsSseStream =
      (request.headers.get('accept') ?? '').toLowerCase().includes('text/event-stream');

    // H20: Mandatory auth + consume_assistant_query ALWAYS execute first (above).
    // Now route auto-mode intent BEFORE optional preference/memory/retrieval DB calls
    // so simple greetings perform zero optional DB round-trips!
    const preRoute = isAutoMode
      ? routeStudentChatIntent(input.question, {
          hasExplicitScope: Boolean(input.documentId || input.chapterId || input.documentName),
        })
      : null;

    if (isAutoMode && preRoute?.intent === 'greeting') {
      let greetingWorkingSet: ClientWorkingSetSummary | undefined;
      if (input.conversationId && input.workingSetAction === 'detach') {
        try {
          const { data: wsRead } = await client.rpc('get_assistant_conversation_working_set', {
            p_conversation_id: input.conversationId,
          });
          const curWs = parseWorkingSetRpcSnapshot(wsRead, input.conversationId);
          if (curWs && curWs.scopeKind !== 'none') {
            const committed = await commitTurnWorkingSetAndFocus({
              client: client as unknown as WorkingSetRpcClientLike,
              conversationId: input.conversationId,
              expectedVersion: input.expectedWorkingSetVersion ?? curWs.workingSetVersion,
              preserveScope: false,
              scopeKind: 'none',
              documents: [],
              lastTurnId: requestId,
              lastFocusDomain: 'none',
              fallbackSnapshot: curWs,
            });
            greetingWorkingSet = committed.summary;
          } else if (curWs) {
            greetingWorkingSet = toClientWorkingSetSummary(curWs);
          }
        } catch {
          // Best-effort detach on greeting
        }
      }
      const greeting =
        matchConversationalGreeting(input.question, detectedLanguage) ??
        formatConversationalGreeting(detectedLanguage);
      const durationMs = elapsedMsSince(startedAtMs);
      logServerEvent({
        level: 'info',
        scope: 'assistant.ask',
        event: 'ask_greeting',
        status: 200,
        durationMs,
        outcome: 'ok',
        correlationId: requestId,
        entryPoint: 'http',
        stages: { authMs, rateLimitMs, prefsMs: 0 },
      });
      emitServerMetric('ai.ask.requests', 1, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        status_class: '2xx',
        outcome: 'ok',
        intent: 'greeting',
      });
      emitServerMetric('ai.ask.duration_ms', durationMs, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        outcome: 'ok',
        intent: 'greeting',
      });
      const greetingPayload = {
        status: 'chat' as const,
        reply: greeting,
        detectedLanguage,
        ...(greetingWorkingSet ? { workingSet: greetingWorkingSet } : {}),
      };
      scheduleAfterResponse(() =>
        recordCanaryDebugTrace({
          correlationId: requestId,
          ownerId: data.user.id,
          conversationId: input.conversationId ?? null,
          routeEvent: 'ask_greeting',
          routeIntent: 'greeting',
          outcome: 'ok',
          routeTier: 'local',
          detectedLanguage,
          totalMs: durationMs,
          promptText: input.question,
          inputContext: {
            mode: input.mode,
            documentId: input.documentId ?? null,
            workingSetAction: input.workingSetAction ?? null,
            historyCount: input.history?.length ?? 0,
            fastPath: true,
          },
          responsePayload: greetingPayload,
          stages: [
            { stage: 'auth', executed: true, ms: authMs, ok: true },
            { stage: 'rate_limit', executed: true, ms: rateLimitMs, ok: true },
          ],
        }),
      );
      return Response.json(
        greetingPayload,
        { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
      );
    }

    // Load saved student tutor preferences and server-owned conversation working set (PR 2A F04) in parallel.
    let studentMemory = DEFAULT_STUDENT_TUTOR_MEMORY;
    let serverWorkingSet: ConversationWorkingSetSnapshot | null = null;
    let prefsMs = 0;
    if (isAutoMode || input.generate === true || input.conversationId) {
      const prefsStart = performance.now();
      const [prefOutcome, wsOutcome] = await Promise.allSettled([
        isAutoMode || input.generate === true
          ? client.rpc('get_ai_tutor_preferences')
          : Promise.resolve({ data: null, error: null }),
        input.conversationId
          ? client.rpc('get_assistant_conversation_working_set', {
              p_conversation_id: input.conversationId,
            })
          : Promise.resolve({ data: null, error: null }),
      ]);
      if (prefOutcome.status === 'fulfilled' && prefOutcome.value.data !== null && prefOutcome.value.data !== undefined) {
        studentMemory = normalizeStudentMemoryRow(prefOutcome.value.data);
      }
      if (input.conversationId && wsOutcome.status === 'fulfilled' && !wsOutcome.value.error) {
        serverWorkingSet = parseWorkingSetRpcSnapshot(wsOutcome.value.data, input.conversationId);
      }
      // v6 PR 1: Check client optimistic concurrency precondition BEFORE mutating scope or starting
      // optional paid work so stale multi-tab mutations sync the authoritative working set safely.
      const staleCheck = checkStaleWorkingSetPrecondition({
        conversationId: input.conversationId,
        workingSetAction: input.workingSetAction,
        expectedWorkingSetVersion: input.expectedWorkingSetVersion,
        serverWorkingSet,
      });
      if (staleCheck.stale) {
        const conflictReply =
          detectedLanguage === 'fr'
            ? 'Le contexte de cette conversation a été mis à jour dans un autre onglet. Je viens de synchroniser la dernière version — renvoie ta question.'
            : detectedLanguage === 'ar'
              ? 'تم تحديث سياق هذه المحادثة في تبويب آخر. لقد قمت بمزامنة أحدث نسخة — أعد إرسال سؤالك.'
              : 'This conversation’s attached context changed in another tab. I’ve synced the latest state — please resend your message.';
        logServerEvent({
          level: 'info',
          scope: 'assistant.ask',
          event: 'ask_working_set_stale_sync',
          status: 200,
          durationMs: elapsedMsSince(startedAtMs),
          outcome: 'denied',
          errorCode: 'working_set_version_conflict',
          correlationId: requestId,
          entryPoint: 'http',
          stages: { authMs, rateLimitMs, prefsMs },
        });
        return Response.json(
          {
            status: 'chat',
            reply: conflictReply,
            answeredLocally: true,
            detectedLanguage,
            ...(staleCheck.currentSummary ? { workingSet: staleCheck.currentSummary } : {}),
          },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }

      // Persist explicit user detach immediately BEFORE any early local return (profile/workspace/coach)
      // so detaching a PDF followed by a local question never resurrects the PDF on the next turn.
      if (
        input.conversationId &&
        input.workingSetAction === 'detach' &&
        serverWorkingSet &&
        serverWorkingSet.scopeKind !== 'none'
      ) {
        const detached = await commitTurnWorkingSetAndFocus({
          client: client as unknown as WorkingSetRpcClientLike,
          conversationId: input.conversationId,
          expectedVersion: serverWorkingSet.workingSetVersion,
          preserveScope: false,
          scopeKind: 'none',
          documents: [],
          lastTurnId: requestId,
          lastFocusDomain: 'none',
          fallbackSnapshot: serverWorkingSet,
        });
        if (detached.conflicted) {
          const conflictReply =
            detectedLanguage === 'fr'
              ? 'Le contexte de cette conversation a été mis à jour dans un autre onglet. Je viens de synchroniser la dernière version — renvoie ta question.'
              : detectedLanguage === 'ar'
                ? 'تم تحديث سياق هذه المحادثة في تبويب آخر. لقد قمت بمزامنة أحدث نسخة — أعد إرسال سؤالك.'
                : 'This conversation’s attached context changed in another tab. I’ve synced the latest state — please resend your message.';
          return Response.json(
            {
              status: 'chat',
              reply: conflictReply,
              answeredLocally: true,
              detectedLanguage,
              ...(detached.summary ? { workingSet: detached.summary } : {}),
            },
            { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
          );
        }
        if (detached.snapshot) {
          serverWorkingSet = detached.snapshot;
        }
      }
      prefsMs = Math.max(0, Math.round((performance.now() - prefsStart) * 100) / 100);
    }

    // Every-turn synchronous learner signal detection & non-blocking academic context auto-detection
    // (runs across all non-greeting auto turns, strictly respecting privacyEpoch & revocation tombstones).
    let turnSuggestedMemory: SuggestedMemoryChip | null = null;
    let turnAutoSavedMemory: SuggestedMemoryChip | null = null;

    const persistLearnerSignalIfAny = async (subjectLabel: string | null) => {
      if (!isAutoMode || studentMemory.memoryEnabled === false) return;
      if (turnSuggestedMemory || turnAutoSavedMemory) return;
      const signalMatch = detectLearnerSignal(input.question, { subjectLabel });
      if (!signalMatch) return;
      const chip: SuggestedMemoryChip = {
        scopeKey: signalMatch.prefKey,
        scopeLabel: signalMatch.subjectLabel ?? 'General',
        preferenceKey: signalMatch.prefKey,
        value: signalMatch.summary,
        summary: signalMatch.summary,
      };
      if (studentMemory.autoLearn !== false) {
        try {
          const saveRes = await client.rpc('save_auto_detected_scoped_memory', {
            p_pref_key: chip.preferenceKey,
            p_summary: chip.summary,
            p_subject_id: undefined,
            p_subject_label: signalMatch.subjectLabel ?? undefined,
            p_expected_epoch: studentMemory.privacyEpoch ?? 0,
            p_source_key: `chat:${requestId}`,
          });
          const rec = (saveRes.data && typeof saveRes.data === 'object' ? saveRes.data : null) as Record<string, unknown> | null;
          if (!saveRes.error && rec && rec.status === 'saved') {
            turnAutoSavedMemory = chip;
          } else if (rec && typeof rec.skipped === 'string' && rec.skipped.length > 0) {
            // Respect all server skip reasons (revoked keys/sources, epoch mismatch, AI paused/disabled)
            return;
          } else {
            turnSuggestedMemory = chip;
          }
        } catch {
          turnSuggestedMemory = chip;
        }
      } else {
        turnSuggestedMemory = chip;
      }
    };

    const scheduleContextAutoDetection = () => {
      if (!isAutoMode || studentMemory.memoryEnabled === false) return;
      if (studentMemory.academicLevelSource === 'user_override') return;
      const capturedEpoch = studentMemory.privacyEpoch ?? 0;
      const chatDetected = detectStudentContextFromChat(input.question);
      const shouldInspectWorkspace = !chatDetected && (studentMemory.academicLevelSource ?? 'default') === 'default';
      if (!chatDetected && !shouldInspectWorkspace) return;

      scheduleAfterResponse(async () => {
        const freshClient = await serverSupabase(AbortSignal.timeout(4000));
        const detected =
          chatDetected ?? (await detectStudentContextFromWorkspace(freshClient)).detected;
        if (!detected) return;
        await freshClient.rpc('apply_detected_student_context', {
          p_academic_level: detected.academicLevel,
          p_detected_track: detected.detectedTrack,
          p_detected_source: detected.detectedSource,
          p_confidence: detected.confidence,
          p_expected_epoch: capturedEpoch,
          p_source_key: detected.sourceKey,
        });
      });
    };

    const emitEarlyAskOk = (
      eventName: string,
      intentTag: string,
      tracePayload?: unknown,
      extraContext?: Record<string, unknown>,
    ) => {
      const durationMs = elapsedMsSince(startedAtMs);
      logServerEvent({
        level: 'info',
        scope: 'assistant.ask',
        event: eventName,
        status: 200,
        durationMs,
        outcome: 'ok',
        correlationId: requestId,
        entryPoint: 'http',
        stages: { authMs, rateLimitMs, prefsMs },
      });
      emitServerMetric('ai.ask.requests', 1, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        status_class: '2xx',
        outcome: 'ok',
        intent: intentTag,
      });
      emitServerMetric('ai.ask.duration_ms', durationMs, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        outcome: 'ok',
        intent: intentTag,
      });
      scheduleAfterResponse(() =>
        recordCanaryDebugTrace({
          correlationId: requestId,
          ownerId: data.user.id,
          conversationId: input.conversationId ?? null,
          routeEvent: eventName,
          routeIntent: intentTag,
          outcome: 'ok',
          routeTier: 'local',
          detectedLanguage,
          totalMs: durationMs,
          promptText: input.question,
          inputContext: {
            mode: input.mode,
            documentId: input.documentId ?? null,
            chapterId: input.chapterId ?? null,
            workingSetAction: input.workingSetAction ?? null,
            skillOverride: input.skillOverride ?? null,
            historyCount: input.history?.length ?? 0,
            ...(extraContext ?? {}),
          },
          responsePayload: tracePayload ?? {},
          stages: [
            { stage: 'auth', executed: true, ms: authMs, ok: true },
            { stage: 'rate_limit', executed: true, ms: rateLimitMs, ok: true },
            { stage: 'prefs', executed: true, ms: prefsMs, ok: true },
          ],
        }),
      );
    };

    // Unified local finalizer (v6 PR 1): records server-owned immediate focus domain while
    // preserving available PDF scope AND records `grounding_kind = 'local'` turn provenance
    // so local sensitive data (calendar, tasks, profile) stays strictly local.
    const finalizeLocalTurn = async (
      focusDomain: ConversationFocusDomain,
      options?: {
        readonly pendingClarificationKind?: ClarificationKind | null;
        readonly replyText?: string;
        readonly recordLocalProvenance?: boolean;
      },
    ): Promise<ClientWorkingSetSummary | undefined> => {
      if (!input.conversationId) return undefined;
      const convId = input.conversationId;
      const expectedVer = serverWorkingSet?.workingSetVersion ?? 0;

      const commitPromise = commitTurnWorkingSetAndFocus({
        client: client as unknown as WorkingSetRpcClientLike,
        conversationId: convId,
        expectedVersion: expectedVer,
        preserveScope: true,
        lastTurnId: requestId,
        lastFocusDomain: focusDomain,
        pendingClarificationKind: options?.pendingClarificationKind ?? null,
        fallbackSnapshot: serverWorkingSet,
      });

      const localProvPromise =
        options?.recordLocalProvenance === false
          ? Promise.resolve()
          : (async () => {
              try {
                const serviceClient = getServiceRoleSupabase();
                if (!serviceClient) return;
                const liveEpoch = studentMemory.privacyEpoch ?? 0;
                const localManifestDigest = sha256Hex(
                  JSON.stringify({ grounding: 'local', focusDomain, privacyEpoch: liveEpoch }),
                );
                const userSnippet = canonicalizeHistoryTurnText(input.question);
                if (userSnippet) {
                  await serviceClient.rpc('record_assistant_turn_provenance', {
                    p_owner_id: data.user.id,
                    p_conversation_id: convId,
                    p_role: 'user',
                    p_grounding_kind: 'local',
                    p_content_sha256: sha256Hex(userSnippet),
                    p_input_manifest_sha256: localManifestDigest,
                    p_source_documents: [],
                    p_privacy_epoch: liveEpoch,
                  });
                }
                const replySnippet = options?.replyText
                  ? canonicalizeHistoryTurnText(options.replyText)
                  : '';
                if (replySnippet) {
                  await serviceClient.rpc('record_assistant_turn_provenance', {
                    p_owner_id: data.user.id,
                    p_conversation_id: convId,
                    p_role: 'assistant',
                    p_grounding_kind: 'local',
                    p_content_sha256: sha256Hex(replySnippet),
                    p_input_manifest_sha256: localManifestDigest,
                    p_source_documents: [],
                    p_privacy_epoch: liveEpoch,
                  });
                }
              } catch {
                // Best-effort local provenance recording
              }
            })();

      const [commitRes] = await Promise.allSettled([commitPromise, localProvPromise]);
      if (commitRes.status === 'fulfilled') {
        if (commitRes.value.snapshot) {
          serverWorkingSet = commitRes.value.snapshot;
        }
        return commitRes.value.summary;
      }
      return serverWorkingSet ? toClientWorkingSetSummary(serverWorkingSet) : undefined;
    };

    // Resolve single authoritative TurnPlan uniting route intent, server focus, and scope (v6 PR 1).
    const activeDocTitleHint =
      input.documentId
        ? serverWorkingSet?.documents.find((d) => d.documentId === input.documentId)?.title ??
          input.documentName ??
          null
        : serverWorkingSet?.documents[0]?.title ?? input.documentName ?? null;
    let turnPlan = isAutoMode
      ? resolveTurnPlan({
          question: input.question,
          explicitDocumentId: input.documentId,
          explicitDocumentTitle: activeDocTitleHint,
          explicitChapterId: input.chapterId,
          explicitDocumentName: input.documentName,
          explicitAction: input.workingSetAction,
          allowGeneralFallback: input.allowGeneralFallback,
          workingSet: serverWorkingSet,
          fallbackLanguage: detectedLanguage,
        })
      : null;

    // v6 PR 2: Selective, feature-flagged semantic intent classifier ONLY for genuinely ambiguous
    // turns that deterministic fast paths did not resolve cleanly (default OFF; max 1 call; zero retries).
    if (
      isAutoMode &&
      turnPlan &&
      isV6SemanticPlannerEnabled() &&
      shouldInvokeSemanticPlanner(turnPlan, {
        question: input.question,
        explicitAction: input.workingSetAction,
      })
    ) {
      // P1-4: Omit titles/activeTopicRef when working set is invalidated, and bind EVERY
      // server-owned working-set document tuple `(documentId, version, sha256)` into Fence 1!
      const validClassifierWs =
        serverWorkingSet && !serverWorkingSet.invalidated ? serverWorkingSet : null;
      const classifierBoundDocs = validClassifierWs ? validClassifierWs.documents : [];
      const classifierAvailableTitle = validClassifierWs
        ? input.documentId
          ? validClassifierWs.documents.find((d) => d.documentId === input.documentId)?.title ?? null
          : validClassifierWs.documents[0]?.title ?? null
        : null;
      const classifierActiveTopic = validClassifierWs?.activeTopicRef ?? null;

      // P0-3: Keep classifier settlement alive via after() if client disconnects mid-flight.
      const clsPromise = runLiveSemanticIntentClassificationForAsk({
        userId: data.user.id,
        idempotencyKey,
        context: {
          userMessage: input.question,
          detectedLanguage,
          lastFocusDomain: validClassifierWs?.lastFocusDomain ?? 'none',
          hasAvailableResource: Boolean(classifierAvailableTitle || classifierBoundDocs.length > 0),
          availableResourceTitle: classifierAvailableTitle,
          activeTopicRef: classifierActiveTopic,
        },
        executionEnvelope,
        authorizeInputManifest: async () => {
          const dynRpc = client as unknown as {
            rpc: (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
          };
          const { data: fData, error: fErr } = await dynRpc.rpc('verify_assistant_input_manifest', {
            p_document_ids: classifierBoundDocs.map((d) => d.documentId),
            p_expected_versions: classifierBoundDocs.map((d) => d.version ?? ''),
            p_expected_sha256s: classifierBoundDocs.map((d) => d.sha256 ?? ''),
            p_expected_privacy_epoch: studentMemory.privacyEpoch ?? 0,
            p_require_memory_enabled: false,
          });
          if (fErr || !fData || typeof fData !== 'object' || Array.isArray(fData)) {
            return { authorized: false, reason: 'fence_unavailable' };
          }
          const rec = fData as { authorized?: unknown; reason?: unknown };
          return rec.authorized === true
            ? { authorized: true }
            : { authorized: false, reason: typeof rec.reason === 'string' ? rec.reason : 'session_revoked' };
        },
        signal,
      });
      scheduleAfterResponse(() => clsPromise.then(() => undefined, () => undefined));
      const clsRes = await clsPromise;

      if (clsRes.status === 'classified') {
        turnPlan = reconcileSemanticProposalToTurnPlan(
          turnPlan,
          clsRes.proposal,
          validClassifierWs?.lastFocusDomain ?? 'none',
        );
      } else if (clsRes.authorizationRevoked) {
        return problem(
          clsRes.authorizationRevokedReason === 'session_revoked'
            ? 'sign_in_required'
            : 'authorization_revoked',
          clsRes.authorizationRevokedReason === 'session_revoked' ? 401 : 403,
          { 'X-Request-Id': requestId },
        );
      } else if (clsRes.uncertainFinancialState || clsRes.status === 'fallback_clarify') {
        // Fail closed on classifier timeout/error/uncertainty: do NOT blindly run PDF retrieval or
        // start a second paid tutor leaf under financial uncertainty!
        const clarifyReply = formatContextualClarificationReply(
          detectedLanguage,
          validClassifierWs?.lastFocusDomain ?? 'none',
          classifierAvailableTitle ?? undefined,
        );
        const clarifyWs = await finalizeLocalTurn('clarify', {
          pendingClarificationKind: 'ambiguous_reference',
          replyText: clarifyReply,
        });
        emitEarlyAskOk('ask_semantic_classifier_clarify', 'clarify');
        return Response.json(
          {
            status: 'chat',
            reply: clarifyReply,
            answeredLocally: true,
            detectedLanguage,
            ...(clarifyWs ? { workingSet: clarifyWs } : {}),
          },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }
    }

    // v6 PR 2: Bounded mixed-intent local read ($0) executed alongside tutoring (never blocks tutor half on DB error!).
    let mixedWorkspaceSnapshot:
      | {
          readonly kind: Awaited<ReturnType<typeof loadWorkspaceReadSnapshot>>['kind'];
          readonly title: string;
          readonly summary: string;
          readonly items: Awaited<ReturnType<typeof loadWorkspaceReadSnapshot>>['items'];
        }
      | undefined;
    if (isAutoMode && turnPlan?.intent === 'mixed' && turnPlan.workspaceReadKind) {
      try {
        const { data: profileData } = await client
          .from('profiles')
          .select('time_zone')
          .eq('id', data.user.id)
          .maybeSingle();
        const profileTz = typeof profileData?.time_zone === 'string' ? profileData.time_zone.trim() : '';
        const clientTz = input.timeZone?.trim() || '';
        const resolvedTz =
          profileTz && isValidIanaTimeZone(profileTz)
            ? profileTz
            : clientTz && isValidIanaTimeZone(clientTz)
              ? clientTz
              : 'UTC';
        const snap = await loadWorkspaceReadSnapshot(
          client,
          turnPlan.workspaceQuery ?? input.question,
          detectedLanguage,
          { readKind: turnPlan.workspaceReadKind, timeZone: resolvedTz },
        );
        mixedWorkspaceSnapshot = {
          kind: snap.kind,
          title: snap.title,
          summary: snap.summary,
          items: snap.items,
        };
      } catch {
        // P1-6: Best-effort mixed local snapshot must never crash the tutoring half with HTTP 503.
        mixedWorkspaceSnapshot = undefined;
      }
    }
    const effectiveTutorQuestion =
      isAutoMode && turnPlan?.intent === 'mixed' && turnPlan.tutorSubQuestion
        ? turnPlan.tutorSubQuestion
        : input.question;

    // Unified zero-mode routing when Student UI sends `mode: 'auto'`.
    let autoRouteIntent: string = input.generate === true ? 'legacy_generate' : 'legacy_search';
    let autoSuggestedSkill: PedagogicalSkillId | undefined;
    if (isAutoMode && turnPlan) {
      autoRouteIntent = turnPlan.legacyRouteIntent;
      autoSuggestedSkill = turnPlan.suggestedSkill;

      // Semantic classifier greeting/chat fast-path (P2-8): handle non-regex chat directly without retrieval.
      if (turnPlan.intent === 'chat' && turnPlan.legacyRouteIntent === 'greeting') {
        const chatReply =
          matchConversationalGreeting(input.question, studentMemory.language) ??
          (detectedLanguage === 'fr'
            ? 'Bonjour ! Je suis ton assistant d’étude GetStudy. Pose une question sur tes cours, un exercice, ton planning ou tes tâches.'
            : detectedLanguage === 'ar'
              ? 'مرحبًا! أنا مساعدك الدراسي في GetStudy. اسألني عن دروسك أو تمارينك أو جدولك ومهامك.'
              : 'Hello! I’m your GetStudy assistant. Ask me about your courses, exercises, schedule, or tasks.');
        const chatWs = await finalizeLocalTurn('general', { replyText: chatReply });
        const chatBody = {
          status: 'chat' as const,
          reply: chatReply,
          answeredLocally: true,
          detectedLanguage,
          ...(chatWs ? { workingSet: chatWs } : {}),
        };
        emitEarlyAskOk('ask_semantic_chat', 'greeting', chatBody, { turnPlanReason: turnPlan.reason });
        return Response.json(chatBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
      }

      // Contextual clarification when a vague follow-up ("pas compris") immediately follows a local
      // workspace/calendar/tasks turn while a PDF chip is still retained in the composer (v6 PR 1).
      if (turnPlan.intent === 'clarify' && turnPlan.clarificationReply) {
        const clarifyWs = await finalizeLocalTurn('clarify', {
          pendingClarificationKind: turnPlan.clarification ?? 'ambiguous_reference',
          replyText: turnPlan.clarificationReply,
        });
        const clarifyBody = {
          status: 'chat' as const,
          reply: turnPlan.clarificationReply,
          answeredLocally: true,
          detectedLanguage: turnPlan.language,
          ...(clarifyWs ? { workingSet: clarifyWs } : {}),
        };
        emitEarlyAskOk('ask_contextual_clarify', 'clarify', clarifyBody, {
          turnPlanReason: turnPlan.reason,
          clarification: turnPlan.clarification ?? null,
        });
        return Response.json(clarifyBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
      }

      // Zero-LLM local deterministic profile response ("do you know me?" / "tu me connais?" / "تعرفني").
      // Zero external AI inference, zero external data disclosure, Guardrail G5 accurate memory wording.
      if (turnPlan.legacyRouteIntent === 'profile_self_query') {
        const reply = formatLocalProfileSelfReply(studentMemory, detectedLanguage);
        const profileWs = await finalizeLocalTurn('profile', { replyText: reply });
        const profileBody = {
          status: 'chat' as const,
          reply,
          answeredLocally: true,
          detectedLanguage,
          ...(profileWs ? { workingSet: profileWs } : {}),
        };
        emitEarlyAskOk('ask_profile_self_query', 'profile_self_query', profileBody, {
          turnPlanReason: turnPlan.reason,
        });
        return Response.json(profileBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
      }

      scheduleContextAutoDetection();

      if (turnPlan.legacyRouteIntent === 'workspace_workflow' && turnPlan.workflowKind) {
        const wfResult = await runChatStudyWorkflow({
          client,
          userId: data.user.id,
          workflow: turnPlan.workflowKind,
          question: input.question,
          language: detectedLanguage,
          timeZone: input.timeZone,
          idempotencyKey,
        });
        // H21 & v6 PR 1: Finalize focus & optional learner signal ONLY AFTER workflow succeeds.
        const [wfWs] = await Promise.all([
          finalizeLocalTurn('workflow', {
            replyText: 'summary' in wfResult && typeof wfResult.summary === 'string' ? wfResult.summary : undefined,
          }),
          persistLearnerSignalIfAny(null),
        ]);
        const wfBody = {
          ...wfResult,
          ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
          ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
          ...(wfWs ? { workingSet: wfWs } : {}),
        };
        emitEarlyAskOk(`ask_workflow_${turnPlan.workflowKind}`, 'workspace_workflow', wfBody, {
          workflowKind: turnPlan.workflowKind,
          turnPlanReason: turnPlan.reason,
        });
        return Response.json(wfBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
      }

      if (turnPlan.legacyRouteIntent === 'workspace_read') {
        const { data: profileData } = await client
          .from('profiles')
          .select('time_zone')
          .eq('id', data.user.id)
          .maybeSingle();
        const profileTz = typeof profileData?.time_zone === 'string' ? profileData.time_zone.trim() : '';
        const clientTz = input.timeZone?.trim() || '';
        const resolvedTz =
          profileTz && isValidIanaTimeZone(profileTz)
            ? profileTz
            : clientTz && isValidIanaTimeZone(clientTz)
              ? clientTz
              : 'UTC';
        const snapshot = await loadWorkspaceReadSnapshot(client, input.question, detectedLanguage, {
          readKind: turnPlan.workspaceReadKind,
          timeZone: resolvedTz,
        });
        const readFocusDomain: ConversationFocusDomain =
          turnPlan.workspaceReadKind === 'tasks'
            ? 'tasks'
            : turnPlan.workspaceReadKind === 'exams'
              ? 'exams'
              : turnPlan.workspaceReadKind === 'documents'
                ? 'profile'
                : 'calendar';
        // H21 & v6 PR 1: Finalize local calendar/tasks/exams focus while preserving any available PDF chip!
        const [readWs] = await Promise.all([
          finalizeLocalTurn(readFocusDomain, { replyText: snapshot.summary }),
          persistLearnerSignalIfAny(null),
        ]);
        const readBody = {
          ...snapshot,
          ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
          ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
          ...(readWs ? { workingSet: readWs } : {}),
        };
        emitEarlyAskOk('ask_workspace_read', `workspace_read:${turnPlan.workspaceReadKind ?? 'mixed'}`, readBody, {
          workspaceReadKind: turnPlan.workspaceReadKind ?? null,
          timeZone: resolvedTz,
          turnPlanReason: turnPlan.reason,
        });
        return Response.json(readBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
      }

      if (turnPlan.legacyRouteIntent === 'workspace_action') {
        const drafted = await tryDraftChatActionProposal({
          client,
          userId: data.user.id,
          question: input.question,
          timeZone: input.timeZone,
          idempotencyKey,
          language: detectedLanguage,
        });
        if (drafted) {
          // H21 & v6 PR 1: Finalize proposal focus & learner signal ONLY AFTER drafting succeeds.
          const [actionWs] = await Promise.all([
            finalizeLocalTurn('proposal', { replyText: drafted.summary }),
            persistLearnerSignalIfAny(null),
          ]);
          const actionBody = {
            ...drafted,
            ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
            ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
            ...(actionWs ? { workingSet: actionWs } : {}),
          };
          emitEarlyAskOk('ask_workspace_action', 'workspace_action', actionBody, {
            actionKind: drafted.proposal.actionKind,
            turnPlanReason: turnPlan.reason,
          });
          return Response.json(actionBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
        }
        // If prompt was a casual exam mention or coaching moment that missed strict workspace_action
        // fields, let the Proactive Study Coach respond instead of a generic error hint.
        const fallbackCoachClass = classifyProactiveSituation(input.question);
        if (fallbackCoachClass.matched || fallbackCoachClass.chatOnly) {
          const clientTz = input.timeZone?.trim() || '';
          const resolvedTz =
            clientTz && isValidIanaTimeZone(clientTz)
              ? clientTz
              : await (async () => {
                  const { data: profileData } = await client
                    .from('profiles')
                    .select('time_zone')
                    .eq('id', data.user.id)
                    .maybeSingle();
                  const pTz = typeof profileData?.time_zone === 'string' ? profileData.time_zone.trim() : '';
                  return pTz && isValidIanaTimeZone(pTz) ? pTz : 'UTC';
                })();
          const coachResult = await runProactiveStudyCoach({
            client,
            userId: data.user.id,
            sessionId: session.sessionId,
            jwtAal: session.aal,
            question: input.question,
            timeZone: resolvedTz,
            activeDocumentId: input.documentId ?? null,
            requestId,
          });
          if (coachResult) {
            const [coachWs] = await Promise.all([
              finalizeLocalTurn('workflow', { replyText: coachResult.reply }),
              persistLearnerSignalIfAny(null),
            ]);
            const coachBody = {
              ...coachResult,
              ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
              ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
              ...(coachWs ? { workingSet: coachWs } : {}),
            };
            emitEarlyAskOk('ask_proactive_coach', 'proactive_coach', coachBody, {
              situation: fallbackCoachClass.matched ? fallbackCoachClass.situation : null,
            });
            return Response.json(coachBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
          }
        }
        // Prompt sounded like an action but missed required fields: give a concise localized hint.
        const clarifyReply =
          detectedLanguage === 'fr'
            ? 'Je peux créer une matière, un chapitre, une tâche, une séance de révision ou une flashcard pour toi. Précise un titre et éventuellement la matière ou la date (ex. « Ajoute la matière Algèbre coeff 4 » ou « Ajoute le chapitre 3 Séries dans Analyse »).'
            : detectedLanguage === 'ar'
              ? 'يمكنني إنشاء مادة أو فصل أو مهمة أو حصة مراجعة أو بطاقة تعليمية لك. أضف العنوان والمادة أو الموعد (مثال: «أضف مادة الفيزياء» أو «أضف فصل المصفوفات في الجبر»).'
              : 'I can draft a subject, chapter, task, revision session, or flashcard for you. Include a title and optional subject or date (e.g., “Add subject Thermodynamics coeff 4” or “Add chapter 3 Integrals in Calculus”).';
        const clarifyActionWs = await finalizeLocalTurn('clarify', {
          pendingClarificationKind: 'missing_required_argument',
          replyText: clarifyReply,
        });
        const clarifyActionBody = {
          status: 'chat' as const,
          reply: clarifyReply,
          answeredLocally: true,
          detectedLanguage,
          ...(clarifyActionWs ? { workingSet: clarifyActionWs } : {}),
        };
        emitEarlyAskOk('ask_workspace_action_clarify', 'workspace_action', clarifyActionBody, {
          turnPlanReason: turnPlan.reason,
        });
        return Response.json(clarifyActionBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
      }

      // Deterministic Proactive Contextual Study Coach (0 LLM calls, 0 DB calls when not matched).
      // P1-6: Never hijack a mixed workspace+tutor turn after computing mixedWorkspaceSnapshot.
      if (turnPlan.legacyRouteIntent === 'course_tutor' && turnPlan.intent !== 'mixed') {
        const coachClass = classifyProactiveSituation(input.question);
        if (coachClass.matched || coachClass.chatOnly) {
          const clientTz = input.timeZone?.trim() || '';
          const resolvedTz =
            clientTz && isValidIanaTimeZone(clientTz)
              ? clientTz
              : await (async () => {
                  const { data: profileData } = await client
                    .from('profiles')
                    .select('time_zone')
                    .eq('id', data.user.id)
                    .maybeSingle();
                  const pTz = typeof profileData?.time_zone === 'string' ? profileData.time_zone.trim() : '';
                  return pTz && isValidIanaTimeZone(pTz) ? pTz : 'UTC';
                })();
          const coachResult = await runProactiveStudyCoach({
            client,
            userId: data.user.id,
            sessionId: session.sessionId,
            jwtAal: session.aal,
            question: input.question,
            timeZone: resolvedTz,
            activeDocumentId: input.documentId ?? null,
            requestId,
          });
          if (coachResult) {
            const [coachWs] = await Promise.all([
              finalizeLocalTurn('workflow', { replyText: coachResult.reply }),
              persistLearnerSignalIfAny(null),
            ]);
            const coachBody = {
              ...coachResult,
              ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
              ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
              ...(coachWs ? { workingSet: coachWs } : {}),
            };
            emitEarlyAskOk('ask_proactive_coach', 'proactive_coach', coachBody, {
              situation: coachClass.matched ? coachClass.situation : null,
            });
            return Response.json(coachBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
          }
        }
      }
    } else if (input.generate === true && !input.documentId && !input.chapterId && !input.documentName) {
      // Legacy explicit generate=true greeting fast-path.
      const greeting = matchConversationalGreeting(input.question, studentMemory.language);
      if (greeting) {
        const legacyGreetingBody = { status: 'chat' as const, reply: greeting };
        emitEarlyAskOk('ask_request', 'greeting', legacyGreetingBody);
        return Response.json(legacyGreetingBody, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
      }
    }

    // PR 2A / v6 PR 1 + PR 2 Structured Multilingual Conversation Context Resolver:
    // Reuse TurnPlan's resolved context when in auto mode — EXCEPT on mixed turns where we re-resolve
    // against `effectiveTutorQuestion` so the calendar/tasks prefix never distorts PDF/page resolution (P1-5).
    const contextResolution =
      turnPlan && !(turnPlan.intent === 'mixed' && turnPlan.tutorSubQuestion)
        ? turnPlan.contextResolution
        : resolveStructuredConversationContext({
            question: effectiveTutorQuestion,
            explicitDocumentId: input.documentId,
            explicitDocumentTitle: activeDocTitleHint,
            explicitChapterId: input.chapterId,
            explicitAction: input.workingSetAction,
            workingSet: serverWorkingSet,
          });

    // P1-5: Honor semantic classifier evidencePolicy (`none` -> general, `required` -> no silent general fallback).
    const semanticForceGeneral =
      turnPlan?.plannerSource === 'semantic_classifier' &&
      turnPlan.teaching?.evidence === 'none' &&
      !input.documentId &&
      !input.chapterId &&
      !input.documentName;
    const semanticRequireEvidence =
      turnPlan?.plannerSource === 'semantic_classifier' &&
      turnPlan.teaching?.evidence === 'required' &&
      input.allowGeneralFallback !== true;

    const isGeneralFocusContinuation =
      contextResolution.pattern === 'continuation' &&
      !contextResolution.effectiveDocumentId &&
      serverWorkingSet?.lastFocusDomain === 'general';
    const effectiveAllowGeneralFallback =
      !semanticRequireEvidence &&
      (input.allowGeneralFallback === true ||
        contextResolution.forceGeneralDetach ||
        isGeneralFocusContinuation ||
        semanticForceGeneral);
    const releaseStickyDocForTopicShift = contextResolution.pattern === 'topic_shift';
    const effectiveAskInput =
      contextResolution.forceGeneralDetach ||
      releaseStickyDocForTopicShift ||
      isGeneralFocusContinuation ||
      semanticForceGeneral
        ? {
            ...input,
            question: effectiveTutorQuestion,
            documentId: undefined,
            chapterId: undefined,
            documentName: undefined,
            workingSetPages: undefined,
            workingSetMultiDocumentIds: undefined,
            ...(contextResolution.forceGeneralDetach || isGeneralFocusContinuation || semanticForceGeneral
              ? { allowGeneralFallback: true }
              : {}),
          }
        : {
            ...input,
            question: effectiveTutorQuestion,
            ...(contextResolution.effectiveDocumentId
              ? { documentId: contextResolution.effectiveDocumentId }
              : {}),
            ...(contextResolution.effectiveChapterId && !input.chapterId
              ? { chapterId: contextResolution.effectiveChapterId }
              : {}),
            ...(contextResolution.effectivePages && contextResolution.effectivePages.length > 0
              ? { workingSetPages: contextResolution.effectivePages }
              : {}),
            ...(contextResolution.isDocumentOrientationOverview
              ? { workingSetOrientationOverview: true }
              : {}),
            ...(contextResolution.effectiveMultiDocumentIds &&
            contextResolution.effectiveMultiDocumentIds.length >= 2
              ? {
                  workingSetMultiDocumentIds: contextResolution.effectiveMultiDocumentIds,
                  ...(contextResolution.perDocumentPages
                    ? { workingSetPerDocumentPages: contextResolution.perDocumentPages }
                    : {}),
                }
              : {}),
          };

    const hasExplicitScope = Boolean(
      effectiveAskInput.documentId || effectiveAskInput.chapterId || effectiveAskInput.documentName,
    );
    const skipRetrievalForExplicitGeneral =
      isAutoMode &&
      autoRouteIntent === 'course_tutor' &&
      !hasExplicitScope &&
      effectiveAllowGeneralFallback;

    const retrievalStartedAtMs = performance.now();
    let embedMs = 0;
    let lexicalFallbackReason: EmbeddingFallbackReason = 'none';
    let embedSource: string = 'none';
    let embedCalled = false;
    const incomingOidcToken = request.headers.get('x-vercel-oidc-token');
    let memoizedEmbedKey: string | null = null;
    let memoizedEmbedVector: string | undefined;
    const embedForRetrieval = async (question: string) => {
      if (memoizedEmbedKey === question) {
        return memoizedEmbedVector;
      }
      // Reserve at least 4,000 ms for Postgres lexical FTS fallback + generation settlement.
      // PR 2B: Interactive remote timeout defaults to 800 ms (overridable via
      // GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS) so warm ~260 ms calls succeed while
      // scale-to-zero cold starts fail fast and trip the 60s circuit breaker.
      const configuredInteractiveCapMs = resolveInteractiveEmbeddingTimeoutMs();
      const embedBudgetMs = Math.min(configuredInteractiveCapMs, remainingRouteMs() - 4_000);
      if (embedBudgetMs < 200) {
        embedCalled = true;
        lexicalFallbackReason = 'timeout';
        memoizedEmbedKey = question;
        memoizedEmbedVector = undefined;
        return undefined;
      }
      embedCalled = true;
      const outcome = await getLocalAssistantEmbeddingDetailed(question, signal, {
        oidcToken: incomingOidcToken,
        timeoutMs: embedBudgetMs,
      });
      embedMs = Math.round((embedMs + outcome.durationMs) * 100) / 100;
      lexicalFallbackReason = outcome.fallbackReason;
      embedSource = outcome.source;
      if (outcome.source === 'remote_https' && outcome.fallbackReason === 'timeout') {
        // Non-blocking zero-PII /healthz wake-up via after() so the cold container is warm
        // (~260 ms) for subsequent turns without adding latency to this request.
        scheduleAfterResponse(() =>
          warmRemoteEmbeddingService({ oidcToken: incomingOidcToken }).then(
            () => undefined,
            () => undefined,
          ),
        );
      }
      memoizedEmbedKey = question;
      memoizedEmbedVector = outcome.vector;
      return outcome.vector;
    };

    let response = skipRetrievalForExplicitGeneral
      ? ({ status: 'no_evidence' } as const)
      : await retrieveAssistantEvidence(client, effectiveAskInput, embedForRetrieval);

    // v6 PR 1 soft tie-breaker on topic_shift: if workspace-wide auto-discovery found multiple
    // matching documents including the retained available document (e.g. a sub-topic query like
    // "strlen" or "théorème du rang"), break the tie cleanly in favor of the retained document!
    if (
      releaseStickyDocForTopicShift &&
      contextResolution.availableDocumentId &&
      response.status === 'choose_document' &&
      response.documents.some((d) => d.documentId === contextResolution.availableDocumentId)
    ) {
      response = await retrieveAssistantEvidence(
        client,
        { ...effectiveAskInput, documentId: contextResolution.availableDocumentId },
        embedForRetrieval,
      );
    }
    const retrievalTotalMs = skipRetrievalForExplicitGeneral
      ? 0
      : Math.max(0, Math.round((performance.now() - retrievalStartedAtMs) * 100) / 100);
    const retrievalMs = skipRetrievalForExplicitGeneral
      ? 0
      : Math.max(0, Math.round((retrievalTotalMs - embedMs) * 100) / 100);
    if (embedCalled && lexicalFallbackReason !== 'none') {
      emitServerMetric('ai.ask.lexical_fallback', 1, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        fallback_reason: lexicalFallbackReason,
        embedding_source: embedSource,
      });
    }

    const verifyCompleteInputManifest = async (
      citationsToCheck: ReadonlyArray<{
        readonly documentId: string;
        readonly sourceVersion?: string | null;
        readonly sourceSha256?: string | null;
      }>,
      expectedPrivacyEpoch: number | null,
      requireMemoryEnabled: boolean,
    ): Promise<{ readonly authorized: boolean; readonly reason?: string }> => {
      const seenTuples = new Set<string>();
      const docIds: string[] = [];
      const versions: string[] = [];
      const sha256s: string[] = [];
      for (const c of citationsToCheck) {
        if (!c.documentId) continue;
        const ver = typeof c.sourceVersion === 'string' ? c.sourceVersion : '';
        const sha = typeof c.sourceSha256 === 'string' ? c.sourceSha256 : '';
        const tupleKey = `${c.documentId}|${ver}|${sha}`;
        if (seenTuples.has(tupleKey)) continue;
        seenTuples.add(tupleKey);
        docIds.push(c.documentId);
        versions.push(ver);
        sha256s.push(sha);
      }
      try {
        const dynRpc = client as unknown as {
          rpc: (
            fn: string,
            args: Record<string, unknown>,
          ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
        };
        const { data: fenceData, error: fenceErr } = await dynRpc.rpc('verify_assistant_input_manifest', {
          p_document_ids: docIds,
          p_expected_versions: versions,
          p_expected_sha256s: sha256s,
          p_expected_privacy_epoch: expectedPrivacyEpoch,
          p_require_memory_enabled: requireMemoryEnabled,
        });
        if (fenceErr || !fenceData || typeof fenceData !== 'object' || Array.isArray(fenceData)) {
          return { authorized: false, reason: 'fence_unavailable' };
        }
        const rec = fenceData as { authorized?: unknown; reason?: unknown };
        if (rec.authorized === true) {
          return { authorized: true };
        }
        return {
          authorized: false,
          reason: typeof rec.reason === 'string' ? rec.reason : 'evidence_revoked',
        };
      } catch {
        return { authorized: false, reason: 'fence_unavailable' };
      }
    };

    // Server-derived discriminated grounding contract:
    // - Course-grounded when evidence was retrieved for tutoring.
    // - General Tutor Mode ONLY when auto mode has no explicit PDF scope, retrieval returned no
    //   matching document (`needs_scope` / `no_evidence`), and either the student explicitly opted
    //   into General Mode (`allowGeneralFallback: true`) OR the prompt does not refer to a specific PDF/page/exercise.
    // - DB/retrieval errors throw to catch (HTTP 503), and indexing/not_indexed/index_failed/not_found
    //   always return honest document status (NEVER silent General Mode).
    const groundingContract =
      response.status === 'evidence' && (isAutoMode ? autoRouteIntent === 'course_tutor' : input.generate === true)
        ? ({ kind: 'course_grounded', citations: response.citations } as const)
        : isAutoMode &&
            autoRouteIntent === 'course_tutor' &&
            !hasExplicitScope &&
            !semanticRequireEvidence &&
            (response.status === 'needs_scope' || response.status === 'no_evidence') &&
            (effectiveAllowGeneralFallback || !isDocumentReferentialWithoutScope(effectiveTutorQuestion))
          ? ({ kind: 'general_no_evidence', citations: [] as const } as const)
          : null;

    // Invoke the fail-closed ledger + ZDR OpenRouter + academic verifier router when tutoring is needed.
    if (groundingContract !== null) {
      const isGeneralMode = groundingContract.kind === 'general_no_evidence';
      const generationStartedAtMs = performance.now();
      const elapsedSecondsBeforeGeneration = elapsedEnvelopeSeconds(executionEnvelope, generationStartedAtMs);
      const activeSkill = isGeneralMode
        ? 'general_tutor_v1'
        : isAutoMode
          ? resolveSkillForTurn(input.skillOverride, autoSuggestedSkill, studentMemory)
          : undefined;

      // Fail-closed personal-context matrix (Slice 3 §4.3.4):
      // Personal memory fields (academicLevel, studyGoal, studyNotes, scopedMemoryNotes, accountContextJson)
      // require `studentMemory.memoryEnabled === true` strictly (unknown/false = omit). Never read profiles.full_name.
      const memoryStrictlyEnabled = studentMemory.memoryEnabled === true;
      const rawBasePrefs = toTutorPreferences(studentMemory);
      const basePrefs = memoryStrictlyEnabled
        ? rawBasePrefs
        : {
            language: rawBasePrefs.language,
            depth: rawBasePrefs.depth,
            ...(rawBasePrefs.examplesFrequency ? { examplesFrequency: rawBasePrefs.examplesFrequency } : {}),
            courseFirst: rawBasePrefs.courseFirst,
            ...(rawBasePrefs.teachingMode ? { teachingMode: rawBasePrefs.teachingMode } : {}),
            ...(rawBasePrefs.rigorHabits ? { rigorHabits: rawBasePrefs.rigorHabits } : {}),
          };
      // Keep internal pedagogical style and answer depth cleanly separated while honoring explicit composer selection (G7)
      // and non-sticky Level-1 current-message overrides (v4.2 PR 1).
      const turnCues = detectTurnCompositionCues(effectiveTutorQuestion);
      // P1-3: On vague new-attachment Page-1 orientation ("لم أفهم", "ma fhemtch", "toujours pas compris"),
      // prioritize `document_overview_page1` over `reexplain_different_strategy` so the model always
      // receives the Page-1 scope disclosure instruction instead of assuming a prior turn!
      const isPage1Orientation = Boolean(
        contextResolution.isDocumentOrientationOverview ||
          (response.status === 'evidence' && response.orientationOverview),
      );
      const effectiveTurnIntentCue =
        isPage1Orientation &&
        (!turnCues.intentCue || turnCues.intentCue === 'reexplain_different_strategy')
          ? ('document_overview_page1' as const)
          : turnCues.intentCue ??
            (contextResolution.preferPracticeCue
              ? ('practice_exercises' as const)
              : contextResolution.allowGeneralComparison
                ? ('comparison_table' as const)
                : undefined);
      const turnDepthOverride =
        turnCues.depthOverride ??
        (input.skillOverride === 'direct_v1'
          ? ('concise' as const)
          : input.skillOverride === 'concept_intuition_v1'
            ? ('detailed' as const)
            : undefined);

      // PR 2A / v6 PR 1 F05 Authoritative Server-Owned History Provenance Verification:
      // Never trust browser-supplied history without server provenance. When conversationId is
      // absent, fail strictly CLOSED (`[]`) — zero bypass of F05! Also capture transitive
      // `allowedSourceDocuments` so Fence 1/2 and derived turn provenance bind history dependencies.
      let safeRecentTurns: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[] = [];
      const transitiveHistoryDocs: Array<{
        readonly documentId: string;
        readonly sourceVersion?: string | null;
        readonly sourceSha256?: string | null;
      }> = [];
      if (Array.isArray(input.history) && input.history.length > 0 && input.conversationId) {
        try {
          const turnHashes = input.history.map((turn) => ({
            role: turn.role,
            contentSha256: sha256Hex(canonicalizeHistoryTurnText(turn.content)),
          }));
          const { data: histData, error: histErr } = await client.rpc(
            'verify_assistant_conversation_history',
            {
              p_conversation_id: input.conversationId,
              p_turns: turnHashes,
              p_target_grounding_mode: groundingContract.kind,
            },
          );
          const rec =
            !histErr && histData && typeof histData === 'object' && !Array.isArray(histData)
              ? (histData as {
                  ok?: unknown;
                  error?: unknown;
                  allowedIndices?: unknown;
                  allowedSourceDocuments?: unknown;
                })
              : null;
          if (rec?.error === 'session_revoked') {
            return problem('sign_in_required', 401, { 'X-Request-Id': requestId });
          }
          if (rec?.ok === true && Array.isArray(rec.allowedIndices)) {
            const allowedSet = new Set<number>(
              rec.allowedIndices.filter(
                (idx): idx is number =>
                  typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < input.history!.length,
              ),
            );
            safeRecentTurns = input.history.filter((_, idx) => allowedSet.has(idx));
            if (Array.isArray(rec.allowedSourceDocuments)) {
              for (const rawDoc of rec.allowedSourceDocuments) {
                if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) continue;
                const d = rawDoc as { documentId?: unknown; version?: unknown; sha256?: unknown };
                if (typeof d.documentId === 'string' && d.documentId.length > 0) {
                  transitiveHistoryDocs.push({
                    documentId: d.documentId,
                    sourceVersion: typeof d.version === 'string' ? d.version : '',
                    sourceSha256: typeof d.sha256 === 'string' ? d.sha256 : '',
                  });
                }
              }
            }
          } else {
            // Fail closed: never fall back to client-trusted flags when server verification fails.
            safeRecentTurns = [];
          }
        } catch {
          safeRecentTurns = [];
        }
      }
      const evidenceTextSample =
        groundingContract.kind === 'course_grounded' && groundingContract.citations.length > 0
          ? groundingContract.citations
              .slice(0, 3)
              .map((c) => c.excerpt)
              .join(' ')
              .slice(0, 2000)
          : undefined;
      const resolvedLanguage = resolveConversationLanguage({
        question: input.question,
        savedUiLanguage: studentMemory.language,
        recentHistory: safeRecentTurns,
        evidenceTextSample,
        defaultLanguage: 'fr',
      });
      const effectivePrefs = isAutoMode
        ? {
            ...basePrefs,
            language: resolvedLanguage,
            ...(isGeneralMode ? { courseFirst: false } : {}),
            ...(turnDepthOverride ? { depth: turnDepthOverride } : {}),
            ...(turnCues.examplesOverride ? { examplesFrequency: turnCues.examplesOverride } : {}),
          }
        : {
            ...basePrefs,
            ...(basePrefs.language === 'auto' ? { language: resolvedLanguage } : {}),
          };
      const discoveredSubject =
        response.status === 'evidence'
          ? response.discoveredDocuments?.[0]?.subjectName?.trim() || null
          : null;

      const allowWorkspaceContextRead =
        isAutoMode &&
        memoryStrictlyEnabled &&
        isWorkspaceContextRelevantQuestion(effectiveTutorQuestion);

      // H20: Run optional pre-generation workspace context & scoped memory reads in parallel
      // via fail-fast helper (non-fatal optional reads sharing the request deadline signal).
      const preGenReads = await runFailFastParallel(
        {
          accountContextJson: {
            fatal: false,
            run: async () => (allowWorkspaceContextRead ? await buildCompactWorkspaceContextJson(client) : null),
          },
          scopedMemoryNotes: {
            fatal: false,
            run: async () => {
              if (!isAutoMode || !memoryStrictlyEnabled) return [] as string[];
              const dynRpc = client as unknown as {
                rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
              };
              const memRes = await dynRpc.rpc('list_student_scoped_memory');
              const memObj = memRes.data as
                | { memoryEnabled?: boolean; items?: Array<{ subjectLabel?: string | null; summary?: string }> }
                | null;
              if (memRes.error || !memObj || memObj.memoryEnabled !== true || !Array.isArray(memObj.items)) {
                return [] as string[];
              }
              const subjectLower = discoveredSubject?.toLowerCase() ?? null;
              return memObj.items
                .filter((item) => {
                  if (typeof item.summary !== 'string' || item.summary.trim().length === 0) return false;
                  if (!item.subjectLabel || !subjectLower) return true;
                  return item.subjectLabel.toLowerCase() === subjectLower;
                })
                .slice(0, 6)
                .map((item) => (item.subjectLabel ? `[${item.subjectLabel}] ${item.summary}` : item.summary!));
            },
          },
        },
        signal,
      );

      const accountContextJson =
        preGenReads.results.accountContextJson.ok ? preGenReads.results.accountContextJson.value : null;
      const scopedMemoryNotes =
        preGenReads.results.scopedMemoryNotes.ok ? preGenReads.results.scopedMemoryNotes.value : [];

      // Guardrail G1 / v6 PR 1: Bind BOTH current turn citations AND transitive history document
      // dependencies into Fence 1/2 manifest verification and derived turn provenance.
      const manifestCitations = groundingContract.citations;
      const manifestCitationsForFence: ReadonlyArray<{
        readonly documentId: string;
        readonly sourceVersion?: string | null;
        readonly sourceSha256?: string | null;
      }> = isGeneralMode
        ? manifestCitations
        : [...manifestCitations, ...transitiveHistoryDocs];
      const manifestPrivacyEpoch = studentMemory.privacyEpoch ?? 0;
      const manifestRequireMemory = Boolean(
        scopedMemoryNotes.length > 0 ||
          accountContextJson !== null ||
          (memoryStrictlyEnabled && Boolean(effectivePrefs.academicLevel)) ||
          (typeof effectivePrefs.studyGoal === 'string' && effectivePrefs.studyGoal.trim().length > 0) ||
          (typeof effectivePrefs.studyNotes === 'string' && effectivePrefs.studyNotes.trim().length > 0),
      );

      const persistWorkingSetAndTurnProvenance = async (
        gen: Awaited<ReturnType<typeof runLiveRoutedTutorForAsk>>,
      ): Promise<ClientWorkingSetSummary | undefined> => {
        if (!input.conversationId) return undefined;
        const convId = input.conversationId;
        const expectedVer =
          serverWorkingSet?.workingSetVersion ?? input.expectedWorkingSetVersion ?? 0;

        // v6 PR 1: Failed responses MUST NOT overwrite last successful focus or working set!
        const turnSucceeded =
          gen.mode === 'generated' || (!isGeneralMode && manifestCitations.length > 0 && !gen.authorizationRevoked);
        if (!turnSucceeded) {
          return serverWorkingSet ? toClientWorkingSetSummary(serverWorkingSet) : undefined;
        }

        // Build canonical source_documents array (preserving pinned version/sha256 hashes and
        // respecting the SQL `<= 8` cap with current-turn citations prioritized first) and
        // `input_manifest_sha256` covering ALL transitive history document dependencies.
        const mergedDocsById = new Map<string, { documentId: string; version: string; sha256: string }>();
        const allManifestDocs: Array<{ documentId: string; version: string; sha256: string }> = [];
        const seenAllTuple = new Set<string>();
        for (const c of manifestCitationsForFence) {
          if (!c.documentId) continue;
          const ver = typeof c.sourceVersion === 'string' ? c.sourceVersion : '';
          const sha = typeof c.sourceSha256 === 'string' ? c.sourceSha256 : '';
          const tupleKey = `${c.documentId}|${ver}|${sha}`;
          if (!seenAllTuple.has(tupleKey)) {
            seenAllTuple.add(tupleKey);
            allManifestDocs.push({ documentId: c.documentId, version: ver, sha256: sha });
          }
          const existing = mergedDocsById.get(c.documentId);
          if (!existing) {
            mergedDocsById.set(c.documentId, { documentId: c.documentId, version: ver, sha256: sha });
          } else {
            // Upgrade empty version/sha256 when a transitive or duplicate entry carries a pinned hash!
            mergedDocsById.set(c.documentId, {
              documentId: c.documentId,
              version: existing.version || ver,
              sha256: existing.sha256 || sha,
            });
          }
        }
        const provDocs = [...mergedDocsById.values()].slice(0, 8);
        const historyTurnDigests = safeRecentTurns.map((t) => ({
          role: t.role,
          sha256: sha256Hex(canonicalizeHistoryTurnText(t.content)),
        }));
        const manifestDigest = sha256Hex(
          JSON.stringify({
            grounding: groundingContract.kind,
            privacyEpoch: manifestPrivacyEpoch,
            docs: allManifestDocs,
            historyDigests: historyTurnDigests,
          }),
        );

        // 1. Upsert F04/v6 PR 1 working set + focus with atomic CAS and fresh reload on conflict.
        const wsUpsertPromise = (async (): Promise<ClientWorkingSetSummary | undefined> => {
          let targetScopeKind: 'none' | 'document' | 'chapter' | 'multi_document' = 'none';
          let targetChapterId: string | undefined;
          let targetDocs: Array<{ documentId: string; pages: number[] | null }> = [];
          let preserveScope = false;

          if (contextResolution.forceGeneralDetach) {
            targetScopeKind = 'none';
            targetDocs = [];
          } else if (isGeneralMode) {
            // General tutoring without explicit detach preserves any retained available PDF chip
            // while shifting immediate focus to 'general' (and never claiming course focus).
            preserveScope = !contextResolution.forceGeneralDetach && Boolean(serverWorkingSet && serverWorkingSet.scopeKind !== 'none');
            targetScopeKind = 'none';
            targetDocs = [];
          } else if (response.status === 'evidence' && manifestCitations.length > 0) {
            const uniqueCitedDocs: string[] = [];
            for (const c of manifestCitations) {
              if (c.documentId && !uniqueCitedDocs.includes(c.documentId)) {
                uniqueCitedDocs.push(c.documentId);
              }
            }
            const activePages =
              response.pageDirect && response.requestedPages && response.requestedPages.length > 0
                ? [...response.requestedPages]
                : contextResolution.effectivePages && contextResolution.effectivePages.length > 0
                  ? [...contextResolution.effectivePages]
                  : null;

            const resolvePagesForDoc = (docId: string): number[] | null => {
              if (
                activePages &&
                (uniqueCitedDocs.length === 1 || effectiveAskInput.documentId === docId)
              ) {
                return [...activePages];
              }
              const fromResolver = contextResolution.perDocumentPages?.[docId];
              if (fromResolver && fromResolver.length > 0) return [...fromResolver];
              const fromServerWs = serverWorkingSet?.documents.find((d) => d.documentId === docId)?.pages;
              return fromServerWs && fromServerWs.length > 0 ? [...fromServerWs] : null;
            };

            if (effectiveAskInput.chapterId) {
              targetScopeKind = 'chapter';
              targetChapterId = effectiveAskInput.chapterId;
              targetDocs = uniqueCitedDocs.slice(0, 4).map((docId) => ({
                documentId: docId,
                pages: resolvePagesForDoc(docId),
              }));
            } else if (uniqueCitedDocs.length === 1) {
              targetScopeKind = 'document';
              targetDocs = [{ documentId: uniqueCitedDocs[0]!, pages: activePages }];
            } else if (uniqueCitedDocs.length >= 2) {
              targetScopeKind = 'multi_document';
              targetDocs = uniqueCitedDocs.slice(0, 4).map((docId) => ({
                documentId: docId,
                pages: resolvePagesForDoc(docId),
              }));
            }
          } else if (serverWorkingSet) {
            return toClientWorkingSetSummary(serverWorkingSet);
          }

          const activeTopicRef = isGeneralMode
            ? null
            : (manifestCitations[0]?.title ?? discoveredSubject ?? null);
          const committed = await commitTurnWorkingSetAndFocus({
            client: client as unknown as WorkingSetRpcClientLike,
            conversationId: convId,
            expectedVersion: expectedVer,
            preserveScope,
            scopeKind: targetScopeKind,
            documents: targetDocs,
            activeChapterId: targetChapterId ?? null,
            lastTurnId: requestId,
            lastFocusDomain: isGeneralMode ? 'general' : 'course',
            pendingClarificationKind: null,
            activeTopicRef,
            fallbackSnapshot: serverWorkingSet,
          });
          return committed.summary;
        })();

        // 2. Record F05 authoritative server-owned turn provenance (service_role ONLY; zero raw text stored).
        const provPromise = (async () => {
          try {
            const serviceClient = getServiceRoleSupabase();
            if (!serviceClient) return;
            const userSnippet = canonicalizeHistoryTurnText(input.question);
            if (userSnippet) {
              await serviceClient.rpc('record_assistant_turn_provenance', {
                p_owner_id: data.user.id,
                p_conversation_id: convId,
                p_role: 'user',
                p_grounding_kind: groundingContract.kind,
                p_content_sha256: sha256Hex(userSnippet),
                p_input_manifest_sha256: manifestDigest,
                p_source_documents: isGeneralMode ? [] : provDocs,
                p_privacy_epoch: manifestPrivacyEpoch,
              });
            }
            if (gen.mode === 'generated' && gen.blocks.length > 0) {
              const assistantSnippet = extractCanonicalHistoryTurnText({
                sender: 'assistant',
                text: '',
                generation: { mode: 'generated', blocks: gen.blocks },
              });
              if (assistantSnippet) {
                await serviceClient.rpc('record_assistant_turn_provenance', {
                  p_owner_id: data.user.id,
                  p_conversation_id: convId,
                  p_role: 'assistant',
                  p_grounding_kind: groundingContract.kind,
                  p_content_sha256: sha256Hex(assistantSnippet),
                  p_input_manifest_sha256: manifestDigest,
                  p_source_documents: isGeneralMode ? [] : provDocs,
                  p_privacy_epoch: manifestPrivacyEpoch,
                });
              }
            }
          } catch {
            // Best-effort provenance persistence; fail-closed verification handles any missing row safely.
          }
        })();

        const [wsRes] = await Promise.allSettled([wsUpsertPromise, provPromise]);
        return wsRes.status === 'fulfilled' ? wsRes.value : undefined;
      };

      const summarizeAskStageMetrics = (
        gen: Awaited<ReturnType<typeof runLiveRoutedTutorForAsk>>,
        telemetry: LiveTutorServerTelemetry | null,
        totalDurationMs: number,
      ) => {
        const routingStateMs = telemetry?.routingStateMs ?? 0;
        const reserveMs = telemetry?.reserveMs ?? 0;
        const claimMs = telemetry?.claimMs ?? 0;
        const providerTtftMs = telemetry?.providerTtftMs ?? 0;
        const providerGenMs = telemetry?.providerGenMs ?? 0;
        const settleMs = telemetry?.settleMs ?? 0;
        const verifyMs = telemetry?.verifyMs ?? 0;
        const reserveExecuted = telemetry?.reserveExecuted ?? false;
        const claimExecuted = telemetry?.claimExecuted ?? false;
        const providerExecuted = telemetry?.providerExecuted ?? false;
        const settleExecuted = telemetry?.settleExecuted ?? false;
        const verifyExecuted = telemetry?.verifyExecuted ?? false;
        const settledMicroUsd = telemetry?.settledMicroUsd ?? 0;
        const outputTokens = telemetry?.outputTokens ?? 0;
        const tokensPerSec =
          outputTokens > 0 && providerGenMs > 0
            ? Math.min(10_000, Math.round((outputTokens * 1000) / providerGenMs))
            : 0;
        const stageOutcome =
          gen.mode === 'generated' ? (gen.usedBackup ? 'repaired' : 'verified') : 'failed';
        const internalFailureCode =
          gen.mode === 'generated'
            ? null
            : telemetry?.internalFailureCode ?? classifyClosedFailureCode(gen.reason);
        const providerOutcome = telemetry?.providerOutcome ?? 'not_called';
        const financialOutcome = telemetry?.financialOutcome ?? 'not_reserved';
        const validationOutcome =
          telemetry?.validationOutcome ?? (gen.mode === 'generated' ? 'passed' : 'not_reached');
        const studentOutcome =
          telemetry?.studentOutcome ??
          (gen.mode === 'generated'
            ? gen.status === 'no_evidence' || gen.status === 'insufficient_evidence'
              ? 'abstained'
              : 'generated_answer'
            : isGeneralMode || gen.authorizationRevoked
              ? 'error'
              : 'fallback_excerpts');

        const intentKind = classifyTelemetryIntentKind({
          autoRouteIntent,
          activeSkill,
          question: input.question,
          isGeneralMode,
        });
        const validatedAnswer = gen.mode === 'generated';
        const v2RpcPayload = {
          p_owner_id: data.user.id,
          p_profile_id: telemetry?.profileId ?? 'affordable',
          p_ttft_ms: Math.min(
            totalDurationMs,
            Math.round(
              authMs +
                rateLimitMs +
                prefsMs +
                embedMs +
                retrievalMs +
                routingStateMs +
                reserveMs +
                claimMs +
                providerTtftMs,
            ),
          ),
          p_total_ms: totalDurationMs,
          p_tokens_per_sec: tokensPerSec,
          p_outcome: stageOutcome,
          p_failure_code: internalFailureCode ?? undefined,
          p_total_micro_usd: settledMicroUsd,
          p_stages: [
            { stage: 'auth', executed: true, ms: authMs, ok: true },
            { stage: 'rate_limit', executed: true, ms: rateLimitMs, ok: true },
            { stage: 'prefs', executed: true, ms: prefsMs, ok: true },
            {
              stage: 'embed',
              executed: embedCalled,
              ms: embedCalled ? embedMs : null,
              ok: !embedCalled || lexicalFallbackReason === 'none',
            },
            {
              stage: 'retrieve',
              executed: !skipRetrievalForExplicitGeneral,
              ms: skipRetrievalForExplicitGeneral ? null : retrievalMs,
              ok: true,
            },
            {
              stage: 'routing_state',
              executed: telemetry !== null,
              ms: telemetry !== null ? routingStateMs : null,
              ok: telemetry !== null && internalFailureCode !== 'routing_state_unavailable',
            },
            { stage: 'reserve', executed: reserveExecuted, ms: reserveExecuted ? reserveMs : null, ok: reserveExecuted },
            { stage: 'claim', executed: claimExecuted, ms: claimExecuted ? claimMs : null, ok: claimExecuted },
            {
              stage: 'provider_gen',
              executed: providerExecuted,
              ms: providerExecuted ? providerGenMs : null,
              ok: providerOutcome === 'ok',
            },
            {
              stage: 'settle',
              executed: settleExecuted,
              ms: settleExecuted ? settleMs : null,
              ok: financialOutcome === 'settled' || financialOutcome === 'released',
            },
            {
              stage: 'verify',
              executed: verifyExecuted,
              ms: verifyExecuted ? verifyMs : null,
              ok: validationOutcome === 'passed',
            },
          ],
          p_intent_kind: intentKind,
          p_route_tier: telemetry?.routeTier ?? undefined,
          p_endpoint_id: telemetry?.endpointId ?? undefined,
          p_is_retry: Boolean(telemetry && telemetry.attemptCount > 1),
          p_escalated: telemetry?.escalated === true,
          p_escalation_reason: telemetry?.escalationReason ?? undefined,
          p_validated_answer: validatedAnswer,
          p_billed_micro_usd: settledMicroUsd,
        };

        return {
          internalFailureCode,
          providerOutcome,
          financialOutcome,
          validationOutcome,
          studentOutcome,
          rpcPayload: v2RpcPayload,
        };
      };

      const persistAskStageMetrics = async (
        rpcPayload: ReturnType<typeof summarizeAskStageMetrics>['rpcPayload'],
      ): Promise<void> => {
        try {
          const serviceClient = getServiceRoleSupabase();
          if (serviceClient) {
            const res = await serviceClient.rpc('record_ai_run_stage_metric_v2', rpcPayload);
            if (res.error) {
              // Rolling-deploy fallback if v2 RPC is temporarily absent during migration rollout
              await serviceClient.rpc('record_ai_run_stage_metric', {
                p_owner_id: rpcPayload.p_owner_id,
                p_profile_id: rpcPayload.p_profile_id,
                p_ttft_ms: rpcPayload.p_ttft_ms,
                p_total_ms: rpcPayload.p_total_ms,
                p_tokens_per_sec: rpcPayload.p_tokens_per_sec,
                p_outcome: rpcPayload.p_outcome,
                p_failure_code: rpcPayload.p_failure_code,
                p_total_micro_usd: rpcPayload.p_total_micro_usd,
                p_stages: rpcPayload.p_stages,
              });
            }
          }
        } catch {
          // Content-free access-controlled telemetry must never break student responses.
        }
      };

      // Slice 3B.2 (C06, H08, H26): Opt-in Progress & Citation SSE with atomic verified answer delivery.
      // Emits stage indicators and Fence-1-authorized citations early while withholding answer prose
      // until settlement, academic verification, and Fence 2 all complete; registers after() synchronously.
      if (wantsSseStream) {
        let resolveSettlementDone!: () => void;
        const settlementDone = new Promise<void>((resolve) => {
          resolveSettlementDone = resolve;
        });
        scheduleAfterResponse(() => settlementDone);

        const enc = new TextEncoder();
        const sseEvent = (eventName: string, payload: unknown) =>
          enc.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);

        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            let controllerClosed = false;
            const safeClose = () => {
              if (controllerClosed) return;
              controllerClosed = true;
              try {
                controller.close();
              } catch {
                // ignore already-closed controller
              }
            };
            const safeEnqueue = (chunk: Uint8Array) => {
              if (controllerClosed) return;
              try {
                controller.enqueue(chunk);
              } catch {
                // Client disconnected; settlement continues cleanly in background via after()
              }
            };
            try {
              const ttfpMs = elapsedMsSince(startedAtMs);
              safeEnqueue(
                sseEvent('stage', {
                  stage: isGeneralMode ? 'generating' : 'verifying_sources',
                  elapsedMs: ttfpMs,
                }),
              );

              // Fence 1 BEFORE emitting citations or calling external provider (C44 + v6 PR 1 transitive history docs)
              const fence1 = await verifyCompleteInputManifest(
                manifestCitationsForFence,
                manifestPrivacyEpoch,
                manifestRequireMemory,
              );
              if (!fence1.authorized) {
                safeEnqueue(
                  sseEvent('error', {
                    code: fence1.reason === 'session_revoked' ? 'sign_in_required' : 'authorization_revoked',
                  }),
                );
                return;
              }

              const ttfCitationsMs = elapsedMsSince(startedAtMs);
              if (!isGeneralMode && response.status === 'evidence') {
                safeEnqueue(
                  sseEvent('citations', {
                    citations: response.citations,
                    elapsedMs: ttfCitationsMs,
                  }),
                );
                safeEnqueue(sseEvent('stage', { stage: 'generating', elapsedMs: elapsedMsSince(startedAtMs) }));
              }

              let ssePreReleaseChecked = false;
              let sseTelemetry: LiveTutorServerTelemetry | null = null;
              let sseGen = await runLiveRoutedTutorForAsk({
                question: effectiveTutorQuestion,
                userId: data.user.id,
                grounding: { kind: groundingContract.kind },
                citations: manifestCitations,
                requestedPages: response.status === 'evidence' ? response.requestedPages : undefined,
                preferences: effectivePrefs,
                skillId: activeSkill,
                accountContextJson,
                recentTurns: safeRecentTurns,
                scopedMemoryNotes,
                ...(effectiveTurnIntentCue ? { turnIntentCue: effectiveTurnIntentCue } : {}),
                schemaVersion: resolveConfiguredSchemaVersion(),
                idempotencyKey,
                elapsedSecondsBeforeGeneration,
                reserveSettlementBudgetMs: SETTLE_VERIFY_RESERVE_MS,
                executionEnvelope,
                authorizeInputManifest: async (phase) => {
                  const decision = await verifyCompleteInputManifest(
                    manifestCitationsForFence,
                    manifestPrivacyEpoch,
                    manifestRequireMemory,
                  );
                  if (phase === 'pre_release') {
                    ssePreReleaseChecked = true;
                  }
                  return decision;
                },
                signal,
                onServerTelemetry: (t) => {
                  sseTelemetry = t;
                },
              });

              if (!ssePreReleaseChecked && !(sseGen.mode === 'fallback_excerpts_only' && sseGen.authorizationRevoked)) {
                const fallbackFence = await verifyCompleteInputManifest(
                  manifestCitationsForFence,
                  manifestPrivacyEpoch,
                  manifestRequireMemory,
                );
                if (!fallbackFence.authorized) {
                  sseGen = {
                    mode: 'fallback_excerpts_only',
                    groundingMode: groundingContract.kind,
                    reason: 'no_evidence',
                    authorizationRevoked: true,
                    authorizationRevokedReason: fallbackFence.reason ?? 'evidence_revoked',
                  };
                }
              }

              if (sseGen.mode === 'fallback_excerpts_only' && sseGen.authorizationRevoked) {
                safeEnqueue(
                  sseEvent('error', {
                    code:
                      sseGen.authorizationRevokedReason === 'session_revoked'
                        ? 'sign_in_required'
                        : 'authorization_revoked',
                  }),
                );
                return;
              }

              if (sseGen.mode === 'fallback_excerpts_only' && sseGen.idempotencyConflict) {
                safeEnqueue(sseEvent('error', { code: 'idempotency_payload_mismatch' }));
                return;
              }

              // H21: Persist optional learner signal & PR 2A working-set/turn provenance ONLY AFTER successful authorized completion.
              const [sseWorkingSet] = await Promise.all([
                persistWorkingSetAndTurnProvenance(sseGen),
                sseGen.mode === 'generated' || (!isGeneralMode && manifestCitations.length > 0)
                  ? persistLearnerSignalIfAny(discoveredSubject)
                  : Promise.resolve(),
              ]);

              const ttVerifiedAnswerMs = elapsedMsSince(startedAtMs);
              emitServerMetric('ai.ask.ttfp_ms', ttfpMs, { scope: 'assistant.ask', route: '/api/assistant/ask' });
              if (!isGeneralMode) {
                emitServerMetric('ai.ask.ttf_citations_ms', ttfCitationsMs, { scope: 'assistant.ask', route: '/api/assistant/ask' });
              }
              emitServerMetric('ai.ask.tt_verified_answer_ms', ttVerifiedAnswerMs, {
                scope: 'assistant.ask',
                route: '/api/assistant/ask',
                mode: sseGen.mode,
              });
              const tSse = sseTelemetry as LiveTutorServerTelemetry | null;
              const sseMetricsSummary = summarizeAskStageMetrics(sseGen, tSse, ttVerifiedAnswerMs);
              const sseCoverageIncomplete = Boolean(
                response.status === 'evidence' &&
                  response.pageDirect &&
                  (response.pageCoverageIncomplete || tSse?.pageCoverageIncomplete),
              );
              logServerEvent({
                level: sseGen.mode === 'generated' ? 'info' : 'warn',
                scope: 'assistant.ask',
                event: isGeneralMode ? 'ask_general_tutor_sse' : 'ask_course_tutor_sse',
                status: 200,
                durationMs: ttVerifiedAnswerMs,
                outcome: sseGen.mode === 'generated' ? 'ok' : 'fallback',
                ...(sseMetricsSummary.internalFailureCode
                  ? { errorCode: sseMetricsSummary.internalFailureCode }
                  : {}),
                correlationId: requestId,
                entryPoint: 'http',
                lexicalFallbackReason,
                generationMode: sseGen.mode,
                providerOutcome: sseMetricsSummary.providerOutcome,
                financialOutcome: sseMetricsSummary.financialOutcome,
                validationOutcome: sseMetricsSummary.validationOutcome,
                studentOutcome: sseMetricsSummary.studentOutcome,
                ...(response.status === 'evidence' && response.pageDirect ? { pageDirect: true } : {}),
                stages: {
                  authMs,
                  rateLimitMs,
                  prefsMs,
                  ...(embedCalled ? { embedMs } : {}),
                  retrievalMs,
                  ttfpMs,
                  ...(!isGeneralMode ? { ttfCitationsMs } : {}),
                  ...(tSse?.settleExecuted ? { settleMs: tSse.settleMs } : {}),
                  ...(tSse?.verifyExecuted ? { verifyMs: tSse.verifyMs } : {}),
                },
              });

              // Enqueue the verified SSE answer AND close the stream EOF BEFORE awaiting telemetry DB
              // persistence so readAskSseStream() returns immediately without waiting on DB writes;
              // scheduleAfterResponse(() => settlementDone) keeps the runtime alive until persistence completes.
              const sseImplicitGeneralDisabled =
                isGeneralMode &&
                !effectiveAllowGeneralFallback &&
                response.status === 'needs_scope' &&
                sseGen.mode === 'fallback_excerpts_only' &&
                sseGen.reason === 'ai_disabled';
              const sseAnswerPayload = sseImplicitGeneralDisabled
                ? {
                    ...response,
                    detectedLanguage: resolvedLanguage,
                    ...(mixedWorkspaceSnapshot ? { workspaceSnapshot: mixedWorkspaceSnapshot } : {}),
                    ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
                    ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
                    ...(sseWorkingSet ? { workingSet: sseWorkingSet } : {}),
                  }
                : isGeneralMode
                ? {
                    status: 'general_answer' as const,
                    generation: sseGen,
                    detectedLanguage: resolvedLanguage,
                    activeSkill: activeSkill ?? 'general_tutor_v1',
                    ...(mixedWorkspaceSnapshot ? { workspaceSnapshot: mixedWorkspaceSnapshot } : {}),
                    ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
                    ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
                    ...(sseWorkingSet ? { workingSet: sseWorkingSet } : {}),
                  }
                : {
                    ...response,
                    ...(sseCoverageIncomplete ? { pageCoverageIncomplete: true } : {}),
                    generation: sseGen,
                    ...(mixedWorkspaceSnapshot ? { workspaceSnapshot: mixedWorkspaceSnapshot } : {}),
                    ...(sseWorkingSet ? { workingSet: sseWorkingSet } : {}),
                    ...(isAutoMode
                      ? {
                          detectedLanguage: resolvedLanguage,
                          ...(activeSkill ? { activeSkill } : {}),
                          ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
                          ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
                        }
                      : {}),
                  };
              safeEnqueue(sseEvent('answer', sseAnswerPayload));
              safeClose();
              await Promise.all([
                persistAskStageMetrics(sseMetricsSummary.rpcPayload),
                recordCanaryDebugTrace({
                  correlationId: requestId,
                  ownerId: data.user.id,
                  conversationId: input.conversationId ?? null,
                  routeEvent: isGeneralMode ? 'ask_general_tutor_sse' : isAutoMode ? 'ask_course_tutor_sse' : 'ask_request_sse',
                  routeIntent: isGeneralMode ? 'general_tutor' : turnPlan?.intent ?? autoRouteIntent,
                  outcome: sseGen.mode === 'generated' ? 'ok' : 'fallback',
                  failureCode: sseMetricsSummary.internalFailureCode ?? null,
                  routeTier: tSse?.routeTier ?? (isGeneralMode ? 'affordable' : null),
                  activeProfile: tSse?.profileId ?? null,
                  endpointId: tSse?.endpointId ?? null,
                  modelRevision: tSse?.modelRevision ?? (sseGen.mode === 'generated' ? sseGen.modelRevision : null),
                  providerName: tSse?.providerName ?? (sseGen.mode === 'generated' ? sseGen.provider : null),
                  schemaVersion: tSse?.schemaVersion ?? resolveConfiguredSchemaVersion(),
                  activeSkill: isGeneralMode ? 'general_tutor_v1' : activeSkill ?? null,
                  detectedLanguage: resolvedLanguage,
                  inputTokens: tSse?.inputTokens ?? 0,
                  outputTokens: tSse?.outputTokens ?? 0,
                  reasoningOutputTokens: tSse?.reasoningOutputTokens ?? 0,
                  cachedInputTokens: tSse?.cachedInputTokens ?? 0,
                  settledMicroUsd: tSse?.settledMicroUsd ?? 0,
                  totalMs: ttVerifiedAnswerMs,
                  promptText: input.question,
                  inputContext: {
                    mode: input.mode,
                    groundingMode: groundingContract.kind,
                    documentId: input.documentId ?? null,
                    chapterId: input.chapterId ?? null,
                    workingSetAction: input.workingSetAction ?? null,
                    skillOverride: input.skillOverride ?? null,
                    allowGeneralFallback: input.allowGeneralFallback ?? false,
                    turnPlanReason: turnPlan?.reason ?? null,
                    contextPattern: contextResolution?.pattern ?? null,
                    effectiveDocumentId: contextResolution?.effectiveDocumentId ?? null,
                    effectivePages: contextResolution?.effectivePages ?? null,
                    retrievedPassages: manifestCitations.slice(0, 10).map((c) => ({
                      documentTitle: c.title,
                      page: c.page,
                      chars: c.excerpt.length,
                    })),
                    adaptiveDecision: tSse?.adaptiveDecision ?? null,
                  },
                  systemPromptMeta: tSse?.systemPromptMeta ?? null,
                  rawModelOutput: tSse?.rawModelOutput ?? null,
                  responsePayload: sseAnswerPayload,
                  stages: sseMetricsSummary.rpcPayload.p_stages as readonly unknown[],
                  attempts: tSse?.attemptsDetail ?? [],
                }),
              ]);
            } catch {
              safeEnqueue(sseEvent('error', { code: signal.aborted ? 'request_timeout' : 'temporarily_unavailable' }));
            } finally {
              safeClose();
              resolveSettlementDone();
            }
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            ...cacheHeaders,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'X-Accel-Buffering': 'no',
            'X-Request-Id': requestId,
          },
        });
      }

      let preReleaseFenceChecked = false;

      let serverTutorTelemetry: LiveTutorServerTelemetry | null = null;
      const nonSseGenerationPromise = runLiveRoutedTutorForAsk({
        question: effectiveTutorQuestion,
        userId: data.user.id,
        grounding: { kind: groundingContract.kind },
        citations: manifestCitations,
        requestedPages: response.status === 'evidence' ? response.requestedPages : undefined,
        preferences: effectivePrefs,
        skillId: activeSkill,
        accountContextJson,
        recentTurns: safeRecentTurns,
        scopedMemoryNotes,
        ...(effectiveTurnIntentCue ? { turnIntentCue: effectiveTurnIntentCue } : {}),
        schemaVersion: resolveConfiguredSchemaVersion(),
        idempotencyKey,
        elapsedSecondsBeforeGeneration,
        reserveSettlementBudgetMs: SETTLE_VERIFY_RESERVE_MS,
        executionEnvelope,
        authorizeInputManifest: async (phase) => {
          const decision = await verifyCompleteInputManifest(
            manifestCitationsForFence,
            manifestPrivacyEpoch,
            manifestRequireMemory,
          );
          if (phase === 'pre_release') preReleaseFenceChecked = true;
          return decision;
        },
        signal,
        onServerTelemetry: (t) => {
          serverTutorTelemetry = t;
        },
      });
      // Mirror the SSE branch: keep the settlement lifecycle alive via after() if the client disconnects mid-generation.
      scheduleAfterResponse(() => nonSseGenerationPromise.then(() => undefined, () => undefined));
      let generation = await nonSseGenerationPromise;
      // Enforce Fence 2 even when runLiveRoutedTutorForAsk exited early (e.g., ai_disabled / missing key)
      // before reaching its internal pre_release check, so excerpt fallbacks can never leak revoked sources (C44).
      if (!preReleaseFenceChecked && !(generation.mode === 'fallback_excerpts_only' && generation.authorizationRevoked)) {
        const fallbackFence = await verifyCompleteInputManifest(
          manifestCitationsForFence,
          manifestPrivacyEpoch,
          manifestRequireMemory,
        );
        if (!fallbackFence.authorized) {
          generation = {
            mode: 'fallback_excerpts_only',
            groundingMode: groundingContract.kind,
            reason: 'no_evidence',
            authorizationRevoked: true,
            authorizationRevokedReason: fallbackFence.reason ?? 'evidence_revoked',
          };
        }
      }
      if (generation.mode === 'fallback_excerpts_only' && generation.authorizationRevoked) {
        const totalMsRevoked = elapsedMsSince(startedAtMs);
        const revokeReason = generation.authorizationRevokedReason ?? 'evidence_revoked';
        const isSessionRevoked = revokeReason === 'session_revoked';
        logServerEvent({
          level: 'warn',
          scope: 'assistant.ask',
          event: 'ask_authorization_fenced',
          status: isSessionRevoked ? 401 : 200,
          durationMs: totalMsRevoked,
          outcome: 'denied',
          errorCode: revokeReason,
          correlationId: requestId,
          entryPoint: 'http',
        });
        emitServerMetric('ai.ask.requests', 1, {
          scope: 'assistant.ask',
          route: '/api/assistant/ask',
          status_class: isSessionRevoked ? '4xx' : '2xx',
          outcome: 'denied',
          error_code: revokeReason,
        });
        if (isSessionRevoked) {
          return problem('sign_in_required', 401, { 'X-Request-Id': requestId });
        }
        return Response.json(
          { status: 'no_evidence', reason: 'authorization_revoked' },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }
      const generationMs = elapsedMsSince(generationStartedAtMs);
      const totalMs = elapsedMsSince(startedAtMs);
      const t = serverTutorTelemetry as LiveTutorServerTelemetry | null;
      const routingStateMs = t?.routingStateMs ?? 0;
      const reserveMs = t?.reserveMs ?? 0;
      const claimMs = t?.claimMs ?? 0;
      const providerTtftMs = t?.providerTtftMs ?? 0;
      const providerGenMs = t?.providerGenMs ?? 0;
      const settleMs = t?.settleMs ?? 0;
      const verifyMs = t?.verifyMs ?? 0;
      const stageTimings = {
        authMs,
        rateLimitMs,
        prefsMs,
        ...(embedCalled ? { embedMs } : {}),
        retrievalMs,
        ...(t !== null ? { routingStateMs } : {}),
        ...(t?.reserveExecuted ? { reserveMs } : {}),
        ...(t?.claimExecuted ? { claimMs } : {}),
        ...(t?.providerExecuted ? { providerTtftMs, providerGenMs } : {}),
        ...(t?.settleExecuted ? { settleMs } : {}),
        ...(t?.verifyExecuted ? { verifyMs } : {}),
      };
      const nonSseMetricsSummary = summarizeAskStageMetrics(generation, t, totalMs);
      const nonSseCoverageIncomplete = Boolean(
        response.status === 'evidence' &&
          response.pageDirect &&
          (response.pageCoverageIncomplete || t?.pageCoverageIncomplete),
      );
      // Non-blocking content-free, access-controlled pipeline stage metric via service_role inside after()
      scheduleAfterResponse(async () => {
        await persistAskStageMetrics(nonSseMetricsSummary.rpcPayload);
      });
      if (generation.mode === 'fallback_excerpts_only' && generation.idempotencyConflict) {
        logServerEvent({
          level: 'warn',
          scope: 'assistant.ask',
          event: 'ask_request',
          status: 422,
          durationMs: totalMs,
          outcome: 'invalid',
          errorCode: 'idempotency_payload_mismatch',
          correlationId: requestId,
          entryPoint: 'http',
          lexicalFallbackReason,
          stages: stageTimings,
        });
        emitServerMetric('ai.ask.requests', 1, {
          scope: 'assistant.ask',
          route: '/api/assistant/ask',
          status_class: '4xx',
          outcome: 'invalid',
          mode: generation.mode,
        });
        scheduleAfterResponse(() =>
          recordCanaryDebugTrace({
            correlationId: requestId,
            ownerId: data.user.id,
            conversationId: input.conversationId ?? null,
            routeEvent: 'ask_request',
            routeIntent: isGeneralMode ? 'general_tutor' : turnPlan?.intent ?? autoRouteIntent,
            outcome: 'denied',
            failureCode: 'idempotency_payload_mismatch',
            routeTier: t?.routeTier ?? null,
            activeProfile: t?.profileId ?? null,
            endpointId: t?.endpointId ?? null,
            detectedLanguage: resolvedLanguage,
            totalMs,
            promptText: input.question,
            responsePayload: { error: 'idempotency_payload_mismatch', status: 422 },
            stages: nonSseMetricsSummary.rpcPayload.p_stages as readonly unknown[],
          }),
        );
        return problem('idempotency_payload_mismatch', 422, { 'X-Request-Id': requestId });
      }
      // H21: Persist optional learner signal ONLY AFTER the tutor turn reaches an authorized,
      // non-conflicting successful response state (never on aborted, failed, or revoked turns).
      if (generation.mode === 'generated' || (!isGeneralMode && !signal.aborted && manifestCitations.length > 0)) {
        await persistLearnerSignalIfAny(discoveredSubject);
      }
      const suggestedMemory = turnSuggestedMemory;
      const autoSavedMemory = turnAutoSavedMemory;

      logServerEvent({
        level: generation.mode === 'generated' ? 'info' : 'warn',
        scope: 'assistant.ask',
        event: isGeneralMode ? 'ask_general_tutor' : isAutoMode ? 'ask_course_tutor' : 'ask_request',
        status: 200,
        durationMs: totalMs,
        outcome: generation.mode === 'generated' ? 'ok' : 'fallback',
        ...(nonSseMetricsSummary.internalFailureCode
          ? { errorCode: nonSseMetricsSummary.internalFailureCode }
          : {}),
        correlationId: requestId,
        entryPoint: 'http',
        lexicalFallbackReason,
        generationMode: generation.mode,
        providerOutcome: nonSseMetricsSummary.providerOutcome,
        financialOutcome: nonSseMetricsSummary.financialOutcome,
        validationOutcome: nonSseMetricsSummary.validationOutcome,
        studentOutcome: nonSseMetricsSummary.studentOutcome,
        ...(response.status === 'evidence' && response.pageDirect ? { pageDirect: true } : {}),
        stages: stageTimings,
      });
      emitServerMetric('ai.ask.requests', 1, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        status_class: '2xx',
        outcome: 'ok',
        mode: generation.mode,
        intent: isGeneralMode ? 'general_tutor' : autoRouteIntent,
      });
      emitServerMetric('ai.ask.duration_ms', totalMs, {
        scope: 'assistant.ask',
        route: '/api/assistant/ask',
        outcome: 'ok',
        mode: generation.mode,
      });
      if (generationMs > 0) {
        emitServerMetric('ai.ask.stage_duration_ms', generationMs, {
          scope: 'assistant.ask',
          route: '/api/assistant/ask',
          stage: 'generate_verify',
        });
      }
      if (!skipRetrievalForExplicitGeneral) {
        emitServerMetric('ai.ask.stage_duration_ms', retrievalTotalMs, {
          scope: 'assistant.ask',
          route: '/api/assistant/ask',
          stage: 'retrieve',
        });
      }
      const nonSseWorkingSet = await persistWorkingSetAndTurnProvenance(generation);
      const nonSseImplicitGeneralDisabled =
        isGeneralMode &&
        !effectiveAllowGeneralFallback &&
        response.status === 'needs_scope' &&
        generation.mode === 'fallback_excerpts_only' &&
        generation.reason === 'ai_disabled';
      const nonSsePayload = nonSseImplicitGeneralDisabled
        ? {
            ...response,
            detectedLanguage: resolvedLanguage,
            ...(mixedWorkspaceSnapshot ? { workspaceSnapshot: mixedWorkspaceSnapshot } : {}),
            ...(suggestedMemory ? { suggestedMemory } : {}),
            ...(autoSavedMemory ? { autoSavedMemory } : {}),
            ...(nonSseWorkingSet ? { workingSet: nonSseWorkingSet } : {}),
          }
        : isGeneralMode
        ? {
            status: 'general_answer' as const,
            generation,
            detectedLanguage: resolvedLanguage,
            activeSkill: activeSkill ?? 'general_tutor_v1',
            ...(mixedWorkspaceSnapshot ? { workspaceSnapshot: mixedWorkspaceSnapshot } : {}),
            ...(suggestedMemory ? { suggestedMemory } : {}),
            ...(autoSavedMemory ? { autoSavedMemory } : {}),
            ...(nonSseWorkingSet ? { workingSet: nonSseWorkingSet } : {}),
          }
        : {
            ...response,
            ...(nonSseCoverageIncomplete ? { pageCoverageIncomplete: true } : {}),
            generation,
            ...(mixedWorkspaceSnapshot ? { workspaceSnapshot: mixedWorkspaceSnapshot } : {}),
            ...(nonSseWorkingSet ? { workingSet: nonSseWorkingSet } : {}),
            ...(isAutoMode
              ? {
                  detectedLanguage: resolvedLanguage,
                  ...(activeSkill ? { activeSkill } : {}),
                  ...(suggestedMemory ? { suggestedMemory } : {}),
                  ...(autoSavedMemory ? { autoSavedMemory } : {}),
                }
              : {}),
          };
      scheduleAfterResponse(() =>
        recordCanaryDebugTrace({
          correlationId: requestId,
          ownerId: data.user.id,
          conversationId: input.conversationId ?? null,
          routeEvent: isGeneralMode ? 'ask_general_tutor' : isAutoMode ? 'ask_course_tutor' : 'ask_request',
          routeIntent: isGeneralMode ? 'general_tutor' : turnPlan?.intent ?? autoRouteIntent,
          outcome: generation.mode === 'generated' ? 'ok' : 'fallback',
          failureCode: nonSseMetricsSummary.internalFailureCode ?? null,
          routeTier: t?.routeTier ?? (isGeneralMode ? 'affordable' : null),
          activeProfile: t?.profileId ?? null,
          endpointId: t?.endpointId ?? null,
          modelRevision: t?.modelRevision ?? (generation.mode === 'generated' ? generation.modelRevision : null),
          providerName: t?.providerName ?? (generation.mode === 'generated' ? generation.provider : null),
          schemaVersion: t?.schemaVersion ?? resolveConfiguredSchemaVersion(),
          activeSkill: isGeneralMode ? 'general_tutor_v1' : activeSkill ?? null,
          detectedLanguage: resolvedLanguage,
          inputTokens: t?.inputTokens ?? 0,
          outputTokens: t?.outputTokens ?? 0,
          reasoningOutputTokens: t?.reasoningOutputTokens ?? 0,
          cachedInputTokens: t?.cachedInputTokens ?? 0,
          settledMicroUsd: t?.settledMicroUsd ?? 0,
          totalMs,
          promptText: input.question,
          inputContext: {
            mode: input.mode,
            groundingMode: groundingContract.kind,
            documentId: input.documentId ?? null,
            chapterId: input.chapterId ?? null,
            workingSetAction: input.workingSetAction ?? null,
            skillOverride: input.skillOverride ?? null,
            allowGeneralFallback: input.allowGeneralFallback ?? false,
            turnPlanReason: turnPlan?.reason ?? null,
            contextPattern: contextResolution?.pattern ?? null,
            effectiveDocumentId: contextResolution?.effectiveDocumentId ?? null,
            effectivePages: contextResolution?.effectivePages ?? null,
            retrievedPassages: manifestCitations.slice(0, 10).map((c) => ({
              documentTitle: c.title,
              page: c.page,
              chars: c.excerpt.length,
            })),
            adaptiveDecision: t?.adaptiveDecision ?? null,
          },
          systemPromptMeta: t?.systemPromptMeta ?? null,
          rawModelOutput: t?.rawModelOutput ?? null,
          responsePayload: nonSsePayload,
          stages: nonSseMetricsSummary.rpcPayload.p_stages as readonly unknown[],
          attempts: t?.attemptsDetail ?? [],
        }),
      );
      return Response.json(nonSsePayload, { headers: { ...cacheHeaders, 'X-Request-Id': requestId } });
    }

    if (response.status === 'evidence') {
      // Fence 2 (pre-release) for excerpt-only fallback responses as well (C44).
      const excerptFence = await verifyCompleteInputManifest(
        response.citations,
        isAutoMode ? (studentMemory.privacyEpoch ?? 0) : null,
        false,
      );
      if (!excerptFence.authorized) {
        const revokeReason = excerptFence.reason ?? 'evidence_revoked';
        const isSessionRevoked = revokeReason === 'session_revoked';
        logServerEvent({
          level: 'warn',
          scope: 'assistant.ask',
          event: 'ask_authorization_fenced',
          status: isSessionRevoked ? 401 : 200,
          durationMs: elapsedMsSince(startedAtMs),
          outcome: 'denied',
          errorCode: revokeReason,
          correlationId: requestId,
          entryPoint: 'http',
        });
        if (isSessionRevoked) {
          return problem('sign_in_required', 401, { 'X-Request-Id': requestId });
        }
        return Response.json(
          { status: 'no_evidence', reason: 'authorization_revoked' },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }
    }

    if (isAutoMode) {
      await persistLearnerSignalIfAny(null);
    }

    const totalMs = elapsedMsSince(startedAtMs);
    logServerEvent({
      level: 'info',
      scope: 'assistant.ask',
      event: isAutoMode ? `ask_${autoRouteIntent}` : 'ask_request',
      status: 200,
      durationMs: totalMs,
      outcome: 'ok',
      correlationId: requestId,
      entryPoint: 'http',
      lexicalFallbackReason,
      stages: { authMs, rateLimitMs, prefsMs, embedMs, retrievalMs },
    });
    emitServerMetric('ai.ask.requests', 1, {
      scope: 'assistant.ask',
      route: '/api/assistant/ask',
      status_class: '2xx',
      outcome: 'ok',
      intent: autoRouteIntent,
    });
    emitServerMetric('ai.ask.duration_ms', totalMs, {
      scope: 'assistant.ask',
      route: '/api/assistant/ask',
      outcome: 'ok',
      intent: autoRouteIntent,
    });
    const nonGenWorkingSet = serverWorkingSet ? toClientWorkingSetSummary(serverWorkingSet) : undefined;
    const nonGenBody = isAutoMode
      ? {
          ...response,
          detectedLanguage,
          ...(mixedWorkspaceSnapshot ? { workspaceSnapshot: mixedWorkspaceSnapshot } : {}),
          ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
          ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
          ...(nonGenWorkingSet ? { workingSet: nonGenWorkingSet } : {}),
        }
      : nonGenWorkingSet || mixedWorkspaceSnapshot
        ? {
            ...response,
            ...(mixedWorkspaceSnapshot ? { workspaceSnapshot: mixedWorkspaceSnapshot } : {}),
            ...(nonGenWorkingSet ? { workingSet: nonGenWorkingSet } : {}),
          }
        : response;
    scheduleAfterResponse(() =>
      recordCanaryDebugTrace({
        correlationId: requestId,
        ownerId: data.user.id,
        conversationId: input.conversationId ?? null,
        routeEvent: isAutoMode ? `ask_${autoRouteIntent}` : 'ask_request',
        routeIntent: autoRouteIntent,
        outcome: 'ok',
        routeTier: 'local',
        detectedLanguage,
        totalMs,
        promptText: input.question,
        inputContext: {
          mode: input.mode,
          documentId: input.documentId ?? null,
          chapterId: input.chapterId ?? null,
          workingSetAction: input.workingSetAction ?? null,
          turnPlanReason: turnPlan?.reason ?? null,
          contextPattern: contextResolution?.pattern ?? null,
          responseStatus: response.status,
        },
        responsePayload: nonGenBody,
        stages: [
          { stage: 'auth', executed: true, ms: authMs, ok: true },
          { stage: 'rate_limit', executed: true, ms: rateLimitMs, ok: true },
          { stage: 'prefs', executed: true, ms: prefsMs, ok: true },
          { stage: 'embed', executed: embedCalled, ms: embedMs, ok: lexicalFallbackReason === 'none' },
          { stage: 'retrieve', executed: true, ms: retrievalMs, ok: true },
        ],
      }),
    );
    return Response.json(
      nonGenBody,
      { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
    );
  } catch (err) {
    const status = signal.aborted ? 504 : 503;
    const code = signal.aborted ? 'request_timeout' : 'temporarily_unavailable';
    const classified = classifyErrorOutcome(err, signal);
    const totalMs = elapsedMsSince(startedAtMs);
    // Zero-PII structured correlation telemetry (never log question text or raw DB errors).
    logServerEvent({
      level: classified.outcome === 'aborted' ? 'info' : 'error',
      scope: 'assistant.ask',
      event: 'ask_request',
      status,
      durationMs: totalMs,
      outcome: classified.outcome,
      errorCode: classified.errorCode,
      correlationId: requestId,
      entryPoint: 'http',
    });
    emitServerMetric('ai.ask.requests', 1, {
      scope: 'assistant.ask',
      route: '/api/assistant/ask',
      status_class: statusClassOf(status),
      outcome: classified.outcome,
    });
    emitServerMetric('ai.ask.duration_ms', totalMs, {
      scope: 'assistant.ask',
      route: '/api/assistant/ask',
      outcome: classified.outcome,
    });
    if (classified.outcome !== 'aborted') {
      captureServerError(err, {
        scope: 'assistant.ask',
        routeTemplate: '/api/assistant/ask',
        correlationId: requestId,
        errorCode: classified.errorCode,
      });
    }
    return problem(code, status, { 'X-Request-Id': requestId });
  }
}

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
  type LiveTutorServerTelemetry,
} from '@/lib/ai/live-tutor';
import { resolveConfiguredSchemaVersion } from '@/lib/ai/gateway/structured-schema-v2';
import {
  detectPromptLanguage,
  detectTurnCompositionCues,
  filterTrustedProviderHistory,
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
  type ClientWorkingSetSummary,
  type ConversationWorkingSetSnapshot,
} from '@/lib/ai/conversation-context-resolver';
import { classifyTelemetryIntentKind } from '@/lib/ai/router/adaptive-tier';
import {
  EXECUTION_ENVELOPE_DEFAULTS,
  createExecutionEnvelope,
  elapsedEnvelopeSeconds,
  remainingEnvelopeRouteMs,
} from '@/lib/ai/execution-envelope';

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
            const { data: detData } = await client.rpc('upsert_assistant_conversation_working_set', {
              p_conversation_id: input.conversationId,
              p_scope_kind: 'none',
              p_documents: [],
              p_expected_version: curWs.workingSetVersion,
            });
            const detWs = parseWorkingSetRpcSnapshot(detData, input.conversationId);
            if (detWs) greetingWorkingSet = toClientWorkingSetSummary(detWs);
          } else if (curWs) {
            greetingWorkingSet = toClientWorkingSetSummary(curWs);
          }
        } catch {
          // Best-effort detach on greeting
        }
      }
      const greeting = formatConversationalGreeting(detectedLanguage);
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
      return Response.json(
        {
          status: 'chat',
          reply: greeting,
          detectedLanguage,
          ...(greetingWorkingSet ? { workingSet: greetingWorkingSet } : {}),
        },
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
      // Persist explicit user detach immediately BEFORE any early local return (profile/workspace/coach)
      // so detaching a PDF followed by a local question never resurrects the PDF on the next turn.
      if (
        input.conversationId &&
        input.workingSetAction === 'detach' &&
        serverWorkingSet &&
        serverWorkingSet.scopeKind !== 'none'
      ) {
        try {
          const { data: detData, error: detErr } = await client.rpc(
            'upsert_assistant_conversation_working_set',
            {
              p_conversation_id: input.conversationId,
              p_scope_kind: 'none',
              p_documents: [],
              p_expected_version: serverWorkingSet.workingSetVersion,
            },
          );
          if (!detErr) {
            const detParsed = parseWorkingSetRpcSnapshot(detData, input.conversationId);
            if (detParsed) serverWorkingSet = detParsed;
          }
        } catch {
          // Best-effort early detach; later generation persistence will retry if reached.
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

    const emitEarlyAskOk = (eventName: string, intentTag: string) => {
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
    };

    // Unified zero-mode routing when Student UI sends `mode: 'auto'`.
    let autoRouteIntent: string = input.generate === true ? 'legacy_generate' : 'legacy_search';
    let autoSuggestedSkill: PedagogicalSkillId | undefined;
    if (isAutoMode && preRoute) {
      const route = preRoute;
      autoRouteIntent = route.intent;
      autoSuggestedSkill = route.suggestedSkill;

      // Zero-LLM local deterministic profile response ("do you know me?" / "tu me connais?" / "تعرفني").
      // Zero external AI inference, zero external data disclosure, Guardrail G5 accurate memory wording.
      if (route.intent === 'profile_self_query') {
        const reply = formatLocalProfileSelfReply(studentMemory, detectedLanguage);
        emitEarlyAskOk('ask_profile_self_query', 'profile_self_query');
        return Response.json(
          {
            status: 'chat',
            reply,
            answeredLocally: true,
            detectedLanguage,
          },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }

      scheduleContextAutoDetection();

      if (route.intent === 'workspace_workflow' && route.workflowKind) {
        const wfResult = await runChatStudyWorkflow({
          client,
          userId: data.user.id,
          workflow: route.workflowKind,
          question: input.question,
          language: detectedLanguage,
          timeZone: input.timeZone,
          idempotencyKey,
        });
        // H21: Persist optional learner signal ONLY AFTER workflow reaches successful response state.
        await persistLearnerSignalIfAny(null);
        emitEarlyAskOk(`ask_workflow_${route.workflowKind}`, 'workspace_workflow');
        return Response.json(
          {
            ...wfResult,
            ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
            ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
          },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }

      if (route.intent === 'workspace_read') {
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
          readKind: route.workspaceReadKind,
          timeZone: resolvedTz,
        });
        // H21: Persist optional learner signal ONLY AFTER workspace read succeeds.
        await persistLearnerSignalIfAny(null);
        emitEarlyAskOk('ask_workspace_read', 'workspace_read');
        return Response.json(
          {
            ...snapshot,
            ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
            ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
          },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }

      if (route.intent === 'workspace_action') {
        const drafted = await tryDraftChatActionProposal({
          client,
          userId: data.user.id,
          question: input.question,
          timeZone: input.timeZone,
          idempotencyKey,
          language: detectedLanguage,
        });
        if (drafted) {
          // H21: Persist optional learner signal ONLY AFTER proposal drafting succeeds.
          await persistLearnerSignalIfAny(null);
          emitEarlyAskOk('ask_workspace_action', 'workspace_action');
          return Response.json(
            {
              ...drafted,
              ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
              ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
            },
            { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
          );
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
            await persistLearnerSignalIfAny(null);
            emitEarlyAskOk('ask_proactive_coach', 'proactive_coach');
            return Response.json(
              {
                ...coachResult,
                ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
                ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
              },
              { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
            );
          }
        }
        // Prompt sounded like an action but missed required fields: give a concise localized hint.
        const clarifyReply =
          detectedLanguage === 'fr'
            ? 'Je peux créer une matière, un chapitre, une tâche, une séance de révision ou une flashcard pour toi. Précise un titre et éventuellement la matière ou la date (ex. « Ajoute la matière Algèbre coeff 4 » ou « Ajoute le chapitre 3 Séries dans Analyse »).'
            : detectedLanguage === 'ar'
              ? 'يمكنني إنشاء مادة أو فصل أو مهمة أو حصة مراجعة أو بطاقة تعليمية لك. أضف العنوان والمادة أو الموعد (مثال: «أضف مادة الفيزياء» أو «أضف فصل المصفوفات في الجبر»).'
              : 'I can draft a subject, chapter, task, revision session, or flashcard for you. Include a title and optional subject or date (e.g., “Add subject Thermodynamics coeff 4” or “Add chapter 3 Integrals in Calculus”).';
        emitEarlyAskOk('ask_workspace_action_clarify', 'workspace_action');
        return Response.json(
          {
            status: 'chat',
            reply: clarifyReply,
            detectedLanguage,
          },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }

      // Deterministic Proactive Contextual Study Coach (0 LLM calls, 0 DB calls when not matched).
      if (route.intent === 'course_tutor') {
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
            await persistLearnerSignalIfAny(null);
            emitEarlyAskOk('ask_proactive_coach', 'proactive_coach');
            return Response.json(
              {
                ...coachResult,
                ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
                ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
              },
              { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
            );
          }
        }
      }
    } else if (input.generate === true && !input.documentId && !input.chapterId && !input.documentName) {
      // Legacy explicit generate=true greeting fast-path.
      const greeting = matchConversationalGreeting(input.question, studentMemory.language);
      if (greeting) {
        emitEarlyAskOk('ask_request', 'greeting');
        return Response.json(
          { status: 'chat', reply: greeting },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }
    }

    // PR 2A Structured Multilingual Conversation Context Resolver (F04):
    // Cleanly handles continuation, practice, page_shift, cross_topic_comparison,
    // explicit_detach_general, profile_or_workspace, and mixed_intent across FR/EN/AR/Darija.
    const contextResolution = resolveStructuredConversationContext({
      question: input.question,
      explicitDocumentId: input.documentId,
      explicitChapterId: input.chapterId,
      explicitAction: input.workingSetAction,
      workingSet: serverWorkingSet,
    });

    const effectiveAllowGeneralFallback =
      input.allowGeneralFallback === true || contextResolution.forceGeneralDetach;
    const effectiveAskInput = contextResolution.forceGeneralDetach
      ? {
          ...input,
          documentId: undefined,
          chapterId: undefined,
          documentName: undefined,
          workingSetPages: undefined,
          workingSetMultiDocumentIds: undefined,
          allowGeneralFallback: true,
        }
      : {
          ...input,
          ...(contextResolution.effectiveDocumentId && !input.documentId
            ? { documentId: contextResolution.effectiveDocumentId }
            : {}),
          ...(contextResolution.effectiveChapterId && !input.chapterId
            ? { chapterId: contextResolution.effectiveChapterId }
            : {}),
          ...(contextResolution.effectivePages && contextResolution.effectivePages.length > 0
            ? { workingSetPages: contextResolution.effectivePages }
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
    const response = skipRetrievalForExplicitGeneral
      ? ({ status: 'no_evidence' } as const)
      : await retrieveAssistantEvidence(
          client,
          effectiveAskInput,
          async (question) => {
            // Reserve at least 4,000 ms for Postgres lexical FTS fallback + generation settlement.
            // PR 2B: Interactive remote timeout defaults to 800 ms (overridable via
            // GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS) so warm ~260 ms calls succeed while
            // scale-to-zero cold starts fail fast and trip the 60s circuit breaker.
            const configuredInteractiveCapMs = resolveInteractiveEmbeddingTimeoutMs();
            const embedBudgetMs = Math.min(configuredInteractiveCapMs, remainingRouteMs() - 4_000);
            if (embedBudgetMs < 200) {
              embedCalled = true;
              lexicalFallbackReason = 'timeout';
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
            return outcome.vector;
          },
        );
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
      const seen = new Set<string>();
      const docIds: string[] = [];
      const versions: string[] = [];
      const sha256s: string[] = [];
      for (const c of citationsToCheck) {
        if (!c.documentId || seen.has(c.documentId)) continue;
        seen.add(c.documentId);
        docIds.push(c.documentId);
        versions.push(typeof c.sourceVersion === 'string' ? c.sourceVersion : '');
        sha256s.push(typeof c.sourceSha256 === 'string' ? c.sourceSha256 : '');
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
            (response.status === 'needs_scope' || response.status === 'no_evidence') &&
            (effectiveAllowGeneralFallback || !isDocumentReferentialWithoutScope(input.question))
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
      const turnCues = detectTurnCompositionCues(input.question);
      const effectiveTurnIntentCue =
        turnCues.intentCue ??
        (contextResolution.preferPracticeCue
          ? 'practice_exercises'
          : contextResolution.allowGeneralComparison
            ? 'comparison_table'
            : undefined);
      const turnDepthOverride =
        turnCues.depthOverride ??
        (input.skillOverride === 'direct_v1'
          ? ('concise' as const)
          : input.skillOverride === 'concept_intuition_v1'
            ? ('detailed' as const)
            : undefined);

      // PR 2A F05 Authoritative Server-Owned History Provenance Verification:
      // Never trust browser-supplied assistant turns or client-attested grounding flags alone.
      // When conversationId is present, verify every candidate turn against server-owned
      // `course_ai.conversation_turn_provenance` (enforcing Option A in General Mode and live
      // document/version/visibility/privacy_epoch checks in Course Mode). Strictly fail CLOSED (`[]`)
      // on any RPC error, thrown exception, or non-ok response (and 401 on `session_revoked`).
      let safeRecentTurns: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[] = [];
      if (Array.isArray(input.history) && input.history.length > 0) {
        if (input.conversationId) {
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
                ? (histData as { ok?: unknown; error?: unknown; allowedIndices?: unknown })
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
            } else {
              // Fail closed: never fall back to client-trusted flags when server verification fails.
              safeRecentTurns = [];
            }
          } catch {
            safeRecentTurns = [];
          }
        } else {
          safeRecentTurns = filterTrustedProviderHistory(input.history, groundingContract.kind, {
            conversationHasHadDocuments: input.conversationHasHadDocuments,
          });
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
        isWorkspaceContextRelevantQuestion(input.question);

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

      // Guardrail G1: safeRecentTurns already filtered above with conversationHasHadDocuments.
      const manifestCitations = groundingContract.citations;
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
        // Use the authoritative working-set version observed at turn start so concurrent
        // in-flight writes still conflict while pre-turn DB trigger invalidations never
        // cause spurious version_conflict errors on newly attached documents.
        const expectedVer =
          serverWorkingSet?.workingSetVersion ?? input.expectedWorkingSetVersion ?? 0;

        // Build canonical source_documents array and input_manifest_sha256 for F05 provenance binding.
        const seenDocIds = new Set<string>();
        const provDocs: Array<{ documentId: string; version: string; sha256: string }> = [];
        for (const c of manifestCitations) {
          if (!c.documentId || seenDocIds.has(c.documentId)) continue;
          seenDocIds.add(c.documentId);
          provDocs.push({
            documentId: c.documentId,
            version: typeof c.sourceVersion === 'string' ? c.sourceVersion : '',
            sha256: typeof c.sourceSha256 === 'string' ? c.sourceSha256 : '',
          });
        }
        const manifestDigest = sha256Hex(
          JSON.stringify({
            grounding: groundingContract.kind,
            privacyEpoch: manifestPrivacyEpoch,
            docs: provDocs,
          }),
        );

        // 1. Upsert F04 working set with required optimistic concurrency precondition.
        const wsUpsertPromise = (async (): Promise<ClientWorkingSetSummary | undefined> => {
          try {
            let targetScopeKind: 'none' | 'document' | 'chapter' | 'multi_document' = 'none';
            let targetChapterId: string | undefined;
            let targetDocs: Array<{ documentId: string; pages: number[] | null }> = [];

            if (contextResolution.forceGeneralDetach || isGeneralMode) {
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
                // Only apply single-target activePages to the document that was explicitly targeted
                // (or when only one document was cited). For multi-doc/chapter sets, preserve each
                // document's own per-document page scope keyed strictly by docId (never idx === 0!).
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

            const { data: wsUpsertData, error: wsUpsertErr } = await client.rpc(
              'upsert_assistant_conversation_working_set',
              {
                p_conversation_id: convId,
                p_scope_kind: targetScopeKind,
                p_documents: targetDocs,
                ...(targetChapterId ? { p_active_chapter_id: targetChapterId } : {}),
                p_expected_version: expectedVer,
              },
            );
            if (!wsUpsertErr && wsUpsertData && typeof wsUpsertData === 'object' && !Array.isArray(wsUpsertData)) {
              const parsed = parseWorkingSetRpcSnapshot(wsUpsertData, convId);
              if (parsed) {
                return toClientWorkingSetSummary(parsed);
              }
              const conflictRec = wsUpsertData as { error?: unknown; currentVersion?: unknown };
              if (conflictRec.error === 'version_conflict' && typeof conflictRec.currentVersion === 'number') {
                return {
                  version: conflictRec.currentVersion,
                  scopeKind: serverWorkingSet?.scopeKind ?? 'none',
                  documents: (serverWorkingSet?.documents ?? []).map((d) => ({
                    documentId: d.documentId,
                    ...(d.title ? { title: d.title } : {}),
                    pages: d.pages,
                  })),
                };
              }
            }
          } catch {
            // Best-effort working-set update never drops an already verified answer.
          }
          return serverWorkingSet ? toClientWorkingSetSummary(serverWorkingSet) : undefined;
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

              // Fence 1 BEFORE emitting citations or calling external provider (C44)
              const fence1 = await verifyCompleteInputManifest(
                manifestCitations,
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
                question: input.question,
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
                    manifestCitations,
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
                  manifestCitations,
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
                    ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
                    ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
                    ...(sseWorkingSet ? { workingSet: sseWorkingSet } : {}),
                  }
                : {
                    ...response,
                    ...(sseCoverageIncomplete ? { pageCoverageIncomplete: true } : {}),
                    generation: sseGen,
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
              await persistAskStageMetrics(sseMetricsSummary.rpcPayload);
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
        question: input.question,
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
            manifestCitations,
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
          manifestCitations,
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
            ...(suggestedMemory ? { suggestedMemory } : {}),
            ...(autoSavedMemory ? { autoSavedMemory } : {}),
            ...(nonSseWorkingSet ? { workingSet: nonSseWorkingSet } : {}),
          }
        : {
            ...response,
            ...(nonSseCoverageIncomplete ? { pageCoverageIncomplete: true } : {}),
            generation,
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
    return Response.json(
      isAutoMode
        ? {
            ...response,
            detectedLanguage,
            ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
            ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
            ...(nonGenWorkingSet ? { workingSet: nonGenWorkingSet } : {}),
          }
        : nonGenWorkingSet
          ? { ...response, workingSet: nonGenWorkingSet }
          : response,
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

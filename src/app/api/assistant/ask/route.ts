import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { serverSupabase } from '@/lib/supabase/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import { getLocalAssistantEmbedding } from '@/lib/ai/local-embeddings';
import { verifySameOriginIfPresent } from '@/lib/ai/assistant-tools-http';
import {
  formatConversationalGreeting,
  matchConversationalGreeting,
  runLiveRoutedTutorForAsk,
} from '@/lib/ai/live-tutor';
import {
  detectPromptLanguage,
  routeStudentChatIntent,
  type PedagogicalSkillId,
} from '@/lib/ai/chat-intent-router';
import {
  buildCompactWorkspaceContextJson,
  loadWorkspaceReadSnapshot,
  tryDraftChatActionProposal,
} from '@/lib/ai/workspace-context';
import { runChatStudyWorkflow } from '@/lib/ai/chat-study-workflows';
import {
  detectStudentContextFromChat,
  detectStudentContextFromWorkspace,
} from '@/lib/ai/student-context-detector';
import { detectLearnerSignal } from '@/lib/ai/learner-signal-detector';
import type { SuggestedMemoryChip } from '@/lib/workspace/assistant';
import {
  DEFAULT_STUDENT_TUTOR_MEMORY,
  normalizeStudentMemoryRow,
  toTutorPreferences,
  type StudentTutorMemory,
} from '@/lib/ai/personalization';
import { classifyErrorOutcome, logServerEvent } from '@/lib/observability';
import { parseAskInput, retrieveAssistantEvidence } from '@/lib/workspace/assistant';

export const maxDuration = 30;

const maxBodyBytes = 4096;
const cacheHeaders = { 'Cache-Control': 'private, no-store' };
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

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
  const startedAtMs = Date.now();
  if (!verifySameOriginIfPresent(request)) {
    return problem('csrf_origin_mismatch', 403, { 'X-Request-Id': requestId });
  }
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return problem('unsupported_media_type', 415);
  }
  const rawHeaderIdemKey = request.headers.get('idempotency-key');
  if (rawHeaderIdemKey !== null && !IDEMPOTENCY_KEY_RE.test(rawHeaderIdemKey.trim())) {
    return problem('invalid_idempotency_key', 400);
  }
  const readSignal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const logAbortOrTimeout = (sig: AbortSignal) => {
    const classified = classifyErrorOutcome(undefined, sig);
    logServerEvent({
      level: classified.outcome === 'aborted' ? 'info' : 'error',
      scope: 'assistant.ask',
      event: 'ask_request',
      status: 504,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: classified.outcome,
      errorCode: classified.errorCode,
      correlationId: requestId,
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
  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(input.generate === true || isAutoMode ? 15_500 : 8_000),
  ]);

  try {
    const client = await serverSupabase(signal);
    const { data, error } = await client.auth.getUser();
    if (signal.aborted) return logAbortOrTimeout(signal);
    if (error && error.name !== 'AuthSessionMissingError' && ![400, 401, 403].includes(error.status ?? 0)) {
      logServerEvent({
        level: 'error',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 503,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'unavailable',
        errorCode: 'auth_dependency_unavailable',
        correlationId: requestId,
      });
      return problem('temporarily_unavailable', 503, { 'X-Request-Id': requestId });
    }
    if (!data.user || data.user.is_anonymous) {
      logServerEvent({
        level: 'warn',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 401,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'denied',
        errorCode: 'sign_in_required',
        correlationId: requestId,
      });
      return problem('sign_in_required', 401, { 'X-Request-Id': requestId });
    }

    const { data: wait } = await client.rpc('consume_assistant_query').throwOnError();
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
      logServerEvent({
        level: 'warn',
        scope: 'assistant.ask',
        event: 'ask_request',
        status: 429,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'denied',
        errorCode: 'rate_limited',
        correlationId: requestId,
      });
      return problem('rate_limited', 429, { 'Retry-After': String(wait), 'X-Request-Id': requestId });
    }

    const detectedLanguage = detectPromptLanguage(input.question);

    // Load saved student tutor preferences once for auto mode or explicit generation.
    let studentMemory = DEFAULT_STUDENT_TUTOR_MEMORY;
    if (isAutoMode || input.generate === true) {
      try {
        const { data: prefData } = await client.rpc('get_ai_tutor_preferences');
        if (prefData !== null && prefData !== undefined) {
          studentMemory = normalizeStudentMemoryRow(prefData);
        }
      } catch {
        studentMemory = DEFAULT_STUDENT_TUTOR_MEMORY;
      }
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

    // Unified zero-mode routing when Student UI sends `mode: 'auto'`.
    let autoRouteIntent: string = input.generate === true ? 'legacy_generate' : 'legacy_search';
    let autoSuggestedSkill: PedagogicalSkillId | undefined;
    if (isAutoMode) {
      const route = routeStudentChatIntent(input.question, {
        hasExplicitScope: Boolean(input.documentId || input.chapterId || input.documentName),
      });
      autoRouteIntent = route.intent;
      autoSuggestedSkill = route.suggestedSkill;

      if (route.intent === 'greeting') {
        const greeting = formatConversationalGreeting(detectedLanguage);
        logServerEvent({
          level: 'info',
          scope: 'assistant.ask',
          event: 'ask_greeting',
          status: 200,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          outcome: 'ok',
          correlationId: requestId,
        });
        return Response.json(
          { status: 'chat', reply: greeting, detectedLanguage },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }

      scheduleContextAutoDetection();

      if (route.intent === 'workspace_workflow' && route.workflowKind) {
        await persistLearnerSignalIfAny(null);
        const wfResult = await runChatStudyWorkflow({
          client,
          userId: data.user.id,
          workflow: route.workflowKind,
          question: input.question,
          language: detectedLanguage,
          timeZone: input.timeZone,
          idempotencyKey,
        });
        logServerEvent({
          level: 'info',
          scope: 'assistant.ask',
          event: `ask_workflow_${route.workflowKind}`,
          status: 200,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          outcome: 'ok',
          correlationId: requestId,
        });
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
        await persistLearnerSignalIfAny(null);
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
        logServerEvent({
          level: 'info',
          scope: 'assistant.ask',
          event: 'ask_workspace_read',
          status: 200,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          outcome: 'ok',
          correlationId: requestId,
        });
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
        await persistLearnerSignalIfAny(null);
        const drafted = await tryDraftChatActionProposal({
          client,
          userId: data.user.id,
          question: input.question,
          timeZone: input.timeZone,
          idempotencyKey,
          language: detectedLanguage,
        });
        if (drafted) {
          logServerEvent({
            level: 'info',
            scope: 'assistant.ask',
            event: 'ask_workspace_action',
            status: 200,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            outcome: 'ok',
            correlationId: requestId,
          });
          return Response.json(
            {
              ...drafted,
              ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
              ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
            },
            { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
          );
        }
        // Prompt sounded like an action but missed required fields: give a concise localized hint.
        const clarifyReply =
          detectedLanguage === 'fr'
            ? 'Je peux créer une matière, un chapitre, une tâche, une séance de révision ou une flashcard pour toi. Précise un titre et éventuellement la matière ou la date (ex. « Ajoute la matière Algèbre coeff 4 » ou « Ajoute le chapitre 3 Séries dans Analyse »).'
            : detectedLanguage === 'ar'
              ? 'يمكنني إنشاء مادة أو فصل أو مهمة أو حصة مراجعة أو بطاقة تعليمية لك. أضف العنوان والمادة أو الموعد (مثال: «أضف مادة الفيزياء» أو «أضف فصل المصفوفات في الجبر»).'
              : 'I can draft a subject, chapter, task, revision session, or flashcard for you. Include a title and optional subject or date (e.g., “Add subject Thermodynamics coeff 4” or “Add chapter 3 Integrals in Calculus”).';
        return Response.json(
          {
            status: 'chat',
            reply: clarifyReply,
            detectedLanguage,
            ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
            ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
          },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }
    } else if (input.generate === true && !input.documentId && !input.chapterId && !input.documentName) {
      // Legacy explicit generate=true greeting fast-path.
      const greeting = matchConversationalGreeting(input.question, studentMemory.language);
      if (greeting) {
        logServerEvent({
          level: 'info',
          scope: 'assistant.ask',
          event: 'ask_request',
          status: 200,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          outcome: 'ok',
          correlationId: requestId,
        });
        return Response.json(
          { status: 'chat', reply: greeting },
          { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
        );
      }
    }

    const retrievalStartedAtMs = Date.now();
    const response = await retrieveAssistantEvidence(
      client,
      input,
      (question) => getLocalAssistantEmbedding(question, signal),
    );
    const retrievalMs = Math.max(0, Date.now() - retrievalStartedAtMs);

    const shouldGenerate =
      response.status === 'evidence' &&
      (isAutoMode ? autoRouteIntent === 'course_tutor' : input.generate === true);

    // Invoke the fail-closed ledger + ZDR OpenRouter + academic verifier router when tutoring is needed.
    if (shouldGenerate && response.status === 'evidence') {
      const generationStartedAtMs = Date.now();
      const elapsedSecondsBeforeGeneration = Math.max(0, (generationStartedAtMs - startedAtMs) / 1000);
      const activeSkill = isAutoMode
        ? resolveSkillForTurn(input.skillOverride, autoSuggestedSkill, studentMemory)
        : undefined;
      const basePrefs = toTutorPreferences(studentMemory);
      const effectivePrefs = isAutoMode
        ? { ...basePrefs, language: detectedLanguage }
        : basePrefs;
      const accountContextJson = isAutoMode ? await buildCompactWorkspaceContextJson(client) : null;
      const discoveredSubject =
        response.discoveredDocuments?.[0]?.subjectName?.trim() || null;

      // Load active subject-scoped learning notes (gracefully skipped if Memory v2 RPC not yet migrated)
      let scopedMemoryNotes: string[] = [];
      if (isAutoMode && studentMemory.memoryEnabled !== false) {
        try {
          const dynRpc = client as unknown as {
            rpc: (fn: string, args?: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
          };
          const memRes = await dynRpc.rpc('list_student_scoped_memory');
          const memObj = memRes.data as { memoryEnabled?: boolean; items?: Array<{ subjectLabel?: string | null; summary?: string }> } | null;
          if (!memRes.error && memObj && memObj.memoryEnabled !== false && Array.isArray(memObj.items)) {
            const subjectLower = discoveredSubject?.toLowerCase() ?? null;
            scopedMemoryNotes = memObj.items
              .filter((item) => {
                if (typeof item.summary !== 'string' || item.summary.trim().length === 0) return false;
                if (!item.subjectLabel || !subjectLower) return true;
                return item.subjectLabel.toLowerCase() === subjectLower;
              })
              .slice(0, 6)
              .map((item) => (item.subjectLabel ? `[${item.subjectLabel}] ${item.summary}` : item.summary!));
          }
        } catch {
          scopedMemoryNotes = [];
        }
      }

      // Every-turn learner signal detection (uses privacy-fenced save_auto_detected_scoped_memory)
      await persistLearnerSignalIfAny(discoveredSubject);
      const suggestedMemory = turnSuggestedMemory;
      const autoSavedMemory = turnAutoSavedMemory;

      const generation = await runLiveRoutedTutorForAsk({
        question: input.question,
        userId: data.user.id,
        citations: response.citations,
        preferences: effectivePrefs,
        skillId: activeSkill,
        accountContextJson,
        recentTurns: input.history,
        scopedMemoryNotes,
        idempotencyKey,
        elapsedSecondsBeforeGeneration,
        signal,
      });
      const generationMs = Math.max(0, Date.now() - generationStartedAtMs);
      const totalMs = Math.max(0, Date.now() - startedAtMs);
      const stageOutcome =
        generation.mode === 'generated'
          ? generation.usedBackup
            ? 'repaired'
            : 'verified'
          : 'failed';
      // Non-blocking zero-PII pipeline stage metric via service_role inside after() (never bound to request signal)
      scheduleAfterResponse(async () => {
        const serviceClient = getServiceRoleSupabase();
        if (!serviceClient) return;
        await serviceClient.rpc('record_ai_run_stage_metric', {
          p_owner_id: data.user.id,
          p_profile_id: 'affordable',
          p_ttft_ms: Math.min(totalMs, retrievalMs + Math.round(generationMs * 0.25)),
          p_total_ms: totalMs,
          p_tokens_per_sec: 0,
          p_outcome: stageOutcome,
          p_failure_code: generation.mode === 'fallback_excerpts_only' ? generation.reason : undefined,
          p_total_micro_usd: 0,
          p_stages: [
            { stage: 'retrieve', ms: retrievalMs, ok: true },
            { stage: 'generate_verify', ms: generationMs, ok: generation.mode === 'generated' },
          ],
        });
      });
      if (generation.mode === 'fallback_excerpts_only' && generation.idempotencyConflict) {
        logServerEvent({
          level: 'warn',
          scope: 'assistant.ask',
          event: 'ask_request',
          status: 422,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          outcome: 'invalid',
          errorCode: 'idempotency_payload_mismatch',
          correlationId: requestId,
        });
        return problem('idempotency_payload_mismatch', 422, { 'X-Request-Id': requestId });
      }
      logServerEvent({
        level: 'info',
        scope: 'assistant.ask',
        event: isAutoMode ? 'ask_course_tutor' : 'ask_request',
        status: 200,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        outcome: 'ok',
        correlationId: requestId,
      });
      return Response.json(
        {
          ...response,
          generation,
          ...(isAutoMode
            ? {
                detectedLanguage,
                ...(activeSkill ? { activeSkill } : {}),
                ...(suggestedMemory ? { suggestedMemory } : {}),
                ...(autoSavedMemory ? { autoSavedMemory } : {}),
              }
            : {}),
        },
        { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
      );
    }

    if (isAutoMode) {
      await persistLearnerSignalIfAny(null);
    }

    logServerEvent({
      level: 'info',
      scope: 'assistant.ask',
      event: isAutoMode ? `ask_${autoRouteIntent}` : 'ask_request',
      status: 200,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: 'ok',
      correlationId: requestId,
    });
    return Response.json(
      isAutoMode
        ? {
            ...response,
            detectedLanguage,
            ...(turnSuggestedMemory ? { suggestedMemory: turnSuggestedMemory } : {}),
            ...(turnAutoSavedMemory ? { autoSavedMemory: turnAutoSavedMemory } : {}),
          }
        : response,
      { headers: { ...cacheHeaders, 'X-Request-Id': requestId } },
    );
  } catch (err) {
    const code = signal.aborted ? 'request_timeout' : 'temporarily_unavailable';
    const classified = classifyErrorOutcome(err, signal);
    // Zero-PII structured correlation telemetry (never log question text or raw DB errors).
    logServerEvent({
      level: classified.outcome === 'aborted' ? 'info' : 'error',
      scope: 'assistant.ask',
      event: 'ask_request',
      status: signal.aborted ? 504 : 503,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      outcome: classified.outcome,
      errorCode: classified.errorCode,
      correlationId: requestId,
    });
    return problem(code, signal.aborted ? 504 : 503, { 'X-Request-Id': requestId });
  }
}

import { createHash, randomUUID } from 'node:crypto';
import { getServiceRoleSupabase } from '../supabase/service.ts';
import { executeRoutedTutorTurn } from './model-router.ts';
import {
  createCourseAiLedgerPort,
  defaultReleasePostureForEnvironment,
  intersectReleasePosture,
  loadActiveRoutingState,
  resolveDeploymentReleasePosture,
  type AiReleasePosture,
  type ServiceRoleRpcClient,
} from './runtime-ledger.ts';
import type { CanonicalEvidenceSpan } from './packing.ts';
import type { TutorLanguage, TutorPreferences } from './tutor-context.ts';
import { detectPromptLanguage } from './chat-intent-router.ts';
import type {
  AskGenerationResult,
  PublicFallbackReason,
  ScopedVerificationSummary,
  ValidatedTutorBlock,
} from './tutor-types.ts';
import type { Citation } from '../workspace/assistant.ts';

export type {
  AskGenerationResult,
  PublicFallbackReason,
  ScopedVerificationSummary,
  ValidatedTutorBlock,
};

export function sanitizePublicFallbackReason(rawReason: string): PublicFallbackReason {
  if (
    rawReason === 'external_inference_disabled' ||
    rawReason === 'global_ai_disabled' ||
    rawReason === 'release_posture_no_go' ||
    rawReason === 'canary_account_not_eligible' ||
    rawReason === 'local_retrieval_only' ||
    rawReason === 'missing_openrouter_api_key' ||
    rawReason === 'missing_service_role_key' ||
    rawReason === 'active_config_not_publish_valid' ||
    rawReason === 'primary_endpoint_missing'
  ) {
    return 'ai_disabled';
  }
  if (
    rawReason === 'budget_unavailable' ||
    rawReason === 'account_ai_paused' ||
    rawReason === 'budget_period_mismatch' ||
    rawReason.startsWith('budget_') ||
    rawReason.startsWith('ledger_reserve_denied')
  ) {
    return 'budget_limit';
  }
  if (rawReason.startsWith('academic_verification_failed')) {
    return 'verification_fallback';
  }
  if (rawReason === 'no_evidence' || rawReason === 'required_evidence_incomplete') {
    return 'no_evidence';
  }
  return 'temporarily_unavailable';
}

export interface LiveTutorRuntimeConfig {
  readonly supabaseUrl: string;
  readonly serviceRoleKey: string | null;
  readonly openRouterApiKey: string | null;
  readonly openRouterOrigin: string;
  readonly allowLoopbackMock?: boolean;
  readonly environment: 'local' | 'staging' | 'production' | null;
  readonly releasePosture?: AiReleasePosture;
}

export interface CanonicalEvidenceBuildResult {
  readonly spans: CanonicalEvidenceSpan[];
  readonly truncated: boolean;
  readonly droppedCount: number;
  readonly incompleteReason: 'missing_canonical_provenance' | null;
}

const GREETING_RE =
  /^(?:(?:hello|hi|hey|yo|sup|good\s+(?:morning|afternoon|evening)|bonjour|bonsoir|salut|coucou|salam|aslema|marhaba|marhba|ahlan|ahla|merci|thanks|thank\s+you|مرحبا|مرحباً|السلام\s+عليكم|اهلا|أهلا|هلا)(?:\s+(?:getstudy|ai|assistant|bot|tutor|there|ami|tuteur))?[!.?,\s،؟]*|(?:who\s+are\s+you|what\s+can\s+you\s+do|help|aide|tu\s+(?:es\s+qui|peux\s+faire\s+quoi)|que\s+peux-tu\s+faire|comment\s+(?:tu\s+marches?|[cç]a\s+marche)|ماذا\s+يمكنك\s+(?:ان|أن)\s+تفعل|كيف\s+تساعدني)[?!.\s،؟]*)$/iu;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function deriveDeterministicRunUuid(userId: string, idempotencyKey: string): string {
  const bytes = createHash('sha256')
    .update(`getstudy:ask-run-v1:${userId}:${idempotencyKey}`, 'utf8')
    .digest()
    .subarray(0, 16);
  // Format as canonical RFC 4122 v5 UUID so Postgres uuid column and identical-retry reuse align.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function formatConversationalGreeting(language: TutorLanguage = 'fr'): string {
  if (language === 'en') {
    return (
      "Hello! I'm GetStudy AI, your course-grounded study assistant.\n\n" +
      '• Ask any question about your uploaded PDFs — I automatically find the right passages and cite exact pages.\n' +
      '• Manage your workspace right in chat: add subjects, chapters, tasks, exams, revision sessions, flashcards, or ask for a practice drill.\n' +
      '• Your level and study context are detected automatically — open Memory anytime to review, override, or add notes.'
    );
  }
  if (language === 'ar') {
    return (
      'مرحباً! أنا GetStudy AI، مساعدك الدراسي الذكي.\n\n' +
      '• اسأل عن أي ملف PDF مرفوع وسأستخرج المقاطع والصفحات الدقيقة تلقائياً.\n' +
      '• أدر دراستك مباشرة من المحادثة: أضف المواد، الفصول، المهام، الامتحانات، حصص المراجعة، البطاقات، أو اطلب اختباراً ذاتياً.\n' +
      '• يتم التعرّف على مستواك وسياق دراستك تلقائياً — افتح Memory في أي وقت للمراجعة أو التعديل أو إضافة ملاحظات.'
    );
  }
  return (
    'Bonjour ! Je suis GetStudy AI, ton assistant d’étude basé sur tes cours.\n\n' +
    '• Pose une question sur n’importe quel PDF importé (je retrouve automatiquement le bon cours et les pages exactes).\n' +
    '• Gère ton espace directement dans le chat : ajoute des matières, chapitres, tâches, examens, séances de révision, flashcards ou lance un quiz.\n' +
    '• Ton niveau et ton contexte sont détectés automatiquement — ouvre Memory à tout moment pour vérifier, ajuster ou ajouter des notes.'
  );
}

/**
 * Deterministic, zero-spend greeting & capability responder so simple greetings like "hello"
 * or "bonjour" answer immediately without wasting LLM tokens or failing with needs_scope.
 */
export function matchConversationalGreeting(
  question: string,
  language: TutorLanguage = 'auto',
): string | null {
  const trimmed = question.trim();
  if (!trimmed || trimmed.length > 80) return null;
  if (!GREETING_RE.test(trimmed)) return null;

  const resolvedLanguage = language === 'auto' ? detectPromptLanguage(trimmed) : language;
  return formatConversationalGreeting(resolvedLanguage);
}

const DEFAULT_MAX_TOTAL_EVIDENCE_CHARS = 11_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const STANDARD_ROUTE_HARD_SECONDS = 15;

/**
 * Projects retrieved workspace citations into canonical evidence spans with authoritative
 * immutable representation identity (`sourceVersion`, `sourceSha256`, `representationId`,
 * `representationDigest`) and exact codepoint bounds. Fails closed if authoritative
 * provenance is missing or synthetic (`workspace-current`), and reports truncation explicitly.
 */
export function buildCanonicalEvidenceSpans(
  citations: readonly Citation[],
  maxTotalChars = DEFAULT_MAX_TOTAL_EVIDENCE_CHARS,
): CanonicalEvidenceBuildResult {
  const spans: CanonicalEvidenceSpan[] = [];
  const seenIds = new Set<string>();
  let usedChars = 0;
  let droppedCount = 0;
  let continuationDropped = false;

  for (const c of citations) {
    const sourceVersion = typeof c.sourceVersion === 'string' ? c.sourceVersion.trim() : '';
    const sourceSha256 = typeof c.sourceSha256 === 'string' ? c.sourceSha256.trim() : '';
    if (
      !sourceVersion ||
      sourceVersion === 'workspace-current' ||
      !SHA256_HEX_RE.test(sourceSha256)
    ) {
      return {
        spans: [],
        truncated: false,
        droppedCount: citations.length,
        incompleteReason: 'missing_canonical_provenance',
      };
    }

    const before = c.continuations?.filter((k) => k.position === 'before').map((k) => k.excerpt) ?? [];
    const after = c.continuations?.filter((k) => k.position === 'after').map((k) => k.excerpt) ?? [];
    const hasContinuations = before.length > 0 || after.length > 0;
    const expanded = [...before, c.excerpt, ...after]
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
      .join('\n')
      .trim();
    const coreOnly = c.excerpt.trim();
    if (!expanded && !coreOnly) continue;

    const spanId = `${c.documentId}:p${c.page}:n${c.passageNumber}`;
    if (seenIds.has(spanId)) continue;

    let quote = expanded || coreOnly;
    let usedCoreFallback = false;
    if (usedChars + quote.length > maxTotalChars) {
      if (coreOnly && usedChars + coreOnly.length <= maxTotalChars) {
        quote = coreOnly;
        usedCoreFallback = true;
        if (hasContinuations) continuationDropped = true;
      } else if (spans.length === 0 && coreOnly && coreOnly.length <= maxTotalChars) {
        quote = coreOnly;
        usedCoreFallback = true;
        if (hasContinuations) continuationDropped = true;
      } else {
        droppedCount += 1;
        continue;
      }
    }

    seenIds.add(spanId);
    usedChars += quote.length;

    const codepointLen = [...quote].length;
    const hasRealOffsets =
      (!hasContinuations || usedCoreFallback) &&
      typeof c.charStart === 'number' &&
      typeof c.charEnd === 'number' &&
      Number.isSafeInteger(c.charStart) &&
      Number.isSafeInteger(c.charEnd) &&
      c.charStart >= 0 &&
      c.charEnd - c.charStart === codepointLen;
    const start = hasRealOffsets ? c.charStart! : 0;
    const end = hasRealOffsets ? c.charEnd! : codepointLen;

    const parser = (c.extractionMethod || 'embedded_text').trim();
    const parserRevision = (c.parserRevision || parser).trim();
    const quoteSha256 = sha256Hex(quote);
    const representationId = `${c.documentId}:${sourceVersion}:p${c.page}:${parserRevision}`;
    const representationDigest = sha256Hex(
      `${sourceSha256}|${sourceVersion}|p${c.page}|n${c.passageNumber}|${parserRevision}|${start}:${end}|${quoteSha256}`,
    );

    spans.push({
      id: spanId,
      documentId: c.documentId,
      sourceVersion,
      sourceSha256,
      parser,
      representationId,
      representationDigest,
      page: c.page,
      start,
      end,
      quote,
      quoteSha256,
    });
  }

  return {
    spans,
    truncated: droppedCount > 0 || continuationDropped,
    droppedCount,
    incompleteReason: null,
  };
}

export function citationsToCanonicalSpans(
  citations: readonly Citation[],
  maxTotalChars = DEFAULT_MAX_TOTAL_EVIDENCE_CHARS,
): CanonicalEvidenceSpan[] {
  return buildCanonicalEvidenceSpans(citations, maxTotalChars).spans;
}

const PUBLIC_RUNTIME_RPC_MAP: Readonly<Record<string, string>> = Object.freeze({
  get_active_routing_state: 'course_ai_get_active_routing_state',
  reserve_attempt: 'course_ai_reserve_attempt',
  claim_dispatch: 'course_ai_claim_dispatch',
  settle_attempt: 'course_ai_settle_attempt',
  settle_attempt_v2: 'course_ai_settle_attempt_v2',
});

/**
 * Wraps a service-role Supabase client (default `public` schema) so `loadActiveRoutingState`
 * and `createCourseAiLedgerPort` invoke the service_role-only `public.course_ai_*` wrappers.
 */
export function createPublicServiceRoleRpcAdapter(
  rpcFn: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ readonly data: unknown; readonly error: { readonly message?: string } | null }>,
): ServiceRoleRpcClient {
  return {
    rpc(fn: string, args?: Record<string, unknown>) {
      const mapped = Object.hasOwn(PUBLIC_RUNTIME_RPC_MAP, fn) ? PUBLIC_RUNTIME_RPC_MAP[fn] : fn;
      return rpcFn(mapped, args);
    },
  };
}

export function resolveLiveTutorRuntimeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): LiveTutorRuntimeConfig {
  const supabaseUrl = (env.NEXT_PUBLIC_SUPABASE_URL ?? '').trim();
  const serviceRoleKey =
    (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_INDEXER_KEY || '').trim() || null;
  const openRouterApiKey = (env.OPENROUTER_API_KEY ?? '').trim() || null;
  const rawEnv = (env.GETSTUDY_AI_ENVIRONMENT ?? '').trim();
  let environment: 'local' | 'staging' | 'production' | null;
  if (rawEnv === 'local' || rawEnv === 'staging' || rawEnv === 'production') {
    environment = rawEnv;
  } else if (env.VERCEL === '1') {
    const vercelEnv = (env.VERCEL_ENV ?? '').trim();
    if (vercelEnv === 'production') {
      environment = 'production';
    } else if (vercelEnv === 'preview') {
      environment = 'staging';
    } else if (vercelEnv === 'development') {
      environment = 'local';
    } else {
      // Fail closed on Vercel if neither GETSTUDY_AI_ENVIRONMENT nor VERCEL_ENV is explicitly known.
      environment = null;
    }
  } else {
    environment = 'local';
  }

  const releasePosture = resolveDeploymentReleasePosture(env, environment);

  return {
    supabaseUrl,
    serviceRoleKey,
    openRouterApiKey,
    openRouterOrigin: 'https://openrouter.ai',
    allowLoopbackMock: false,
    environment,
    releasePosture,
  };
}

function currentUtcPeriodKey(now: Date = new Date()): string {
  const y = String(now.getUTCFullYear()).padStart(4, '0');
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

export interface LiveTutorServerTelemetry {
  readonly routingStateMs: number;
  readonly reserveMs: number;
  readonly claimMs: number;
  readonly providerTtftMs: number;
  readonly providerGenMs: number;
  readonly settleMs: number;
  readonly verifyMs: number;
  readonly settledMicroUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly attemptCount: number;
}

export interface InputManifestAuthDecision {
  readonly authorized: boolean;
  readonly reason?: string;
}

export async function runLiveRoutedTutorForAsk(input: {
  readonly question: string;
  readonly userId: string;
  readonly citations: readonly Citation[];
  readonly preferences: TutorPreferences;
  readonly skillId?: string;
  readonly accountContextJson?: string | null;
  readonly recentTurns?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
  readonly scopedMemoryNotes?: readonly string[];
  readonly idempotencyKey?: string | null;
  readonly elapsedSecondsBeforeGeneration?: number;
  readonly reserveSettlementBudgetMs?: number;
  readonly authorizeInputManifest?: (
    phase: 'pre_disclosure' | 'pre_release',
  ) => Promise<InputManifestAuthDecision>;
  readonly signal?: AbortSignal;
  readonly runtimeConfig?: LiveTutorRuntimeConfig;
  readonly serviceRpcClient?: ServiceRoleRpcClient;
  readonly now?: () => Date;
  readonly onServerTelemetry?: (telemetry: LiveTutorServerTelemetry) => void;
}): Promise<AskGenerationResult> {
  const cfg = input.runtimeConfig ?? resolveLiveTutorRuntimeConfig();
  if (!cfg.environment) {
    return { mode: 'fallback_excerpts_only', reason: 'ai_disabled' };
  }
  if (!cfg.openRouterApiKey) {
    return { mode: 'fallback_excerpts_only', reason: sanitizePublicFallbackReason('missing_openrouter_api_key') };
  }
  if (!input.serviceRpcClient && (!cfg.supabaseUrl || !cfg.serviceRoleKey)) {
    return { mode: 'fallback_excerpts_only', reason: sanitizePublicFallbackReason('missing_service_role_key') };
  }

  const elapsedSec =
    typeof input.elapsedSecondsBeforeGeneration === 'number' &&
    Number.isFinite(input.elapsedSecondsBeforeGeneration) &&
    input.elapsedSecondsBeforeGeneration >= 0
      ? input.elapsedSecondsBeforeGeneration
      : 0;
  if (elapsedSec >= STANDARD_ROUTE_HARD_SECONDS) {
    return { mode: 'fallback_excerpts_only', reason: 'temporarily_unavailable' };
  }

  // Slice to top 6 highest-ranked citations BEFORE canonical packing so 7–10 normal passages
  // do not overflow the 11,000-char evidence budget, while preserving fail-closed checks on the top 6.
  const topCitations = input.citations.slice(0, 6);
  const builtEvidence = buildCanonicalEvidenceSpans(topCitations);
  if (builtEvidence.incompleteReason) {
    return { mode: 'fallback_excerpts_only', reason: 'no_evidence' };
  }
  if (builtEvidence.truncated || builtEvidence.droppedCount > 0) {
    return {
      mode: 'fallback_excerpts_only',
      reason: sanitizePublicFallbackReason('required_evidence_incomplete'),
      evidenceTruncated: true,
      droppedCitationCount: builtEvidence.droppedCount,
    };
  }
  const canonicalSpans = builtEvidence.spans;
  if (canonicalSpans.length === 0) {
    return { mode: 'fallback_excerpts_only', reason: 'no_evidence' };
  }

  const rawClientKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  const cleanIdempotencyKey = IDEMPOTENCY_KEY_RE.test(rawClientKey) ? rawClientKey : randomUUID();

  let rpcClient: ServiceRoleRpcClient;
  if (input.serviceRpcClient) {
    rpcClient = input.serviceRpcClient;
  } else {
    // Reuse module-scoped singleton service_role client keyed by (url, key), without
    // attaching request abort signal so uncertain settlement RPCs still complete cleanly.
    const admin = getServiceRoleSupabase({
      url: cfg.supabaseUrl,
      key: cfg.serviceRoleKey,
    });
    if (!admin) {
      return { mode: 'fallback_excerpts_only', reason: sanitizePublicFallbackReason('missing_service_role_key') };
    }
    rpcClient = createPublicServiceRoleRpcAdapter(async (fn, args) => {
      const res = await admin.rpc(fn as never, (args ?? {}) as never);
      return {
        data: res.data,
        error: res.error ? { message: res.error.message } : null,
      };
    });
  }

  const nowFn = input.now ?? (() => new Date());
  const periodKey = currentUtcPeriodKey(nowFn());

  const routingStart = performance.now();
  const routingState = await loadActiveRoutingState(rpcClient, {
    environment: cfg.environment,
    userId: input.userId,
    periodKey,
  });
  const routingStateMs = Math.max(0, Math.round((performance.now() - routingStart) * 100) / 100);

  if (!routingState) {
    try {
      input.onServerTelemetry?.({
        routingStateMs,
        reserveMs: 0,
        claimMs: 0,
        providerTtftMs: 0,
        providerGenMs: 0,
        settleMs: 0,
        verifyMs: 0,
        settledMicroUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        attemptCount: 0,
      });
    } catch {
      // Telemetry callbacks must never alter generation behavior.
    }
    return { mode: 'fallback_excerpts_only', reason: 'temporarily_unavailable' };
  }

  const ledger = createCourseAiLedgerPort(rpcClient);
  const runId = deriveDeterministicRunUuid(input.userId, cleanIdempotencyKey);
  const remainingMs = Math.floor((STANDARD_ROUTE_HARD_SECONDS - elapsedSec) * 1000);
  const settleReserveMs =
    typeof input.reserveSettlementBudgetMs === 'number' &&
    Number.isFinite(input.reserveSettlementBudgetMs) &&
    input.reserveSettlementBudgetMs >= 0
      ? Math.min(5_000, Math.floor(input.reserveSettlementBudgetMs))
      : 0;
  const providerBudgetMs = remainingMs - settleReserveMs;
  if (providerBudgetMs < 4_000) {
    return { mode: 'fallback_excerpts_only', reason: 'temporarily_unavailable' };
  }
  const timeoutMs = Math.min(settleReserveMs > 0 ? 11_500 : 14_000, providerBudgetMs);

  const effectivePreferences: TutorPreferences =
    input.preferences.language === 'auto'
      ? { ...input.preferences, language: detectPromptLanguage(input.question) }
      : input.preferences;

  // Enforce Hard Invariant: effective release posture is ALWAYS the intersection of
  // deployment posture (GETSTUDY_AI_RELEASE_POSTURE) and live DB release_posture (NO_GO < CANARY < GO).
  const deploymentPosture = cfg.releasePosture ?? defaultReleasePostureForEnvironment(cfg.environment);
  const dbPosture = routingState.releasePosture ?? defaultReleasePostureForEnvironment(routingState.environment);
  const effectiveRoutingState = {
    ...routingState,
    releasePosture: intersectReleasePosture(deploymentPosture, dbPosture),
  };

  // Fence 1 (pre-disclosure) is forwarded directly into executeRoutedTutorTurn so BOTH primary
  // AND backup dispatches enforce a fresh live manifest check immediately prior to provider egress.
  const routed = await executeRoutedTutorTurn({
    question: input.question,
    route: 'standard',
    routingState: effectiveRoutingState,
    openRouterOrigin: cfg.openRouterOrigin,
    openRouterApiKey: cfg.openRouterApiKey,
    allowLoopbackMock: cfg.allowLoopbackMock === true,
    ledger,
    actor: {
      userId: input.userId,
      runId,
      periodKey,
      baseIdempotencyKey: `ask:${cleanIdempotencyKey}`,
    },
    canonicalSpans,
    preferences: effectivePreferences,
    skillId: input.skillId,
    accountContextJson: input.accountContextJson ?? null,
    recentTurns: input.recentTurns,
    scopedMemoryNotes: input.scopedMemoryNotes,
    maxOutputTokens: 1150,
    timeoutMs,
    elapsedSecondsBeforeGeneration: elapsedSec,
    authorizePreDisclosure: input.authorizeInputManifest
      ? async () => input.authorizeInputManifest!('pre_disclosure')
      : undefined,
    signal: input.signal,
    now: nowFn,
  });

  // Emit telemetry before checking authorizationRevoked so any settled primary attempt is recorded.
  if (input.onServerTelemetry) {
    let reserveMs = 0;
    let claimMs = 0;
    let providerGenMs = 0;
    let settleMs = 0;
    let settledMicroUsdBig = BigInt(0);
    let inputTokens = 0;
    let outputTokens = 0;
    for (const attempt of routed.attempts) {
      reserveMs += attempt.timings?.reserveMs ?? 0;
      claimMs += attempt.timings?.claimMs ?? 0;
      providerGenMs += attempt.timings?.providerGenMs ?? 0;
      settleMs += attempt.timings?.settleMs ?? 0;
      const authoritativeMicroUsd =
        attempt.settledMicroUsd !== undefined && attempt.settledMicroUsd !== null
          ? attempt.settledMicroUsd
          : attempt.reportedMicroUsd;
      if (authoritativeMicroUsd !== null && authoritativeMicroUsd > BigInt(0)) {
        settledMicroUsdBig += authoritativeMicroUsd;
      }
      inputTokens += attempt.settledInputTokens;
      outputTokens += attempt.settledOutputTokens;
    }
    const verifyMs = 'verifyMs' in routed && typeof routed.verifyMs === 'number' ? routed.verifyMs : 0;
    const settledMicroUsd = Number(settledMicroUsdBig > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : settledMicroUsdBig);
    try {
      input.onServerTelemetry({
        routingStateMs,
        reserveMs: Math.round(reserveMs * 100) / 100,
        claimMs: Math.round(claimMs * 100) / 100,
        // Non-streaming transport completes provider response atomically; TTFT equals providerGenMs until SSE lands.
        providerTtftMs: Math.round(providerGenMs * 100) / 100,
        providerGenMs: Math.round(providerGenMs * 100) / 100,
        settleMs: Math.round(settleMs * 100) / 100,
        verifyMs: Math.round(verifyMs * 100) / 100,
        settledMicroUsd,
        inputTokens,
        outputTokens,
        attemptCount: routed.attempts.length,
      });
    } catch {
      // Telemetry callbacks must never alter generation behavior.
    }
  }

  if (routed.mode === 'fallback_excerpts_only' && routed.authorizationRevoked) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'no_evidence',
      authorizationRevoked: true,
      authorizationRevokedReason: routed.authorizationRevokedReason ?? 'evidence_revoked',
    };
  }

  // Fence 2 (pre-release linearization boundary): recheck the complete immutable input manifest
  // (every document supplied to the model, not only cited ones, plus live session & privacy epoch)
  // AFTER settlement/verification and BEFORE returning any generated answer or excerpt fallback (C07, C44 / Fault #14).
  if (input.authorizeInputManifest) {
    let fence2: InputManifestAuthDecision;
    try {
      fence2 = await input.authorizeInputManifest('pre_release');
    } catch {
      fence2 = { authorized: false, reason: 'fence_unavailable' };
    }
    if (!fence2.authorized) {
      return {
        mode: 'fallback_excerpts_only',
        reason: 'no_evidence',
        authorizationRevoked: true,
        authorizationRevokedReason: fence2.reason ?? 'evidence_revoked',
      };
    }
  }

  if (routed.mode === 'generated') {
    const formulaCount = routed.verification.verifiedFormulaCount;
    const stepCount = routed.verification.verifiedStepCount;
    return {
      mode: 'generated',
      status: routed.status,
      modelRevision: routed.modelRevision,
      provider: routed.provider,
      usedBackup: routed.usedBackup,
      blocks: routed.projection.blocks,
      abstentionReason: routed.projection.reason ?? null,
      verification: {
        passed: routed.verification.passed,
        scope: formulaCount + stepCount > 0 ? 'v1_arithmetic_only' : 'none',
        verifiedFormulaCount: formulaCount,
        verifiedStepCount: stepCount,
      },
    };
  }

  if (
    routed.reason.includes('idempotency_conflict') ||
    routed.reason.includes('idempotency_payload_mismatch')
  ) {
    return {
      mode: 'fallback_excerpts_only',
      reason: 'temporarily_unavailable',
      idempotencyConflict: true,
    };
  }

  return {
    mode: 'fallback_excerpts_only',
    reason: sanitizePublicFallbackReason(routed.reason),
  };
}

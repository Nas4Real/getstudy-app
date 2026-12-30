import { createHash, randomUUID } from 'node:crypto';
import { getServiceRoleSupabase } from '../supabase/service.ts';
import {
  EXECUTION_ENVELOPE_DEFAULTS,
  computeAttemptProviderTimeoutMs,
  createExecutionEnvelope,
  elapsedEnvelopeSeconds,
  type ExecutionEnvelope,
} from './execution-envelope.ts';
import {
  MVP_ROUTE_ENVELOPES,
  computeReserveMicroUsd,
  PREMIUM_STANDARD_HARD_SECONDS,
} from './gateway-policy.ts';
import { executeRoutedTutorTurn } from './model-router.ts';
import {
  dispatchSemanticIntentClassifier,
  isV6SemanticPlannerEnabled,
  type DispatchSemanticClassifierResult,
  type MinimizedClassifierContext,
} from './semantic-intent-planner.ts';
import { isStructuredOutputQualified } from './gateway/structured-schema.ts';
import {
  resolveRuntimeDeciders,
  scoreDifficultyRisk,
  type RouteTier,
} from './router/adaptive-tier.ts';
import { parsePublishedStudioConfig } from './router/policy.ts';
import { defaultRoutineReasoningControl } from './gateway/structured-schema.ts';
import type { TutorSchemaVersion } from './gateway/structured-schema-v2.ts';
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
import { selectPageBalancedCitations } from './page-reference.ts';
import type {
  AskGenerationResult,
  FinancialOutcome,
  ProviderOutcome,
  PublicFallbackReason,
  ScopedVerificationSummary,
  ServerRetryDisposition,
  StudentOutcome,
  ValidatedTutorBlock,
  ValidationOutcome,
} from './tutor-types.ts';
import type { Citation } from '../workspace/assistant.ts';

export type {
  AskGenerationResult,
  PublicFallbackReason,
  ScopedVerificationSummary,
  ServerRetryDisposition,
  ValidatedTutorBlock,
};

const OUTPUT_FORMAT_REASONS = new Set<string>([
  'invalid_model_json',
  'invalid_draft_envelope',
  'invalid_blocks_array',
  'invalid_abstain_reason',
  'abstain_must_not_emit_blocks',
  'all_blocks_rejected',
  'truncated_output',
  'empty_model_content',
  'draft_validation_failed',
  'output_format_fallback',
]);

const SCHEMA_VALIDATION_FAILURE_CODES = new Set<string>([
  'invalid_model_json',
  'invalid_draft_envelope',
  'invalid_blocks_array',
  'invalid_abstain_reason',
  'abstain_must_not_emit_blocks',
  'draft_validation_failed',
]);

function stripAttemptPrefix(rawReason: string): string {
  return rawReason
    .replace(/^(?:primary|backup)_(?:fallback|denied|uncertain|failed):/, '')
    .replace(/^backup_/, '');
}

export function sanitizePublicFallbackReason(rawReason: string): PublicFallbackReason {
  const inner = stripAttemptPrefix(rawReason);
  if (
    rawReason === 'ai_disabled' ||
    rawReason === 'external_inference_disabled' ||
    rawReason === 'global_ai_disabled' ||
    rawReason === 'release_posture_no_go' ||
    rawReason === 'canary_account_not_eligible' ||
    rawReason === 'local_retrieval_only' ||
    rawReason === 'lean_profile_local_only' ||
    rawReason === 'general_skill_not_approved' ||
    rawReason === 'missing_openrouter_api_key' ||
    rawReason === 'missing_service_role_key' ||
    rawReason === 'active_config_not_publish_valid' ||
    rawReason === 'primary_endpoint_missing'
  ) {
    return 'ai_disabled';
  }
  if (
    rawReason === 'budget_limit' ||
    rawReason === 'remaining_budget_insufficient' ||
    rawReason === 'budget_unavailable' ||
    rawReason === 'account_ai_paused' ||
    rawReason === 'budget_period_mismatch' ||
    rawReason.startsWith('budget_') ||
    rawReason.startsWith('ledger_reserve_denied') ||
    inner === 'remaining_budget_insufficient' ||
    inner.startsWith('budget_') ||
    inner.startsWith('ledger_reserve_denied')
  ) {
    return 'budget_limit';
  }
  if (
    rawReason === 'rate_limited' ||
    rawReason === 'primary_rate_limited' ||
    rawReason === 'backup_rate_limited' ||
    rawReason.startsWith('rate_limited_') ||
    inner === 'rate_limited' ||
    inner.startsWith('rate_limited_')
  ) {
    return 'rate_limited';
  }
  if (
    rawReason === 'verification_fallback' ||
    rawReason.startsWith('academic_verification_failed') ||
    rawReason === 'academic_verification_error'
  ) {
    return 'verification_fallback';
  }
  if (
    OUTPUT_FORMAT_REASONS.has(rawReason) ||
    OUTPUT_FORMAT_REASONS.has(inner) ||
    rawReason.startsWith('all_blocks_rejected:') ||
    inner.startsWith('all_blocks_rejected:') ||
    rawReason.startsWith('incomplete_finish_reason:') ||
    inner.startsWith('incomplete_finish_reason:')
  ) {
    return 'output_format_fallback';
  }
  if (rawReason === 'no_evidence' || rawReason === 'required_evidence_incomplete') {
    return 'no_evidence';
  }
  return 'temporarily_unavailable';
}

const CLOSED_FAILURE_CODE_MAP: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:(?:primary|backup)_fallback:|backup_)?truncated_output$/, 'truncated_output'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?incomplete_finish_reason:/, 'incomplete_finish_reason'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?empty_model_content$/, 'empty_model_content'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?invalid_model_json$/, 'invalid_model_json'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?invalid_draft_envelope$/, 'invalid_draft_envelope'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?invalid_blocks_array$/, 'invalid_blocks_array'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?invalid_abstain_reason$/, 'invalid_abstain_reason'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?abstain_must_not_emit_blocks$/, 'abstain_must_not_emit_blocks'],
  [
    /^(?:(?:primary|backup)_fallback:|backup_)?all_blocks_rejected:(invalid_provenance|invalid_block_meta|citation_span_unknown|citation_quote_miss|general_mode_forbidden|missing_source_cite|derived_unsupported|unsafe_content|invalid_block_fields)$/,
    'all_blocks_rejected_$1',
  ],
  [/^(?:(?:primary|backup)_fallback:|backup_)?all_blocks_rejected$/, 'all_blocks_rejected'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?draft_validation_failed$/, 'draft_validation_failed'],
  [/^(?:(?:primary|backup)_fallback:|backup_)?provider_drift_blocked$/, 'provider_drift_blocked'],
  [/^output_format_fallback$/, 'output_format_fallback'],
  [/^verification_fallback$/, 'verification_fallback'],
  [/^ai_disabled$/, 'ai_disabled'],
  [/^temporarily_unavailable$/, 'temporarily_unavailable'],
  [/^academic_verification_failed:([a-z0-9_]{2,40})$/, 'academic_verify_$1'],
  [/^academic_verification_error$/, 'academic_verification_error'],
  [/^(?:primary|backup)_rate_limited|^rate_limited/, 'rate_limited'],
  [/^(?:primary|backup)_(?:http_|provider_failed:)(\d{3})$/, 'provider_http_$1'],
  [/^(?:primary|backup)_dispatch_failed$/, 'provider_dispatch_failed'],
  [/^(?:primary|backup)_gateway_validation_failed$/, 'gateway_validation_failed'],
  [/^(?:(?:primary|backup)_uncertain:|backup_)?transport_timeout_or_uncertain_outcome$/, 'provider_timeout'],
  [/^(?:(?:primary|backup)_uncertain:|backup_)?timeout$/, 'provider_timeout'],
  [/^(?:(?:primary|backup)_denied:|backup_)?aborted_before_dispatch$|^aborted$/, 'aborted_before_dispatch'],
  [/^(?:(?:primary|backup)_uncertain:|backup_)?malformed_200_envelope$/, 'malformed_200_envelope'],
  [/^(?:(?:primary|backup)_uncertain:|backup_)?missing_generation_id_or_usage$/, 'missing_generation_id_or_usage'],
  [/^(?:(?:primary|backup)_uncertain:|backup_)?oversized_or_unreadable_200_body$/, 'oversized_200_body'],
  [/^(?:(?:primary|backup)_uncertain:|backup_)?ledger_settle_failed/, 'ledger_settle_failed'],
  [/^(?:(?:primary|backup)_denied:|backup_)?ledger_reserve_denied/, 'ledger_reserve_denied'],
  [/^(?:backup_)?(?:remaining_budget_insufficient|budget_unavailable|account_ai_paused|budget_period_mismatch|budget_limit)$|^budget_/, 'budget_limit'],
  [/^external_inference_disabled$/, 'external_inference_disabled'],
  [/^global_ai_disabled$/, 'global_ai_disabled'],
  [/^release_posture_no_go$/, 'release_posture_no_go'],
  [/^canary_account_not_eligible$/, 'canary_account_not_eligible'],
  [/^local_retrieval_only$/, 'local_retrieval_only'],
  [/^lean_profile_local_only$/, 'lean_profile_local_only'],
  [/^general_skill_not_approved$/, 'general_skill_not_approved'],
  [/^authorization_revoked$/, 'authorization_revoked'],
  [/^(?:backup_)?idempotency_conflict|^(?:backup_)?idempotency_payload_mismatch/, 'idempotency_conflict'],
  [/^required_evidence_incomplete$|^no_evidence$|^no_canonical_evidence$/, 'no_evidence'],
  [/^prompt_compilation_failed$/, 'prompt_compilation_failed'],
  [/^routing_state_unavailable$/, 'routing_state_unavailable'],
  [/^time_budget_exhausted$/, 'time_budget_exhausted'],
];

/**
 * Projects any internal failure string onto a closed, zero-PII snake_case metric code (<= 48 chars)
 * BEFORE public fallback sanitization collapses distinct pre-verify failures into generic copy.
 */
export function classifyClosedFailureCode(rawReason: string | null | undefined): string {
  if (typeof rawReason !== 'string' || rawReason.trim().length === 0) {
    return 'unknown_fallback';
  }
  const trimmed = rawReason.trim();
  for (const [pattern, replacement] of CLOSED_FAILURE_CODE_MAP) {
    const match = pattern.exec(trimmed);
    if (match) {
      let code = replacement;
      if (code.includes('$1')) {
        const cap = match[1] ? match[1].toLowerCase().replace(/[^a-z0-9_]/g, '') : 'error';
        code = code.replace('$1', cap || 'error');
      }
      return code.slice(0, 48);
    }
  }
  return 'other_fallback';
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

const SMALLTALK_HOW_ARE_YOU_RE =
  /^(?:(?:(?:hi|hello|hey|yo|sup|good\s+(?:morning|afternoon|evening)|bonjour|bonsoir|salut|coucou|salam|aslema|marhaba|marhba|ahlan|ahla|مرحبا|مرحباً|السلام\s+عليكم|اهلا|أهلا|هلا)(?:[\s,،]+(?:bro|man|mate|dude|friend|buddy|mon\s+ami|ami|sahbi|sa7bi|khoya|ya\s+khoya|getstudy|ai|assistant|bot|tutor|there|tuteur))?[\s,!،]+)?(?:how\s+are\s+you(?:\s+doing)?|how['’]?s\s+it\s+going|[cç]a\s+va|comment\s+(?:[cç]a\s+va|vas[\s-]tu|allez[\s-]vous)|labes|kifek|كيف\s+حالك|لاباس)(?:[\s,،]+(?:bro|man|mate|dude|friend|buddy|mon\s+ami|ami|sahbi|sa7bi|khoya|ya\s+khoya|getstudy|ai|assistant|tutor|tuteur))?)[\s!?.،؟]*$/iu;

const GREETING_RE =
  /^(?:(?:hello|hi|hey|yo|sup|good\s+(?:morning|afternoon|evening)|bonjour|bonsoir|salut|coucou|salam|aslema|marhaba|marhba|ahlan|ahla|merci|thanks|thank\s+you|مرحبا|مرحباً|السلام\s+عليكم|اهلا|أهلا|هلا)(?:[\s,،]+(?:getstudy|ai|assistant|bot|tutor|there|bro|man|mate|dude|friend|buddy|mon\s+ami|ami|sahbi|sa7bi|khoya|ya\s+khoya|tuteur))?[!.?,\s،؟]*|(?:who\s+are\s+you|what\s+can\s+you\s+do|help|aide|tu\s+(?:es\s+qui|peux\s+faire\s+quoi)|que\s+peux-tu\s+faire|comment\s+(?:tu\s+marches?|[cç]a\s+marche)|ماذا\s+يمكنك\s+(?:ان|أن)\s+تفعل|كيف\s+تساعدني)[?!.\s،؟]*)$/iu;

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

  if (SMALLTALK_HOW_ARE_YOU_RE.test(trimmed)) {
    const resolvedLanguage = language === 'auto' ? detectPromptLanguage(trimmed) : language;
    if (resolvedLanguage === 'fr') {
      return 'Ça va très bien, merci ! Comment puis-je t’aider dans tes études aujourd’hui ?';
    }
    if (resolvedLanguage === 'ar') {
      return 'بخير والحمد لله، شكراً! كيف يمكنني مساعدتك في دراستك اليوم؟';
    }
    return "I'm doing great, thanks! What are you studying today?";
  }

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
  readonly profileId?: string;
  readonly routeTier?: RouteTier;
  readonly endpointId?: string | null;
  readonly escalated?: boolean;
  readonly escalationReason?: string | null;
  readonly downgradedFromPremium?: boolean;
  readonly routingStateMs: number;
  readonly reserveMs: number;
  readonly claimMs: number;
  readonly providerTtftMs: number;
  readonly providerGenMs: number;
  readonly settleMs: number;
  readonly verifyMs: number;
  readonly reserveExecuted?: boolean;
  readonly claimExecuted?: boolean;
  readonly providerExecuted?: boolean;
  readonly settleExecuted?: boolean;
  readonly verifyExecuted?: boolean;
  readonly providerOutcome?: ProviderOutcome;
  readonly financialOutcome?: FinancialOutcome;
  readonly validationOutcome?: ValidationOutcome;
  readonly studentOutcome?: StudentOutcome;
  readonly internalFailureCode?: string | null;
  readonly pageCoverageIncomplete?: boolean;
  readonly settledMicroUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly attemptCount: number;
  /** In-memory diagnostic fields for CANARY-gated DB traces ONLY (NEVER logged to stdout/Sentry or returned to students). */
  readonly modelRevision?: string | null;
  readonly providerName?: string | null;
  readonly schemaVersion?: string | null;
  readonly cachedInputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly rawModelOutput?: string | null;
  readonly systemPromptMeta?: Record<string, unknown>;
  readonly adaptiveDecision?: Record<string, unknown> | null;
  readonly attemptsDetail?: readonly Record<string, unknown>[];
}

/**
 * Server-authoritative retry disposition classifier (F06 / F10 / A10).
 * Maps exact Postgres ledger state & outcome to an explicit browser retry action so the
 * client NEVER infers billing eligibility from HTTP status codes or timeouts.
 */
export function classifyServerRetryDisposition(input: {
  readonly fallbackReason: PublicFallbackReason;
  readonly lastLedgerState: string | null;
  readonly wasBilled: boolean;
}): ServerRetryDisposition {
  if (
    input.fallbackReason === 'ai_disabled' ||
    input.fallbackReason === 'budget_limit' ||
    input.fallbackReason === 'no_evidence'
  ) {
    return 'not_retryable';
  }
  if (input.lastLedgerState === 'sending' || input.lastLedgerState === 'uncertain_quarantined') {
    return 'uncertain_replay';
  }
  if (input.wasBilled || input.lastLedgerState === 'settled') {
    if (
      input.fallbackReason === 'output_format_fallback' ||
      input.fallbackReason === 'verification_fallback'
    ) {
      return 'billed_explicit_new_attempt';
    }
    return 'billed_unrecoverable_new_attempt';
  }
  if (
    input.lastLedgerState === 'failed_unbilled' ||
    input.lastLedgerState === 'released' ||
    input.lastLedgerState === null
  ) {
    return 'proven_unbilled';
  }
  return 'uncertain_replay';
}

export interface InputManifestAuthDecision {
  readonly authorized: boolean;
  readonly reason?: string;
}

export async function runLiveRoutedTutorForAsk(input: {
  readonly question: string;
  readonly userId: string;
  readonly grounding?:
    | { readonly kind: 'course_grounded' }
    | { readonly kind: 'general_no_evidence' };
  readonly citations: readonly Citation[];
  readonly requestedPages?: readonly number[];
  readonly preferences: TutorPreferences;
  readonly skillId?: string;
  readonly accountContextJson?: string | null;
  readonly recentTurns?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
  readonly scopedMemoryNotes?: readonly string[];
  readonly turnIntentCue?:
    | 'reexplain_different_strategy'
    | 'formula_only'
    | 'hint_only'
    | 'full_solution'
    | 'comparison_table'
    | 'practice_exercises'
    | 'document_overview_page1';
  readonly schemaVersion?: TutorSchemaVersion;
  readonly idempotencyKey?: string | null;
  readonly elapsedSecondsBeforeGeneration?: number;
  readonly reserveSettlementBudgetMs?: number;
  /** Canonical monotonic HTTP-entry execution envelope (F08 / F13). */
  readonly executionEnvelope?: ExecutionEnvelope;
  readonly authorizeInputManifest?: (
    phase: 'pre_disclosure' | 'pre_release',
  ) => Promise<InputManifestAuthDecision>;
  readonly signal?: AbortSignal;
  readonly runtimeConfig?: LiveTutorRuntimeConfig;
  readonly serviceRpcClient?: ServiceRoleRpcClient;
  readonly now?: () => Date;
  readonly onServerTelemetry?: (telemetry: LiveTutorServerTelemetry) => void;
}): Promise<AskGenerationResult> {
  const groundingMode = input.grounding?.kind ?? 'course_grounded';
  const generalTag = groundingMode === 'general_no_evidence' ? { groundingMode } : {};
  const cfg = input.runtimeConfig ?? resolveLiveTutorRuntimeConfig();
  if (!cfg.environment) {
    return { mode: 'fallback_excerpts_only', ...generalTag, reason: 'ai_disabled' };
  }
  if (!cfg.openRouterApiKey) {
    return { mode: 'fallback_excerpts_only', ...generalTag, reason: sanitizePublicFallbackReason('missing_openrouter_api_key') };
  }
  if (!input.serviceRpcClient && (!cfg.supabaseUrl || !cfg.serviceRoleKey)) {
    return { mode: 'fallback_excerpts_only', ...generalTag, reason: sanitizePublicFallbackReason('missing_service_role_key') };
  }

  const elapsedSec = input.executionEnvelope
    ? elapsedEnvelopeSeconds(input.executionEnvelope)
    : typeof input.elapsedSecondsBeforeGeneration === 'number' &&
        Number.isFinite(input.elapsedSecondsBeforeGeneration) &&
        input.elapsedSecondsBeforeGeneration >= 0
      ? input.elapsedSecondsBeforeGeneration
      : 0;
  // Pre-RPC fail-fast ceiling uses PREMIUM_STANDARD_HARD_SECONDS (26s); post-routing-state
  // budget check below strictly enforces 15s for non-premium and 26s for premium reasoning.
  if (elapsedSec >= PREMIUM_STANDARD_HARD_SECONDS) {
    return { mode: 'fallback_excerpts_only', ...generalTag, reason: 'temporarily_unavailable' };
  }

  let canonicalSpans: readonly CanonicalEvidenceSpan[] = [];
  let balancedOmittedCount = 0;
  if (groundingMode === 'general_no_evidence') {
    if (input.citations.length > 0) {
      return { mode: 'fallback_excerpts_only', ...generalTag, reason: 'temporarily_unavailable' };
    }
  } else {
    // Balance citations fairly across requested pages (Slice 1 G2) or take top 6 highest-ranked
    // BEFORE canonical packing so multi-page requests never drop later pages before budget checks.
    const balancedSelection = selectPageBalancedCitations(input.citations, input.requestedPages, 6);
    balancedOmittedCount = balancedSelection.omittedCount;
    const topCitations = balancedSelection.selected;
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
    canonicalSpans = builtEvidence.spans;
    if (canonicalSpans.length === 0) {
      return { mode: 'fallback_excerpts_only', reason: 'no_evidence' };
    }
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
      return { mode: 'fallback_excerpts_only', ...generalTag, reason: sanitizePublicFallbackReason('missing_service_role_key') };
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
        reserveExecuted: false,
        claimExecuted: false,
        providerExecuted: false,
        settleExecuted: false,
        verifyExecuted: false,
        providerOutcome: 'not_called',
        financialOutcome: 'not_reserved',
        validationOutcome: 'not_reached',
        studentOutcome: groundingMode === 'general_no_evidence' ? 'error' : 'fallback_excerpts',
        internalFailureCode: 'routing_state_unavailable',
        settledMicroUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        attemptCount: 0,
      });
    } catch {
      // Telemetry callbacks must never alter generation behavior.
    }
    return { mode: 'fallback_excerpts_only', ...generalTag, reason: 'temporarily_unavailable' };
  }

  const ledger = createCourseAiLedgerPort(rpcClient);
  const runId = deriveDeterministicRunUuid(input.userId, cleanIdempotencyKey);

  const effectivePreferences: TutorPreferences =
    input.preferences.language === 'auto'
      ? { ...input.preferences, language: detectPromptLanguage(input.question, 'fr') }
      : input.preferences;

  // Enforce Hard Invariant: effective release posture is ALWAYS the intersection of
  // deployment posture (GETSTUDY_AI_RELEASE_POSTURE) and live DB release_posture (NO_GO < CANARY < GO).
  const deploymentPosture = cfg.releasePosture ?? defaultReleasePostureForEnvironment(cfg.environment);
  const dbPosture = routingState.releasePosture ?? defaultReleasePostureForEnvironment(routingState.environment);
  const effectiveRoutingState = {
    ...routingState,
    releasePosture: intersectReleasePosture(deploymentPosture, dbPosture),
  };

  const rawActiveProfile =
    effectiveRoutingState.configJson &&
    typeof effectiveRoutingState.configJson === 'object' &&
    !Array.isArray(effectiveRoutingState.configJson) &&
    'v83Policy' in effectiveRoutingState.configJson &&
    effectiveRoutingState.configJson.v83Policy &&
    typeof effectiveRoutingState.configJson.v83Policy === 'object' &&
    !Array.isArray(effectiveRoutingState.configJson.v83Policy)
      ? (effectiveRoutingState.configJson.v83Policy as Record<string, unknown>).activeProfile
      : undefined;
  const activeProfileId =
    rawActiveProfile === 'lean' ||
    rawActiveProfile === 'affordable' ||
    rawActiveProfile === 'premium' ||
    rawActiveProfile === 'adaptive' ||
    rawActiveProfile === 'custom'
      ? rawActiveProfile
      : 'affordable';

  // PR 3: Enforce `lean` hard lock locally before any prompt compilation, reserve, or provider call.
  if (activeProfileId === 'lean') {
    if (input.onServerTelemetry) {
      try {
        input.onServerTelemetry({
          profileId: 'lean',
          routeTier: 'local',
          endpointId: null,
          escalated: false,
          escalationReason: null,
          routingStateMs,
          reserveMs: 0,
          claimMs: 0,
          providerTtftMs: 0,
          providerGenMs: 0,
          settleMs: 0,
          verifyMs: 0,
          reserveExecuted: false,
          claimExecuted: false,
          providerExecuted: false,
          settleExecuted: false,
          verifyExecuted: false,
          providerOutcome: 'not_called',
          financialOutcome: 'not_reserved',
          validationOutcome: 'not_reached',
          studentOutcome: groundingMode === 'general_no_evidence' ? 'error' : 'fallback_excerpts',
          internalFailureCode: 'lean_profile_local_only',
          settledMicroUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
          attemptCount: 0,
        });
      } catch {
        // Telemetry callbacks must never alter generation behavior.
      }
    }
    return { mode: 'fallback_excerpts_only', ...generalTag, reason: 'ai_disabled', retryDisposition: 'not_retryable' };
  }

  // PR 3: Calibrated `difficulty_risk` adaptive tier selection (task difficulty separated from depth/style).
  const publishedConfig = parsePublishedStudioConfig(effectiveRoutingState);
  const deciders = resolveRuntimeDeciders(publishedConfig);
  const distinctCitedPages = new Set(canonicalSpans.map((s) => `${s.documentId}:${s.page}`)).size;
  const distinctCitedDocs = new Set(canonicalSpans.map((s) => s.documentId)).size;
  const adaptiveDecision =
    activeProfileId === 'adaptive'
      ? scoreDifficultyRisk({
          question: input.question,
          activeSkill: groundingMode === 'general_no_evidence' ? 'general_tutor_v1' : input.skillId,
          groundingMode,
          citationCount: canonicalSpans.length,
          distinctCitedPages,
          distinctCitedDocs,
          recentTurnsCount: input.recentTurns?.length ?? 0,
          academicLevel: effectivePreferences.academicLevel ?? null,
          threshold: deciders.difficultyRisk.threshold,
          deciderEnabled: deciders.difficultyRisk.enabled,
          maxEscalations: deciders.difficultyRisk.maxEscalations,
        })
      : null;

  const adaptiveEscalating = Boolean(
    adaptiveDecision?.tier === 'premium' &&
      effectiveRoutingState.escalationEndpoint &&
      publishedConfig?.routing.escalationTutorEndpointId === effectiveRoutingState.escalationEndpoint.endpointId,
  );
  const selectedPrimaryEndpoint = adaptiveEscalating
    ? effectiveRoutingState.escalationEndpoint
    : effectiveRoutingState.primaryEndpoint;
  const selectedBackupEndpoint = adaptiveEscalating
    ? effectiveRoutingState.escalationBackupEndpoint
    : effectiveRoutingState.backupEndpoint;

  const usePremiumReasoningHeadroom =
    (activeProfileId === 'premium' || adaptiveEscalating) &&
    Boolean(selectedPrimaryEndpoint && defaultRoutineReasoningControl(selectedPrimaryEndpoint)) &&
    (!selectedBackupEndpoint || Boolean(defaultRoutineReasoningControl(selectedBackupEndpoint)));

  const useAdaptiveOrPremiumHardCeiling =
    usePremiumReasoningHeadroom || adaptiveEscalating || activeProfileId === 'adaptive';
  const effectiveHardSeconds = useAdaptiveOrPremiumHardCeiling
    ? PREMIUM_STANDARD_HARD_SECONDS
    : STANDARD_ROUTE_HARD_SECONDS;
  const settleReserveMs =
    typeof input.reserveSettlementBudgetMs === 'number' &&
    Number.isFinite(input.reserveSettlementBudgetMs) &&
    input.reserveSettlementBudgetMs >= 0
      ? Math.min(5_000, Math.floor(input.reserveSettlementBudgetMs))
      : EXECUTION_ENVELOPE_DEFAULTS.settleAndFence2ReserveMs;

  // Bind a single monotonic ExecutionEnvelope bounded to the active profile's hard ceiling
  // (15s standard / 26s premium or adaptive escalation) anchored to HTTP entry when provided.
  const effectiveEnvelope = input.executionEnvelope
    ? createExecutionEnvelope({
        requestStartedAtMs: input.executionEnvelope.requestStartedAtMs,
        hardCeilingMs: Math.min(input.executionEnvelope.hardCeilingMs, effectiveHardSeconds * 1000),
        settleAndFence2ReserveMs: Math.max(input.executionEnvelope.settleAndFence2ReserveMs, settleReserveMs),
        minViableAttemptMs: input.executionEnvelope.minViableAttemptMs,
      })
    : createExecutionEnvelope({
        requestStartedAtMs: performance.now() - elapsedSec * 1000,
        hardCeilingMs: effectiveHardSeconds * 1000,
        settleAndFence2ReserveMs:
          typeof input.reserveSettlementBudgetMs === 'number' ? settleReserveMs : 0,
        minViableAttemptMs: EXECUTION_ENVELOPE_DEFAULTS.minViableAttemptMs,
      });

  const currentElapsedSec = elapsedEnvelopeSeconds(effectiveEnvelope);
  const endpointTimeoutOverride =
    selectedPrimaryEndpoint?.capabilityProfile?.providerTimeoutMs ??
    (useAdaptiveOrPremiumHardCeiling
      ? settleReserveMs > 0
        ? 20_000
        : 22_000
      : settleReserveMs > 0
        ? 11_500
        : 14_000);
  const timeoutMs = computeAttemptProviderTimeoutMs(effectiveEnvelope, endpointTimeoutOverride);
  if (timeoutMs === null) {
    return { mode: 'fallback_excerpts_only', ...generalTag, reason: 'temporarily_unavailable' };
  }
  const desiredMaxOutputTokens = selectedPrimaryEndpoint?.capabilityProfile
    ? selectedPrimaryEndpoint.capabilityProfile.maxOutputTokens
    : usePremiumReasoningHeadroom
      ? 2800
      : 1150;

  // Fence 1 (pre-disclosure) is forwarded directly into executeRoutedTutorTurn so BOTH primary
  // AND backup dispatches enforce a fresh live manifest check immediately prior to provider egress.
  const routed = await executeRoutedTutorTurn({
    question: input.question,
    route: 'standard',
    groundingMode,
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
    skillId: groundingMode === 'general_no_evidence' ? 'general_tutor_v1' : input.skillId,
    accountContextJson: deciders.memoryExtractUseAdminAllowed ? (input.accountContextJson ?? null) : null,
    recentTurns: input.recentTurns,
    scopedMemoryNotes: deciders.memoryExtractUseAdminAllowed ? input.scopedMemoryNotes : [],
    ...(input.turnIntentCue ? { turnIntentCue: input.turnIntentCue } : {}),
    schemaVersion: input.schemaVersion ?? 'v1',
    maxOutputTokens: desiredMaxOutputTokens,
    timeoutMs,
    executionEnvelope: effectiveEnvelope,
    ...(adaptiveEscalating
      ? {
          requestedTier: 'premium' as const,
          allowPreDispatchDowngrade: true,
          escalationReason: adaptiveDecision?.reason ?? 'adaptive_escalation',
        }
      : { requestedTier: activeProfileId === 'premium' ? ('premium' as const) : ('affordable' as const) }),
    elapsedSecondsBeforeGeneration: currentElapsedSec,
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
    let reserveExecuted = false;
    let claimExecuted = false;
    let providerExecuted = false;
    let settleExecuted = false;
    let settledMicroUsdBig = BigInt(0);
    let inputTokens = 0;
    let outputTokens = 0;
    for (const attempt of routed.attempts) {
      if (attempt.timings?.reserveMs !== undefined) {
        reserveMs += attempt.timings.reserveMs;
        reserveExecuted = true;
      }
      if (attempt.timings?.claimMs !== undefined) {
        claimMs += attempt.timings.claimMs;
        claimExecuted = true;
      }
      if (attempt.timings?.providerGenMs !== undefined) {
        providerGenMs += attempt.timings.providerGenMs;
        providerExecuted = true;
      }
      if (attempt.timings?.settleMs !== undefined) {
        settleMs += attempt.timings.settleMs;
        settleExecuted = true;
      }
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
    const verifyExecuted = 'verifyMs' in routed && typeof routed.verifyMs === 'number';
    const verifyMs = verifyExecuted ? routed.verifyMs! : 0;
    const settledMicroUsd = Number(settledMicroUsdBig > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : settledMicroUsdBig);
    const lastAttempt = routed.attempts.length > 0 ? routed.attempts[routed.attempts.length - 1] : null;
    const internalFailureCode =
      routed.mode === 'generated' ? null : classifyClosedFailureCode(routed.reason);

    const providerOutcome: ProviderOutcome = !lastAttempt || lastAttempt.status === 'denied'
      ? 'not_called'
      : lastAttempt.httpStatus === 200
        ? 'ok'
        : lastAttempt.status === 'rate_limited'
          ? 'rate_limited'
          : lastAttempt.reason?.includes('timeout') || lastAttempt.reason?.includes('aborted')
            ? 'timeout'
            : 'http_error';

    const financialOutcome: FinancialOutcome = !lastAttempt || lastAttempt.status === 'denied'
      ? 'not_reserved'
      : lastAttempt.status === 'uncertain_quarantined'
        ? 'quarantined'
        : lastAttempt.httpStatus === 200 || settledMicroUsd > 0 || inputTokens > 0 || outputTokens > 0
          ? 'settled'
          : 'released';

    const validationOutcome: ValidationOutcome =
      routed.mode === 'generated'
        ? 'passed'
        : verifyExecuted
          ? 'failed_academic'
          : providerOutcome === 'ok'
            ? internalFailureCode === 'all_blocks_rejected' ||
              Boolean(internalFailureCode?.startsWith('all_blocks_rejected_'))
              ? 'failed_citations'
              : internalFailureCode !== null && SCHEMA_VALIDATION_FAILURE_CODES.has(internalFailureCode)
                ? 'failed_schema'
                : 'not_reached'
            : 'not_reached';

    const studentOutcome: StudentOutcome =
      routed.mode === 'generated'
        ? routed.status === 'no_evidence' || routed.status === 'insufficient_evidence'
          ? 'abstained'
          : 'generated_answer'
        : groundingMode === 'general_no_evidence' ||
            (routed.mode === 'fallback_excerpts_only' && routed.authorizationRevoked)
          ? 'error'
          : 'fallback_excerpts';

    try {
      const resolvedTier: RouteTier =
        'routeTier' in routed && routed.routeTier
          ? routed.routeTier
          : activeProfileId === 'premium'
            ? 'premium'
            : 'affordable';
      const resolvedEndpointId =
        routed.mode === 'generated'
          ? routed.endpointId
          : 'endpointId' in routed && routed.endpointId
            ? routed.endpointId
            : lastAttempt?.endpointId ?? null;
      let cachedInputTokens = 0;
      let reasoningOutputTokens = 0;
      let lastRawModelOutput: string | null = null;
      const attemptsDetail = routed.attempts.map((a) => {
        if (typeof a.cachedInputTokens === 'number' && a.cachedInputTokens > 0) {
          cachedInputTokens += a.cachedInputTokens;
        }
        if (typeof a.reasoningOutputTokens === 'number' && a.reasoningOutputTokens > 0) {
          reasoningOutputTokens += a.reasoningOutputTokens;
        }
        if (typeof a.rawModelOutput === 'string' && a.rawModelOutput.length > 0) {
          lastRawModelOutput = a.rawModelOutput;
        }
        return {
          role: a.role,
          endpointId: a.endpointId,
          provider: a.servedProvider ?? a.provider,
          modelRevision: a.servedModelRevision ?? a.modelRevision,
          status: a.status,
          httpStatus: a.httpStatus,
          finishReason: a.finishReason ?? null,
          generationId: a.generationId,
          inputTokens: a.settledInputTokens,
          outputTokens: a.settledOutputTokens,
          cachedInputTokens: a.cachedInputTokens ?? 0,
          reasoningOutputTokens: a.reasoningOutputTokens ?? 0,
          settledMicroUsd:
            a.settledMicroUsd !== undefined && a.settledMicroUsd !== null
              ? Number(a.settledMicroUsd)
              : a.reportedMicroUsd !== null
                ? Number(a.reportedMicroUsd)
                : 0,
          reason: a.reason,
          timings: a.timings ?? null,
        };
      });
      const resolvedModelRevision =
        routed.mode === 'generated'
          ? routed.modelRevision
          : lastAttempt?.servedModelRevision ?? lastAttempt?.modelRevision ?? selectedPrimaryEndpoint?.modelRevision ?? null;
      const resolvedProviderName =
        routed.mode === 'generated'
          ? routed.provider
          : lastAttempt?.servedProvider ?? lastAttempt?.provider ?? selectedPrimaryEndpoint?.provider ?? null;
      input.onServerTelemetry({
        profileId: activeProfileId,
        routeTier: resolvedTier,
        endpointId: resolvedEndpointId,
        escalated: 'escalated' in routed ? Boolean(routed.escalated) : false,
        escalationReason: 'escalationReason' in routed ? (routed.escalationReason ?? null) : null,
        ...('downgradedFromPremium' in routed && routed.downgradedFromPremium
          ? { downgradedFromPremium: true }
          : {}),
        routingStateMs,
        reserveMs: Math.round(reserveMs * 100) / 100,
        claimMs: Math.round(claimMs * 100) / 100,
        // Non-streaming transport completes provider response atomically; TTFT equals providerGenMs until SSE lands.
        providerTtftMs: Math.round(providerGenMs * 100) / 100,
        providerGenMs: Math.round(providerGenMs * 100) / 100,
        settleMs: Math.round(settleMs * 100) / 100,
        verifyMs: Math.round(verifyMs * 100) / 100,
        reserveExecuted,
        claimExecuted,
        providerExecuted,
        settleExecuted,
        verifyExecuted,
        providerOutcome,
        financialOutcome,
        validationOutcome,
        studentOutcome,
        internalFailureCode,
        ...(input.requestedPages && input.requestedPages.length > 0 && balancedOmittedCount > 0
          ? { pageCoverageIncomplete: true }
          : {}),
        settledMicroUsd,
        inputTokens,
        outputTokens,
        attemptCount: routed.attempts.length,
        modelRevision: resolvedModelRevision,
        providerName: resolvedProviderName,
        schemaVersion: input.schemaVersion ?? 'v1',
        cachedInputTokens,
        reasoningOutputTokens,
        rawModelOutput: lastRawModelOutput,
        systemPromptMeta: {
          desiredMaxOutputTokens,
          timeoutMs,
          effectiveHardSeconds,
          groundingMode,
          canonicalSpanCount: canonicalSpans.length,
          recentTurnsCount: input.recentTurns?.length ?? 0,
          scopedMemoryNotesCount: deciders.memoryExtractUseAdminAllowed ? (input.scopedMemoryNotes?.length ?? 0) : 0,
          turnIntentCue: input.turnIntentCue ?? null,
          preferences: effectivePreferences,
        },
        adaptiveDecision: adaptiveDecision
          ? {
              tier: adaptiveDecision.tier,
              score: adaptiveDecision.score,
              reason: adaptiveDecision.reason,
              signals: adaptiveDecision.signals,
            }
          : null,
        attemptsDetail,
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
    const lastAttempt = routed.attempts.length > 0 ? routed.attempts[routed.attempts.length - 1] : null;
    // F07: Continue is ONLY eligible when the truncated attempt reached a clean settled terminal
    // state (never when billing state is uncertain/quarantined).
    const isSettledTerminal = Boolean(
      lastAttempt &&
        lastAttempt.status !== 'uncertain_quarantined' &&
        (lastAttempt.httpStatus === 200 || lastAttempt.settledInputTokens > 0 || lastAttempt.settledOutputTokens > 0),
    );
    const isTruncated = routed.projection.truncated === true;
    return {
      mode: 'generated',
      ...generalTag,
      status: routed.status,
      modelRevision: routed.modelRevision,
      provider: routed.provider,
      usedBackup: routed.usedBackup,
      blocks: routed.projection.blocks,
      abstentionReason: routed.projection.reason ?? null,
      ...(routed.verification.attributionState !== undefined
        ? { attributionState: routed.verification.attributionState }
        : {}),
      ...(isTruncated ? { truncated: true, continueEligible: isSettledTerminal } : {}),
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
      ...generalTag,
      reason: 'temporarily_unavailable',
      idempotencyConflict: true,
    };
  }

  const publicReason = sanitizePublicFallbackReason(routed.reason);
  const finalAttempt = routed.attempts.length > 0 ? routed.attempts[routed.attempts.length - 1] : null;
  const derivedLedgerState: string | null =
    finalAttempt?.ledgerState ??
    (finalAttempt?.status === 'denied' && finalAttempt.reason === 'already_dispatched'
      ? 'uncertain_quarantined'
      : finalAttempt?.status === 'uncertain_quarantined'
      ? 'uncertain_quarantined'
      : finalAttempt?.status === 'rate_limited' || finalAttempt?.status === 'provider_failed'
        ? 'failed_unbilled'
        : finalAttempt?.httpStatus === 200 ||
            (finalAttempt && (finalAttempt.settledInputTokens > 0 || finalAttempt.settledOutputTokens > 0))
          ? 'settled'
          : null);
  const wasBilled = Boolean(
    finalAttempt &&
      (finalAttempt.httpStatus === 200 ||
        finalAttempt.settledInputTokens > 0 ||
        finalAttempt.settledOutputTokens > 0 ||
        (finalAttempt.settledMicroUsd !== undefined &&
          finalAttempt.settledMicroUsd !== null &&
          finalAttempt.settledMicroUsd > BigInt(0))),
  );
  const retryDisposition = classifyServerRetryDisposition({
    fallbackReason: publicReason,
    lastLedgerState: derivedLedgerState,
    wasBilled,
  });

  return {
    mode: 'fallback_excerpts_only',
    ...generalTag,
    reason: publicReason,
    retryDisposition,
  };
}

export interface RunLiveSemanticClassifierInput {
  readonly userId: string;
  readonly idempotencyKey?: string | null;
  readonly context: MinimizedClassifierContext;
  readonly executionEnvelope: ExecutionEnvelope;
  readonly authorizeInputManifest: () => Promise<{ readonly authorized: boolean; readonly reason?: string }>;
  readonly signal?: AbortSignal;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly serviceRpcClient?: ServiceRoleRpcClient;
  readonly now?: () => Date;
}

/**
 * Feature-flagged selective semantic intent classifier wired through the exact existing
 * Studio routing config, kill switches, release posture, ZDR gateway, and Postgres ledger.
 */
export async function runLiveSemanticIntentClassificationForAsk(
  input: RunLiveSemanticClassifierInput,
): Promise<DispatchSemanticClassifierResult> {
  if (!isV6SemanticPlannerEnabled(input.env)) {
    return {
      status: 'skipped',
      reason: 'semantic_planner_flag_disabled',
      settledMicroUsd: 0,
      durationMs: 0,
      uncertainFinancialState: false,
    };
  }

  const cfg = resolveLiveTutorRuntimeConfig(input.env);
  if (!cfg.supabaseUrl || !cfg.serviceRoleKey || !cfg.openRouterApiKey || !cfg.environment) {
    return {
      status: 'skipped',
      reason: 'semantic_planner_runtime_unconfigured',
      settledMicroUsd: 0,
      durationMs: 0,
      uncertainFinancialState: false,
    };
  }

  let rpcClient: ServiceRoleRpcClient;
  if (input.serviceRpcClient) {
    rpcClient = input.serviceRpcClient;
  } else {
    const admin = getServiceRoleSupabase({ url: cfg.supabaseUrl, key: cfg.serviceRoleKey });
    if (!admin) {
      return {
        status: 'skipped',
        reason: 'semantic_planner_missing_service_client',
        settledMicroUsd: 0,
        durationMs: 0,
        uncertainFinancialState: false,
      };
    }
    rpcClient = createPublicServiceRoleRpcAdapter(async (fn, args) => {
      const res = await admin.rpc(fn as never, (args ?? {}) as never);
      return { data: res.data, error: res.error ? { message: res.error.message } : null };
    });
  }

  const nowFn = input.now ?? (() => new Date());
  const periodKey = currentUtcPeriodKey(nowFn());
  const routingState = await loadActiveRoutingState(rpcClient, {
    environment: cfg.environment,
    userId: input.userId,
    periodKey,
  });

  const publishedConfig = routingState ? parsePublishedStudioConfig(routingState) : null;
  if (
    !routingState ||
    !publishedConfig ||
    !routingState.configValid ||
    !routingState.reviewCurrent ||
    routingState.activeProfile === 'lean' ||
    publishedConfig.v83Policy?.activeProfile === 'lean' ||
    publishedConfig.routing.routineTutorEndpointId === null ||
    routingState.emergencyControls.globalAiDisabled ||
    routingState.emergencyControls.externalInferenceDisabled ||
    routingState.budget.accountPaused ||
    !routingState.budget.policyConfigured ||
    routingState.budget.remainingBudgetMicroUsd <= 0n
  ) {
    return {
      status: 'skipped',
      reason: 'semantic_planner_routing_unavailable_or_disabled',
      settledMicroUsd: 0,
      durationMs: 0,
      uncertainFinancialState: false,
    };
  }

  const deploymentPosture = cfg.releasePosture ?? defaultReleasePostureForEnvironment(cfg.environment);
  const dbPosture = routingState.releasePosture ?? defaultReleasePostureForEnvironment(routingState.environment);
  const effectivePosture = intersectReleasePosture(deploymentPosture, dbPosture);
  // Fail closed when canaryEligible is undefined or false under CANARY posture (P0-2)
  if (effectivePosture === 'NO_GO' || (effectivePosture === 'CANARY' && routingState.canaryEligible !== true)) {
    return {
      status: 'skipped',
      reason: 'semantic_planner_posture_blocked',
      settledMicroUsd: 0,
      durationMs: 0,
      uncertainFinancialState: false,
    };
  }

  const primaryEndpoint = routingState.primaryEndpoint ?? routingState.backupEndpoint ?? null;
  const routeMaxCost = MVP_ROUTE_ENVELOPES.standard.maxReservedMicroUsd;
  const effectiveRemainingBudget =
    routingState.budget.remainingBudgetMicroUsd < routeMaxCost
      ? routingState.budget.remainingBudgetMicroUsd
      : routeMaxCost;

  if (!primaryEndpoint || !isStructuredOutputQualified(primaryEndpoint) || effectiveRemainingBudget <= 0n) {
    return {
      status: 'skipped',
      reason: 'semantic_planner_no_qualified_endpoint',
      settledMicroUsd: 0,
      durationMs: 0,
      uncertainFinancialState: false,
    };
  }

  const rawClientKey = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
  const parentIdempotencyKey = IDEMPOTENCY_KEY_RE.test(rawClientKey) ? rawClientKey : randomUUID();
  const ledger = createCourseAiLedgerPort(rpcClient);
  const estimatedDownstreamTutorReserveMicroUsd = computeReserveMicroUsd(4000, 1200, {
    inputNanoUsdPerToken: primaryEndpoint.inputNanoUsdPerToken,
    outputNanoUsdPerToken: primaryEndpoint.outputNanoUsdPerToken,
  });

  return dispatchSemanticIntentClassifier({
    endpoint: primaryEndpoint,
    apiKey: cfg.openRouterApiKey,
    origin: cfg.openRouterOrigin,
    originOptions: { allowLoopbackMock: cfg.allowLoopbackMock },
    ledger,
    userId: input.userId,
    periodKey,
    parentIdempotencyKey,
    context: input.context,
    executionEnvelope: input.executionEnvelope,
    remainingRouteBudgetMicroUsd: effectiveRemainingBudget,
    estimatedDownstreamTutorReserveMicroUsd,
    authorizeInputManifest: input.authorizeInputManifest,
    signal: input.signal,
    now: nowFn,
  });
}

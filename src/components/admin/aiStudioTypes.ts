import type { StudioConfigPayload } from '@/lib/ai/studio';
import {
  FORBIDDEN_OPENROUTER_MODEL_RE,
  OPENROUTER_MODEL_PRESETS,
  type OpenRouterModelPreset,
  type StudioEndpointSummary,
} from '../../lib/ai/studio-models.ts';

export type AiStudioSectionId = 'overview' | 'profiles' | 'models_routing' | 'spend_usage' | 'safety';
export type ModelsRoutingSubTab = 'models' | 'releases';
export type SpendUsageSubTab = 'summary' | 'accounts' | 'simulator';

export type ModelEndpointPreset = OpenRouterModelPreset;
export const MODEL_ENDPOINT_PRESETS: readonly ModelEndpointPreset[] = OPENROUTER_MODEL_PRESETS;

export interface ActiveConfigSummary {
  readonly environment: string;
  readonly generation: number;
  readonly activeRevisionId: string | null;
  readonly versionNumber: number | null;
  readonly status: string;
  readonly configSha256: string | null;
  readonly updatedAt: string | null;
}

export interface AuditSummary {
  readonly eventId: string;
  readonly actorRole: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly reason: string;
  readonly createdAt: string;
}

export interface StudioEmergencyControlItem {
  readonly controlKey: string;
  readonly disabled: boolean;
  readonly reason: string;
  readonly updatedAt: string;
}

export interface StudioRevisionItem {
  readonly revisionId: string;
  readonly environment: string;
  readonly versionNumber: number;
  readonly draftRevision: number;
  readonly status: string;
  readonly configSha256: string;
  readonly validationPassed: boolean;
  readonly validationErrors: readonly string[];
  readonly reviewCurrent: boolean;
  readonly evaluatedBinding: string | null;
  readonly evaluatedGeneration: number | null;
  readonly publishedAt: string | null;
  readonly updatedAt: string;
  readonly configJson?: unknown;
}

export type StudioEndpointItem = StudioEndpointSummary;

export interface StudioBudgetItem {
  readonly periodKeyUtc: string;
  readonly policyConfigured: boolean;
  readonly globalCapMicroUsd: number;
  readonly studentPoolMicroUsd: number;
  readonly sharedPoolMicroUsd: number;
  readonly defaultAccountCapMicroUsd: number;
  readonly dailyProbeCapMicroUsd?: number;
  readonly probeSpentTodayMicroUsd?: number;
  readonly settledMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly uncertainMicroUsd: number;
  readonly totalExposureMicroUsd: number;
}

export interface ReleasePostureSummary {
  readonly environment: string;
  readonly posture: 'NO_GO' | 'CANARY' | 'GO';
  readonly reason: string;
  readonly updatedAt: string;
  readonly runtimeContractSha256?: string | null;
  readonly goConfigRevisionId?: string | null;
  readonly goEvaluationRunId?: string | null;
  readonly goCommercialHostingAttested?: boolean;
  readonly goKillSwitchDrillAttested?: boolean;
  readonly goPromotedAt?: string | null;
  readonly lastDriftCheckAt?: string | null;
  readonly lastDriftStatus?: 'unchecked' | 'healthy' | 'drifted_reverted' | 'drifted_blocked';
  readonly lastDriftReasons?: readonly string[];
}

export interface CanaryAllowlistEntry {
  readonly userId: string;
  readonly reason: string;
  readonly grantedAt: string;
  readonly expiresAt: string | null;
}

export interface StageMetricsSummaryPayload {
  readonly windowDays: number;
  readonly asOfUtc: string;
  readonly technicalMetrics: {
    readonly totalTurns: number;
    readonly validatedAnswers: number;
    readonly failedOrFallbackTurns: number;
    readonly retriedTurns: number;
    readonly escalatedTurns: number;
    readonly technicalSuccessRate: number | null;
    readonly p50LatencyMs: number;
    readonly p95LatencyMs: number;
    readonly avgTtftMs: number;
  };
  readonly unitEconomics: {
    readonly totalBilledMicroUsd: number;
    readonly costPerTurnMicroUsd: number | null;
    readonly costPerValidatedAnswerMicroUsd: number | null;
  };
  readonly explicitFeedback: {
    readonly totalReports: number;
    readonly thumbsDown: number;
    readonly corrections: number;
  };
  readonly byTier: ReadonlyArray<{
    readonly routeTier: string;
    readonly turns: number;
    readonly validatedAnswers: number;
    readonly billedMicroUsd: number;
  }>;
  readonly byProfile: ReadonlyArray<{
    readonly profileId: string;
    readonly turns: number;
    readonly validatedAnswers: number;
    readonly billedMicroUsd: number;
  }>;
  readonly byIntent: ReadonlyArray<{
    readonly intentKind: string;
    readonly turns: number;
    readonly validatedAnswers: number;
    readonly billedMicroUsd: number;
  }>;
}

export interface StudioUncertainAttemptItem {
  readonly attemptId: string;
  readonly endpointId: string;
  readonly capability: string;
  readonly periodKey: string;
  readonly estInputTokens: number;
  readonly estOutputTokens: number;
  readonly reservedMicroUsd: number;
  readonly httpStatus: number | null;
  readonly createdAt: string;
}

export interface AdminOverviewPayload {
  readonly actorRole: string;
  readonly fetchedAtUtc: string;
  readonly activeConfig: ActiveConfigSummary;
  readonly releasePosture?: ReleasePostureSummary | null;
  readonly canaryAllowlist?: readonly CanaryAllowlistEntry[] | null;
  readonly emergencyControls: readonly StudioEmergencyControlItem[];
  readonly endpoints: readonly StudioEndpointItem[];
  readonly budget: StudioBudgetItem;
  readonly recentAudit: readonly AuditSummary[];
}

export const STUDIO_MODALITIES = ['text', 'vision', 'embedding', 'rerank', 'stt'] as const;
export type StudioModality = (typeof STUDIO_MODALITIES)[number];

export const STUDIO_CAPABILITY_CLASSES = [
  'routine_tutor',
  'deep_tutor',
  'vision_tutor',
  'embedding',
  'rerank',
  'decision',
] as const;
export type StudioCapabilityClass = (typeof STUDIO_CAPABILITY_CLASSES)[number];

export const STUDIO_ENDPOINT_STATUSES = ['draft', 'approved', 'revoked', 'quarantined'] as const;
export type StudioEndpointStatus = (typeof STUDIO_ENDPOINT_STATUSES)[number];

export const ENDPOINT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const FORBIDDEN_MODEL_REVISION_RE = FORBIDDEN_OPENROUTER_MODEL_RE;
export const STRICT_NON_NEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;
export const STRICT_POS_INT_RE = /^[1-9][0-9]*$/;
export const PG_INT32_MAX = 2_147_483_647;
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ISO_TIMESTAMPTZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export const DEFAULT_LOCAL_DRAFT_CONFIG: StudioConfigPayload = {
  schemaVersion: 'ai-studio-config-v1',
  routing: {
    routineTutorEndpointId: null,
    routineTutorBackupEndpointId: null,
  },
  retrieval: {
    embeddingSpaceId: 'e5-small-v1',
    denseFallbackEnabled: false,
    rrfK: 60,
    maxEvidenceSpans: 6,
  },
  prompts: {
    courseExplainerVersion: '1.0.0',
  },
  skills: {
    enabledBuiltins: ['course_explainer_v1'],
  },
  cachePolicy: {
    privateResponseCacheEnabled: false,
    retrievalEpochCacheEnabled: true,
  },
  deferredCapabilities: {
    accountWritesEnabled: false,
    deepRouteEnabled: false,
    visualRouteEnabled: false,
    voiceEnabled: false,
    memoryEnabled: false,
  },
};

export function formatMicroUsd(microUsd: number | null | undefined): string {
  if (microUsd === null || microUsd === undefined || !Number.isFinite(microUsd)) {
    return 'Unavailable';
  }
  return `$${(microUsd / 1_000_000).toFixed(6)}`;
}

const EXACT_DECIMAL_RE = /^\$?\s*([0-9]+)(?:\.([0-9]+))?$/;

/**
 * Exact decimal-string -> integer micro-USD ($1.00 = 1_000_000) without floating-point math (C09).
 * Accepts up to 6 decimal places (e.g. "5", "5.00", "0.0025", "$12.50"). Rejects excess precision or negatives.
 */
export function parseExactDollarsToMicroUsd(raw: string): number | null {
  const m = EXACT_DECIMAL_RE.exec(raw.trim());
  if (!m) return null;
  const whole = m[1];
  const frac = m[2] ?? '';
  if (frac.length > 6) return null;
  const scaled = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
  if (scaled < 0n || scaled > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(scaled);
}

/**
 * Exact integer micro-USD -> lossless dollar input string (always at least 2 decimals, up to 6 if sub-cent).
 */
export function formatMicroUsdAsInputDollars(microUsd: number): string {
  if (!Number.isSafeInteger(microUsd) || microUsd < 0) return '0.00';
  const whole = Math.floor(microUsd / 1_000_000);
  const frac = String(microUsd % 1_000_000).padStart(6, '0');
  const trimmed = frac.replace(/0+$/, '');
  const displayFrac = trimmed.length <= 2 ? frac.slice(0, 2) : trimmed;
  return `${whole}.${displayFrac}`;
}

/**
 * Exact integer micro-USD -> crisp display string preserving sub-cent precision when non-zero.
 */
export function formatExactDisplayUsd(microUsd: number | null | undefined): string {
  if (microUsd === null || microUsd === undefined || !Number.isSafeInteger(microUsd)) {
    return 'Unavailable';
  }
  const neg = microUsd < 0;
  const abs = Math.abs(microUsd);
  return `${neg ? '-' : ''}$${formatMicroUsdAsInputDollars(abs)}`;
}

/**
 * Exact decimal-string ($/1M tokens) -> integer nano-USD/token ($1.00/1M = 1_000 nano-USD/tok) without floats.
 * Accepts up to 3 decimal places (e.g. "0.40", "1.60", "0.015").
 */
export function parseExactUsdPerMillionToNanoUsd(raw: string): number | null {
  const m = EXACT_DECIMAL_RE.exec(raw.trim());
  if (!m) return null;
  const whole = m[1];
  const frac = m[2] ?? '';
  if (frac.length > 3) return null;
  const scaled = BigInt(whole) * 1_000n + BigInt(frac.padEnd(3, '0'));
  if (scaled < 0n || scaled > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(scaled);
}

/**
 * Exact integer nano-USD/token -> lossless $/1M input string (e.g. 400 -> "0.40", 15 -> "0.015").
 */
export function formatNanoUsdAsInputPerMillion(nanoUsd: number): string {
  if (!Number.isSafeInteger(nanoUsd) || nanoUsd < 0) return '0.00';
  const whole = Math.floor(nanoUsd / 1_000);
  const frac = String(nanoUsd % 1_000).padStart(3, '0');
  const trimmed = frac.replace(/0+$/, '');
  const displayFrac = trimmed.length <= 2 ? frac.slice(0, 2) : trimmed;
  return `${whole}.${displayFrac}`;
}

/**
 * 1 nano-USD/token = 1e-9 USD/token = 1e-3 USD per 1M tokens ($0.001 / 1M).
 */
export function formatNanoUsdPerMillion(nanoUsdPerToken: number): string {
  if (!Number.isFinite(nanoUsdPerToken) || nanoUsdPerToken < 0) return '—';
  const usdPerMillion = nanoUsdPerToken / 1_000;
  return `$${usdPerMillion.toFixed(usdPerMillion >= 1 ? 2 : 4)} / 1M`;
}

export function parseStrictNonNegInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_NON_NEG_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

export function parseStrictPosInt(raw: string, max: number = PG_INT32_MAX): number | null {
  const trimmed = raw.trim();
  if (!STRICT_POS_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null;
}

export function isValidIsoTimestamptz(value: string): boolean {
  const trimmed = value.trim();
  const m = ISO_TIMESTAMPTZ_RE.exec(trimmed);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  if (m[8] !== undefined && (Number(m[8]) > 14 || Number(m[9]) > 59)) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(trimmed));
}

export function addDaysUtcIso(baseIsoUtc: string, days: number): string {
  const baseMs = Date.parse(baseIsoUtc);
  const safeBase = Number.isFinite(baseMs) ? baseMs : Date.UTC(2026, 0, 1, 0, 0, 0);
  const target = new Date(safeBase + days * 86_400_000);
  return target.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function normalizeStudioConfig(raw: unknown): StudioConfigPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_LOCAL_DRAFT_CONFIG;
  }
  const obj = raw as Record<string, unknown>;
  const routing =
    obj.routing && typeof obj.routing === 'object' && !Array.isArray(obj.routing)
      ? (obj.routing as Record<string, unknown>)
      : {};
  const retrieval =
    obj.retrieval && typeof obj.retrieval === 'object' && !Array.isArray(obj.retrieval)
      ? (obj.retrieval as Record<string, unknown>)
      : {};
  const prompts =
    obj.prompts && typeof obj.prompts === 'object' && !Array.isArray(obj.prompts)
      ? (obj.prompts as Record<string, unknown>)
      : {};
  const cachePolicy =
    obj.cachePolicy && typeof obj.cachePolicy === 'object' && !Array.isArray(obj.cachePolicy)
      ? (obj.cachePolicy as Record<string, unknown>)
      : {};

  const primary =
    typeof routing.routineTutorEndpointId === 'string' && routing.routineTutorEndpointId.trim().length > 0
      ? routing.routineTutorEndpointId.trim()
      : null;
  const rawBackup =
    typeof routing.routineTutorBackupEndpointId === 'string' &&
    routing.routineTutorBackupEndpointId.trim().length > 0
      ? routing.routineTutorBackupEndpointId.trim()
      : null;
  const backup = primary !== null && rawBackup !== null && rawBackup !== primary ? rawBackup : null;
  const escalationPrimary =
    typeof routing.escalationTutorEndpointId === 'string' &&
    routing.escalationTutorEndpointId.trim().length > 0
      ? routing.escalationTutorEndpointId.trim()
      : null;
  const rawEscalationBackup =
    typeof routing.escalationTutorBackupEndpointId === 'string' &&
    routing.escalationTutorBackupEndpointId.trim().length > 0
      ? routing.escalationTutorBackupEndpointId.trim()
      : null;
  const escalationBackup =
    escalationPrimary !== null &&
    rawEscalationBackup !== null &&
    rawEscalationBackup !== escalationPrimary
      ? rawEscalationBackup
      : null;

  const rrfK =
    typeof retrieval.rrfK === 'number' && Number.isSafeInteger(retrieval.rrfK) && retrieval.rrfK >= 1 && retrieval.rrfK <= 200
      ? retrieval.rrfK
      : DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.rrfK;
  const maxEvidenceSpans =
    typeof retrieval.maxEvidenceSpans === 'number' &&
    Number.isSafeInteger(retrieval.maxEvidenceSpans) &&
    retrieval.maxEvidenceSpans >= 1 &&
    retrieval.maxEvidenceSpans <= 12
      ? retrieval.maxEvidenceSpans
      : DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.maxEvidenceSpans;
  const denseFallbackEnabled =
    typeof retrieval.denseFallbackEnabled === 'boolean'
      ? retrieval.denseFallbackEnabled
      : DEFAULT_LOCAL_DRAFT_CONFIG.retrieval.denseFallbackEnabled;
  const courseExplainerVersion =
    typeof prompts.courseExplainerVersion === 'string' && prompts.courseExplainerVersion.trim().length > 0
      ? prompts.courseExplainerVersion.trim().slice(0, 32)
      : DEFAULT_LOCAL_DRAFT_CONFIG.prompts.courseExplainerVersion;
  const retrievalEpochCacheEnabled =
    typeof cachePolicy.retrievalEpochCacheEnabled === 'boolean'
      ? cachePolicy.retrievalEpochCacheEnabled
      : DEFAULT_LOCAL_DRAFT_CONFIG.cachePolicy.retrievalEpochCacheEnabled;

  const skillsObj =
    obj.skills && typeof obj.skills === 'object' && !Array.isArray(obj.skills)
      ? (obj.skills as Record<string, unknown>)
      : {};
  const rawSkills = Array.isArray(skillsObj.enabledBuiltins) ? skillsObj.enabledBuiltins : [];
  const enabledBuiltins: string[] = ['course_explainer_v1'];
  for (const s of rawSkills) {
    if (
      typeof s === 'string' &&
      (s === 'general_tutor_v1' || s === 'course_explainer_v1') &&
      !enabledBuiltins.includes(s)
    ) {
      enabledBuiltins.push(s);
    }
  }

  const rawV83Policy =
    obj.v83Policy && typeof obj.v83Policy === 'object' && !Array.isArray(obj.v83Policy)
      ? (obj.v83Policy as StudioConfigPayload['v83Policy'])
      : undefined;

  return {
    schemaVersion: 'ai-studio-config-v1',
    routing: {
      routineTutorEndpointId: primary,
      routineTutorBackupEndpointId: backup,
      ...(escalationPrimary !== null || routing.escalationTutorEndpointId !== undefined
        ? { escalationTutorEndpointId: escalationPrimary }
        : {}),
      ...(escalationBackup !== null || routing.escalationTutorBackupEndpointId !== undefined
        ? { escalationTutorBackupEndpointId: escalationBackup }
        : {}),
    },
    retrieval: {
      embeddingSpaceId: 'e5-small-v1',
      denseFallbackEnabled,
      rrfK,
      maxEvidenceSpans,
    },
    prompts: {
      courseExplainerVersion,
    },
    skills: {
      enabledBuiltins,
    },
    cachePolicy: {
      privateResponseCacheEnabled: false,
      retrievalEpochCacheEnabled,
    },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
    ...(rawV83Policy !== undefined ? { v83Policy: rawV83Policy } : {}),
  };
}

import { MVP_ROUTE_ENVELOPES } from './gateway-policy.ts';

export interface StudioEndpointSummary {
  readonly endpointId: string;
  readonly provider: string;
  readonly exactEndpointSlug?: string | null;
  readonly safetyRetention?: boolean | null;
  readonly modelRevision: string;
  readonly modality: string;
  readonly capabilityClass?: string;
  readonly region: string;
  readonly retentionPolicy: string;
  readonly privateDataApproved?: boolean;
  readonly maxRpm?: number;
  readonly maxTpm?: number;
  readonly maxConcurrency?: number;
  readonly capabilityProfile?: Readonly<Record<string, unknown>> | null;
  readonly qualificationReceiptId?: string | null;
  readonly qualificationExpiresAt?: string | null;
  readonly approvalStatus: string;
  readonly inputNanoUsdPerToken: number;
  readonly outputNanoUsdPerToken: number;
  readonly expiresAt: string;
}

export type PresetCategory = 'routine_tutor' | 'embedding';

export interface OpenRouterModelPreset {
  readonly label: string;
  readonly endpointId: string;
  readonly provider: string;
  readonly modelRevision: string;
  readonly modality: 'text' | 'vision' | 'embedding' | 'rerank' | 'stt';
  readonly capabilityClass: 'routine_tutor' | 'deep_tutor' | 'vision_tutor' | 'embedding' | 'rerank' | 'decision';
  readonly category: PresetCategory;
  readonly tierLabel: string;
  readonly summary: string;
  readonly inputNanoUsdPerToken: string;
  readonly outputNanoUsdPerToken: string;
  readonly region: string;
  readonly retentionPolicy: string;
  readonly recommendedRpm: string;
  readonly recommendedTpm: string;
  readonly recommendedConcurrency: string;
}

export const FORBIDDEN_OPENROUTER_MODEL_RE =
  /^(?:openrouter\/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)/i;

export const UPSTREAM_PROVIDER_SUGGESTIONS: readonly string[] = [
  'OpenAI',
  'Google',
  'Anthropic',
  'Mistral',
  'DeepInfra',
  'Together',
];

export const STANDARD_ROUTE_MAX_RESERVED_MICRO_USD = Number(
  MVP_ROUTE_ENVELOPES.standard.maxReservedMicroUsd,
);

/**
 * Curated pinned OpenRouter endpoints with explicit upstream ZDR hosts (sent as
 * `provider.order: [provider]` by `openrouter-gateway.ts`) and non-alias revisions.
 * Every `routine_tutor` preset fits safely beneath the MVP standard route cap (3,000 µUSD/turn).
 * Loading any preset in AI Studio always populates a safe Draft (`privateDataApproved: false`).
 */
export const OPENROUTER_MODEL_PRESETS: readonly OpenRouterModelPreset[] = [
  {
    label: 'Gemini 2.5 Flash',
    endpointId: 'openrouter-gemini-2-5-flash',
    provider: 'Google',
    modelRevision: 'google/gemini-2.5-flash-preview-05-20',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    category: 'routine_tutor',
    tierLabel: 'Fast · Low Cost',
    summary: 'Low-cost grounded tutor for routine course explanations and bilingual Q&A.',
    inputNanoUsdPerToken: '150',
    outputNanoUsdPerToken: '600',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    recommendedRpm: '60',
    recommendedTpm: '80000',
    recommendedConcurrency: '6',
  },
  {
    label: 'GPT-4.1 Mini',
    endpointId: 'openrouter-gpt-4-1-mini',
    provider: 'OpenAI',
    modelRevision: 'openai/gpt-4.1-mini-2025-04-14',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    category: 'routine_tutor',
    tierLabel: 'Balanced · JSON Strict',
    summary: 'Reliable structured-JSON citation adherence for primary or backup routine tutoring.',
    inputNanoUsdPerToken: '400',
    outputNanoUsdPerToken: '1600',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    recommendedRpm: '60',
    recommendedTpm: '60000',
    recommendedConcurrency: '4',
  },
  {
    label: 'Llama 3.3 70B Instruct',
    endpointId: 'openrouter-llama-3-3-70b',
    provider: 'Together',
    modelRevision: 'meta-llama/llama-3.3-70b-instruct',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    category: 'routine_tutor',
    tierLabel: 'High Clarity · Backup',
    summary: 'Strong multilingual open-weight fallback well within the 3,000 µUSD route cap.',
    inputNanoUsdPerToken: '230',
    outputNanoUsdPerToken: '400',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    recommendedRpm: '60',
    recommendedTpm: '80000',
    recommendedConcurrency: '6',
  },
  {
    label: 'Mistral Small 3.1 24B',
    endpointId: 'openrouter-mistral-small-3-1',
    provider: 'Mistral',
    modelRevision: 'mistralai/mistral-small-3.1-24b-instruct-2503',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    category: 'routine_tutor',
    tierLabel: 'EU Native · Ultra Low Cost',
    summary: 'French/multilingual EU-hosted routine tutor for high-volume course review.',
    inputNanoUsdPerToken: '100',
    outputNanoUsdPerToken: '300',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    recommendedRpm: '60',
    recommendedTpm: '80000',
    recommendedConcurrency: '6',
  },
  {
    label: 'DeepSeek V3 0324',
    endpointId: 'openrouter-deepseek-v3-0324',
    provider: 'DeepInfra',
    modelRevision: 'deepseek/deepseek-chat-v3-0324',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    category: 'routine_tutor',
    tierLabel: 'STEM · Math Strong',
    summary: 'Cost-efficient STEM & math explanation model via pinned ZDR upstream host.',
    inputNanoUsdPerToken: '280',
    outputNanoUsdPerToken: '880',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    recommendedRpm: '50',
    recommendedTpm: '60000',
    recommendedConcurrency: '4',
  },
  {
    label: 'Qwen3 Embedding 8B',
    endpointId: 'openrouter-qwen3-embed-8b',
    provider: 'DeepInfra',
    modelRevision: 'qwen/qwen3-embedding-8b',
    modality: 'embedding',
    capabilityClass: 'embedding',
    category: 'embedding',
    tierLabel: 'Embedding · Future Gate',
    summary: 'High-accuracy multilingual cloud embedder (registered only; MVP stays on local e5-small-v1).',
    inputNanoUsdPerToken: '10',
    outputNanoUsdPerToken: '0',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    recommendedRpm: '120',
    recommendedTpm: '250000',
    recommendedConcurrency: '8',
  },
];

export interface EndpointEligibilityResult {
  readonly eligible: boolean;
  readonly reasons: readonly string[];
  readonly warnings: readonly string[];
}

export interface EvaluatedRoutingEndpoint {
  readonly endpoint: StudioEndpointSummary;
  readonly eligibility: EndpointEligibilityResult;
  readonly estimatedTurnMicroUsd: number | null;
}

export interface PartitionedRoutingEndpoints {
  readonly eligiblePrimary: readonly EvaluatedRoutingEndpoint[];
  readonly ineligiblePrimary: readonly EvaluatedRoutingEndpoint[];
  readonly eligibleBackup: readonly EvaluatedRoutingEndpoint[];
  readonly ineligibleBackup: readonly EvaluatedRoutingEndpoint[];
}

export const TYPICAL_TUTOR_INPUT_TOKENS = 1800;
export const TYPICAL_TUTOR_OUTPUT_TOKENS = 450;

/**
 * Exact BigInt ceiling micro-USD estimate for one grounded tutor turn, matching
 * `computeReserveMicroUsd` ceiling semantics in `gateway-policy.ts`.
 * Returns `null` on invalid, negative, or non-safe-integer inputs.
 */
export function estimateTutorTurnCostMicroUsd(
  inputNanoUsdPerToken: number,
  outputNanoUsdPerToken: number,
  estInputTokens: number = TYPICAL_TUTOR_INPUT_TOKENS,
  estOutputTokens: number = TYPICAL_TUTOR_OUTPUT_TOKENS,
): number | null {
  if (
    !Number.isSafeInteger(inputNanoUsdPerToken) ||
    !Number.isSafeInteger(outputNanoUsdPerToken) ||
    !Number.isSafeInteger(estInputTokens) ||
    !Number.isSafeInteger(estOutputTokens) ||
    inputNanoUsdPerToken < 0 ||
    outputNanoUsdPerToken < 0 ||
    estInputTokens < 0 ||
    estOutputTokens < 0
  ) {
    return null;
  }
  const totalNano =
    BigInt(estInputTokens) * BigInt(inputNanoUsdPerToken) +
    BigInt(estOutputTokens) * BigInt(outputNanoUsdPerToken);
  const micro = totalNano === 0n ? 0n : (totalNano + 999n) / 1000n;
  const numeric = Number(micro);
  return Number.isSafeInteger(numeric) ? numeric : null;
}

/**
 * Formats estimated spend for 1,000 grounded tutor turns (1.8k in / 450 out each).
 */
export function formatCostPerThousandTurns(
  inputNanoUsdPerToken: number,
  outputNanoUsdPerToken: number,
): string {
  const perTurnMicro = estimateTutorTurnCostMicroUsd(inputNanoUsdPerToken, outputNanoUsdPerToken);
  if (perTurnMicro === null) return '—';
  const usdPerThousand = (perTurnMicro * 1000) / 1_000_000;
  if (!Number.isFinite(usdPerThousand) || usdPerThousand < 0) return '—';
  if (usdPerThousand === 0) return '$0.00 / 1k turns';
  return `~$${usdPerThousand.toFixed(usdPerThousand >= 1 ? 2 : 3)} / 1k turns`;
}

export function isEndpointExpired(endpoint: StudioEndpointSummary, nowIsoUtc: string): boolean {
  if (endpoint.approvalStatus === 'approval_expired') return true;
  const expMs = Date.parse(endpoint.expiresAt);
  const nowMs = Date.parse(nowIsoUtc);
  if (!Number.isFinite(expMs) || !Number.isFinite(nowMs)) return true;
  return expMs <= nowMs;
}

export function daysUntilExpiry(expiresAt: string, nowIsoUtc: string): number | null {
  const expMs = Date.parse(expiresAt);
  const nowMs = Date.parse(nowIsoUtc);
  if (!Number.isFinite(expMs) || !Number.isFinite(nowMs)) return null;
  return Math.floor((expMs - nowMs) / 86_400_000);
}

export function suggestUpstreamProviderForSlug(modelRevision: string): string | null {
  const lower = modelRevision.trim().toLowerCase();
  if (lower.startsWith('openai/')) return 'OpenAI';
  if (lower.startsWith('anthropic/')) return 'Anthropic';
  if (lower.startsWith('google/')) return 'Google';
  if (lower.startsWith('mistralai/') || lower.startsWith('mistral/')) return 'Mistral';
  if (lower.startsWith('deepseek/') || lower.startsWith('qwen/')) return 'DeepInfra';
  if (lower.startsWith('meta-llama/')) return 'Together';
  return null;
}

export function checkStandardRouteCapWarning(
  inputNanoUsdPerToken: number,
  outputNanoUsdPerToken: number,
): string | null {
  const perTurnMicro = estimateTutorTurnCostMicroUsd(inputNanoUsdPerToken, outputNanoUsdPerToken);
  if (perTurnMicro === null) return null;
  if (perTurnMicro > STANDARD_ROUTE_MAX_RESERVED_MICRO_USD) {
    return `Typical turn estimate ($${(perTurnMicro / 1_000_000).toFixed(6)}) exceeds the $${(
      STANDARD_ROUTE_MAX_RESERVED_MICRO_USD / 1_000_000
    ).toFixed(6)} standard route cap — runtime turns may be denied with route_cost_cap_exceeded.`;
  }
  return null;
}

/**
 * Mirrors SQL `course_ai.validate_studio_config_json(p_config, true)` and
 * `gateway-policy.ts` for the `routineTutorEndpointId` slot so admins know before saving
 * whether a model will pass validation and fit within runtime route cost envelopes.
 */
export function evaluatePrimaryRoutingEligibility(
  endpoint: StudioEndpointSummary,
  nowIsoUtc: string,
): EndpointEligibilityResult {
  const reasons: string[] = [];
  const warnings: string[] = [];

  if (endpoint.approvalStatus !== 'approved') {
    reasons.push(`Status is ${endpoint.approvalStatus} (must be approved with MFA)`);
  } else if (isEndpointExpired(endpoint, nowIsoUtc)) {
    reasons.push('Approval has expired');
  }

  if (endpoint.modality !== 'text') {
    reasons.push(`Modality is ${endpoint.modality} (tutor routing requires text)`);
  }

  if ((endpoint.capabilityClass ?? '') !== 'routine_tutor') {
    reasons.push(`Capability is ${endpoint.capabilityClass ?? 'unset'} (requires routine_tutor)`);
  }

  const validPricing =
    Number.isSafeInteger(endpoint.inputNanoUsdPerToken) &&
    Number.isSafeInteger(endpoint.outputNanoUsdPerToken) &&
    endpoint.inputNanoUsdPerToken >= 0 &&
    endpoint.outputNanoUsdPerToken >= 0 &&
    (endpoint.inputNanoUsdPerToken > 0 || endpoint.outputNanoUsdPerToken > 0);

  if (!validPricing) {
    reasons.push('Paid non-negative integer token pricing required');
  }

  if (FORBIDDEN_OPENROUTER_MODEL_RE.test(endpoint.modelRevision) || /\s/.test(endpoint.modelRevision)) {
    reasons.push('Model slug uses a forbidden OpenRouter alias or invalid whitespace');
  }

  if (validPricing && endpoint.modality === 'text') {
    const capWarning = checkStandardRouteCapWarning(
      endpoint.inputNanoUsdPerToken,
      endpoint.outputNanoUsdPerToken,
    );
    if (capWarning) warnings.push(capWarning);
  }

  if (endpoint.provider.trim().toLowerCase() === 'openrouter') {
    const suggested = suggestUpstreamProviderForSlug(endpoint.modelRevision);
    warnings.push(
      suggested
        ? `Provider is generic "openrouter" — pin upstream host (e.g. "${suggested}") for OpenRouter ZDR provider.order.`
        : 'Provider is generic "openrouter" — pin a concrete upstream ZDR host for OpenRouter provider.order.',
    );
  }

  if (!endpoint.modelRevision.includes('/')) {
    warnings.push('OpenRouter model slugs normally use vendor/model-revision format.');
  }

  const remainingDays = daysUntilExpiry(endpoint.expiresAt, nowIsoUtc);
  if (remainingDays !== null && remainingDays >= 0 && remainingDays <= 14 && endpoint.approvalStatus === 'approved') {
    warnings.push(`Approval expires in ${remainingDays} day${remainingDays === 1 ? '' : 's'}.`);
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    warnings,
  };
}

/**
 * Mirrors SQL `course_ai.validate_studio_config_json(p_config, true)` for
 * `routineTutorBackupEndpointId`, including the anti-downgrade parity guard.
 */
export function evaluateBackupRoutingEligibility(
  primary: StudioEndpointSummary,
  backup: StudioEndpointSummary,
  nowIsoUtc: string,
): EndpointEligibilityResult {
  const base = evaluatePrimaryRoutingEligibility(backup, nowIsoUtc);
  const reasons = [...base.reasons];

  if (backup.endpointId === primary.endpointId) {
    reasons.push('Backup must differ from primary endpoint');
  }
  if (backup.region !== primary.region) {
    reasons.push(`Region mismatch (${backup.region} vs primary ${primary.region})`);
  }
  if (backup.retentionPolicy !== primary.retentionPolicy) {
    reasons.push(`Retention mismatch (${backup.retentionPolicy} vs primary ${primary.retentionPolicy})`);
  }
  if ((backup.capabilityClass ?? '') !== (primary.capabilityClass ?? '')) {
    reasons.push(
      `Capability mismatch (${backup.capabilityClass ?? 'unset'} vs primary ${primary.capabilityClass ?? 'unset'})`,
    );
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    warnings: base.warnings,
  };
}

/**
 * Evaluates a backup endpoint against an optional selected primary ID & record.
 * Fails closed when `selectedPrimaryId` is set but unregistered so parity is never falsely reported.
 */
export function evaluateBackupSelectionEligibility(
  selectedPrimaryId: string | null,
  primaryEndpoint: StudioEndpointSummary | null,
  backupEndpoint: StudioEndpointSummary,
  nowIsoUtc: string,
): EndpointEligibilityResult {
  if (primaryEndpoint) {
    return evaluateBackupRoutingEligibility(primaryEndpoint, backupEndpoint, nowIsoUtc);
  }
  const base = evaluatePrimaryRoutingEligibility(backupEndpoint, nowIsoUtc);
  if (selectedPrimaryId) {
    return {
      eligible: false,
      reasons: [...base.reasons, 'Primary endpoint is not registered — parity cannot be verified'],
      warnings: base.warnings,
    };
  }
  return base;
}

function sortEvaluatedByCostAndId(
  a: EvaluatedRoutingEndpoint,
  b: EvaluatedRoutingEndpoint,
): number {
  const costA = a.estimatedTurnMicroUsd ?? Number.MAX_SAFE_INTEGER;
  const costB = b.estimatedTurnMicroUsd ?? Number.MAX_SAFE_INTEGER;
  if (costA !== costB) {
    return costA - costB;
  }
  return a.endpoint.endpointId.localeCompare(b.endpoint.endpointId);
}

export function partitionRoutingEndpoints(
  endpoints: readonly StudioEndpointSummary[],
  nowIsoUtc: string,
  selectedPrimaryId: string | null,
): PartitionedRoutingEndpoints {
  const eligiblePrimary: EvaluatedRoutingEndpoint[] = [];
  const ineligiblePrimary: EvaluatedRoutingEndpoint[] = [];

  for (const ep of endpoints) {
    const item: EvaluatedRoutingEndpoint = {
      endpoint: ep,
      eligibility: evaluatePrimaryRoutingEligibility(ep, nowIsoUtc),
      estimatedTurnMicroUsd: estimateTutorTurnCostMicroUsd(
        ep.inputNanoUsdPerToken,
        ep.outputNanoUsdPerToken,
      ),
    };
    if (item.eligibility.eligible) {
      eligiblePrimary.push(item);
    } else {
      ineligiblePrimary.push(item);
    }
  }

  eligiblePrimary.sort(sortEvaluatedByCostAndId);
  ineligiblePrimary.sort((a, b) => a.endpoint.endpointId.localeCompare(b.endpoint.endpointId));

  const eligibleBackup: EvaluatedRoutingEndpoint[] = [];
  const ineligibleBackup: EvaluatedRoutingEndpoint[] = [];
  const trimmedPrimaryId = selectedPrimaryId?.trim() || null;
  const primaryEp = trimmedPrimaryId
    ? endpoints.find(ep => ep.endpointId === trimmedPrimaryId) ?? null
    : null;

  for (const ep of endpoints) {
    if (trimmedPrimaryId && ep.endpointId === trimmedPrimaryId) continue;
    const eligibility = evaluateBackupSelectionEligibility(trimmedPrimaryId, primaryEp, ep, nowIsoUtc);
    const item: EvaluatedRoutingEndpoint = {
      endpoint: ep,
      eligibility,
      estimatedTurnMicroUsd: estimateTutorTurnCostMicroUsd(
        ep.inputNanoUsdPerToken,
        ep.outputNanoUsdPerToken,
      ),
    };
    if (item.eligibility.eligible) {
      eligibleBackup.push(item);
    } else {
      ineligibleBackup.push(item);
    }
  }

  eligibleBackup.sort(sortEvaluatedByCostAndId);
  ineligibleBackup.sort((a, b) => a.endpoint.endpointId.localeCompare(b.endpoint.endpointId));

  return {
    eligiblePrimary,
    ineligiblePrimary,
    eligibleBackup,
    ineligibleBackup,
  };
}

export type EndpointListStatusFilter = 'all' | 'routing_ready' | 'draft' | 'blocked';

export function filterRegisteredEndpoints(
  endpoints: readonly StudioEndpointSummary[],
  query: string,
  statusFilter: EndpointListStatusFilter,
  nowIsoUtc: string,
): readonly StudioEndpointSummary[] {
  const q = query.trim().toLowerCase();
  return endpoints.filter(ep => {
    if (statusFilter === 'routing_ready') {
      if (!evaluatePrimaryRoutingEligibility(ep, nowIsoUtc).eligible) return false;
    } else if (statusFilter === 'draft') {
      if (ep.approvalStatus !== 'draft') return false;
    } else if (statusFilter === 'blocked') {
      const blocked =
        ep.approvalStatus === 'revoked' ||
        ep.approvalStatus === 'quarantined' ||
        isEndpointExpired(ep, nowIsoUtc);
      if (!blocked) return false;
    }

    if (!q) return true;
    const haystack = [
      ep.endpointId,
      ep.provider,
      ep.modelRevision,
      ep.modality,
      ep.capabilityClass ?? '',
      ep.region,
      ep.approvalStatus,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

// ============================================================================
// Sprint 4 (T4.3 / F02, F65): Verified Late-2026 Candidate Model Templates,
// Role Metadata & Mandatory Verification Gate
// ============================================================================

export type V83ModelRole =
  | 'solver'
  | 'critic_v2'
  | 'visual_fidelity'
  | 'proof_reviewer_v3'
  | 'ocr'
  | 'embedding'
  | 'rerank'
  | 'classifier'
  | 'compactor';

export interface ModelVerificationRecord {
  readonly providerAvailabilityVerified: boolean;
  readonly exactRevisionVerified: boolean;
  readonly modalityVerified: boolean;
  readonly contextLimitsVerified: boolean;
  readonly zdrTermsVerified: boolean;
  readonly unitPricesVerified: boolean;
  readonly verifiedAtUtc: string | null;
  readonly expiresAtUtc: string | null;
}

export interface V83CandidateModelTemplate {
  readonly templateId: string;
  readonly label: string;
  readonly endpointId: string;
  readonly role: V83ModelRole;
  readonly provider: string;
  readonly providerOrg: string;
  readonly modelFamily: string;
  readonly failureDomain: string;
  readonly modelRevision: string;
  readonly modality: 'text' | 'vision' | 'embedding' | 'rerank' | 'stt';
  readonly capabilityClass: 'routine_tutor' | 'deep_tutor' | 'vision_tutor' | 'embedding' | 'rerank' | 'decision';
  readonly visionQualified: boolean;
  readonly reasoningCapTokens: number | null;
  readonly contextWindowTokens: number;
  readonly inputNanoUsdPerToken: number;
  readonly outputNanoUsdPerToken: number;
  readonly region: string;
  readonly retentionPolicy: string;
  readonly privateDataApproved: boolean;
  readonly selectable: boolean;
  readonly qualification: 'unverified_template' | 'pilot_only' | 'qualified';
  readonly verification: ModelVerificationRecord;
}

/**
 * Late-2026 candidate model templates grounded in Phase 0B + 0B-2 live OpenRouter ZDR study.
 * Every template starts `selectable: false` and `privateDataApproved: false` until Stage PBQ
 * and live availability/revision/modality/ZDR/pricing verification pass.
 */
export const V83_CANDIDATE_MODEL_TEMPLATES: readonly V83CandidateModelTemplate[] = Object.freeze([
  {
    templateId: 'v83-solver-qwen4-35b-a3b',
    label: 'Qwen4 35B A3B (Phase 0B Multimodal Solver Lead)',
    endpointId: 'openrouter-qwen4-35b-a3b-deepinfra',
    role: 'solver',
    provider: 'DeepInfra',
    providerOrg: 'Alibaba / Qwen',
    modelFamily: 'qwen4',
    failureDomain: 'deepinfra:qwen4',
    modelRevision: 'qwen/qwen4-35b-a3b-20261203',
    modality: 'vision',
    capabilityClass: 'vision_tutor',
    visionQualified: true,
    reasoningCapTokens: 3500,
    contextWindowTokens: 131072,
    inputNanoUsdPerToken: 150,
    outputNanoUsdPerToken: 600,
    region: 'global',
    retentionPolicy: 'zero_data_retention',
    privateDataApproved: false,
    selectable: false,
    qualification: 'pilot_only',
    verification: {
      providerAvailabilityVerified: true,
      exactRevisionVerified: true,
      modalityVerified: true,
      contextLimitsVerified: true,
      zdrTermsVerified: true,
      unitPricesVerified: true,
      verifiedAtUtc: '2026-12-16T03:00:00Z',
      expiresAtUtc: '2027-01-15T00:00:00Z',
    },
  },
  {
    templateId: 'v83-critic-deepseek-v4-1-flash',
    label: 'DeepSeek V4.1 Flash 1214 (Phase 0B Independent V2 + Visual Critic Lead)',
    endpointId: 'openrouter-deepseek-v4-1-flash-together',
    role: 'critic_v2',
    provider: 'Together',
    providerOrg: 'DeepSeek',
    modelFamily: 'deepseek-v4.1',
    failureDomain: 'together:deepseek-v4.1',
    modelRevision: 'deepseek/deepseek-v4.1-flash-20261214',
    modality: 'vision',
    capabilityClass: 'decision',
    visionQualified: true,
    reasoningCapTokens: 1800,
    contextWindowTokens: 131072,
    inputNanoUsdPerToken: 100,
    outputNanoUsdPerToken: 400,
    region: 'global',
    retentionPolicy: 'zero_data_retention',
    privateDataApproved: false,
    selectable: false,
    qualification: 'pilot_only',
    verification: {
      providerAvailabilityVerified: true,
      exactRevisionVerified: true,
      modalityVerified: true,
      contextLimitsVerified: true,
      zdrTermsVerified: true,
      unitPricesVerified: true,
      verifiedAtUtc: '2026-12-16T03:00:00Z',
      expiresAtUtc: '2027-01-15T00:00:00Z',
    },
  },
  {
    templateId: 'v83-visual-fidelity-deepseek-v4-1-flash',
    label: 'DeepSeek V4.1 Flash 1214 (Visual Crop Fidelity Role)',
    endpointId: 'openrouter-deepseek-v4-1-visual-together',
    role: 'visual_fidelity',
    provider: 'Together',
    providerOrg: 'DeepSeek',
    modelFamily: 'deepseek-v4.1',
    failureDomain: 'together:deepseek-v4.1',
    modelRevision: 'deepseek/deepseek-v4.1-flash-20261214',
    modality: 'vision',
    capabilityClass: 'decision',
    visionQualified: true,
    reasoningCapTokens: 1500,
    contextWindowTokens: 131072,
    inputNanoUsdPerToken: 100,
    outputNanoUsdPerToken: 400,
    region: 'global',
    retentionPolicy: 'zero_data_retention',
    privateDataApproved: false,
    selectable: false,
    qualification: 'pilot_only',
    verification: {
      providerAvailabilityVerified: true,
      exactRevisionVerified: true,
      modalityVerified: true,
      contextLimitsVerified: true,
      zdrTermsVerified: true,
      unitPricesVerified: true,
      verifiedAtUtc: '2026-12-16T03:00:00Z',
      expiresAtUtc: '2027-01-15T00:00:00Z',
    },
  },
  {
    templateId: 'v83-v3-gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen (Selective Frontier V3 Escalation)',
    endpointId: 'openrouter-gemini-4-hydrogen-google',
    role: 'proof_reviewer_v3',
    provider: 'Google',
    providerOrg: 'Google DeepMind',
    modelFamily: 'gemini-4',
    failureDomain: 'google:gemini-4',
    modelRevision: 'google/gemini-4-hydrogen-20261112',
    modality: 'vision',
    capabilityClass: 'deep_tutor',
    visionQualified: true,
    reasoningCapTokens: 4000,
    contextWindowTokens: 1000000,
    inputNanoUsdPerToken: 1500,
    outputNanoUsdPerToken: 7500,
    region: 'global',
    retentionPolicy: 'zero_data_retention',
    privateDataApproved: false,
    selectable: false,
    qualification: 'pilot_only',
    verification: {
      providerAvailabilityVerified: true,
      exactRevisionVerified: true,
      modalityVerified: true,
      contextLimitsVerified: true,
      zdrTermsVerified: true,
      unitPricesVerified: true,
      verifiedAtUtc: '2026-12-16T03:00:00Z',
      expiresAtUtc: '2027-01-15T00:00:00Z',
    },
  },
  {
    templateId: 'v83-embed-nemotron-3-5-1b',
    label: 'NVIDIA Nemotron 3.5 Embed 1B (2048d Visual Page Embedding Challenger)',
    endpointId: 'openrouter-nemotron-3-5-embed-1b-nvidia',
    role: 'embedding',
    provider: 'NVIDIA',
    providerOrg: 'NVIDIA',
    modelFamily: 'nemotron-3.5-embed',
    failureDomain: 'nvidia:nemotron-3.5-embed',
    modelRevision: 'nvidia/nemotron-3.5-embed-1b',
    modality: 'embedding',
    capabilityClass: 'embedding',
    visionQualified: true,
    reasoningCapTokens: null,
    contextWindowTokens: 32768,
    inputNanoUsdPerToken: 40,
    outputNanoUsdPerToken: 0,
    region: 'global',
    retentionPolicy: 'zero_data_retention',
    privateDataApproved: false,
    selectable: false,
    qualification: 'pilot_only',
    verification: {
      providerAvailabilityVerified: true,
      exactRevisionVerified: true,
      modalityVerified: true,
      contextLimitsVerified: true,
      zdrTermsVerified: true,
      unitPricesVerified: true,
      verifiedAtUtc: '2026-12-16T03:00:00Z',
      expiresAtUtc: '2027-01-15T00:00:00Z',
    },
  },
  {
    templateId: 'v83-unverified-template-placeholder',
    label: 'Unverified Candidate Template (Blocked Until Verified)',
    endpointId: 'openrouter-unverified-candidate',
    role: 'solver',
    provider: 'DeepInfra',
    providerOrg: 'Unknown',
    modelFamily: 'unverified-family',
    failureDomain: 'deepinfra:unverified',
    modelRevision: 'vendor/unverified-candidate-202612',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    visionQualified: false,
    reasoningCapTokens: null,
    contextWindowTokens: 32768,
    inputNanoUsdPerToken: 100,
    outputNanoUsdPerToken: 300,
    region: 'global',
    retentionPolicy: 'zero_data_retention',
    privateDataApproved: false,
    selectable: false,
    qualification: 'unverified_template',
    verification: {
      providerAvailabilityVerified: false,
      exactRevisionVerified: false,
      modalityVerified: false,
      contextLimitsVerified: false,
      zdrTermsVerified: false,
      unitPricesVerified: false,
      verifiedAtUtc: null,
      expiresAtUtc: null,
    },
  },
]);

export interface ModelVerificationGateResult {
  readonly selectable: boolean;
  readonly reasons: readonly string[];
}

/**
 * Mandatory verification gate before ANY candidate template can transition to `selectable: true` in Studio.
 */
export function evaluateModelVerificationGate(
  template: V83CandidateModelTemplate,
  nowIsoUtc: string,
  options: { readonly allowPilotOnly?: boolean; readonly observedServedRevision?: string | null } = {},
): ModelVerificationGateResult {
  const reasons: string[] = [];

  if (FORBIDDEN_OPENROUTER_MODEL_RE.test(template.modelRevision) || /\s/.test(template.modelRevision)) {
    reasons.push('forbidden_model_revision_slug');
  }
  if (!template.modelRevision.includes('/')) {
    reasons.push('unpinned_model_revision');
  }
  if (template.provider.trim().toLowerCase() === 'openrouter') {
    reasons.push('generic_openrouter_provider_forbidden');
  }
  if (!template.privateDataApproved) {
    reasons.push('private_data_not_approved');
  }
  if (template.retentionPolicy !== 'zero_data_retention' && template.retentionPolicy !== 'zdr') {
    reasons.push('zdr_retention_required');
  }
  const qualOk =
    template.qualification === 'qualified' ||
    (options.allowPilotOnly === true && template.qualification === 'pilot_only');
  if (!qualOk) {
    reasons.push(`qualification_not_met:${template.qualification}`);
  }

  const v = template.verification;
  if (!v.providerAvailabilityVerified) reasons.push('provider_availability_unverified');
  if (!v.exactRevisionVerified) reasons.push('exact_revision_unverified');
  if (!v.modalityVerified) reasons.push('modality_unverified');
  if (!v.contextLimitsVerified) reasons.push('context_limits_unverified');
  if (!v.zdrTermsVerified) reasons.push('zdr_terms_unverified');
  if (!v.unitPricesVerified) reasons.push('unit_prices_unverified');

  const nowMs = Date.parse(nowIsoUtc);
  const expMs = v.expiresAtUtc ? Date.parse(v.expiresAtUtc) : Number.NaN;
  if (!Number.isFinite(nowMs) || !Number.isFinite(expMs) || expMs <= nowMs) {
    reasons.push('verification_approval_expired');
  }

  const validPrices =
    Number.isSafeInteger(template.inputNanoUsdPerToken) &&
    Number.isSafeInteger(template.outputNanoUsdPerToken) &&
    template.inputNanoUsdPerToken >= 0 &&
    template.outputNanoUsdPerToken >= 0 &&
    (template.inputNanoUsdPerToken > 0 || template.outputNanoUsdPerToken > 0);
  if (!validPrices) {
    reasons.push('invalid_unit_prices');
  }

  if (
    options.observedServedRevision &&
    options.observedServedRevision.trim() !== template.modelRevision.trim()
  ) {
    reasons.push('unknown_served_alias_mismatch');
  }

  return { selectable: reasons.length === 0, reasons };
}

/**
 * Hard-blocks non-independent solver/critic endpoint pairings (same endpointId, same modelFamily,
 * same ZDR host/failureDomain, or missing vision qualification for visual routes).
 */
export function validateCriticEndpointPairing(
  solver: Pick<V83CandidateModelTemplate, 'endpointId' | 'modelFamily' | 'provider' | 'failureDomain'>,
  critic: Pick<V83CandidateModelTemplate, 'endpointId' | 'modelFamily' | 'provider' | 'failureDomain' | 'visionQualified'>,
  requiresVision: boolean,
): { readonly ok: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  const norm = (s: string) => s.trim().toLowerCase();
  if (norm(solver.endpointId) === norm(critic.endpointId)) {
    reasons.push('self_review_forbidden');
  }
  if (norm(solver.modelFamily) === norm(critic.modelFamily)) {
    reasons.push('shared_model_family_forbidden');
  }
  if (norm(solver.provider) === norm(critic.provider)) {
    reasons.push('shared_provider_host_forbidden');
  }
  if (norm(solver.failureDomain) === norm(critic.failureDomain)) {
    reasons.push('shared_failure_domain_forbidden');
  }
  if (requiresVision && !critic.visionQualified) {
    reasons.push('vision_qualification_required');
  }
  return { ok: reasons.length === 0, reasons };
}

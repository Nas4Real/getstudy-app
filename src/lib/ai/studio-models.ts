import { MVP_ROUTE_ENVELOPES } from './gateway-policy.ts';

export interface StudioEndpointSummary {
  readonly endpointId: string;
  readonly provider: string;
  readonly modelRevision: string;
  readonly modality: string;
  readonly capabilityClass?: string;
  readonly region: string;
  readonly retentionPolicy: string;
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
  /^(?:openrouter\/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended)(?::|$)/i;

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

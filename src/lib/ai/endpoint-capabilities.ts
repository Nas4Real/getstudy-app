/**
 * Endpoint Capability Registry, Exact-Slug OpenRouter ZDR Inspection & 3-Probe Qualification Matrix
 * (GetStudy Master Plan v4.2 — F04 / F11 / F15 / A02 / A08 / A14).
 *
 * Architectural boundaries:
 * - Distinct `provider` (OpenRouter response display name checked for `providerDrift`) vs
 *   `exactEndpointSlug` (OpenRouter `tag` passed in `provider.only`/`provider.order`).
 * - Never trusts browser-supplied capability profiles or digests; qualification runs are staged
 *   in server-owned `course_ai.endpoint_qualification_runs` and receipts minted exclusively by
 *   `service_role`.
 * - Conservative pricing rule: always select the maximum standard rate; never adopt flex or
 *   promotional discounts as ledger pricing.
 */

import type { EndpointApprovalRecord } from './gateway-policy.ts';

export type EndpointReasoningMode = 'none' | 'optional' | 'mandatory';
export type QualificationProbeKey = 'probe_1' | 'probe_2' | 'probe_3';
export type VerifiedZdrStatus = 'standard_zdr' | 'verified_zdr' | 'unknown';

export interface EndpointCapabilityProfile {
  readonly schemaVersion: 'endpoint-capability-v1';
  readonly strictJsonSchemaSupported: boolean;
  readonly temperatureSupported: boolean;
  readonly reasoningMode: EndpointReasoningMode;
  readonly reasoningEffortSupported: boolean;
  readonly minReasoningBudgetTokens: number;
  readonly maxOutputTokens: number;
  readonly maxInputContextTokens: number;
  readonly providerTimeoutMs: number;
  readonly measuredTokensPerSec: number | null;
}

export interface OpenRouterZdrCatalogEndpoint {
  readonly modelId: string;
  readonly providerName: string;
  readonly exactEndpointSlug: string;
  readonly serviceTier: string | null;
  readonly safetyRetention: boolean;
  readonly contextLength: number;
  readonly maxCompletionTokens: number | null;
  readonly inputNanoUsdPerToken: number;
  readonly outputNanoUsdPerToken: number;
  readonly supportedParameters: readonly string[];
  readonly supportsStructuredOutputs: boolean;
  readonly supportsTemperature: boolean;
  readonly supportsReasoning: boolean;
  readonly isFirstPartyOrHyperscaler: boolean;
  readonly status: number | null;
}

export interface QualificationProbeDefinition {
  readonly key: QualificationProbeKey;
  readonly label: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxOutputTokens: number;
  readonly useStrictSchema: boolean;
  readonly expectedLanguage: 'fr' | 'bilingual_ar_fr';
}

export interface QualificationProbeOutcome {
  readonly key: QualificationProbeKey;
  readonly passed: boolean;
  readonly attemptId: string | null;
  readonly receiptId: string | null;
  readonly latencyMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly tokensPerSec: number | null;
  readonly strictSchemaAccepted: boolean;
  readonly temperatureOmitted: boolean;
  readonly servedProvider: string | null;
  readonly servedModelRevision: string | null;
  readonly providerDrift: boolean;
  readonly modelRevisionDrift: boolean;
  readonly schemaOverheadTokens: number;
  readonly billedMicroUsd: number;
  readonly failureCode: string | null;
}

const EXACT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const FIRST_PARTY_OR_HYPERSCALER_SLUGS = new Set<string>([
  'openai',
  'azure',
  'anthropic',
  'google',
  'google-vertex',
  'google-vertex/global',
  'google-vertex/europe',
  'amazon-bedrock',
  'mistral',
  'mistral/zdr',
  'xai',
]);

export function isValidExactEndpointSlug(slug: unknown): slug is string {
  return (
    typeof slug === 'string' &&
    slug.length >= 1 &&
    slug.length <= 160 &&
    slug.trim() === slug &&
    EXACT_SLUG_RE.test(slug)
  );
}

export function isFirstPartyOrHyperscalerSlug(slug: string): boolean {
  const norm = slug.trim().toLowerCase();
  if (FIRST_PARTY_OR_HYPERSCALER_SLUGS.has(norm)) return true;
  return (
    norm.startsWith('azure/') ||
    norm.startsWith('google-vertex/') ||
    norm.startsWith('amazon-bedrock/') ||
    norm.startsWith('openai/') ||
    norm.startsWith('anthropic/') ||
    norm.startsWith('mistral/')
  );
}

/**
 * A14: Flags when a third-party ZDR primary endpoint is configured without a first-party or
 * hyperscaler backup endpoint.
 */
export function evaluateBackupResilience(
  primarySlug: string | null | undefined,
  backupSlug: string | null | undefined,
): { readonly resilient: boolean; readonly warning: string | null } {
  if (!primarySlug) return { resilient: true, warning: null };
  if (isFirstPartyOrHyperscalerSlug(primarySlug)) {
    return { resilient: true, warning: null };
  }
  if (backupSlug && isFirstPartyOrHyperscalerSlug(backupSlug)) {
    return { resilient: true, warning: null };
  }
  return {
    resilient: false,
    warning:
      'Third-party ZDR primary endpoint should be paired with a first-party or hyperscaler backup endpoint.',
  };
}

/**
 * Validates and normalizes an `EndpointCapabilityProfile` matching SQL's
 * `course_ai.validate_endpoint_capability_profile(jsonb)`.
 */
export function parseEndpointCapabilityProfile(raw: unknown): EndpointCapabilityProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== 'endpoint-capability-v1') return null;
  if (
    typeof r.strictJsonSchemaSupported !== 'boolean' ||
    typeof r.temperatureSupported !== 'boolean' ||
    typeof r.reasoningEffortSupported !== 'boolean'
  ) {
    return null;
  }
  if (r.reasoningMode !== 'none' && r.reasoningMode !== 'optional' && r.reasoningMode !== 'mandatory') {
    return null;
  }
  const minReasoning = r.minReasoningBudgetTokens;
  const maxOutput = r.maxOutputTokens;
  const maxInput = r.maxInputContextTokens;
  const timeoutMs = r.providerTimeoutMs;
  if (
    typeof minReasoning !== 'number' ||
    !Number.isSafeInteger(minReasoning) ||
    minReasoning < 0 ||
    minReasoning > 16384 ||
    typeof maxOutput !== 'number' ||
    !Number.isSafeInteger(maxOutput) ||
    maxOutput < 128 ||
    maxOutput > 8000 ||
    typeof maxInput !== 'number' ||
    !Number.isSafeInteger(maxInput) ||
    maxInput < 1024 ||
    maxInput > 2_000_000 ||
    typeof timeoutMs !== 'number' ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 2000 ||
    timeoutMs > 45000
  ) {
    return null;
  }
  let measuredTokensPerSec: number | null = null;
  if (r.measuredTokensPerSec !== null && r.measuredTokensPerSec !== undefined) {
    if (
      typeof r.measuredTokensPerSec !== 'number' ||
      !Number.isFinite(r.measuredTokensPerSec) ||
      r.measuredTokensPerSec <= 0 ||
      r.measuredTokensPerSec > 100_000
    ) {
      return null;
    }
    measuredTokensPerSec = r.measuredTokensPerSec;
  }
  return Object.freeze({
    schemaVersion: 'endpoint-capability-v1',
    strictJsonSchemaSupported: r.strictJsonSchemaSupported,
    temperatureSupported: r.temperatureSupported,
    reasoningMode: r.reasoningMode,
    reasoningEffortSupported: r.reasoningEffortSupported,
    minReasoningBudgetTokens: minReasoning,
    maxOutputTokens: maxOutput,
    maxInputContextTokens: maxInput,
    providerTimeoutMs: timeoutMs,
    measuredTokensPerSec,
  });
}

/**
 * A08: Resolves the exact routing tag sent to OpenRouter `provider.only`/`provider.order`.
 * Uses `exactEndpointSlug` when qualified/configured; falls back to `provider` display name
 * for legacy rows while preserving `provider` for `parsed.provider` drift checks.
 */
export function resolveOpenRouterRoutingSlug(
  endpoint: Pick<EndpointApprovalRecord, 'provider' | 'exactEndpointSlug'>,
): string {
  if (isValidExactEndpointSlug(endpoint.exactEndpointSlug)) {
    return endpoint.exactEndpointSlug;
  }
  return endpoint.provider;
}

/**
 * Converts a USD-per-token decimal string/number from OpenRouter's catalog into conservative
 * integer nano-USD per token (`Math.ceil(usdPerToken * 1e9)`).
 */
export function usdPerTokenToNanoUsdCeiling(raw: unknown): number | null {
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    num = Number(raw.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(num) || num < 0) return null;
  const nano = Math.ceil(num * 1_000_000_000 - 1e-9);
  return Number.isSafeInteger(nano) && nano >= 0 ? nano : null;
}

/**
 * Parses OpenRouter's `/api/v1/endpoints/zdr` payload for a target `modelRevision`, extracting
 * exact `tag` slugs, `service_tier`, `safety_retention`, parameters, and conservative max
 * standard pricing (excluding flex/promo-only tiers and zero-priced endpoints).
 */
export function parseOpenRouterZdrCatalog(
  rawCatalog: unknown,
  targetModelRevision: string,
): readonly OpenRouterZdrCatalogEndpoint[] {
  const cleanModel = targetModelRevision.trim().toLowerCase();
  if (!cleanModel || !rawCatalog || typeof rawCatalog !== 'object') return [];
  const data = (rawCatalog as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];

  const matches: OpenRouterZdrCatalogEndpoint[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const ep = item as Record<string, unknown>;
    const modelId =
      typeof ep.model_id === 'string'
        ? ep.model_id.trim()
        : typeof ep.name === 'string' && ep.name.includes('|')
          ? ep.name.split('|')[1]?.trim() ?? ''
          : '';
    if (modelId.toLowerCase() !== cleanModel) continue;

    const providerName = typeof ep.provider_name === 'string' ? ep.provider_name.trim() : '';
    const exactSlug = typeof ep.tag === 'string' ? ep.tag.trim() : '';
    if (!providerName || !isValidExactEndpointSlug(exactSlug)) continue;

    const serviceTier =
      typeof ep.service_tier === 'string' && ep.service_tier.trim().length > 0
        ? ep.service_tier.trim().toLowerCase()
        : null;
    // Conservative standard pricing: exclude flex/batch/promo-only discounted endpoints
    if (serviceTier === 'flex' || serviceTier === 'batch') continue;

    const pricing = ep.pricing && typeof ep.pricing === 'object' ? (ep.pricing as Record<string, unknown>) : null;
    const inputNano = usdPerTokenToNanoUsdCeiling(pricing?.prompt);
    const outputNano = usdPerTokenToNanoUsdCeiling(pricing?.completion);
    if (inputNano === null || outputNano === null || (inputNano === 0 && outputNano === 0)) continue;

    const supportedParameters = Array.isArray(ep.supported_parameters)
      ? ep.supported_parameters.filter((p): p is string => typeof p === 'string')
      : [];
    const paramSet = new Set(supportedParameters.map((p) => p.toLowerCase()));
    const contextLength =
      typeof ep.context_length === 'number' && Number.isSafeInteger(ep.context_length) && ep.context_length > 0
        ? ep.context_length
        : 32_768;
    const maxCompletionTokens =
      typeof ep.max_completion_tokens === 'number' &&
      Number.isSafeInteger(ep.max_completion_tokens) &&
      ep.max_completion_tokens > 0
        ? ep.max_completion_tokens
        : null;
    const safetyRetention = ep.safety_retention === true;
    const status = typeof ep.status === 'number' && Number.isSafeInteger(ep.status) ? ep.status : null;

    matches.push(
      Object.freeze({
        modelId,
        providerName,
        exactEndpointSlug: exactSlug,
        serviceTier,
        safetyRetention,
        contextLength,
        maxCompletionTokens,
        inputNanoUsdPerToken: inputNano,
        outputNanoUsdPerToken: outputNano,
        supportedParameters: Object.freeze(supportedParameters),
        supportsStructuredOutputs: paramSet.has('structured_outputs'),
        supportsTemperature: paramSet.has('temperature'),
        supportsReasoning: paramSet.has('reasoning') || paramSet.has('include_reasoning'),
        isFirstPartyOrHyperscaler: isFirstPartyOrHyperscalerSlug(exactSlug),
        status,
      }),
    );
  }

  // Sort clean ZDR (`safetyRetention: false`) first, then first-party/hyperscaler, then lowest blended cost
  return matches.sort((a, b) => {
    if (a.safetyRetention !== b.safetyRetention) return a.safetyRetention ? 1 : -1;
    if (a.isFirstPartyOrHyperscaler !== b.isFirstPartyOrHyperscaler) {
      return a.isFirstPartyOrHyperscaler ? -1 : 1;
    }
    const costA = a.inputNanoUsdPerToken * 3 + a.outputNanoUsdPerToken;
    const costB = b.inputNanoUsdPerToken * 3 + b.outputNanoUsdPerToken;
    return costA - costB;
  });
}

/**
 * 3-Probe High-Signal Qualification Matrix (F15 & A02):
 * Each probe is synthetic (zero private student data), atomically reserved under `admin_probe`
 * (<= $0.03 per probe), and tests a distinct production failure mode.
 */
export const QUALIFICATION_PROBES: Readonly<Record<QualificationProbeKey, QualificationProbeDefinition>> =
  Object.freeze({
    probe_1: Object.freeze({
      key: 'probe_1',
      label: 'Strict JSON schema + representative course context',
      systemPrompt:
        'You are a concise STEM tutor. Reply strictly as valid JSON matching getstudy_tutor_answer_v1. Respond in French. Use provenance "source" and cite exact quotes from the provided excerpt.',
      userPrompt:
        'EXTRAIT [span_id="qual-p1"]: "Chapitre 5 — Les pointeurs. Une variable normale contient une valeur (ex: int x = 8 à l\'adresse 1008). Un pointeur int *p = &x stocke l\'adresse mémoire 1008 de x. L\'opérateur & récupère l\'adresse, et *p accède à la valeur pointée (8)."\n\nQuestion : Explique brièvement la différence entre p et *p en C avec un petit tableau récapitulatif.',
      maxOutputTokens: 550,
      useStrictSchema: true,
      expectedLanguage: 'fr',
    }),
    probe_2: Object.freeze({
      key: 'probe_2',
      label: 'Reasoning equation + throughput measurement',
      systemPrompt:
        'You are a rigorous mathematics tutor. Reply strictly as valid JSON matching getstudy_tutor_answer_v1 with provenance "general" and empty citations []. Respond in French.',
      userPrompt:
        'Résous dans R l\'équation différentielle y\' - 2y = 4 avec la condition initiale y(0) = 1. Donne la méthode étape par étape, la formule finale en LaTeX et une vérification rapide.',
      maxOutputTokens: 900,
      useStrictSchema: true,
      expectedLanguage: 'fr',
    }),
    probe_3: Object.freeze({
      key: 'probe_3',
      label: 'Bilingual Arabic / French strict-schema formatting',
      systemPrompt:
        'You are a concise STEM tutor. Reply strictly as valid JSON matching getstudy_tutor_answer_v1 with provenance "general" and empty citations []. Follow the student language instruction strictly.',
      userPrompt:
        'اشرح قانون أوم باختصار بالعربية مع الصيغة الرياضية U = R * I ومثال رقمي واحد بسيط.',
      maxOutputTokens: 550,
      useStrictSchema: true,
      expectedLanguage: 'bilingual_ar_fr',
    }),
  });

/**
 * Derives a conservative, empirically calibrated `EndpointCapabilityProfile` from the 3
 * server-verified probe outcomes (F13 / F15).
 */
export function buildCapabilityProfileFromProbes(input: {
  readonly probe1: QualificationProbeOutcome;
  readonly probe2: QualificationProbeOutcome;
  readonly probe3: QualificationProbeOutcome;
  readonly supportsTemperature: boolean;
  readonly supportsReasoningEffort: boolean;
  readonly contextLength: number;
}): EndpointCapabilityProfile {
  const outcomes = [input.probe1, input.probe2, input.probe3];
  const strictJsonSchemaSupported = outcomes.every((p) => p.strictSchemaAccepted);
  const temperatureSupported = input.supportsTemperature && outcomes.every((p) => !p.temperatureOmitted);

  const maxReasoningSeen = Math.max(0, ...outcomes.map((p) => p.reasoningTokens));
  const reasoningMode: EndpointReasoningMode =
    maxReasoningSeen > 0
      ? 'mandatory'
      : input.supportsReasoningEffort
        ? 'optional'
        : 'none';
  const minReasoningBudgetTokens =
    reasoningMode === 'none' ? 0 : Math.min(2048, Math.max(1024, maxReasoningSeen));

  const tpsValues = outcomes
    .map((p) => p.tokensPerSec)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const measuredTokensPerSec =
    tpsValues.length > 0
      ? Math.max(
          1,
          Math.round((Math.min(...tpsValues) + tpsValues.reduce((a, b) => a + b, 0) / tpsValues.length) / 2),
        )
      : null;

  // Empirically bound provider timeout & output token ceiling so p95 stays safely inside 26s envelope.
  const providerTimeoutMs = reasoningMode === 'none' ? 18_000 : 22_000;
  let maxOutputTokens = reasoningMode === 'none' ? 1_400 : 2_000;
  if (measuredTokensPerSec !== null) {
    const usableSec = Math.max(4, (providerTimeoutMs - 3_000) / 1000);
    const empiricalCap = Math.floor(usableSec * measuredTokensPerSec * 0.8);
    maxOutputTokens = Math.max(512, Math.min(maxOutputTokens, empiricalCap));
  }

  return Object.freeze({
    schemaVersion: 'endpoint-capability-v1',
    strictJsonSchemaSupported,
    temperatureSupported,
    reasoningMode,
    reasoningEffortSupported: input.supportsReasoningEffort,
    minReasoningBudgetTokens,
    maxOutputTokens,
    maxInputContextTokens: Math.max(4096, Math.min(2_000_000, Math.floor(input.contextLength))),
    providerTimeoutMs,
    measuredTokensPerSec,
  });
}

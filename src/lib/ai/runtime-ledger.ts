import type { EndpointApprovalRecord } from './gateway-policy.ts';
import type {
  LedgerPort,
  LedgerReserveInput,
  LedgerSettleInput,
} from './openrouter-gateway.ts';

export interface ServiceRoleRpcClient {
  rpc(
    fn: string,
    args?: Record<string, unknown>,
  ): Promise<{ readonly data: unknown; readonly error: { readonly message?: string } | null }>;
}

export interface ActiveRoutingBudgetState {
  readonly periodKey: string;
  readonly policyConfigured: boolean;
  readonly accountPaused: boolean;
  readonly remainingBudgetMicroUsd: bigint;
}

export interface ActiveRoutingState {
  readonly environment: 'local' | 'staging' | 'production';
  readonly generation: number;
  readonly activeRevisionId: string | null;
  readonly configSha256: string | null;
  readonly configJson: unknown;
  readonly reviewCurrent: boolean;
  readonly configValid: boolean;
  readonly emergencyControls: {
    readonly globalAiDisabled: boolean;
    readonly externalInferenceDisabled: boolean;
    readonly ingestionDisabled: boolean;
  };
  readonly primaryEndpoint: EndpointApprovalRecord | null;
  readonly backupEndpoint: EndpointApprovalRecord | null;
  readonly budget: ActiveRoutingBudgetState;
}

const ALLOWED_ENVIRONMENTS = new Set<string>(['local', 'staging', 'production']);
const ALLOWED_MODALITIES = new Set<string>(['text', 'vision', 'embedding', 'rerank', 'stt']);
const ALLOWED_CAPABILITIES = new Set<string>([
  'routine_tutor',
  'deep_tutor',
  'vision_tutor',
  'embedding',
  'rerank',
  'decision',
]);
const ALLOWED_APPROVAL_STATUSES = new Set<string>(['draft', 'approved', 'revoked', 'quarantined']);
const NON_NEG_INT_STR_RE = /^(?:0|[1-9][0-9]*)$/;

export function parseNonNegBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : null;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!NON_NEG_INT_STR_RE.test(trimmed)) return null;
    try {
      return BigInt(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

function parseNonNegSafeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && NON_NEG_INT_STR_RE.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

export function parseEndpointApprovalRecord(raw: unknown): EndpointApprovalRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const inputPrice = parseNonNegSafeInt(r.inputNanoUsdPerToken);
  const outputPrice = parseNonNegSafeInt(r.outputNanoUsdPerToken);
  const maxRpm = parseNonNegSafeInt(r.maxRpm);
  const maxTpm = parseNonNegSafeInt(r.maxTpm);
  const maxConcurrency = parseNonNegSafeInt(r.maxConcurrency);

  if (
    typeof r.endpointId !== 'string' ||
    typeof r.provider !== 'string' ||
    typeof r.modelRevision !== 'string' ||
    typeof r.modality !== 'string' ||
    !ALLOWED_MODALITIES.has(r.modality) ||
    typeof r.capabilityClass !== 'string' ||
    !ALLOWED_CAPABILITIES.has(r.capabilityClass) ||
    typeof r.region !== 'string' ||
    typeof r.retentionPolicy !== 'string' ||
    typeof r.zdrEnforced !== 'boolean' ||
    typeof r.allowDataCollection !== 'boolean' ||
    typeof r.privateDataApproved !== 'boolean' ||
    inputPrice === null ||
    outputPrice === null ||
    maxRpm === null ||
    maxTpm === null ||
    maxConcurrency === null ||
    typeof r.approvalStatus !== 'string' ||
    !ALLOWED_APPROVAL_STATUSES.has(r.approvalStatus) ||
    typeof r.expiresAt !== 'string'
  ) {
    return null;
  }

  return {
    endpointId: r.endpointId,
    provider: r.provider,
    modelRevision: r.modelRevision,
    modality: r.modality as EndpointApprovalRecord['modality'],
    capabilityClass: r.capabilityClass as EndpointApprovalRecord['capabilityClass'],
    region: r.region,
    retentionPolicy: r.retentionPolicy,
    zdrEnforced: r.zdrEnforced,
    allowDataCollection: r.allowDataCollection,
    privateDataApproved: r.privateDataApproved,
    inputNanoUsdPerToken: inputPrice,
    outputNanoUsdPerToken: outputPrice,
    maxRpm,
    maxTpm,
    maxConcurrency,
    approvalStatus: r.approvalStatus as EndpointApprovalRecord['approvalStatus'],
    expiresAt: r.expiresAt,
  };
}

export function parseActiveRoutingState(raw: unknown): ActiveRoutingState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.error === 'string') return null;
  if (typeof r.environment !== 'string' || !ALLOWED_ENVIRONMENTS.has(r.environment)) return null;
  const generation = parseNonNegSafeInt(r.generation);
  if (generation === null) return null;
  if (typeof r.reviewCurrent !== 'boolean' || typeof r.configValid !== 'boolean') return null;

  const controls = r.emergencyControls;
  if (!controls || typeof controls !== 'object' || Array.isArray(controls)) return null;
  const c = controls as Record<string, unknown>;
  if (
    typeof c.globalAiDisabled !== 'boolean' ||
    typeof c.externalInferenceDisabled !== 'boolean' ||
    typeof c.ingestionDisabled !== 'boolean'
  ) {
    return null;
  }

  const budget = r.budget;
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) return null;
  const b = budget as Record<string, unknown>;
  const remaining = parseNonNegBigInt(b.remainingBudgetMicroUsd);
  if (
    typeof b.periodKey !== 'string' ||
    typeof b.policyConfigured !== 'boolean' ||
    typeof b.accountPaused !== 'boolean' ||
    remaining === null
  ) {
    return null;
  }

  const primaryEndpoint =
    r.primaryEndpoint === null || r.primaryEndpoint === undefined
      ? null
      : parseEndpointApprovalRecord(r.primaryEndpoint);
  const backupEndpoint =
    r.backupEndpoint === null || r.backupEndpoint === undefined
      ? null
      : parseEndpointApprovalRecord(r.backupEndpoint);

  if (r.primaryEndpoint !== null && r.primaryEndpoint !== undefined && primaryEndpoint === null) {
    return null;
  }
  if (r.backupEndpoint !== null && r.backupEndpoint !== undefined && backupEndpoint === null) {
    return null;
  }

  return {
    environment: r.environment as ActiveRoutingState['environment'],
    generation,
    activeRevisionId: typeof r.activeRevisionId === 'string' ? r.activeRevisionId : null,
    configSha256: typeof r.configSha256 === 'string' ? r.configSha256 : null,
    configJson: r.configJson ?? null,
    reviewCurrent: r.reviewCurrent,
    configValid: r.configValid,
    emergencyControls: {
      globalAiDisabled: c.globalAiDisabled,
      externalInferenceDisabled: c.externalInferenceDisabled,
      ingestionDisabled: c.ingestionDisabled,
    },
    primaryEndpoint,
    backupEndpoint,
    budget: {
      periodKey: b.periodKey,
      policyConfigured: b.policyConfigured,
      accountPaused: b.accountPaused,
      remainingBudgetMicroUsd: remaining,
    },
  };
}

/**
 * Loads live published routing state via `service_role` RPC `course_ai.get_active_routing_state`.
 * Fails closed to `null` on RPC errors or malformed responses.
 */
export async function loadActiveRoutingState(
  client: ServiceRoleRpcClient,
  options: {
    readonly environment?: 'local' | 'staging' | 'production';
    readonly userId?: string | null;
    readonly periodKey?: string | null;
  } = {},
): Promise<ActiveRoutingState | null> {
  try {
    const { data, error } = await client.rpc('get_active_routing_state', {
      p_environment: options.environment ?? 'local',
      p_user_id: options.userId ?? null,
      p_period_key: options.periodKey ?? null,
    });
    if (error || !data) return null;
    return parseActiveRoutingState(data);
  } catch {
    return null;
  }
}

/**
 * Service-role `LedgerPort` adapter backed by PostgreSQL `course_ai.{reserve_attempt,claim_dispatch,settle_attempt}`.
 * Expects a `service_role` client scoped to schema `course_ai`.
 */
export function createCourseAiLedgerPort(client: ServiceRoleRpcClient): LedgerPort {
  return {
    async reserve(input: LedgerReserveInput) {
      try {
        const { data, error } = await client.rpc('reserve_attempt', {
          p_user_id: input.userId,
          p_run_id: input.runId,
          p_job_id: input.jobId,
          p_endpoint_id: input.endpointId,
          p_capability: input.capability,
          p_quota_group: input.quotaGroup,
          p_period_key: input.periodKey,
          p_payload_sha256: input.payloadSha256,
          p_idempotency_key: input.idempotencyKey,
          p_est_input_tokens: input.estInputTokens,
          p_est_output_tokens: input.estOutputTokens,
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
          return { error: 'ledger_unavailable' };
        }
        const r = data as Record<string, unknown>;
        if (typeof r.error === 'string') return { error: r.error };
        if (typeof r.attemptId !== 'string' || r.attemptId.trim().length === 0) {
          return { error: 'invalid_ledger_response' };
        }
        let reservedMicroUsd: bigint | undefined = undefined;
        if (r.reservedMicroUsd !== undefined && r.reservedMicroUsd !== null) {
          const parsedReserve = parseNonNegBigInt(r.reservedMicroUsd);
          if (parsedReserve === null) {
            return { error: 'invalid_ledger_response' };
          }
          reservedMicroUsd = parsedReserve;
        }
        return { attemptId: r.attemptId, reservedMicroUsd };
      } catch {
        return { error: 'ledger_unavailable' };
      }
    },

    async claim(attemptId: string, userId: string) {
      try {
        const { data, error } = await client.rpc('claim_dispatch', {
          p_attempt_id: attemptId,
          p_user_id: userId,
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
          return { error: 'ledger_unavailable' };
        }
        const r = data as Record<string, unknown>;
        if (typeof r.error === 'string') return { error: r.error };
        if (typeof r.attemptId !== 'string' || typeof r.state !== 'string') {
          return { error: 'invalid_ledger_response' };
        }
        return { attemptId: r.attemptId, state: r.state };
      } catch {
        return { error: 'ledger_unavailable' };
      }
    },

    async settle(input: LedgerSettleInput) {
      try {
        const hasTelemetry =
          input.reportedMicroUsd !== undefined ||
          input.servedModelRevision !== undefined ||
          input.cachedInputTokens !== undefined ||
          input.reasoningOutputTokens !== undefined;
        const { data, error } = await client.rpc('settle_attempt', {
          p_attempt_id: input.attemptId,
          p_receipt_id: input.receiptId,
          p_input_tokens: input.inputTokens,
          p_output_tokens: input.outputTokens,
          p_outcome: input.outcome,
          p_http_status: input.httpStatus,
          p_retry_after_sec: input.retryAfterSec,
          ...(hasTelemetry
            ? {
                p_reported_micro_usd:
                  input.reportedMicroUsd !== undefined && input.reportedMicroUsd !== null
                    ? input.reportedMicroUsd.toString()
                    : null,
                p_served_model_revision: input.servedModelRevision ?? null,
                p_cached_input_tokens: input.cachedInputTokens ?? null,
                p_reasoning_output_tokens: input.reasoningOutputTokens ?? null,
              }
            : {}),
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
          return { error: 'ledger_unavailable' };
        }
        const r = data as Record<string, unknown>;
        if (typeof r.error === 'string') return { error: r.error };
        if (
          typeof r.attemptId !== 'string' ||
          r.attemptId.trim().length === 0 ||
          typeof r.state !== 'string' ||
          r.state.trim().length === 0
        ) {
          return { error: 'invalid_ledger_response' };
        }
        let settledMicroUsd: bigint | undefined = undefined;
        if (r.settledMicroUsd !== undefined && r.settledMicroUsd !== null) {
          const parsedSettled = parseNonNegBigInt(r.settledMicroUsd);
          if (parsedSettled === null) {
            return { error: 'invalid_ledger_response' };
          }
          settledMicroUsd = parsedSettled;
        }
        return {
          attemptId: r.attemptId,
          state: r.state,
          settledMicroUsd,
          backupAuthorized: r.backupAuthorized === true,
        };
      } catch {
        return { error: 'ledger_unavailable' };
      }
    },
  };
}

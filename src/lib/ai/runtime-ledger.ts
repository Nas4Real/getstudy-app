import type { EndpointApprovalRecord } from './gateway-policy.ts';
import {
  isValidExactEndpointSlug,
  parseEndpointCapabilityProfile,
} from './endpoint-capabilities.ts';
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
  readonly dailyProbeCapMicroUsd?: bigint;
}

export type AiReleasePosture = 'NO_GO' | 'CANARY' | 'GO';

export interface ActiveRoutingState {
  readonly environment: 'local' | 'staging' | 'production';
  readonly generation: number;
  readonly activeRevisionId: string | null;
  readonly configSha256: string | null;
  readonly configJson: unknown;
  readonly activeProfile?: 'lean' | 'affordable' | 'premium' | 'adaptive' | 'custom' | null;
  readonly reviewCurrent: boolean;
  readonly configValid: boolean;
  readonly releasePosture?: AiReleasePosture;
  readonly canaryEligible?: boolean;
  readonly emergencyControls: {
    readonly globalAiDisabled: boolean;
    readonly externalInferenceDisabled: boolean;
    readonly ingestionDisabled: boolean;
  };
  readonly primaryEndpoint: EndpointApprovalRecord | null;
  readonly backupEndpoint: EndpointApprovalRecord | null;
  readonly escalationEndpoint?: EndpointApprovalRecord | null;
  readonly escalationBackupEndpoint?: EndpointApprovalRecord | null;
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

  const exactEndpointSlug = isValidExactEndpointSlug(r.exactEndpointSlug)
    ? r.exactEndpointSlug
    : r.exactEndpointSlug === null
      ? null
      : undefined;
  const safetyRetention =
    typeof r.safetyRetention === 'boolean'
      ? r.safetyRetention
      : r.safetyRetention === null
        ? null
        : undefined;
  const capabilityProfile =
    r.capabilityProfile === null
      ? null
      : r.capabilityProfile !== undefined
        ? parseEndpointCapabilityProfile(r.capabilityProfile)
        : undefined;
  const qualificationReceiptId =
    typeof r.qualificationReceiptId === 'string' && r.qualificationReceiptId.trim().length > 0
      ? r.qualificationReceiptId.trim()
      : r.qualificationReceiptId === null
        ? null
        : undefined;
  const qualificationExpiresAt =
    typeof r.qualificationExpiresAt === 'string' && r.qualificationExpiresAt.trim().length > 0
      ? r.qualificationExpiresAt.trim()
      : r.qualificationExpiresAt === null
        ? null
        : undefined;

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
    ...(exactEndpointSlug !== undefined ? { exactEndpointSlug } : {}),
    ...(safetyRetention !== undefined ? { safetyRetention } : {}),
    ...(capabilityProfile !== undefined ? { capabilityProfile } : {}),
    ...(qualificationReceiptId !== undefined ? { qualificationReceiptId } : {}),
    ...(qualificationExpiresAt !== undefined ? { qualificationExpiresAt } : {}),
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
  const escalationEndpoint =
    r.escalationEndpoint === null || r.escalationEndpoint === undefined
      ? null
      : parseEndpointApprovalRecord(r.escalationEndpoint);
  const escalationBackupEndpoint =
    r.escalationBackupEndpoint === null || r.escalationBackupEndpoint === undefined
      ? null
      : parseEndpointApprovalRecord(r.escalationBackupEndpoint);

  if (r.primaryEndpoint !== null && r.primaryEndpoint !== undefined && primaryEndpoint === null) {
    return null;
  }
  if (r.backupEndpoint !== null && r.backupEndpoint !== undefined && backupEndpoint === null) {
    return null;
  }
  if (r.escalationEndpoint !== null && r.escalationEndpoint !== undefined && escalationEndpoint === null) {
    return null;
  }
  if (
    r.escalationBackupEndpoint !== null &&
    r.escalationBackupEndpoint !== undefined &&
    escalationBackupEndpoint === null
  ) {
    return null;
  }

  const rawProfile = r.activeProfile;
  const activeProfile =
    rawProfile === 'lean' ||
    rawProfile === 'affordable' ||
    rawProfile === 'premium' ||
    rawProfile === 'adaptive' ||
    rawProfile === 'custom'
      ? rawProfile
      : rawProfile === null
        ? null
        : undefined;
  const dailyProbeCap =
    b.dailyProbeCapMicroUsd !== undefined && b.dailyProbeCapMicroUsd !== null
      ? parseNonNegBigInt(b.dailyProbeCapMicroUsd)
      : undefined;

  const rawPosture = r.releasePosture;
  let releasePosture: AiReleasePosture | undefined;
  if (rawPosture !== undefined) {
    if (rawPosture !== 'NO_GO' && rawPosture !== 'CANARY' && rawPosture !== 'GO') {
      return null;
    }
    releasePosture = rawPosture;
  }
  const canaryEligible = typeof r.canaryEligible === 'boolean' ? r.canaryEligible : undefined;

  return {
    environment: r.environment as ActiveRoutingState['environment'],
    generation,
    activeRevisionId: typeof r.activeRevisionId === 'string' ? r.activeRevisionId : null,
    configSha256: typeof r.configSha256 === 'string' ? r.configSha256 : null,
    configJson: r.configJson ?? null,
    ...(activeProfile !== undefined ? { activeProfile } : {}),
    reviewCurrent: r.reviewCurrent,
    configValid: r.configValid,
    ...(releasePosture !== undefined ? { releasePosture } : {}),
    ...(canaryEligible !== undefined ? { canaryEligible } : {}),
    emergencyControls: {
      globalAiDisabled: c.globalAiDisabled,
      externalInferenceDisabled: c.externalInferenceDisabled,
      ingestionDisabled: c.ingestionDisabled,
    },
    primaryEndpoint,
    backupEndpoint,
    ...(r.escalationEndpoint !== undefined ? { escalationEndpoint } : {}),
    ...(r.escalationBackupEndpoint !== undefined ? { escalationBackupEndpoint } : {}),
    budget: {
      periodKey: b.periodKey,
      policyConfigured: b.policyConfigured,
      accountPaused: b.accountPaused,
      remainingBudgetMicroUsd: remaining,
      ...(dailyProbeCap !== undefined && dailyProbeCap !== null
        ? { dailyProbeCapMicroUsd: dailyProbeCap }
        : {}),
    },
  };
}

const RELEASE_POSTURE_RANK: Readonly<Record<AiReleasePosture, number>> = Object.freeze({
  NO_GO: 0,
  CANARY: 1,
  GO: 2,
});

export function defaultReleasePostureForEnvironment(
  environment: 'local' | 'staging' | 'production' | null,
): AiReleasePosture {
  if (environment === 'local') return 'GO';
  if (environment === 'staging') return 'CANARY';
  return 'NO_GO';
}

export function resolveDeploymentReleasePosture(
  env: Readonly<Record<string, string | undefined>>,
  environment: 'local' | 'staging' | 'production' | null,
): AiReleasePosture {
  if (!environment) return 'NO_GO';
  const raw = (env.GETSTUDY_AI_RELEASE_POSTURE ?? '').trim();
  if (!raw) return defaultReleasePostureForEnvironment(environment);
  if (raw === 'NO_GO' || raw === 'CANARY' || raw === 'GO') return raw;
  return 'NO_GO';
}

export function intersectReleasePosture(
  deploymentPosture: AiReleasePosture,
  dbPosture: AiReleasePosture,
): AiReleasePosture {
  return RELEASE_POSTURE_RANK[deploymentPosture] <= RELEASE_POSTURE_RANK[dbPosture]
    ? deploymentPosture
    : dbPosture;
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
        if (typeof r.error === 'string') {
          return {
            error: r.error,
            ...(typeof r.state === 'string' ? { state: r.state } : {}),
          };
        }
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
        const hasProvider = input.servedProvider !== undefined && input.servedProvider !== null;
        const hasTelemetry =
          hasProvider ||
          input.reportedMicroUsd !== undefined ||
          input.servedModelRevision !== undefined ||
          input.cachedInputTokens !== undefined ||
          input.reasoningOutputTokens !== undefined;
        const baseParams = {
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
        };
        let { data, error } = hasProvider
          ? await client.rpc('settle_attempt_v2', {
              ...baseParams,
              p_served_provider: input.servedProvider ?? null,
            })
          : await client.rpc('settle_attempt', baseParams);
        // Clean backward-compat fallback during rolling migration or unit-test mocks without settle_attempt_v2
        if (hasProvider && error && /could not find|does not exist/i.test(error.message ?? '')) {
          ({ data, error } = await client.rpc('settle_attempt', baseParams));
        }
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

export interface WorkflowEnvelopeStagePlan {
  readonly stageName: string;
  readonly endpointId: string;
  readonly capability: string;
  readonly estInputTokens: number;
  readonly estOutputTokens: number;
}

export interface WorkflowEnvelopeReserveInput {
  readonly userId: string;
  readonly runId: string | null;
  readonly workflowKind: string;
  readonly quotaGroup: 'student_pool' | 'shared_pool';
  readonly periodKey: string;
  readonly payloadSha256: string;
  readonly idempotencyKey: string;
  readonly stages: readonly WorkflowEnvelopeStagePlan[];
}

export interface WorkflowEnvelopeConvertLeafInput {
  readonly envelopeId: string;
  readonly userId: string;
  readonly stageIndex: number;
  readonly stageName: string;
  readonly endpointId: string;
  readonly capability: string;
  readonly payloadSha256: string;
  readonly idempotencyKey: string;
  readonly estInputTokens: number;
  readonly estOutputTokens: number;
  readonly jobId?: string | null;
}

export interface WorkflowEnvelopeSettleLeafInput extends LedgerSettleInput {
  readonly envelopeId: string;
}

export interface WorkflowEnvelopePort {
  reserveEnvelope(
    input: WorkflowEnvelopeReserveInput,
  ): Promise<
    | {
        readonly envelopeId: string;
        readonly state: string;
        readonly initialReservedMicroUsd: bigint;
        readonly unclaimedMicroUsd: bigint;
        readonly idempotent: boolean;
      }
    | { readonly error: string }
  >;
  convertToLeaf(
    input: WorkflowEnvelopeConvertLeafInput,
  ): Promise<
    | {
        readonly leafId: string;
        readonly attemptId: string;
        readonly envelopeId: string;
        readonly state: string;
        readonly reservedMicroUsd: bigint;
        readonly remainingUnclaimedMicroUsd: bigint;
        readonly idempotent: boolean;
      }
    | { readonly error: string }
  >;
  claimLeafDispatch(
    envelopeId: string,
    attemptId: string,
    userId: string,
  ): Promise<
    | { readonly envelopeId: string; readonly attemptId: string; readonly state: string }
    | { readonly error: string }
  >;
  settleLeaf(
    input: WorkflowEnvelopeSettleLeafInput,
  ): Promise<
    | {
        readonly envelopeId: string;
        readonly attemptId: string;
        readonly state: string;
        readonly settledMicroUsd?: bigint;
        readonly overReserveMicroUsd?: bigint;
        readonly envelopeHaltedOverReserve: boolean;
        readonly backupAuthorized: boolean;
      }
    | { readonly error: string }
  >;
  releaseUnused(
    envelopeId: string,
    userId: string,
  ): Promise<
    | {
        readonly envelopeId: string;
        readonly state: string;
        readonly releasedUnclaimedMicroUsd: bigint;
        readonly retainedLeafExposureMicroUsd: bigint;
        readonly idempotent: boolean;
      }
    | { readonly error: string }
  >;
}

/**
 * Service-role `WorkflowEnvelopePort` adapter backed by PostgreSQL atomic whole-workflow envelope RPCs.
 * Supports either schema-scoped `course_ai` clients or `public` schema clients (`course_ai_*` wrappers).
 */
export function createCourseAiWorkflowEnvelopePort(
  client: ServiceRoleRpcClient,
  options: { readonly usePublicWrappers?: boolean } = {},
): WorkflowEnvelopePort {
  const fn = (name: string) => (options.usePublicWrappers ? `course_ai_${name}` : name);

  return {
    async reserveEnvelope(input) {
      try {
        const { data, error } = await client.rpc(fn('reserve_workflow_envelope'), {
          p_user_id: input.userId,
          p_run_id: input.runId,
          p_workflow_kind: input.workflowKind,
          p_quota_group: input.quotaGroup,
          p_period_key: input.periodKey,
          p_payload_sha256: input.payloadSha256,
          p_idempotency_key: input.idempotencyKey,
          p_stages: input.stages,
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
          return { error: 'ledger_unavailable' };
        }
        const r = data as Record<string, unknown>;
        if (typeof r.error === 'string') return { error: r.error };
        const init = parseNonNegBigInt(r.initialReservedMicroUsd);
        const unclaimed = parseNonNegBigInt(r.unclaimedMicroUsd);
        if (
          typeof r.envelopeId !== 'string' ||
          typeof r.state !== 'string' ||
          init === null ||
          unclaimed === null
        ) {
          return { error: 'invalid_ledger_response' };
        }
        return {
          envelopeId: r.envelopeId,
          state: r.state,
          initialReservedMicroUsd: init,
          unclaimedMicroUsd: unclaimed,
          idempotent: r.idempotent === true,
        };
      } catch {
        return { error: 'ledger_unavailable' };
      }
    },

    async convertToLeaf(input) {
      try {
        const { data, error } = await client.rpc(fn('convert_envelope_to_leaf_attempt'), {
          p_envelope_id: input.envelopeId,
          p_user_id: input.userId,
          p_stage_index: input.stageIndex,
          p_stage_name: input.stageName,
          p_endpoint_id: input.endpointId,
          p_capability: input.capability,
          p_payload_sha256: input.payloadSha256,
          p_idempotency_key: input.idempotencyKey,
          p_est_input_tokens: input.estInputTokens,
          p_est_output_tokens: input.estOutputTokens,
          p_job_id: input.jobId ?? null,
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
          return { error: 'ledger_unavailable' };
        }
        const r = data as Record<string, unknown>;
        if (typeof r.error === 'string') return { error: r.error };
        const reserved = parseNonNegBigInt(r.reservedMicroUsd);
        const remaining = parseNonNegBigInt(r.remainingUnclaimedMicroUsd);
        if (
          typeof r.leafId !== 'string' ||
          typeof r.attemptId !== 'string' ||
          typeof r.envelopeId !== 'string' ||
          typeof r.state !== 'string' ||
          reserved === null ||
          remaining === null
        ) {
          return { error: 'invalid_ledger_response' };
        }
        return {
          leafId: r.leafId,
          attemptId: r.attemptId,
          envelopeId: r.envelopeId,
          state: r.state,
          reservedMicroUsd: reserved,
          remainingUnclaimedMicroUsd: remaining,
          idempotent: r.idempotent === true,
        };
      } catch {
        return { error: 'ledger_unavailable' };
      }
    },

    async claimLeafDispatch(envelopeId, attemptId, userId) {
      try {
        const { data, error } = await client.rpc(fn('claim_envelope_leaf_dispatch'), {
          p_envelope_id: envelopeId,
          p_attempt_id: attemptId,
          p_user_id: userId,
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
          return { error: 'ledger_unavailable' };
        }
        const r = data as Record<string, unknown>;
        if (typeof r.error === 'string') return { error: r.error };
        if (
          typeof r.envelopeId !== 'string' ||
          typeof r.attemptId !== 'string' ||
          typeof r.state !== 'string'
        ) {
          return { error: 'invalid_ledger_response' };
        }
        return { envelopeId: r.envelopeId, attemptId: r.attemptId, state: r.state };
      } catch {
        return { error: 'ledger_unavailable' };
      }
    },

    async settleLeaf(input) {
      try {
        const { data, error } = await client.rpc(fn('settle_envelope_leaf'), {
          p_envelope_id: input.envelopeId,
          p_attempt_id: input.attemptId,
          p_receipt_id: input.receiptId,
          p_input_tokens: input.inputTokens,
          p_output_tokens: input.outputTokens,
          p_outcome: input.outcome,
          p_http_status: input.httpStatus,
          p_retry_after_sec: input.retryAfterSec,
          p_reported_micro_usd:
            input.reportedMicroUsd !== undefined && input.reportedMicroUsd !== null
              ? input.reportedMicroUsd.toString()
              : null,
          p_served_model_revision: input.servedModelRevision ?? null,
          p_cached_input_tokens: input.cachedInputTokens ?? null,
          p_reasoning_output_tokens: input.reasoningOutputTokens ?? null,
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
          return { error: 'ledger_unavailable' };
        }
        const r = data as Record<string, unknown>;
        if (typeof r.error === 'string') return { error: r.error };
        if (
          typeof r.envelopeId !== 'string' ||
          typeof r.attemptId !== 'string' ||
          typeof r.state !== 'string'
        ) {
          return { error: 'invalid_ledger_response' };
        }
        const settled =
          r.settledMicroUsd !== undefined && r.settledMicroUsd !== null
            ? parseNonNegBigInt(r.settledMicroUsd) ?? undefined
            : undefined;
        const over =
          r.overReserveMicroUsd !== undefined && r.overReserveMicroUsd !== null
            ? parseNonNegBigInt(r.overReserveMicroUsd) ?? undefined
            : undefined;
        return {
          envelopeId: r.envelopeId,
          attemptId: r.attemptId,
          state: r.state,
          settledMicroUsd: settled,
          overReserveMicroUsd: over,
          envelopeHaltedOverReserve: r.envelopeHaltedOverReserve === true,
          backupAuthorized: r.backupAuthorized === true,
        };
      } catch {
        return { error: 'ledger_unavailable' };
      }
    },

    async releaseUnused(envelopeId, userId) {
      try {
        const { data, error } = await client.rpc(fn('release_unused_envelope'), {
          p_envelope_id: envelopeId,
          p_user_id: userId,
        });
        if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
          return { error: 'ledger_unavailable' };
        }
        const r = data as Record<string, unknown>;
        if (typeof r.error === 'string') return { error: r.error };
        const released = parseNonNegBigInt(r.releasedUnclaimedMicroUsd);
        const retained = parseNonNegBigInt(r.retainedLeafExposureMicroUsd);
        if (
          typeof r.envelopeId !== 'string' ||
          typeof r.state !== 'string' ||
          released === null ||
          retained === null
        ) {
          return { error: 'invalid_ledger_response' };
        }
        return {
          envelopeId: r.envelopeId,
          state: r.state,
          releasedUnclaimedMicroUsd: released,
          retainedLeafExposureMicroUsd: retained,
          idempotent: r.idempotent === true,
        };
      } catch {
        return { error: 'ledger_unavailable' };
      }
    },
  };
}

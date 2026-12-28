import type { ServiceRoleRpcClient } from './runtime-ledger.ts';

export const WORKFLOW_TARGET_REGION = 'cdg1' as const;

/**
 * Default start options for all GetStudy Vercel Workflow v5 runs:
 * - Explicitly pins data storage & queue dispatch to `cdg1` (Paris), matching `vercel.json` regions.
 * - Requests immediate payload deletion on terminal state (`experimental_retention: 0`).
 *
 * Privacy disclosure note (Re-Audit #2):
 * Workflow run IDs are randomly generated pseudonymous UUIDs (linkable to an account via our
 * RLS-protected Supabase database, NOT anonymous). Even with `region: 'cdg1'` and
 * `experimental_retention: 0`, Vercel Workflow observability metadata (run/step IDs, names,
 * statuses, timestamps) and hook-token routing tables may be processed outside `cdg1`.
 * Therefore, ZERO student content and ZERO content-derived SHA-256 digests are ever passed
 * into Workflow inputs, outputs, streams, or error messages.
 */
export const WORKFLOW_START_OPTIONS = Object.freeze({
  region: WORKFLOW_TARGET_REGION,
  experimental_retention: 0 as const,
});

export type V83StageName =
  | 'solver'
  | 'critic'
  | 'repair_solver'
  | 'repair_critic'
  | 'qualification_probe';

export interface PseudonymousWorkflowStageInput {
  readonly runId: string;
  readonly stageName: V83StageName;
  readonly repairGen: 0 | 1;
  readonly deploymentEpoch: number;
}

export interface PseudonymousWorkflowStageResult {
  readonly runId: string;
  readonly stageName: V83StageName;
  readonly repairGen: 0 | 1;
  readonly outcome:
    | 'settled_checkpointed'
    | 'replay_checkpoint'
    | 'already_claimed_uncertain'
    | 'blocked'
    | 'uncertain_quarantined'
    | 'failed_unbilled';
  readonly disclosureAllowed: boolean;
  readonly reasonCode: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SAFE_OPAQUE_TOKEN_RE = /^[a-z0-9._:-]{1,64}$/i;

const FORBIDDEN_WORKFLOW_KEYS = new Set([
  'prompt',
  'prompts',
  'question',
  'questions',
  'text',
  'content',
  'excerpt',
  'excerpts',
  'quote',
  'quotes',
  'title',
  'documenttitle',
  'filename',
  'email',
  'sha256',
  'payloadsha256',
  'sourcesha256',
  'quotesha256',
  'digest',
  'problemdigest',
  'representationdigest',
  'ocr',
  'answer',
  'blocks',
  'passage',
  'passages',
  'message',
  'messages',
  'student',
  'studentname',
  'userid',
  'ownerid',
]);

export class WorkflowPrivacyViolationError extends Error {
  readonly code: string;

  constructor(code: string, detail: string) {
    super(`workflow_privacy_violation:${code}:${detail}`);
    this.name = 'WorkflowPrivacyViolationError';
    this.code = code;
  }
}

export function sanitizeOpaqueReasonCode(
  raw: string | null | undefined,
  fallback: string,
): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed && !SHA256_HEX_RE.test(trimmed) && SAFE_OPAQUE_TOKEN_RE.test(trimmed)) {
    return trimmed;
  }
  return fallback;
}

/**
 * Fail-closed validator ensuring that ONLY randomly generated pseudonymous IDs,
 * short opaque tokens/enums, bounded integers, booleans, or null ever cross
 * a Vercel Workflow input/output/stream/error boundary.
 *
 * Explicitly rejects:
 * - Any non-plain object (`Map`, `Set`, `Error`, `URL`, `Date`, custom classes, symbol keys, `toJSON`)
 * - Any forbidden field name (student prose, prompts, titles, emails, userId/ownerId, or digest keys)
 * - Any 64-hex content-derived SHA-256 digest
 * - Any string with whitespace/control chars or > 64 chars (preventing free-form prose/error leaks)
 */
export function assertPseudonymousWorkflowPayload(value: unknown, path = 'root', depth = 0): void {
  if (depth > 6) {
    throw new WorkflowPrivacyViolationError('max_depth_exceeded', path);
  }
  if (value === null || value === undefined || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
      throw new WorkflowPrivacyViolationError('unbounded_number', path);
    }
    return;
  }
  if (typeof value === 'string') {
    if (SHA256_HEX_RE.test(value)) {
      throw new WorkflowPrivacyViolationError('content_digest_forbidden', path);
    }
    if (!UUID_RE.test(value) && !SAFE_OPAQUE_TOKEN_RE.test(value)) {
      throw new WorkflowPrivacyViolationError('non_pseudonymous_string', path);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > 16) {
      throw new WorkflowPrivacyViolationError('array_too_large', path);
    }
    for (let i = 0; i < value.length; i += 1) {
      assertPseudonymousWorkflowPayload(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new WorkflowPrivacyViolationError('non_plain_object', path);
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new WorkflowPrivacyViolationError('symbol_keys_forbidden', path);
    }
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > 16) {
      throw new WorkflowPrivacyViolationError('object_too_wide', path);
    }
    const record = value as Record<string, unknown>;
    for (const k of keys) {
      const normalizedKey = k.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (normalizedKey === 'tojson' || FORBIDDEN_WORKFLOW_KEYS.has(normalizedKey)) {
        throw new WorkflowPrivacyViolationError('forbidden_field_name', `${path}.${k}`);
      }
      assertPseudonymousWorkflowPayload(record[k], `${path}.${k}`, depth + 1);
    }
    return;
  }
  throw new WorkflowPrivacyViolationError('unsupported_type', path);
}

export interface V83EnqueueOutboxInput {
  readonly ownerId: string;
  readonly environment: 'local' | 'staging' | 'production';
  readonly idempotencyKey: string;
  readonly payloadSha256: string;
  readonly deploymentEpoch: number;
  readonly deadlineSeconds: number;
}

export interface V83EnqueueOutboxResult {
  readonly ok: boolean;
  readonly runId?: string;
  readonly outboxState?: string;
  readonly workflowRunId?: string | null;
  readonly deadlineUtc?: string;
  readonly deploymentEpoch?: number;
  readonly idempotent?: boolean;
  readonly error?: string;
}

export interface V83ClaimOutboxStartResult {
  readonly claimed: boolean;
  readonly runId?: string;
  readonly reason?: string;
  readonly workflowRunId?: string | null;
  readonly deadlineUtc?: string;
  readonly deploymentEpoch?: number;
  readonly error?: string;
}

export interface V83BindWorkflowRunIdResult {
  readonly bound: boolean;
  readonly idempotent?: boolean;
  readonly workflowRunId?: string;
  readonly error?: string;
}

export interface V83StageClaimInput {
  readonly runId: string;
  readonly ownerId: string;
  readonly stageName: V83StageName;
  readonly repairGen: 0 | 1;
  readonly endpointId: string;
  readonly capability: string;
  readonly periodKey: string;
  readonly payloadSha256: string;
  readonly estInputTokens: number;
  readonly estOutputTokens: number;
  readonly deploymentEpoch: number;
}

export interface V83StageClaimDecision {
  readonly status:
    | 'claimed'
    | 'replay_checkpoint'
    | 'already_claimed_uncertain'
    | 'blocked'
    | 'blocked_released_reserve'
    | 'stage_closed';
  readonly dispatchAllowed: boolean;
  readonly attemptId?: string;
  readonly settledMicroUsd?: number;
  readonly disclosureAllowed?: boolean;
  readonly gateBlockedReason?: string | null;
  readonly checkpoint?: unknown;
  readonly error?: string;
}

export interface V83SettleStageInput {
  readonly runId: string;
  readonly ownerId: string;
  readonly stageName: V83StageName;
  readonly repairGen: 0 | 1;
  readonly receiptId: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly outcome: 'settled' | 'failed_unbilled' | 'uncertain';
  readonly httpStatus: number | null;
  readonly retryAfterSec: number | null;
  readonly reportedMicroUsd: number | null;
  readonly servedModelRevision: string | null;
  readonly cachedInputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly servedProvider: string | null;
  readonly checkpointJson?: unknown;
  readonly deploymentEpoch: number;
}

export interface V83SettleStageResult {
  readonly ok: boolean;
  readonly state?: string;
  readonly claimState?: string;
  readonly settledMicroUsd?: number;
  readonly disclosureAllowed: boolean;
  readonly gateBlockedReason?: string | null;
  readonly providerDrift?: boolean;
  readonly idempotent?: boolean;
  readonly checkpoint?: unknown;
  readonly error?: string;
}

export interface V83DurableOutboxPort {
  enqueueOutbox(input: V83EnqueueOutboxInput): Promise<V83EnqueueOutboxResult>;
  claimOutboxStart(args: {
    readonly runId: string;
    readonly workerClaimToken: string;
    readonly leaseSeconds?: number;
    readonly deploymentEpoch?: number;
  }): Promise<V83ClaimOutboxStartResult>;
  bindWorkflowRunId(args: {
    readonly runId: string;
    readonly workerClaimToken: string;
    readonly workflowRunId: string;
  }): Promise<V83BindWorkflowRunIdResult>;
  claimStageDispatch(input: V83StageClaimInput): Promise<V83StageClaimDecision>;
  settleAndCheckpointStage(input: V83SettleStageInput): Promise<V83SettleStageResult>;
  cancelWorkflowRun(args: {
    readonly runId: string;
    readonly ownerId: string;
    readonly reason?: string;
  }): Promise<{ readonly cancelled: boolean; readonly error?: string }>;
}

function asObj(data: unknown): Record<string, unknown> | null {
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : null;
}

export function createV83DurableOutboxPort(rpcClient: ServiceRoleRpcClient): V83DurableOutboxPort {
  return {
    async enqueueOutbox(input) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_enqueue_workflow_outbox', {
        p_owner_id: input.ownerId,
        p_environment: input.environment,
        p_idempotency_key: input.idempotencyKey,
        p_payload_sha256: input.payloadSha256,
        p_deployment_epoch: input.deploymentEpoch,
        p_deadline_seconds: input.deadlineSeconds,
      });
      if (error) return { ok: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return { ok: false, error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'invalid_rpc_response') };
      }
      return {
        ok: true,
        runId: String(obj.runId),
        outboxState: String(obj.outboxState),
        workflowRunId: typeof obj.workflowRunId === 'string' ? obj.workflowRunId : null,
        deadlineUtc: typeof obj.deadlineUtc === 'string' ? obj.deadlineUtc : undefined,
        deploymentEpoch: typeof obj.deploymentEpoch === 'number' ? obj.deploymentEpoch : undefined,
        idempotent: obj.idempotent === true,
      };
    },

    async claimOutboxStart(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_claim_outbox_start', {
        p_run_id: args.runId,
        p_worker_claim_token: args.workerClaimToken,
        p_lease_seconds: args.leaseSeconds ?? 30,
        ...(args.deploymentEpoch !== undefined ? { p_deployment_epoch: args.deploymentEpoch } : {}),
      });
      if (error) return { claimed: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return { claimed: false, error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'invalid_rpc_response') };
      }
      return {
        claimed: obj.claimed === true,
        runId: typeof obj.runId === 'string' ? obj.runId : undefined,
        reason: typeof obj.reason === 'string' ? obj.reason : undefined,
        workflowRunId: typeof obj.workflowRunId === 'string' ? obj.workflowRunId : null,
        deadlineUtc: typeof obj.deadlineUtc === 'string' ? obj.deadlineUtc : undefined,
        deploymentEpoch: typeof obj.deploymentEpoch === 'number' ? obj.deploymentEpoch : undefined,
      };
    },

    async bindWorkflowRunId(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_bind_workflow_run_id', {
        p_run_id: args.runId,
        p_worker_claim_token: args.workerClaimToken,
        p_workflow_run_id: args.workflowRunId,
      });
      if (error) return { bound: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return { bound: false, error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'invalid_rpc_response') };
      }
      return {
        bound: obj.bound === true,
        idempotent: obj.idempotent === true,
        workflowRunId: typeof obj.workflowRunId === 'string' ? obj.workflowRunId : undefined,
      };
    },

    async claimStageDispatch(input) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_claim_stage_dispatch', {
        p_run_id: input.runId,
        p_owner_id: input.ownerId,
        p_stage_name: input.stageName,
        p_repair_gen: input.repairGen,
        p_endpoint_id: input.endpointId,
        p_capability: input.capability,
        p_period_key: input.periodKey,
        p_payload_sha256: input.payloadSha256,
        p_est_input_tokens: input.estInputTokens,
        p_est_output_tokens: input.estOutputTokens,
        p_deployment_epoch: input.deploymentEpoch,
      });
      if (error) {
        return { status: 'blocked', dispatchAllowed: false, error: 'rpc_error' };
      }
      const obj = asObj(data);
      if (!obj) return { status: 'blocked', dispatchAllowed: false, error: 'invalid_rpc_response' };
      const status = typeof obj.status === 'string' ? obj.status : 'blocked';
      return {
        status: status as V83StageClaimDecision['status'],
        dispatchAllowed: obj.dispatchAllowed === true,
        attemptId: typeof obj.attemptId === 'string' ? obj.attemptId : undefined,
        settledMicroUsd: typeof obj.settledMicroUsd === 'number' ? obj.settledMicroUsd : undefined,
        disclosureAllowed: obj.disclosureAllowed === true,
        gateBlockedReason:
          typeof obj.gateBlockedReason === 'string'
            ? sanitizeOpaqueReasonCode(obj.gateBlockedReason, 'gate_blocked')
            : null,
        checkpoint: obj.checkpoint,
        error: typeof obj.error === 'string' ? sanitizeOpaqueReasonCode(obj.error, 'claim_denied') : undefined,
      };
    },

    async settleAndCheckpointStage(input) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_settle_and_checkpoint_stage', {
        p_run_id: input.runId,
        p_owner_id: input.ownerId,
        p_stage_name: input.stageName,
        p_repair_gen: input.repairGen,
        p_receipt_id: input.receiptId,
        p_input_tokens: input.inputTokens,
        p_output_tokens: input.outputTokens,
        p_outcome: input.outcome,
        p_http_status: input.httpStatus,
        p_retry_after_sec: input.retryAfterSec,
        p_reported_micro_usd: input.reportedMicroUsd,
        p_served_model_revision: input.servedModelRevision,
        p_cached_input_tokens: input.cachedInputTokens,
        p_reasoning_output_tokens: input.reasoningOutputTokens,
        p_served_provider: input.servedProvider,
        p_checkpoint_json: input.checkpointJson ?? null,
        p_deployment_epoch: input.deploymentEpoch,
      });
      if (error) return { ok: false, disclosureAllowed: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return {
          ok: false,
          disclosureAllowed: false,
          error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'invalid_rpc_response'),
        };
      }
      return {
        ok: true,
        state: typeof obj.state === 'string' ? obj.state : undefined,
        claimState: typeof obj.claimState === 'string' ? obj.claimState : undefined,
        settledMicroUsd: typeof obj.settledMicroUsd === 'number' ? obj.settledMicroUsd : undefined,
        disclosureAllowed: obj.disclosureAllowed === true,
        gateBlockedReason:
          typeof obj.gateBlockedReason === 'string'
            ? sanitizeOpaqueReasonCode(obj.gateBlockedReason, 'gate_blocked')
            : null,
        providerDrift: obj.providerDrift === true,
        idempotent: obj.idempotent === true,
        checkpoint: obj.checkpoint,
      };
    },

    async cancelWorkflowRun(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_cancel_workflow_run', {
        p_run_id: args.runId,
        p_owner_id: args.ownerId,
        p_reason: args.reason ?? 'user_cancelled',
      });
      if (error) return { cancelled: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return { cancelled: false, error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'invalid_rpc_response') };
      }
      return { cancelled: obj.cancelled === true };
    },
  };
}

export interface DurableProviderDispatchOutcome {
  readonly outcome: 'settled' | 'failed_unbilled' | 'uncertain';
  readonly receiptId: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly httpStatus: number | null;
  readonly retryAfterSec: number | null;
  readonly reportedMicroUsd: number | null;
  readonly servedModelRevision: string | null;
  readonly cachedInputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly servedProvider: string | null;
  readonly checkpointJson?: unknown;
}

/**
 * Executes a single paid V8.3 stage with crash-safe atomic claim-before-egress and
 * settlement+checkpoint atomicity.
 *
 * Guarantees:
 * - Zero blind re-dispatch on unresolved claims (`already_claimed_uncertain`).
 * - Exact replay of persisted checkpoint (`replay_checkpoint`) with zero double charge.
 * - Live Fence 1 check immediately before provider egress; if revoked, transitions cleanly
 *   without external disclosure.
 * - Even if cancellation/shutdown/rollback occurs mid-flight, settles exact billed tokens
 *   and suppresses disclosure (`disclosureAllowed: false`).
 */
export async function executeV83DurableStage(args: {
  readonly port: V83DurableOutboxPort;
  readonly stage: V83StageClaimInput;
  readonly authorizePreDisclosure: () => Promise<{ readonly authorized: boolean; readonly reason?: string }>;
  readonly dispatchProvider: (attemptId: string) => Promise<DurableProviderDispatchOutcome>;
}): Promise<PseudonymousWorkflowStageResult> {
  assertPseudonymousWorkflowPayload({
    runId: args.stage.runId,
    stageName: args.stage.stageName,
    repairGen: args.stage.repairGen,
    deploymentEpoch: args.stage.deploymentEpoch,
  });

  // 1. Atomic DB claim (or checkpoint replay / uncertain block).
  const claim = await args.port.claimStageDispatch(args.stage);
  if (claim.status === 'replay_checkpoint') {
    let disclosureAllowed = claim.disclosureAllowed === true;
    let reasonCode = claim.gateBlockedReason
      ? sanitizeOpaqueReasonCode(claim.gateBlockedReason, 'gate_blocked')
      : null;
    // Revalidate live privacy/source authorization on every replay before authorizing disclosure.
    if (disclosureAllowed) {
      let replayFence: { readonly authorized: boolean; readonly reason?: string };
      try {
        replayFence = await args.authorizePreDisclosure();
      } catch {
        replayFence = { authorized: false, reason: 'fence_unavailable' };
      }
      if (!replayFence.authorized) {
        disclosureAllowed = false;
        reasonCode = sanitizeOpaqueReasonCode(replayFence.reason, 'evidence_revoked');
      }
    }
    const out: PseudonymousWorkflowStageResult = {
      runId: args.stage.runId,
      stageName: args.stage.stageName,
      repairGen: args.stage.repairGen,
      outcome: 'replay_checkpoint',
      disclosureAllowed,
      reasonCode,
    };
    assertPseudonymousWorkflowPayload(out);
    return out;
  }

  if (claim.status === 'already_claimed_uncertain') {
    const out: PseudonymousWorkflowStageResult = {
      runId: args.stage.runId,
      stageName: args.stage.stageName,
      repairGen: args.stage.repairGen,
      outcome: 'already_claimed_uncertain',
      disclosureAllowed: false,
      reasonCode: 'unresolved_claim_requires_reconciliation',
    };
    assertPseudonymousWorkflowPayload(out);
    return out;
  }

  if (!claim.dispatchAllowed || !claim.attemptId) {
    const out: PseudonymousWorkflowStageResult = {
      runId: args.stage.runId,
      stageName: args.stage.stageName,
      repairGen: args.stage.repairGen,
      outcome: 'blocked',
      disclosureAllowed: false,
      reasonCode: sanitizeOpaqueReasonCode(claim.error, 'claim_denied'),
    };
    assertPseudonymousWorkflowPayload(out);
    return out;
  }

  // 2. Fresh live Fence 1 check right before egress.
  let fence1: { readonly authorized: boolean; readonly reason?: string };
  try {
    fence1 = await args.authorizePreDisclosure();
  } catch {
    fence1 = { authorized: false, reason: 'fence_unavailable' };
  }
  if (!fence1.authorized) {
    await args.port.settleAndCheckpointStage({
      runId: args.stage.runId,
      ownerId: args.stage.ownerId,
      stageName: args.stage.stageName,
      repairGen: args.stage.repairGen,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'failed_unbilled',
      httpStatus: null,
      retryAfterSec: null,
      reportedMicroUsd: null,
      servedModelRevision: null,
      cachedInputTokens: null,
      reasoningOutputTokens: null,
      servedProvider: null,
      checkpointJson: null,
      deploymentEpoch: args.stage.deploymentEpoch,
    });
    const out: PseudonymousWorkflowStageResult = {
      runId: args.stage.runId,
      stageName: args.stage.stageName,
      repairGen: args.stage.repairGen,
      outcome: 'blocked',
      disclosureAllowed: false,
      reasonCode: sanitizeOpaqueReasonCode(fence1.reason, 'evidence_revoked'),
    };
    assertPseudonymousWorkflowPayload(out);
    return out;
  }

  // 3. Single external provider dispatch (never retried blindly on crash/timeout).
  let providerRes: DurableProviderDispatchOutcome;
  try {
    providerRes = await args.dispatchProvider(claim.attemptId);
  } catch {
    // Unknown provider outcome -> quarantine uncertainty for reconciliation!
    await args.port.settleAndCheckpointStage({
      runId: args.stage.runId,
      ownerId: args.stage.ownerId,
      stageName: args.stage.stageName,
      repairGen: args.stage.repairGen,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'uncertain',
      httpStatus: null,
      retryAfterSec: null,
      reportedMicroUsd: null,
      servedModelRevision: null,
      cachedInputTokens: null,
      reasoningOutputTokens: null,
      servedProvider: null,
      checkpointJson: null,
      deploymentEpoch: args.stage.deploymentEpoch,
    });
    const out: PseudonymousWorkflowStageResult = {
      runId: args.stage.runId,
      stageName: args.stage.stageName,
      repairGen: args.stage.repairGen,
      outcome: 'uncertain_quarantined',
      disclosureAllowed: false,
      reasonCode: 'provider_transport_uncertain',
    };
    assertPseudonymousWorkflowPayload(out);
    return out;
  }

  // 4. Atomic settlement + checkpoint persistence (survives mid-flight cancel/kill-switch/rollback).
  const settled = await args.port.settleAndCheckpointStage({
    runId: args.stage.runId,
    ownerId: args.stage.ownerId,
    stageName: args.stage.stageName,
    repairGen: args.stage.repairGen,
    receiptId: providerRes.receiptId,
    inputTokens: providerRes.inputTokens,
    outputTokens: providerRes.outputTokens,
    outcome: providerRes.outcome,
    httpStatus: providerRes.httpStatus,
    retryAfterSec: providerRes.retryAfterSec,
    reportedMicroUsd: providerRes.reportedMicroUsd,
    servedModelRevision: providerRes.servedModelRevision,
    cachedInputTokens: providerRes.cachedInputTokens,
    reasoningOutputTokens: providerRes.reasoningOutputTokens,
    servedProvider: providerRes.servedProvider,
    checkpointJson: providerRes.checkpointJson ?? null,
    deploymentEpoch: args.stage.deploymentEpoch,
  });

  // Fault #4 invariant: if an already-billed provider call failed to persist settlement,
  // classify as 'uncertain_quarantined' (NEVER 'failed_unbilled') so reconciliation recovers it!
  let finalOutcome: PseudonymousWorkflowStageResult['outcome'];
  let finalDisclosureAllowed = false;
  let finalReasonCode: string | null = null;
  if (providerRes.outcome === 'settled') {
    if (settled.ok) {
      finalOutcome = 'settled_checkpointed';
      finalDisclosureAllowed = settled.disclosureAllowed;
      finalReasonCode = settled.gateBlockedReason
        ? sanitizeOpaqueReasonCode(settled.gateBlockedReason, 'gate_blocked')
        : null;
    } else {
      finalOutcome = 'uncertain_quarantined';
      finalDisclosureAllowed = false;
      finalReasonCode = 'settlement_persist_failed';
    }
  } else if (providerRes.outcome === 'uncertain') {
    finalOutcome = 'uncertain_quarantined';
    finalDisclosureAllowed = false;
    finalReasonCode = settled.ok
      ? (settled.gateBlockedReason ? sanitizeOpaqueReasonCode(settled.gateBlockedReason, 'provider_uncertain') : 'provider_uncertain')
      : 'settlement_persist_failed';
  } else {
    finalOutcome = 'failed_unbilled';
    finalDisclosureAllowed = false;
    finalReasonCode = settled.ok
      ? (settled.gateBlockedReason ? sanitizeOpaqueReasonCode(settled.gateBlockedReason, 'provider_failed_unbilled') : null)
      : sanitizeOpaqueReasonCode(settled.error, 'settlement_persist_failed');
  }

  const out: PseudonymousWorkflowStageResult = {
    runId: args.stage.runId,
    stageName: args.stage.stageName,
    repairGen: args.stage.repairGen,
    outcome: finalOutcome,
    disclosureAllowed: finalDisclosureAllowed,
    reasonCode: finalReasonCode,
  };
  assertPseudonymousWorkflowPayload(out);
  return out;
}

/**
 * Durable outbox starter (Fault #8 & #9):
 * Acquires the single-winner outbox lease, starts the pseudonymous Workflow run,
 * and binds the returned `workflowRunId` back to Postgres.
 */
export async function orchestrateV83OutboxStart(args: {
  readonly port: V83DurableOutboxPort;
  readonly runId: string;
  readonly workerClaimToken: string;
  readonly deploymentEpoch: number;
  readonly startWorkflow: (payload: PseudonymousWorkflowStageInput) => Promise<{ readonly workflowRunId: string }>;
}): Promise<{
  readonly started: boolean;
  readonly workflowRunId?: string | null;
  readonly bound?: boolean;
  readonly reason?: string;
}> {
  const claim = await args.port.claimOutboxStart({
    runId: args.runId,
    workerClaimToken: args.workerClaimToken,
    deploymentEpoch: args.deploymentEpoch,
  });
  if (!claim.claimed) {
    return {
      started: false,
      workflowRunId: claim.workflowRunId ?? null,
      reason: claim.reason ?? claim.error ?? 'not_claimed',
    };
  }

  const payload: PseudonymousWorkflowStageInput = {
    runId: args.runId,
    stageName: 'qualification_probe',
    repairGen: 0,
    deploymentEpoch: args.deploymentEpoch,
  };
  assertPseudonymousWorkflowPayload(payload);

  const wf = await args.startWorkflow(payload);
  const bound = await args.port.bindWorkflowRunId({
    runId: args.runId,
    workerClaimToken: args.workerClaimToken,
    workflowRunId: wf.workflowRunId,
  });
  return {
    started: true,
    workflowRunId: wf.workflowRunId,
    bound: bound.bound,
    reason: bound.error,
  };
}

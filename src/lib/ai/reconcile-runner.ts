/**
 * Pure, bounded multi-batch AI ledger reconciliation sweep runner.
 *
 * Differentiates clean completion (`outcome: 'ok'`) from lock contention
 * (`outcome: 'skipped_busy'`) and incomplete bounded cutoffs (`outcome: 'has_more'`)
 * so alerting on `ai.reconcile.runs{outcome="ok"}` accurately reflects real completed
 * reconciliation sweeps rather than skipped, incomplete, or failed invocations.
 */

export const MAX_BATCHES_PER_INVOCATION = 10;
export const WALL_BUDGET_MS = 45_000;
export const DEFAULT_STALE_SENDING_SECONDS = 45;
export const DEFAULT_STALE_RESERVED_SECONDS = 90;
export const DEFAULT_BATCH_LIMIT = 50;

export interface SweepBatchResult {
  readonly skipped?: string;
  readonly releasedReservedCount?: number;
  readonly quarantinedSendingCount?: number;
  readonly hasMore?: boolean;
  readonly uncertainCount?: number;
  readonly overdueUncertainCount?: number;
  readonly oldestUncertainAgeSeconds?: number;
  readonly oldestSendingAgeSeconds?: number;
  readonly oldestReservedAgeSeconds?: number;
}

export interface ReconcileRpcClient {
  readonly rpc: (
    fn: string,
    args: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message?: string } | null }>;
}

export type ReconcileSweepOutcome = 'ok' | 'skipped_busy' | 'has_more';

export type ReconcileSweepResult =
  | {
      readonly ok: true;
      readonly outcome: ReconcileSweepOutcome;
      readonly skippedBusy: boolean;
      readonly batchesExecuted: number;
      readonly releasedReservedCount: number;
      readonly quarantinedSendingCount: number;
      readonly hasMore: boolean;
      readonly uncertainCount: number;
      readonly overdueUncertainCount: number;
      readonly oldestUncertainAgeSeconds: number;
      readonly oldestSendingAgeSeconds: number;
      readonly oldestReservedAgeSeconds: number;
    }
  | {
      readonly ok: false;
      readonly errorCode: 'reconcile_rpc_failed';
      readonly batchesExecuted: number;
    };

export interface RunReconcileSweepOptions {
  readonly staleSendingSeconds?: number;
  readonly staleReservedSeconds?: number;
  readonly batchLimit?: number;
  readonly maxBatches?: number;
  readonly wallBudgetMs?: number;
  readonly nowMs?: () => number;
}

export async function runLedgerReconciliationSweep(
  rpcClient: ReconcileRpcClient,
  options: RunReconcileSweepOptions = {},
): Promise<ReconcileSweepResult> {
  const staleSendingSeconds = options.staleSendingSeconds ?? DEFAULT_STALE_SENDING_SECONDS;
  const staleReservedSeconds = options.staleReservedSeconds ?? DEFAULT_STALE_RESERVED_SECONDS;
  const batchLimit = options.batchLimit ?? DEFAULT_BATCH_LIMIT;
  const maxBatches = options.maxBatches ?? MAX_BATCHES_PER_INVOCATION;
  const wallBudgetMs = options.wallBudgetMs ?? WALL_BUDGET_MS;
  const nowMs = options.nowMs ?? (() => performance.now());
  const startedAtMs = nowMs();

  let totalReleased = 0;
  let totalQuarantined = 0;
  let batchesExecuted = 0;
  let skippedBusy = false;
  let hasMore = false;
  let lastSnapshot: SweepBatchResult = {};

  for (let batch = 0; batch < maxBatches; batch += 1) {
    if (nowMs() - startedAtMs >= wallBudgetMs) {
      hasMore = true;
      break;
    }

    const { data, error } = await rpcClient.rpc('course_ai_sweep_stale_ledger_attempts', {
      p_stale_sending_seconds: staleSendingSeconds,
      p_stale_reserved_seconds: staleReservedSeconds,
      p_batch_limit: batchLimit,
    });

    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      return {
        ok: false,
        errorCode: 'reconcile_rpc_failed',
        batchesExecuted,
      };
    }

    const res = data as SweepBatchResult;
    lastSnapshot = res;
    batchesExecuted += 1;

    if (res.skipped === 'busy') {
      skippedBusy = true;
      hasMore = false;
      break;
    }

    totalReleased += Number(res.releasedReservedCount ?? 0);
    totalQuarantined += Number(res.quarantinedSendingCount ?? 0);
    hasMore = res.hasMore === true;
    if (!hasMore) break;
  }

  const outcome: ReconcileSweepOutcome = skippedBusy
    ? 'skipped_busy'
    : hasMore
      ? 'has_more'
      : 'ok';

  return {
    ok: true,
    outcome,
    skippedBusy,
    batchesExecuted,
    releasedReservedCount: totalReleased,
    quarantinedSendingCount: totalQuarantined,
    hasMore,
    uncertainCount: Number(lastSnapshot.uncertainCount ?? 0),
    overdueUncertainCount: Number(lastSnapshot.overdueUncertainCount ?? 0),
    oldestUncertainAgeSeconds: Number(lastSnapshot.oldestUncertainAgeSeconds ?? 0),
    oldestSendingAgeSeconds: Number(lastSnapshot.oldestSendingAgeSeconds ?? 0),
    oldestReservedAgeSeconds: Number(lastSnapshot.oldestReservedAgeSeconds ?? 0),
  };
}

export type ContinuousGoDriftResult =
  | {
      readonly ok: true;
      readonly environment: 'local' | 'staging' | 'production';
      readonly posture: 'NO_GO' | 'CANARY' | 'GO';
      readonly reverted: boolean;
      readonly driftStatus: 'healthy' | 'drifted_reverted' | 'drifted_blocked';
      readonly driftReasons: readonly string[];
      readonly checkedAtUtc: string;
    }
  | {
      readonly ok: false;
      readonly errorCode: 'drift_rpc_failed';
    };

/**
 * Continuous post-GO eligibility & drift verification (F14 / A03).
 * Piggybacks inside the existing 15-minute reconcile-ai-ledger schedule (0 extra Vercel schedules).
 * Automatically reverts GO -> CANARY on contract drift, expired receipts, or ledger faults.
 */
export async function runContinuousGoDriftCheck(
  rpcClient: ReconcileRpcClient,
  options: {
    readonly environment: 'local' | 'staging' | 'production';
    readonly runtimeContractSha256: string;
  },
): Promise<ContinuousGoDriftResult> {
  try {
    const { data, error } = await rpcClient.rpc('course_ai_service_check_continuous_go_drift', {
      p_environment: options.environment,
      p_runtime_contract_sha256: options.runtimeContractSha256,
    });
    if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, errorCode: 'drift_rpc_failed' };
    }
    const r = data as Record<string, unknown>;
    if (typeof r.error === 'string') {
      return { ok: false, errorCode: 'drift_rpc_failed' };
    }
    const posture =
      r.posture === 'NO_GO' || r.posture === 'CANARY' || r.posture === 'GO' ? r.posture : 'NO_GO';
    const driftStatus =
      r.driftStatus === 'healthy' ||
      r.driftStatus === 'drifted_reverted' ||
      r.driftStatus === 'drifted_blocked'
        ? r.driftStatus
        : 'drifted_blocked';
    const driftReasons = Array.isArray(r.driftReasons)
      ? r.driftReasons.filter((x): x is string => typeof x === 'string')
      : [];
    return {
      ok: true,
      environment: options.environment,
      posture,
      reverted: r.reverted === true,
      driftStatus,
      driftReasons,
      checkedAtUtc: typeof r.checkedAtUtc === 'string' ? r.checkedAtUtc : new Date().toISOString(),
    };
  } catch {
    return { ok: false, errorCode: 'drift_rpc_failed' };
  }
}

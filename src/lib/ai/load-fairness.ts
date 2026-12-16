/**
 * GetStudy AI V8.3 — Open-Arrival Capacity, Noisy-Neighbor Fairness & Outage Degradation Engine
 * (Sprint 6 T6.4 — F59, F76, §11.3).
 *
 * Pure zero-I/O deep module enforcing:
 *   1. Open-arrival burst admission (10x–25x exam spike shape) with explicit separate accounting
 *      of `offered`, `admitted`, `deferred`, `failed`, `completed`, `p95Ms`, and `p99Ms`
 *      (ZERO hidden dropped demand!).
 *   2. Per-owner noisy-neighbor concurrency cap + interactive-over-bulk weighted fairness without
 *      starving bulk indexing/study jobs.
 *   3. Fail-closed outage degradation router:
 *        - Provider 429/503/timeout/uncertain -> bounded fallback/quarantine, 0 overspend.
 *        - Embedding outage -> deterministic exact-identifier + FTS lexical fallback.
 *        - Scientific sandbox outage/timeout -> `inconclusive` (NEVER fake `passed`!).
 *        - Ledger unavailable -> fails closed on paid inference while manual Workspace stays live.
 */

export type WorkloadClass = 'interactive' | 'bulk';

export interface ArrivalRequest {
  readonly id: string;
  readonly ownerId: string;
  readonly workloadClass: WorkloadClass;
  readonly arrivalMs: number;
  readonly serviceMs: number;
}

export interface CapacitySchedulerConfig {
  readonly maxConcurrentTotal: number;
  readonly maxConcurrentPerOwner: number;
  readonly maxQueueDepth: number;
  /** Maximum consecutive interactive grants before yielding 1 slot to waiting bulk work (anti-starvation). */
  readonly interactiveBurstQuota: number;
}

export interface LoadSimulationMetrics {
  readonly offered: number;
  readonly admitted: number;
  readonly deferred: number;
  readonly failed: number;
  readonly completed: number;
  readonly interactiveCompleted: number;
  readonly bulkCompleted: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxObservedPerOwnerConcurrency: number;
  readonly noisyNeighborRejectedCount: number;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/**
 * Deterministic event-driven open-arrival load simulator enforcing per-owner concurrency caps,
 * bounded queue depth (deferred vs. failed accounted explicitly), and anti-starvation fairness.
 */
export function simulateOpenArrivalBurst(
  arrivals: readonly ArrivalRequest[],
  config: CapacitySchedulerConfig,
): LoadSimulationMetrics {
  const ordered = [...arrivals].sort((a, b) => a.arrivalMs - b.arrivalMs || a.id.localeCompare(b.id));
  const offered = ordered.length;

  const active: { req: ArrivalRequest; finishMs: number }[] = [];
  const activeByOwner = new Map<string, number>();
  const interactiveQueue: ArrivalRequest[] = [];
  const bulkQueue: ArrivalRequest[] = [];

  let admitted = 0;
  let deferred = 0;
  let failed = 0;
  let completed = 0;
  let interactiveCompleted = 0;
  let bulkCompleted = 0;
  let consecutiveInteractive = 0;
  let maxObservedPerOwnerConcurrency = 0;
  let noisyNeighborRejectedCount = 0;
  const latencies: number[] = [];

  const canStart = (req: ArrivalRequest): boolean => {
    if (active.length >= config.maxConcurrentTotal) return false;
    const ownerActive = activeByOwner.get(req.ownerId) ?? 0;
    return ownerActive < config.maxConcurrentPerOwner;
  };

  const startReq = (req: ArrivalRequest, nowMs: number) => {
    const ownerActive = (activeByOwner.get(req.ownerId) ?? 0) + 1;
    activeByOwner.set(req.ownerId, ownerActive);
    if (ownerActive > maxObservedPerOwnerConcurrency) {
      maxObservedPerOwnerConcurrency = ownerActive;
    }
    const finishMs = nowMs + req.serviceMs;
    active.push({ req, finishMs });
    latencies.push(finishMs - req.arrivalMs);
  };

  const drainQueues = (nowMs: number) => {
    let progressed = true;
    while (progressed && active.length < config.maxConcurrentTotal) {
      progressed = false;
      const preferBulk =
        bulkQueue.length > 0 &&
        (interactiveQueue.length === 0 || consecutiveInteractive >= config.interactiveBurstQuota);
      const firstQueue = preferBulk ? bulkQueue : interactiveQueue;
      const secondQueue = preferBulk ? interactiveQueue : bulkQueue;

      const tryPopEligible = (queue: ArrivalRequest[]): ArrivalRequest | null => {
        for (let i = 0; i < queue.length; i += 1) {
          if (canStart(queue[i])) {
            const [picked] = queue.splice(i, 1);
            return picked;
          }
        }
        return null;
      };

      const picked = tryPopEligible(firstQueue) ?? tryPopEligible(secondQueue);
      if (picked) {
        startReq(picked, nowMs);
        if (picked.workloadClass === 'interactive') {
          consecutiveInteractive += 1;
        } else {
          consecutiveInteractive = 0;
        }
        progressed = true;
      }
    }
  };

  const advanceTo = (targetMs: number) => {
    while (active.length > 0) {
      active.sort((a, b) => a.finishMs - b.finishMs);
      if (active[0].finishMs > targetMs) break;
      const done = active.shift()!;
      const prev = activeByOwner.get(done.req.ownerId) ?? 1;
      if (prev <= 1) activeByOwner.delete(done.req.ownerId);
      else activeByOwner.set(done.req.ownerId, prev - 1);
      completed += 1;
      if (done.req.workloadClass === 'interactive') interactiveCompleted += 1;
      else bulkCompleted += 1;
      drainQueues(done.finishMs);
    }
  };

  for (const req of ordered) {
    advanceTo(req.arrivalMs);
    const ownerActive = activeByOwner.get(req.ownerId) ?? 0;
    const ownerQueued =
      interactiveQueue.filter((q) => q.ownerId === req.ownerId).length +
      bulkQueue.filter((q) => q.ownerId === req.ownerId).length;

    // Noisy-neighbor cap: single owner cannot monopolize more than maxConcurrentPerOwner active + queued slots
    if (ownerActive + ownerQueued >= config.maxConcurrentPerOwner * 2) {
      failed += 1;
      noisyNeighborRejectedCount += 1;
      continue;
    }

    if (canStart(req) && (req.workloadClass === 'interactive' || interactiveQueue.length === 0)) {
      admitted += 1;
      startReq(req, req.arrivalMs);
      if (req.workloadClass === 'interactive') consecutiveInteractive += 1;
      else consecutiveInteractive = 0;
      continue;
    }

    if (interactiveQueue.length + bulkQueue.length < config.maxQueueDepth) {
      admitted += 1;
      deferred += 1;
      if (req.workloadClass === 'interactive') interactiveQueue.push(req);
      else bulkQueue.push(req);
    } else {
      failed += 1;
    }
  }

  // Drain all remaining active & queued admitted work cleanly
  advanceTo(Number.POSITIVE_INFINITY);
  // Any queued items still unrunnable (should be 0 once active drains) are drained at last completion time
  const lastFinish = latencies.length > 0 ? Math.max(...ordered.map((r) => r.arrivalMs)) : 0;
  drainQueues(lastFinish);
  advanceTo(Number.POSITIVE_INFINITY);

  latencies.sort((a, b) => a - b);
  return {
    offered,
    admitted,
    deferred,
    failed,
    completed,
    interactiveCompleted,
    bulkCompleted,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    maxObservedPerOwnerConcurrency,
    noisyNeighborRejectedCount,
  };
}

export type OutageScenario =
  | 'provider_429'
  | 'provider_503'
  | 'provider_timeout'
  | 'provider_uncertain'
  | 'embedding_outage'
  | 'sandbox_down'
  | 'ledger_unavailable';

export interface OutageDegradationDecision {
  readonly scenario: OutageScenario;
  readonly paidInferenceAdmitted: boolean;
  readonly backupAllowed: boolean;
  readonly uncertainHoldRetained: boolean;
  readonly retrievalMode: 'hybrid_full' | 'exact_and_fts_only' | 'unchanged';
  readonly verificationOutcome: 'inconclusive' | 'unverified_excerpts_only' | 'blocked';
  readonly manualWorkspaceAvailable: boolean;
  readonly fakePassedPossible: false;
}

/**
 * Authoritative V8.3 outage degradation playbook (T6.4 / F59):
 * Guarantees zero overspend, zero fake verification, and uninterrupted manual workspace availability.
 */
export function evaluateOutageDegradation(scenario: OutageScenario): OutageDegradationDecision {
  switch (scenario) {
    case 'provider_429':
      return {
        scenario,
        paidInferenceAdmitted: false,
        backupAllowed: false,
        uncertainHoldRetained: false,
        retrievalMode: 'unchanged',
        verificationOutcome: 'unverified_excerpts_only',
        manualWorkspaceAvailable: true,
        fakePassedPossible: false,
      };
    case 'provider_503':
      return {
        scenario,
        paidInferenceAdmitted: true,
        backupAllowed: true, // at most 1 designated backup when unbilled & no Retry-After
        uncertainHoldRetained: false,
        retrievalMode: 'unchanged',
        verificationOutcome: 'unverified_excerpts_only',
        manualWorkspaceAvailable: true,
        fakePassedPossible: false,
      };
    case 'provider_timeout':
    case 'provider_uncertain':
      return {
        scenario,
        paidInferenceAdmitted: false,
        backupAllowed: false,
        uncertainHoldRetained: true, // quarantine uncertain attempt; 0 retry!
        retrievalMode: 'unchanged',
        verificationOutcome: 'unverified_excerpts_only',
        manualWorkspaceAvailable: true,
        fakePassedPossible: false,
      };
    case 'embedding_outage':
      return {
        scenario,
        paidInferenceAdmitted: true,
        backupAllowed: false,
        uncertainHoldRetained: false,
        retrievalMode: 'exact_and_fts_only',
        verificationOutcome: 'unverified_excerpts_only',
        manualWorkspaceAvailable: true,
        fakePassedPossible: false,
      };
    case 'sandbox_down':
      return {
        scenario,
        paidInferenceAdmitted: true,
        backupAllowed: false,
        uncertainHoldRetained: false,
        retrievalMode: 'unchanged',
        verificationOutcome: 'inconclusive', // NEVER fake 'passed'!
        manualWorkspaceAvailable: true,
        fakePassedPossible: false,
      };
    case 'ledger_unavailable':
      return {
        scenario,
        paidInferenceAdmitted: false, // fail closed on paid inference
        backupAllowed: false,
        uncertainHoldRetained: false,
        retrievalMode: 'exact_and_fts_only',
        verificationOutcome: 'blocked',
        manualWorkspaceAvailable: true, // manual Tasks/Calendar/Docs/Flashcards stay 100% responsive!
        fakePassedPossible: false,
      };
  }
}

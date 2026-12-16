/**
 * GetStudy AI V8.3 — Sprint 8 Phase 3 Bounded Multi-Part Exercise / TD Dependency DAG (F47)
 * (Gated OFF by Default Until Qualified).
 *
 * Enforces:
 *   - Bounded section dependency DAG (max 24 parts, cycle-free, valid refs, trimmed unique IDs).
 *   - Parent total BigInt budget cap & deadline enforcement (never exceeds cap, never duplicate-bills settled work).
 *   - Resumable checked checkpoints requiring `!state.cancelled`, satisfied upstream dependencies,
 *     runnable status, and valid 64-hex V2 receipt digests for `checked_passed`.
 *   - BFS transitive invalidation when a prior assumption/part changes (preserving already-incurred settled spend!).
 *   - Whole-solution verified badge is TRUE iff `!state.cancelled` and 100% of parts are `checked_passed`.
 *
 * Pure zero-I/O server module (never imported by browser components).
 */

const MAX_DAG_PARTS = 24;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type DagPartStatus = 'pending' | 'checked_passed' | 'failed' | 'invalidated' | 'skipped_budget';

export interface ExerciseDagPartSpec {
  readonly partId: string;
  readonly label: string;
  readonly dependsOnPartIds: readonly string[];
  readonly estimatedMicroUsd: bigint;
  readonly assumptionHash: string;
}

export interface ExerciseDagPlanInput {
  readonly jobId: string;
  readonly ownerId: string;
  readonly totalBudgetMicroUsd: bigint;
  readonly deadlineMs: number;
  readonly parts: readonly ExerciseDagPartSpec[];
}

export interface ExerciseDagPartState extends ExerciseDagPartSpec {
  readonly status: DagPartStatus;
  readonly v2ReceiptDigest: string | null;
  readonly settledMicroUsd: bigint;
  readonly attemptCount: number;
}

export interface ExerciseDagState {
  readonly jobId: string;
  readonly ownerId: string;
  readonly totalBudgetMicroUsd: bigint;
  readonly totalSettledMicroUsd: bigint;
  readonly deadlineMs: number;
  readonly parts: Readonly<Record<string, ExerciseDagPartState>>;
  readonly partOrder: readonly string[];
  readonly cancelled: boolean;
}

function hasOwnPart(parts: Readonly<Record<string, ExerciseDagPartState>>, partId: string): boolean {
  return Object.prototype.hasOwnProperty.call(parts, partId);
}

export function createExerciseDagState(
  input: ExerciseDagPlanInput,
): { readonly ok: true; readonly state: ExerciseDagState } | { readonly ok: false; readonly reasonCode: string } {
  if (typeof input.jobId !== 'string' || !input.jobId.trim() || typeof input.ownerId !== 'string' || !input.ownerId.trim()) {
    return { ok: false, reasonCode: 'invalid_job_metadata' };
  }
  if (
    typeof input.totalBudgetMicroUsd !== 'bigint' ||
    input.totalBudgetMicroUsd <= 0n ||
    !Number.isSafeInteger(input.deadlineMs) ||
    input.deadlineMs <= 0
  ) {
    return { ok: false, reasonCode: 'invalid_budget_or_deadline' };
  }
  if (!Array.isArray(input.parts) || input.parts.length === 0 || input.parts.length > MAX_DAG_PARTS) {
    return { ok: false, reasonCode: 'invalid_part_count' };
  }

  const partMap = new Map<string, ExerciseDagPartSpec>();
  for (const p of input.parts) {
    const cleanId = typeof p.partId === 'string' ? p.partId.trim() : '';
    const cleanLabel = typeof p.label === 'string' ? p.label.trim() : '';
    const cleanAssumption = typeof p.assumptionHash === 'string' ? p.assumptionHash.trim() : '';
    if (!cleanId || !cleanLabel || cleanId === '__proto__' || cleanId === 'constructor' || cleanId === 'prototype' || partMap.has(cleanId)) {
      return { ok: false, reasonCode: 'duplicate_or_empty_part_id' };
    }
    if (typeof p.estimatedMicroUsd !== 'bigint' || p.estimatedMicroUsd < 0n || !cleanAssumption) {
      return { ok: false, reasonCode: 'invalid_part_spec' };
    }
    const cleanDeps: string[] = [
      ...new Set<string>(
        (Array.isArray(p.dependsOnPartIds) ? p.dependsOnPartIds : []).map((d: unknown) =>
          typeof d === 'string' ? d.trim() : '',
        ),
      ),
    ];
    if (cleanDeps.some((d) => d.length === 0)) {
      return { ok: false, reasonCode: 'invalid_part_spec' };
    }
    partMap.set(cleanId, {
      partId: cleanId,
      label: cleanLabel,
      dependsOnPartIds: cleanDeps,
      estimatedMicroUsd: p.estimatedMicroUsd,
      assumptionHash: cleanAssumption,
    });
  }

  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const pid of partMap.keys()) {
    inDegree.set(pid, 0);
    children.set(pid, []);
  }
  for (const [pid, spec] of partMap.entries()) {
    for (const dep of spec.dependsOnPartIds) {
      if (!partMap.has(dep)) {
        return { ok: false, reasonCode: `unknown_dependency:${dep}` };
      }
      children.get(dep)!.push(pid);
      inDegree.set(pid, (inDegree.get(pid) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [pid, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(pid);
  }
  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    topoOrder.push(cur);
    for (const nxt of children.get(cur) ?? []) {
      const nextDeg = (inDegree.get(nxt) ?? 0) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  if (topoOrder.length !== partMap.size) {
    return { ok: false, reasonCode: 'cyclic_dependency_graph' };
  }

  const parts: Record<string, ExerciseDagPartState> = Object.create(null);
  for (const pid of topoOrder) {
    const spec = partMap.get(pid)!;
    parts[pid] = {
      ...spec,
      status: 'pending',
      v2ReceiptDigest: null,
      settledMicroUsd: 0n,
      attemptCount: 0,
    };
  }

  return {
    ok: true,
    state: {
      jobId: input.jobId.trim(),
      ownerId: input.ownerId.trim(),
      totalBudgetMicroUsd: input.totalBudgetMicroUsd,
      totalSettledMicroUsd: 0n,
      deadlineMs: input.deadlineMs,
      parts,
      partOrder: topoOrder,
      cancelled: false,
    },
  };
}

export function selectNextRunnableDagPart(
  state: ExerciseDagState,
  elapsedMs: number,
): {
  readonly partId: string | null;
  readonly reasonCode:
    | 'ready'
    | 'job_cancelled'
    | 'deadline_exceeded'
    | 'all_completed'
    | 'blocked_by_budget'
    | 'blocked_by_dependencies_or_failures';
} {
  if (state.cancelled) return { partId: null, reasonCode: 'job_cancelled' };
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= state.deadlineMs) {
    return { partId: null, reasonCode: 'deadline_exceeded' };
  }

  const remainingBudget = state.totalBudgetMicroUsd - state.totalSettledMicroUsd;
  let allPassed = true;
  let sawBudgetBlocked = false;

  for (const pid of state.partOrder) {
    if (!hasOwnPart(state.parts, pid)) continue;
    const part = state.parts[pid];
    if (part.status !== 'checked_passed') allPassed = false;
    if (part.status !== 'pending' && part.status !== 'invalidated') continue;

    const depsSatisfied = part.dependsOnPartIds.every(
      (depId) =>
        hasOwnPart(state.parts, depId) &&
        state.parts[depId].status === 'checked_passed' &&
        typeof state.parts[depId].v2ReceiptDigest === 'string' &&
        SHA256_RE.test(state.parts[depId].v2ReceiptDigest),
    );
    if (!depsSatisfied) continue;

    if (part.estimatedMicroUsd > remainingBudget) {
      sawBudgetBlocked = true;
      continue;
    }
    return { partId: pid, reasonCode: 'ready' };
  }

  if (allPassed) return { partId: null, reasonCode: 'all_completed' };
  if (sawBudgetBlocked) return { partId: null, reasonCode: 'blocked_by_budget' };
  return { partId: null, reasonCode: 'blocked_by_dependencies_or_failures' };
}

export function recordDagPartCheckpoint(
  state: ExerciseDagState,
  args: {
    readonly partId: string;
    readonly outcome: 'checked_passed' | 'failed';
    readonly v2ReceiptDigest: string | null;
    readonly billedMicroUsd: bigint;
  },
): { readonly ok: true; readonly state: ExerciseDagState } | { readonly ok: false; readonly reasonCode: string } {
  // S8-R1-F2: Enforce cancellation lock, strict own-property lookup, outcome allowlist,
  // runnable status, upstream dependencies, and parent BigInt budget cap!
  if (state.cancelled) return { ok: false, reasonCode: 'job_cancelled' };
  const cleanId = typeof args.partId === 'string' ? args.partId.trim() : '';
  if (!cleanId || !hasOwnPart(state.parts, cleanId)) {
    return { ok: false, reasonCode: 'unknown_part_id' };
  }
  if (args.outcome !== 'checked_passed' && args.outcome !== 'failed') {
    return { ok: false, reasonCode: 'invalid_outcome' };
  }
  if (typeof args.billedMicroUsd !== 'bigint' || args.billedMicroUsd < 0n) {
    return { ok: false, reasonCode: 'negative_billed_cost' };
  }

  const existing = state.parts[cleanId];
  if (existing.status === 'checked_passed') {
    return { ok: false, reasonCode: 'already_settled_checked_part' };
  }
  if (existing.status !== 'pending' && existing.status !== 'invalidated') {
    return { ok: false, reasonCode: 'part_not_runnable' };
  }

  const depsSatisfied = existing.dependsOnPartIds.every(
    (depId) =>
      hasOwnPart(state.parts, depId) &&
      state.parts[depId].status === 'checked_passed' &&
      typeof state.parts[depId].v2ReceiptDigest === 'string' &&
      SHA256_RE.test(state.parts[depId].v2ReceiptDigest),
  );
  if (!depsSatisfied) {
    return { ok: false, reasonCode: 'upstream_dependencies_not_satisfied' };
  }

  if (state.totalSettledMicroUsd + args.billedMicroUsd > state.totalBudgetMicroUsd) {
    return { ok: false, reasonCode: 'budget_cap_exceeded' };
  }
  if (args.outcome === 'checked_passed' && (!args.v2ReceiptDigest || !SHA256_RE.test(args.v2ReceiptDigest))) {
    return { ok: false, reasonCode: 'missing_valid_v2_receipt_digest' };
  }

  const nextParts: Record<string, ExerciseDagPartState> = Object.assign(Object.create(null), state.parts);
  nextParts[cleanId] = {
    ...existing,
    status: args.outcome,
    v2ReceiptDigest: args.outcome === 'checked_passed' ? args.v2ReceiptDigest : null,
    settledMicroUsd: existing.settledMicroUsd + args.billedMicroUsd,
    attemptCount: existing.attemptCount + 1,
  };

  return {
    ok: true,
    state: {
      ...state,
      totalSettledMicroUsd: state.totalSettledMicroUsd + args.billedMicroUsd,
      parts: nextParts,
    },
  };
}

/**
 * Transitively invalidates a part and every downstream dependent part when an assumption genuinely changes.
 * Preserves already-incurred `totalSettledMicroUsd` (never refunds incurred provider spend).
 */
export function invalidateDagAssumptionTransitive(
  state: ExerciseDagState,
  changedPartId: string,
  newAssumptionHash: string,
): { readonly invalidatedPartIds: readonly string[]; readonly state: ExerciseDagState } {
  const cleanId = typeof changedPartId === 'string' ? changedPartId.trim() : '';
  const cleanHash = typeof newAssumptionHash === 'string' ? newAssumptionHash.trim() : '';
  if (!cleanId || !cleanHash || !hasOwnPart(state.parts, cleanId)) {
    return { invalidatedPartIds: [], state };
  }
  if (state.parts[cleanId].assumptionHash === cleanHash) {
    // No-op when assumption hash did not actually change (cannot reset failed parts for free)
    return { invalidatedPartIds: [], state };
  }

  const dependents = new Map<string, string[]>();
  for (const pid of state.partOrder) dependents.set(pid, []);
  for (const pid of state.partOrder) {
    if (!hasOwnPart(state.parts, pid)) continue;
    for (const dep of state.parts[pid].dependsOnPartIds) {
      dependents.get(dep)?.push(pid);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [cleanId];
  const nextParts: Record<string, ExerciseDagPartState> = Object.assign(Object.create(null), state.parts);
  const invalidated: string[] = [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur) || !hasOwnPart(nextParts, cur)) continue;
    visited.add(cur);
    const part = nextParts[cur];
    nextParts[cur] = {
      ...part,
      assumptionHash: cur === cleanId ? cleanHash : part.assumptionHash,
      status: 'invalidated',
      v2ReceiptDigest: null,
    };
    invalidated.push(cur);
    for (const child of dependents.get(cur) ?? []) {
      if (!visited.has(child)) queue.push(child);
    }
  }

  return {
    invalidatedPartIds: invalidated,
    state: {
      ...state,
      parts: nextParts,
    },
  };
}

export function summarizeExerciseDagPublication(state: ExerciseDagState): {
  readonly checkedPassedPartIds: readonly string[];
  readonly pendingOrInvalidatedPartIds: readonly string[];
  readonly failedPartIds: readonly string[];
  /** Whole-solution badge is TRUE iff NOT cancelled and 100% of parts passed independent V2 checks! */
  readonly wholeSolutionVerified: boolean;
} {
  const checkedPassedPartIds: string[] = [];
  const pendingOrInvalidatedPartIds: string[] = [];
  const failedPartIds: string[] = [];

  for (const pid of state.partOrder) {
    if (!hasOwnPart(state.parts, pid)) continue;
    const p = state.parts[pid];
    if (p.status === 'checked_passed' && p.v2ReceiptDigest && SHA256_RE.test(p.v2ReceiptDigest)) {
      checkedPassedPartIds.push(pid);
    } else if (p.status === 'failed') {
      failedPartIds.push(pid);
    } else {
      pendingOrInvalidatedPartIds.push(pid);
    }
  }

  return {
    checkedPassedPartIds,
    pendingOrInvalidatedPartIds,
    failedPartIds,
    wholeSolutionVerified:
      !state.cancelled &&
      state.partOrder.length > 0 &&
      checkedPassedPartIds.length === state.partOrder.length &&
      failedPartIds.length === 0 &&
      pendingOrInvalidatedPartIds.length === 0,
  };
}

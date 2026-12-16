/**
 * GetStudy AI V8.3 — Exercise-Scoped Scientific Working State & Transitive Dependency Invalidation
 * (Sprint 5 T5.3 — F34, F35, §07.4).
 *
 * Pure zero-I/O deep module separating ephemeral scientific problem-solving working state
 * from durable student preferences:
 *   1. Structured per-session state (`sessionRevision`, `activeSubjectId`, `activeExerciseId`,
 *      `sourceVersions`, `notation`, `assumptions`, `verifiedFacts` with `dependsOn*` &
 *      `checkReceiptId`, `unresolved[]`, `checkpointMessageIds[]`).
 *   2. Strict Compare-And-Swap (`expectedRevision === current.sessionRevision`) preventing
 *      lost concurrent turn updates.
 *   3. Transitive BFS invalidation when an assumption (e.g. period `T=2` or lag sign),
 *      notation symbol, or source version changes — invalidating ONLY transitively dependent
 *      facts while leaving unrelated facts and topics intact.
 *   4. Topic switch unloading/restoring with stale-source validation on return.
 *   5. Bounded threshold compaction that preserves source IDs/versions, active assumptions,
 *      valid fact receipt IDs, and unresolved items without promoting summaries to truth.
 */

export interface SourceVersionRef {
  readonly documentId: string;
  readonly sourceVersion: string;
  readonly representationId: string;
  readonly pageDigest: string;
}

export interface AssumptionEntry {
  readonly assumptionId: string;
  readonly label: string;
  readonly value: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface VerifiedFactEntry {
  readonly factId: string;
  readonly statement: string;
  readonly checkReceiptId: string;
  readonly dependsOnAssumptions: readonly string[];
  readonly dependsOnSources: readonly string[];
  readonly dependsOnNotation: readonly string[];
  readonly dependsOnFacts: readonly string[];
  readonly status: 'valid' | 'invalidated';
  readonly invalidatedReason: string | null;
  readonly invalidatedAtRevision: number | null;
}

export interface UnresolvedQuestionItem {
  readonly itemId: string;
  readonly description: string;
  readonly createdAtRevision: number;
}

export interface TopicWorkingSlice {
  readonly topicKey: string;
  readonly subjectId: string | null;
  readonly exerciseId: string | null;
  readonly activeSkillId: string | null;
  readonly sourceVersions: Readonly<Record<string, SourceVersionRef>>;
  readonly notation: Readonly<Record<string, string>>;
  readonly assumptions: Readonly<Record<string, AssumptionEntry>>;
  readonly verifiedFacts: Readonly<Record<string, VerifiedFactEntry>>;
  readonly unresolved: readonly UnresolvedQuestionItem[];
  readonly savedAtRevision: number;
}

export interface CompactionCheckpoint {
  readonly checkpointRevision: number;
  readonly compactedMessageCount: number;
  readonly retainedMessageIds: readonly string[];
  readonly preservedSourceVersions: readonly SourceVersionRef[];
  readonly preservedAssumptionIds: readonly string[];
  readonly preservedValidFactReceiptIds: readonly string[];
  readonly preservedUnresolvedIds: readonly string[];
  /** Compaction checkpoints are strictly non-authoritative summaries; never promoted to verified truth. */
  readonly authoritative: false;
  readonly summaryNote: string;
}

export interface ScientificWorkingState {
  readonly sessionId: string;
  readonly ownerId: string;
  readonly sessionRevision: number;
  readonly activeTopicKey: string;
  readonly activeSubjectId: string | null;
  readonly activeExerciseId: string | null;
  readonly activeSkillId: string | null;
  readonly sourceVersions: Readonly<Record<string, SourceVersionRef>>;
  readonly notation: Readonly<Record<string, string>>;
  readonly assumptions: Readonly<Record<string, AssumptionEntry>>;
  readonly verifiedFacts: Readonly<Record<string, VerifiedFactEntry>>;
  readonly unresolved: readonly UnresolvedQuestionItem[];
  readonly checkpointMessageIds: readonly string[];
  readonly topicSnapshots: Readonly<Record<string, TopicWorkingSlice>>;
  readonly lastCompaction: CompactionCheckpoint | null;
}

export interface WorkingStatePatch {
  readonly upsertSources?: readonly SourceVersionRef[];
  readonly removeSourceIds?: readonly string[];
  readonly upsertNotation?: Readonly<Record<string, string>>;
  readonly upsertAssumptions?: readonly { readonly assumptionId: string; readonly label: string; readonly value: string; readonly updatedAt: string }[];
  readonly upsertFacts?: readonly Omit<VerifiedFactEntry, 'status' | 'invalidatedReason' | 'invalidatedAtRevision'>[];
  readonly addUnresolved?: readonly { readonly itemId: string; readonly description: string }[];
  readonly resolveUnresolvedIds?: readonly string[];
  readonly appendCheckpointMessageIds?: readonly string[];
  readonly activeSkillId?: string | null;
}

export type WorkingStatePatchResult =
  | {
      readonly ok: true;
      readonly state: ScientificWorkingState;
      readonly invalidatedFactIds: readonly string[];
      readonly changedRoots: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: 'cas_conflict' | 'invalid_fact_receipt' | 'invalid_input';
      readonly expectedRevision?: number;
      readonly actualRevision?: number;
      readonly details: string;
    };

export function createInitialWorkingState(params: {
  readonly sessionId: string;
  readonly ownerId: string;
  readonly activeSubjectId?: string | null;
  readonly activeExerciseId?: string | null;
  readonly activeSkillId?: string | null;
  readonly topicKey?: string;
}): ScientificWorkingState {
  const activeSubjectId = params.activeSubjectId ?? null;
  const activeExerciseId = params.activeExerciseId ?? null;
  const activeTopicKey = params.topicKey ?? buildTopicKey(activeSubjectId, activeExerciseId);
  return {
    sessionId: params.sessionId,
    ownerId: params.ownerId,
    sessionRevision: 0,
    activeTopicKey,
    activeSubjectId,
    activeExerciseId,
    activeSkillId: params.activeSkillId ?? null,
    sourceVersions: {},
    notation: {},
    assumptions: {},
    verifiedFacts: {},
    unresolved: [],
    checkpointMessageIds: [],
    topicSnapshots: {},
    lastCompaction: null,
  };
}

export function buildTopicKey(subjectId: string | null, exerciseId: string | null): string {
  return `${subjectId ?? 'general'}::${exerciseId ?? 'open'}`;
}

/**
 * Computes transitive invalidation closure over `verifiedFacts` given changed root keys:
 *   - `assumption:<id>`
 *   - `source:<docId>`
 *   - `notation:<symbol>`
 * Any fact directly depending on a changed root — OR transitively depending on an
 * invalidated fact via `dependsOnFacts` — is marked `invalidated`. Unrelated facts stay `valid`.
 */
function invalidateTransitively(
  facts: Record<string, VerifiedFactEntry>,
  changedAssumptions: ReadonlySet<string>,
  changedSources: ReadonlySet<string>,
  changedNotation: ReadonlySet<string>,
  nextRevision: number,
): string[] {
  const newlyInvalidated = new Set<string>();
  const queue: string[] = [];

  for (const [factId, fact] of Object.entries(facts)) {
    if (fact.status === 'invalidated') continue;
    const hitAssumption = fact.dependsOnAssumptions.find((id) => changedAssumptions.has(id));
    const hitSource = fact.dependsOnSources.find((id) => changedSources.has(id));
    const hitNotation = fact.dependsOnNotation.find((sym) => changedNotation.has(sym));
    const hitAlreadyInvalidParent = fact.dependsOnFacts.find(
      (parentId) => facts[parentId]?.status === 'invalidated',
    );
    const reason = hitAssumption
      ? `assumption_changed:${hitAssumption}`
      : hitSource
        ? `source_version_changed:${hitSource}`
        : hitNotation
          ? `notation_changed:${hitNotation}`
          : hitAlreadyInvalidParent
            ? `parent_fact_invalidated:${hitAlreadyInvalidParent}`
            : null;
    if (reason) {
      facts[factId] = {
        ...fact,
        status: 'invalidated',
        invalidatedReason: reason,
        invalidatedAtRevision: nextRevision,
      };
      newlyInvalidated.add(factId);
      queue.push(factId);
    }
  }

  // BFS transitive cascade through dependsOnFacts
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    for (const [factId, fact] of Object.entries(facts)) {
      if (fact.status === 'invalidated') continue;
      if (fact.dependsOnFacts.includes(parentId)) {
        facts[factId] = {
          ...fact,
          status: 'invalidated',
          invalidatedReason: `transitive_fact_invalidated:${parentId}`,
          invalidatedAtRevision: nextRevision,
        };
        newlyInvalidated.add(factId);
        queue.push(factId);
      }
    }
  }

  return [...newlyInvalidated].sort();
}

/**
 * Applies a CAS-fenced working-state patch with automatic transitive dependency invalidation.
 */
export function applyWorkingStatePatch(
  current: ScientificWorkingState,
  expectedRevision: number,
  patch: WorkingStatePatch,
): WorkingStatePatchResult {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== current.sessionRevision) {
    return {
      ok: false,
      code: 'cas_conflict',
      expectedRevision,
      actualRevision: current.sessionRevision,
      details: `Stale sessionRevision: expected ${expectedRevision}, actual ${current.sessionRevision}`,
    };
  }

  const nextRevision = current.sessionRevision + 1;
  const sourceVersions: Record<string, SourceVersionRef> = { ...current.sourceVersions };
  const notation: Record<string, string> = { ...current.notation };
  const assumptions: Record<string, AssumptionEntry> = { ...current.assumptions };
  const verifiedFacts: Record<string, VerifiedFactEntry> = { ...current.verifiedFacts };

  const changedSources = new Set<string>();
  const changedAssumptions = new Set<string>();
  const changedNotation = new Set<string>();
  const changedRoots: string[] = [];

  for (const src of patch.upsertSources ?? []) {
    const prev = sourceVersions[src.documentId];
    if (
      prev &&
      (prev.sourceVersion !== src.sourceVersion ||
        prev.representationId !== src.representationId ||
        prev.pageDigest !== src.pageDigest)
    ) {
      changedSources.add(src.documentId);
      changedRoots.push(`source:${src.documentId}`);
    }
    sourceVersions[src.documentId] = src;
  }

  for (const docId of patch.removeSourceIds ?? []) {
    if (Object.prototype.hasOwnProperty.call(sourceVersions, docId)) {
      delete sourceVersions[docId];
      changedSources.add(docId);
      changedRoots.push(`source:${docId}`);
    }
  }

  for (const [symbol, def] of Object.entries(patch.upsertNotation ?? {})) {
    if (Object.prototype.hasOwnProperty.call(notation, symbol) && notation[symbol] !== def) {
      changedNotation.add(symbol);
      changedRoots.push(`notation:${symbol}`);
    }
    notation[symbol] = def;
  }

  for (const item of patch.upsertAssumptions ?? []) {
    const prev = assumptions[item.assumptionId];
    if (prev && prev.value !== item.value) {
      changedAssumptions.add(item.assumptionId);
      changedRoots.push(`assumption:${item.assumptionId}`);
    }
    assumptions[item.assumptionId] = {
      assumptionId: item.assumptionId,
      label: item.label,
      value: item.value,
      revision: prev ? prev.revision + 1 : 1,
      updatedAt: item.updatedAt,
    };
  }

  for (const fact of patch.upsertFacts ?? []) {
    if (!fact.checkReceiptId || fact.checkReceiptId.trim().length === 0) {
      return {
        ok: false,
        code: 'invalid_fact_receipt',
        details: `Verified fact ${fact.factId} requires a non-empty checkReceiptId`,
      };
    }
    verifiedFacts[fact.factId] = {
      ...fact,
      status: 'valid',
      invalidatedReason: null,
      invalidatedAtRevision: null,
    };
  }

  const invalidatedFactIds = invalidateTransitively(
    verifiedFacts,
    changedAssumptions,
    changedSources,
    changedNotation,
    nextRevision,
  );

  const resolvedSet = new Set(patch.resolveUnresolvedIds ?? []);
  const unresolvedMap = new Map<string, UnresolvedQuestionItem>();
  for (const item of current.unresolved) {
    if (!resolvedSet.has(item.itemId)) unresolvedMap.set(item.itemId, item);
  }
  for (const item of patch.addUnresolved ?? []) {
    unresolvedMap.set(item.itemId, {
      itemId: item.itemId,
      description: item.description,
      createdAtRevision: nextRevision,
    });
  }

  const seenMsg = new Set(current.checkpointMessageIds);
  const checkpointMessageIds = [...current.checkpointMessageIds];
  for (const mid of patch.appendCheckpointMessageIds ?? []) {
    if (!seenMsg.has(mid)) {
      seenMsg.add(mid);
      checkpointMessageIds.push(mid);
    }
  }

  return {
    ok: true,
    state: {
      ...current,
      sessionRevision: nextRevision,
      activeSkillId: patch.activeSkillId !== undefined ? patch.activeSkillId : current.activeSkillId,
      sourceVersions,
      notation,
      assumptions,
      verifiedFacts,
      unresolved: [...unresolvedMap.values()],
      checkpointMessageIds,
    },
    invalidatedFactIds,
    changedRoots,
  };
}

/**
 * Switches active topic/exercise under CAS:
 *   - Saves the current topic's working slice into `topicSnapshots` (unloading its skill & evidence).
 *   - Restores the target topic's latest snapshot if present, re-validating every restored fact
 *     against `liveSourceVersions` so stale sources invalidate dependent facts immediately on return.
 */
export function switchSessionTopic(
  current: ScientificWorkingState,
  expectedRevision: number,
  target: {
    readonly subjectId: string | null;
    readonly exerciseId: string | null;
    readonly nextSkillId?: string | null;
    readonly liveSourceVersions?: Readonly<Record<string, SourceVersionRef>>;
  },
): WorkingStatePatchResult {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== current.sessionRevision) {
    return {
      ok: false,
      code: 'cas_conflict',
      expectedRevision,
      actualRevision: current.sessionRevision,
      details: `Stale sessionRevision on topic switch: expected ${expectedRevision}, actual ${current.sessionRevision}`,
    };
  }

  const nextRevision = current.sessionRevision + 1;
  const nextTopicKey = buildTopicKey(target.subjectId, target.exerciseId);

  // Save outgoing topic slice
  const topicSnapshots: Record<string, TopicWorkingSlice> = {
    ...current.topicSnapshots,
    [current.activeTopicKey]: {
      topicKey: current.activeTopicKey,
      subjectId: current.activeSubjectId,
      exerciseId: current.activeExerciseId,
      activeSkillId: current.activeSkillId,
      sourceVersions: current.sourceVersions,
      notation: current.notation,
      assumptions: current.assumptions,
      verifiedFacts: current.verifiedFacts,
      unresolved: current.unresolved,
      savedAtRevision: current.sessionRevision,
    },
  };

  const restored = Object.prototype.hasOwnProperty.call(topicSnapshots, nextTopicKey)
    ? topicSnapshots[nextTopicKey]
    : null;

  if (!restored) {
    return {
      ok: true,
      state: {
        ...current,
        sessionRevision: nextRevision,
        activeTopicKey: nextTopicKey,
        activeSubjectId: target.subjectId,
        activeExerciseId: target.exerciseId,
        activeSkillId: target.nextSkillId ?? null,
        sourceVersions: target.liveSourceVersions ? { ...target.liveSourceVersions } : {},
        notation: {},
        assumptions: {},
        verifiedFacts: {},
        unresolved: [],
        topicSnapshots,
      },
      invalidatedFactIds: [],
      changedRoots: [],
    };
  }

  // Re-validate restored slice against liveSourceVersions if supplied
  const mergedSources: Record<string, SourceVersionRef> = { ...restored.sourceVersions };
  const changedSources = new Set<string>();
  const changedRoots: string[] = [];
  if (target.liveSourceVersions) {
    for (const [docId, prev] of Object.entries(restored.sourceVersions)) {
      const live = target.liveSourceVersions[docId];
      if (
        !live ||
        live.sourceVersion !== prev.sourceVersion ||
        live.representationId !== prev.representationId ||
        live.pageDigest !== prev.pageDigest
      ) {
        changedSources.add(docId);
        changedRoots.push(`source:${docId}`);
        if (live) {
          mergedSources[docId] = live;
        } else {
          delete mergedSources[docId];
        }
      }
    }
  }

  const restoredFacts: Record<string, VerifiedFactEntry> = { ...restored.verifiedFacts };
  const invalidatedFactIds = invalidateTransitively(
    restoredFacts,
    new Set(),
    changedSources,
    new Set(),
    nextRevision,
  );

  return {
    ok: true,
    state: {
      ...current,
      sessionRevision: nextRevision,
      activeTopicKey: nextTopicKey,
      activeSubjectId: target.subjectId,
      activeExerciseId: target.exerciseId,
      activeSkillId: target.nextSkillId !== undefined ? target.nextSkillId : restored.activeSkillId,
      sourceVersions: mergedSources,
      notation: restored.notation,
      assumptions: restored.assumptions,
      verifiedFacts: restoredFacts,
      unresolved: restored.unresolved,
      topicSnapshots,
    },
    invalidatedFactIds,
    changedRoots,
  };
}

/**
 * Returns ONLY currently valid verified facts (invalidated facts are strictly excluded from prompt context).
 */
export function getActiveVerifiedFacts(state: ScientificWorkingState): readonly VerifiedFactEntry[] {
  return Object.values(state.verifiedFacts).filter((f) => f.status === 'valid');
}

/**
 * Bounded threshold compaction (F35): trims old checkpoint message IDs above `maxRetainedMessages`
 * while preserving EVERY active source version, assumption ID, valid verified fact receipt ID,
 * and unresolved item. Explicitly marks `authoritative: false` so compacted notes can never be
 * promoted to verified scientific truth.
 */
export function compactWorkingState(
  current: ScientificWorkingState,
  expectedRevision: number,
  options: { readonly maxRetainedMessages: number; readonly summaryNote: string },
): WorkingStatePatchResult {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== current.sessionRevision) {
    return {
      ok: false,
      code: 'cas_conflict',
      expectedRevision,
      actualRevision: current.sessionRevision,
      details: `Stale sessionRevision on compaction: expected ${expectedRevision}, actual ${current.sessionRevision}`,
    };
  }
  if (!Number.isSafeInteger(options.maxRetainedMessages) || options.maxRetainedMessages < 1) {
    return {
      ok: false,
      code: 'invalid_input',
      details: 'maxRetainedMessages must be a positive integer',
    };
  }

  const total = current.checkpointMessageIds.length;
  const keepCount = Math.min(total, options.maxRetainedMessages);
  const retainedMessageIds = current.checkpointMessageIds.slice(total - keepCount);
  const compactedMessageCount = total - retainedMessageIds.length;
  const nextRevision = current.sessionRevision + 1;

  const checkpoint: CompactionCheckpoint = {
    checkpointRevision: nextRevision,
    compactedMessageCount,
    retainedMessageIds,
    preservedSourceVersions: Object.values(current.sourceVersions),
    preservedAssumptionIds: Object.keys(current.assumptions).sort(),
    preservedValidFactReceiptIds: getActiveVerifiedFacts(current)
      .map((f) => f.checkReceiptId)
      .sort(),
    preservedUnresolvedIds: current.unresolved.map((u) => u.itemId).sort(),
    authoritative: false,
    summaryNote: options.summaryNote.trim().slice(0, 1000),
  };

  return {
    ok: true,
    state: {
      ...current,
      sessionRevision: nextRevision,
      checkpointMessageIds: retainedMessageIds,
      lastCompaction: checkpoint,
    },
    invalidatedFactIds: [],
    changedRoots: [],
  };
}

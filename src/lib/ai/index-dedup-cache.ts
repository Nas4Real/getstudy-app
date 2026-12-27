import { createHash } from 'node:crypto';
import { canonicalSnapshotJson as canonicalJson } from './account-reads.ts';

/**
 * GetStudy AI V8.3 — Sprint 7 Phase 2 Engines:
 *   - F15: Per-owner incremental ingestion, dedup (zero cross-account disclosure),
 *          generation retirement, and exact storage metering.
 *   - F36: Provider prefix caching eligibility, cold-miss worst-case BigInt reservation,
 *          and measured billed read/write reconciliation.
 *   - F37: Fact dependency graph & exact deterministic calculation reuse
 *          (private generated answer cache hard-locked OFF).
 *
 * Pure zero-I/O server module (uses node:crypto; never imported by browser components).
 */

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

// ============================================================================
// F15 — Per-Owner Incremental Ingestion, Dedup & Storage Metering
// ============================================================================

export interface OwnerIndexedRepresentation {
  readonly indexId: string;
  readonly ownerId: string;
  readonly contentSha256: string;
  readonly representationId: string;
  readonly embeddingSpaceId: string;
  readonly rightsVersion: number;
  readonly generation: number;
  readonly retired: boolean;
  readonly revoked: boolean;
  readonly pages: number;
  readonly tokens: number;
  readonly rawBytes: number;
  readonly indexBytes: number;
  readonly vectorDimensions: number;
  readonly vectorCount: number;
  readonly lazyRenderCount: number;
  readonly documentIds: readonly string[];
}

export interface IndexDedupCandidate {
  readonly ownerId: string;
  readonly documentId: string;
  readonly contentSha256: string;
  readonly representationId: string;
  readonly embeddingSpaceId: string;
  readonly rightsVersion: number;
}

export interface IndexDedupDecision {
  readonly reusable: boolean;
  readonly action: 'reuse_existing' | 'index_fresh';
  readonly matchedIndexId: string | null;
  readonly reasonCode:
    | 'exact_owner_representation_match'
    | 'no_matching_owner_representation'
    | 'embedding_space_changed'
    | 'rights_version_changed'
    | 'generation_retired_or_revoked';
}

export interface OwnerStorageMeter {
  readonly ownerId: string;
  readonly activeIndexCount: number;
  readonly retiredGenerationCount: number;
  readonly totalPages: number;
  readonly totalTokens: number;
  readonly totalRawBytes: number;
  readonly totalIndexBytes: number;
  readonly totalVectors: number;
  readonly maxVectorDimensions: number;
  readonly totalLazyRenders: number;
}

export class OwnerIndexDedupRegistry {
  private readonly entries = new Map<string, OwnerIndexedRepresentation>();

  /**
   * Registers or updates an owner's active indexed representation.
   * Strictly scoped to `entry.ownerId` — forbids cross-owner indexId overwrite (S7-R1-F7).
   */
  register(entry: OwnerIndexedRepresentation): void {
    if (
      !entry.indexId?.trim() ||
      !entry.ownerId?.trim() ||
      !entry.contentSha256?.trim() ||
      !entry.representationId?.trim() ||
      !entry.embeddingSpaceId?.trim()
    ) {
      throw new Error(
        'OwnerIndexedRepresentation requires non-empty indexId, ownerId, contentSha256, representationId, embeddingSpaceId',
      );
    }
    const cleanDocs = [...new Set(entry.documentIds.filter((d) => typeof d === 'string' && d.trim().length > 0))];
    if (cleanDocs.length === 0) {
      throw new Error('OwnerIndexedRepresentation requires at least one non-empty documentId');
    }
    const existing = this.entries.get(entry.indexId);
    if (existing && existing.ownerId !== entry.ownerId) {
      throw new Error(`Cross-owner indexId overwrite forbidden: ${entry.indexId}`);
    }
    this.entries.set(entry.indexId, {
      ...entry,
      documentIds: cleanDocs,
    });
  }

  /**
   * Evaluates whether `candidate` may reuse an existing index strictly within the
   * SAME ownerId. Never consults or discloses entries belonging to other accounts!
   */
  evaluateDedup(candidate: IndexDedupCandidate): IndexDedupDecision {
    let sawSameOwnerContent = false;
    let sawSpaceMismatch = false;
    let sawRightsMismatch = false;
    let sawRetiredOrRevoked = false;

    for (const entry of this.entries.values()) {
      if (entry.ownerId !== candidate.ownerId) continue;
      if (entry.contentSha256 !== candidate.contentSha256) continue;
      if (entry.representationId !== candidate.representationId) continue;

      sawSameOwnerContent = true;

      if (entry.retired || entry.revoked) {
        sawRetiredOrRevoked = true;
        continue;
      }
      if (entry.embeddingSpaceId !== candidate.embeddingSpaceId) {
        sawSpaceMismatch = true;
        continue;
      }
      if (entry.rightsVersion !== candidate.rightsVersion) {
        sawRightsMismatch = true;
        continue;
      }

      return {
        reusable: true,
        action: 'reuse_existing',
        matchedIndexId: entry.indexId,
        reasonCode: 'exact_owner_representation_match',
      };
    }

    if (!sawSameOwnerContent) {
      return {
        reusable: false,
        action: 'index_fresh',
        matchedIndexId: null,
        reasonCode: 'no_matching_owner_representation',
      };
    }
    if (sawSpaceMismatch) {
      return {
        reusable: false,
        action: 'index_fresh',
        matchedIndexId: null,
        reasonCode: 'embedding_space_changed',
      };
    }
    if (sawRightsMismatch) {
      return {
        reusable: false,
        action: 'index_fresh',
        matchedIndexId: null,
        reasonCode: 'rights_version_changed',
      };
    }
    return {
      reusable: false,
      action: 'index_fresh',
      matchedIndexId: null,
      reasonCode: sawRetiredOrRevoked ? 'generation_retired_or_revoked' : 'no_matching_owner_representation',
    };
  }

  attachDocument(ownerId: string, indexId: string, documentId: string): boolean {
    const existing = this.entries.get(indexId);
    if (!existing || existing.ownerId !== ownerId || existing.retired || existing.revoked || !documentId.trim()) {
      return false;
    }
    if (!existing.documentIds.includes(documentId)) {
      this.entries.set(indexId, {
        ...existing,
        documentIds: [...existing.documentIds, documentId],
      });
    }
    return true;
  }

  detachOrPurgeDocument(ownerId: string, documentId: string): { readonly purgedIndexIds: readonly string[] } {
    const purged: string[] = [];
    for (const [id, entry] of this.entries.entries()) {
      if (entry.ownerId !== ownerId) continue;
      if (!entry.documentIds.includes(documentId)) continue;
      const remaining = entry.documentIds.filter((d) => d !== documentId);
      if (remaining.length === 0) {
        this.entries.delete(id);
        purged.push(id);
      } else {
        this.entries.set(id, { ...entry, documentIds: remaining });
      }
    }
    return { purgedIndexIds: purged };
  }

  retireEmbeddingSpace(ownerId: string, obsoleteSpaceId: string): number {
    let retiredCount = 0;
    for (const [id, entry] of this.entries.entries()) {
      if (entry.ownerId === ownerId && entry.embeddingSpaceId === obsoleteSpaceId && !entry.retired) {
        this.entries.set(id, { ...entry, retired: true });
        retiredCount += 1;
      }
    }
    return retiredCount;
  }

  revokeRepresentation(ownerId: string, representationId: string): number {
    let revokedCount = 0;
    for (const [id, entry] of this.entries.entries()) {
      if (entry.ownerId === ownerId && entry.representationId === representationId && !entry.revoked) {
        this.entries.set(id, { ...entry, revoked: true });
        revokedCount += 1;
      }
    }
    return revokedCount;
  }

  computeOwnerStorageMeter(ownerId: string): OwnerStorageMeter {
    let activeIndexCount = 0;
    let retiredGenerationCount = 0;
    let totalPages = 0;
    let totalTokens = 0;
    let totalRawBytes = 0;
    let totalIndexBytes = 0;
    let totalVectors = 0;
    let maxVectorDimensions = 0;
    let totalLazyRenders = 0;

    for (const entry of this.entries.values()) {
      if (entry.ownerId !== ownerId) continue;
      if (entry.retired || entry.revoked) {
        retiredGenerationCount += 1;
        continue;
      }
      activeIndexCount += 1;
      totalPages += entry.pages;
      totalTokens += entry.tokens;
      totalRawBytes += entry.rawBytes;
      totalIndexBytes += entry.indexBytes;
      totalVectors += entry.vectorCount;
      if (entry.vectorDimensions > maxVectorDimensions) {
        maxVectorDimensions = entry.vectorDimensions;
      }
      totalLazyRenders += entry.lazyRenderCount;
    }

    return {
      ownerId,
      activeIndexCount,
      retiredGenerationCount,
      totalPages,
      totalTokens,
      totalRawBytes,
      totalIndexBytes,
      totalVectors,
      maxVectorDimensions,
      totalLazyRenders,
    };
  }
}

// ============================================================================
// F36 — Provider Prefix Caching Economics (Always Reserved Cold)
// ============================================================================

export interface PrefixCachePolicyInput {
  readonly providerId: string;
  readonly modelRevision: string;
  readonly promptDigest: string;
  readonly policyVersion: number;
  readonly prefixCacheQualified: boolean;
  readonly staticPrefixContainsPrivateContext: boolean;
  readonly revoked: boolean;
  readonly ttlSeconds: number;
  readonly ageSeconds: number;
}

export interface PrefixCacheEligibilityResult {
  readonly eligible: boolean;
  readonly prefixKey: string | null;
  readonly reasonCode:
    | 'eligible_static_prefix'
    | 'prefix_cache_not_qualified'
    | 'private_context_in_shared_prefix_forbidden'
    | 'prefix_revoked'
    | 'prefix_ttl_expired'
    | 'invalid_prefix_metadata';
}

export function evaluatePrefixCacheEligibility(
  input: PrefixCachePolicyInput,
): PrefixCacheEligibilityResult {
  if (!input.prefixCacheQualified) {
    return { eligible: false, prefixKey: null, reasonCode: 'prefix_cache_not_qualified' };
  }
  if (input.staticPrefixContainsPrivateContext) {
    return {
      eligible: false,
      prefixKey: null,
      reasonCode: 'private_context_in_shared_prefix_forbidden',
    };
  }
  if (input.revoked) {
    return { eligible: false, prefixKey: null, reasonCode: 'prefix_revoked' };
  }
  if (
    !input.providerId?.trim() ||
    !input.modelRevision?.trim() ||
    !input.promptDigest?.trim() ||
    !Number.isSafeInteger(input.policyVersion) ||
    input.policyVersion < 1
  ) {
    return { eligible: false, prefixKey: null, reasonCode: 'invalid_prefix_metadata' };
  }
  if (
    !Number.isFinite(input.ttlSeconds) ||
    !Number.isFinite(input.ageSeconds) ||
    input.ttlSeconds <= 0 ||
    input.ageSeconds < 0 ||
    input.ageSeconds >= input.ttlSeconds
  ) {
    return { eligible: false, prefixKey: null, reasonCode: 'prefix_ttl_expired' };
  }

  const prefixKey = sha256Hex(
    canonicalJson({
      providerId: input.providerId.trim(),
      modelRevision: input.modelRevision.trim(),
      promptDigest: input.promptDigest.trim(),
      policyVersion: input.policyVersion,
    }),
  );
  return { eligible: true, prefixKey, reasonCode: 'eligible_static_prefix' };
}

export interface PrefixCachePricingInput {
  readonly coldInputTokens: number;
  readonly cachedReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  /** Exact micro-USD per 1M tokens (BigInt integer, zero floats). */
  readonly coldInputRateMicroPerM: bigint;
  readonly cachedReadRateMicroPerM: bigint;
  readonly cacheWriteRateMicroPerM: bigint;
  readonly outputRateMicroPerM: bigint;
}

export interface PrefixCacheReconciliation {
  /** Worst-case cold reserve assuming 0 cache hits (charged if cache misses!). */
  readonly coldReserveMicroUsd: bigint;
  /** Actual settled provider spend including cache read + write charges. */
  readonly actualSettledMicroUsd: bigint;
  /** Positive when caching saved money; negative if cache write overhead exceeded savings. */
  readonly netCacheDeltaMicroUsd: bigint;
  readonly measuredCacheHitRateBps: number;
}

function ceilDivMicroPerM(tokens: number, rateMicroPerM: bigint): bigint {
  if (!Number.isSafeInteger(tokens) || tokens < 0) {
    throw new Error(`Invalid token count: ${tokens}`);
  }
  if (rateMicroPerM < 0n) {
    throw new Error(`Negative micro-USD rate forbidden: ${rateMicroPerM}`);
  }
  if (tokens === 0 || rateMicroPerM === 0n) return 0n;
  return (BigInt(tokens) * rateMicroPerM + 999_999n) / 1_000_000n;
}

/**
 * Computes exact BigInt cold reserve (always budgeted assuming zero cache hits)
 * and reconciles actual billed cache read/write tokens separately.
 */
export function reconcilePrefixCacheTurn(
  input: PrefixCachePricingInput,
): PrefixCacheReconciliation {
  if (
    !Number.isSafeInteger(input.coldInputTokens) ||
    input.coldInputTokens < 0 ||
    !Number.isSafeInteger(input.cachedReadTokens) ||
    input.cachedReadTokens < 0 ||
    !Number.isSafeInteger(input.cacheWriteTokens) ||
    input.cacheWriteTokens < 0 ||
    !Number.isSafeInteger(input.outputTokens) ||
    input.outputTokens < 0
  ) {
    throw new Error('Token counts must be non-negative safe integers');
  }
  const totalInputBig =
    BigInt(input.coldInputTokens) + BigInt(input.cachedReadTokens) + BigInt(input.cacheWriteTokens);
  const coldInputMicro =
    totalInputBig === 0n || input.coldInputRateMicroPerM === 0n
      ? 0n
      : (totalInputBig * input.coldInputRateMicroPerM + 999_999n) / 1_000_000n;
  if (input.coldInputRateMicroPerM < 0n) {
    throw new Error(`Negative micro-USD rate forbidden: ${input.coldInputRateMicroPerM}`);
  }

  const coldReserveMicroUsd =
    coldInputMicro + ceilDivMicroPerM(input.outputTokens, input.outputRateMicroPerM);

  const actualSettledMicroUsd =
    ceilDivMicroPerM(input.coldInputTokens, input.coldInputRateMicroPerM) +
    ceilDivMicroPerM(input.cachedReadTokens, input.cachedReadRateMicroPerM) +
    ceilDivMicroPerM(input.cacheWriteTokens, input.cacheWriteRateMicroPerM) +
    ceilDivMicroPerM(input.outputTokens, input.outputRateMicroPerM);

  // Exact BigInt hit-rate calculation (S7-R1-N1)
  const measuredCacheHitRateBps =
    totalInputBig <= 0n ? 0 : Number((BigInt(input.cachedReadTokens) * 10_000n) / totalInputBig);

  return {
    coldReserveMicroUsd,
    actualSettledMicroUsd,
    netCacheDeltaMicroUsd: coldReserveMicroUsd - actualSettledMicroUsd,
    measuredCacheHitRateBps,
  };
}

// ============================================================================
// F37 — Fact Dependency Graph & Exact Deterministic Calculation Reuse
// ============================================================================

export interface DeterministicFactKeyInput {
  readonly ownerId: string;
  readonly toolKind:
    | 'symbolic_residual'
    | 'ode_ic_check'
    | 'domain_roots_check'
    | 'unit_dimensional_check'
    | 'numerical_tolerance_check';
  readonly toolRevision: string;
  readonly normalizedAst: string;
  readonly domain: string;
  readonly units: string;
  readonly assumptions: Readonly<Record<string, string | number | boolean>>;
  readonly sourceRepresentationId: string;
  readonly branchId: string;
  readonly privacyEpoch: number;
}

export interface StoredDeterministicFact {
  readonly factId: string;
  readonly cacheKey: string;
  readonly ownerId: string;
  readonly sourceRepresentationId: string;
  readonly branchId: string;
  readonly privacyEpoch: number;
  readonly dependsOnFactIds: readonly string[];
  readonly verifiedResult: Readonly<Record<string, unknown>>;
  readonly invalidated: boolean;
}

export interface FactReuseLookupResult {
  readonly hit: boolean;
  readonly fact: StoredDeterministicFact | null;
  readonly reasonCode:
    | 'exact_deterministic_hit'
    | 'miss'
    | 'private_answer_cache_forbidden'
    | 'invalidated_or_revoked';
}

export function buildDeterministicFactCacheKey(input: DeterministicFactKeyInput): string {
  return sha256Hex(
    canonicalJson({
      ownerId: input.ownerId,
      toolKind: input.toolKind,
      toolRevision: input.toolRevision,
      normalizedAst: input.normalizedAst.trim(),
      domain: input.domain.trim(),
      units: input.units.trim(),
      assumptions: input.assumptions,
      sourceRepresentationId: input.sourceRepresentationId,
      branchId: input.branchId,
      privacyEpoch: input.privacyEpoch,
    }),
  );
}

/**
 * Pure deterministic fact dependency graph & exact calculation reuse store.
 * Hard invariant (V8.3 F37): generated private answer cache stays OFF forever (`false`).
 */
export class DeterministicFactReuseStore {
  readonly privateAnswerCacheEnabled = false as const;
  private readonly byKey = new Map<string, StoredDeterministicFact>();
  private readonly byId = new Map<string, StoredDeterministicFact>();
  private readonly dependents = new Map<string, Set<string>>();

  put(args: {
    readonly factId: string;
    readonly keyInput: DeterministicFactKeyInput;
    readonly dependsOnFactIds?: readonly string[];
    readonly verifiedResult: Readonly<Record<string, unknown>>;
  }): StoredDeterministicFact {
    if (!args.factId?.trim() || !args.keyInput.ownerId?.trim()) {
      throw new Error('factId and ownerId must be non-empty');
    }
    if (!Number.isSafeInteger(args.keyInput.privacyEpoch) || args.keyInput.privacyEpoch < 0) {
      throw new Error('privacyEpoch must be a non-negative safe integer');
    }

    const cacheKey = buildDeterministicFactCacheKey(args.keyInput);
    const deps = [...new Set(args.dependsOnFactIds ?? [])];

    // S7-R1-F7 & X-4174171357: Reject storing a fact depending on an invalidated, cross-owner,
    // or stale-privacy-epoch parent fact.
    for (const parentId of deps) {
      const parent = this.byId.get(parentId);
      if (
        parent &&
        (parent.invalidated ||
          parent.ownerId !== args.keyInput.ownerId ||
          parent.privacyEpoch < args.keyInput.privacyEpoch)
      ) {
        throw new Error(`Cannot depend on invalidated, stale-epoch, or cross-owner parent fact: ${parentId}`);
      }
    }

    // S7-R1-F7 & X-4174171357: Keep byId, byKey, and transitive dependents strictly synchronized on overwrite.
    const existingById = this.byId.get(args.factId);
    if (existingById) {
      if (existingById.ownerId !== args.keyInput.ownerId) {
        throw new Error(`Cross-owner factId overwrite forbidden: ${args.factId}`);
      }
      // Invalidate any downstream dependents derived from the overwritten version BEFORE replacing.
      const existingChildren = this.dependents.get(args.factId);
      if (existingChildren && existingChildren.size > 0) {
        for (const childId of [...existingChildren]) {
          this.invalidateFactTransitive(childId);
        }
      }
      // Remove stale reverse edges from prior parents no longer referenced.
      for (const oldParent of existingById.dependsOnFactIds) {
        if (!deps.includes(oldParent)) {
          this.dependents.get(oldParent)?.delete(args.factId);
        }
      }
      if (existingById.cacheKey !== cacheKey) {
        const keyOwner = this.byKey.get(existingById.cacheKey);
        if (keyOwner && keyOwner.factId === args.factId) {
          this.byKey.delete(existingById.cacheKey);
        }
      }
    }
    const existingByKey = this.byKey.get(cacheKey);
    if (existingByKey && existingByKey.factId !== args.factId) {
      if (existingByKey.ownerId !== args.keyInput.ownerId) {
        throw new Error(`Cross-owner cacheKey collision forbidden`);
      }
      this.invalidateFactTransitive(existingByKey.factId);
      this.byId.delete(existingByKey.factId);
    }

    const record: StoredDeterministicFact = {
      factId: args.factId,
      cacheKey,
      ownerId: args.keyInput.ownerId,
      sourceRepresentationId: args.keyInput.sourceRepresentationId,
      branchId: args.keyInput.branchId,
      privacyEpoch: args.keyInput.privacyEpoch,
      dependsOnFactIds: deps,
      verifiedResult: args.verifiedResult,
      invalidated: false,
    };
    this.byKey.set(cacheKey, record);
    this.byId.set(record.factId, record);
    for (const parentId of deps) {
      let set = this.dependents.get(parentId);
      if (!set) {
        set = new Set<string>();
        this.dependents.set(parentId, set);
      }
      set.add(record.factId);
    }
    return record;
  }

  lookup(
    keyInput: DeterministicFactKeyInput,
    opts?: { readonly allowPrivateAnswerCache?: boolean; readonly activePrivacyEpoch?: number },
  ): FactReuseLookupResult {
    if (opts?.allowPrivateAnswerCache === true) {
      return { hit: false, fact: null, reasonCode: 'private_answer_cache_forbidden' };
    }
    if (
      opts?.activePrivacyEpoch !== undefined &&
      (!Number.isSafeInteger(opts.activePrivacyEpoch) || opts.activePrivacyEpoch < 0)
    ) {
      return { hit: false, fact: null, reasonCode: 'invalidated_or_revoked' };
    }
    if (!Number.isSafeInteger(keyInput.privacyEpoch) || keyInput.privacyEpoch < 0) {
      return { hit: false, fact: null, reasonCode: 'invalidated_or_revoked' };
    }
    const cacheKey = buildDeterministicFactCacheKey(keyInput);
    const record = this.byKey.get(cacheKey);
    if (!record) {
      return { hit: false, fact: null, reasonCode: 'miss' };
    }
    if (
      record.invalidated ||
      (typeof opts?.activePrivacyEpoch === 'number' && record.privacyEpoch < opts.activePrivacyEpoch)
    ) {
      return { hit: false, fact: null, reasonCode: 'invalidated_or_revoked' };
    }
    return { hit: true, fact: record, reasonCode: 'exact_deterministic_hit' };
  }

  invalidateFactTransitive(rootFactId: string): readonly string[] {
    const visited = new Set<string>();
    const queue: string[] = [rootFactId];
    const invalidatedIds: string[] = [];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      const rec = this.byId.get(current);
      if (rec && !rec.invalidated) {
        const updated: StoredDeterministicFact = { ...rec, invalidated: true };
        this.byId.set(current, updated);
        if (this.byKey.get(updated.cacheKey)?.factId === current) {
          this.byKey.set(updated.cacheKey, updated);
        }
        invalidatedIds.push(current);
      }

      const children = this.dependents.get(current);
      if (children) {
        for (const childId of children) {
          if (!visited.has(childId)) queue.push(childId);
        }
      }
    }

    return invalidatedIds;
  }

  invalidateBySourceRepresentation(ownerId: string, sourceRepresentationId: string): readonly string[] {
    const roots: string[] = [];
    for (const rec of this.byId.values()) {
      if (rec.ownerId === ownerId && rec.sourceRepresentationId === sourceRepresentationId && !rec.invalidated) {
        roots.push(rec.factId);
      }
    }
    const all = new Set<string>();
    for (const rootId of roots) {
      for (const id of this.invalidateFactTransitive(rootId)) {
        all.add(id);
      }
    }
    return [...all];
  }

  revokeOwner(ownerId: string): number {
    let count = 0;
    for (const [id, rec] of this.byId.entries()) {
      if (rec.ownerId === ownerId && !rec.invalidated) {
        const updated: StoredDeterministicFact = { ...rec, invalidated: true };
        this.byId.set(id, updated);
        if (this.byKey.get(updated.cacheKey)?.factId === id) {
          this.byKey.set(updated.cacheKey, updated);
        }
        count += 1;
      }
    }
    return count;
  }
}

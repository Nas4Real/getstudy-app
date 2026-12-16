import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DeterministicFactReuseStore,
  OwnerIndexDedupRegistry,
  evaluatePrefixCacheEligibility,
  reconcilePrefixCacheTurn,
} from '../src/lib/ai/index-dedup-cache.ts';

test('F15: per-owner index dedup reuses exact owner match, never discloses cross-account files, retires model switches, and purges on delete', () => {
  const reg = new OwnerIndexDedupRegistry();
  const sha = 'a'.repeat(64);

  reg.register({
    indexId: 'idx-ownerA-1',
    ownerId: 'owner-A',
    contentSha256: sha,
    representationId: 'rep-v1',
    embeddingSpaceId: 'e5-small-v1',
    rightsVersion: 1,
    generation: 1,
    retired: false,
    revoked: false,
    pages: 12,
    tokens: 4800,
    rawBytes: 1_200_000,
    indexBytes: 180_000,
    vectorDimensions: 384,
    vectorCount: 96,
    lazyRenderCount: 2,
    documentIds: ['doc-A1'],
  });

  // 1. Same owner, identical content+rep+space+rights -> reuse!
  const hit = reg.evaluateDedup({
    ownerId: 'owner-A',
    documentId: 'doc-A2',
    contentSha256: sha,
    representationId: 'rep-v1',
    embeddingSpaceId: 'e5-small-v1',
    rightsVersion: 1,
  });
  assert.equal(hit.reusable, true);
  assert.equal(hit.action, 'reuse_existing');
  assert.equal(hit.matchedIndexId, 'idx-ownerA-1');
  assert.equal(reg.attachDocument('owner-A', 'idx-ownerA-1', 'doc-A2'), true);

  // 2. Different owner with IDENTICAL SHA-256 -> ZERO cross-account dedup or existence disclosure!
  const crossOwner = reg.evaluateDedup({
    ownerId: 'owner-B',
    documentId: 'doc-B1',
    contentSha256: sha,
    representationId: 'rep-v1',
    embeddingSpaceId: 'e5-small-v1',
    rightsVersion: 1,
  });
  assert.equal(crossOwner.reusable, false);
  assert.equal(crossOwner.action, 'index_fresh');
  assert.equal(crossOwner.matchedIndexId, null);
  assert.equal(crossOwner.reasonCode, 'no_matching_owner_representation');
  assert.equal(reg.attachDocument('owner-B', 'idx-ownerA-1', 'doc-B1'), false);

  // 3. Embedding space switch prevents stale embedding reuse
  const switched = reg.evaluateDedup({
    ownerId: 'owner-A',
    documentId: 'doc-A3',
    contentSha256: sha,
    representationId: 'rep-v1',
    embeddingSpaceId: 'nemotron-3.5-embed-1b-2048d',
    rightsVersion: 1,
  });
  assert.equal(switched.reusable, false);
  assert.equal(switched.reasonCode, 'embedding_space_changed');

  // 4. Storage metering accurately counts active bytes/vectors and retired generations
  const meterBefore = reg.computeOwnerStorageMeter('owner-A');
  assert.equal(meterBefore.activeIndexCount, 1);
  assert.equal(meterBefore.totalPages, 12);
  assert.equal(meterBefore.totalVectors, 96);
  assert.equal(meterBefore.maxVectorDimensions, 384);
  assert.equal(reg.computeOwnerStorageMeter('owner-B').activeIndexCount, 0);

  // 5. Deleting doc-A1 preserves doc-A2; deleting doc-A2 purges index completely
  assert.deepEqual(reg.detachOrPurgeDocument('owner-A', 'doc-A1').purgedIndexIds, []);
  assert.deepEqual(reg.detachOrPurgeDocument('owner-A', 'doc-A2').purgedIndexIds, ['idx-ownerA-1']);
  assert.equal(
    reg.evaluateDedup({
      ownerId: 'owner-A',
      documentId: 'doc-A3',
      contentSha256: sha,
      representationId: 'rep-v1',
      embeddingSpaceId: 'e5-small-v1',
      rightsVersion: 1,
    }).reusable,
    false,
  );

  // 6. Retiring embedding space or revoking representation stops reuse immediately
  reg.register({
    indexId: 'idx-ownerA-2',
    ownerId: 'owner-A',
    contentSha256: sha,
    representationId: 'rep-v2',
    embeddingSpaceId: 'e5-small-v1',
    rightsVersion: 2,
    generation: 2,
    retired: false,
    revoked: false,
    pages: 5,
    tokens: 1000,
    rawBytes: 200_000,
    indexBytes: 40_000,
    vectorDimensions: 384,
    vectorCount: 20,
    lazyRenderCount: 0,
    documentIds: ['doc-A4'],
  });
  assert.equal(reg.retireEmbeddingSpace('owner-A', 'e5-small-v1'), 1);
  assert.equal(reg.computeOwnerStorageMeter('owner-A').retiredGenerationCount, 1);
  assert.equal(
    reg.evaluateDedup({
      ownerId: 'owner-A',
      documentId: 'doc-A5',
      contentSha256: sha,
      representationId: 'rep-v2',
      embeddingSpaceId: 'e5-small-v1',
      rightsVersion: 2,
    }).reasonCode,
    'generation_retired_or_revoked',
  );
});

test('F36: provider prefix caching blocks private context/revoked/expired prefixes and always reserves cold BigInt worst case', () => {
  const ok = evaluatePrefixCacheEligibility({
    providerId: 'deepinfra',
    modelRevision: 'qwen/qwen4-35b-a3b-20261203',
    promptDigest: 'b'.repeat(64),
    policyVersion: 3,
    prefixCacheQualified: true,
    staticPrefixContainsPrivateContext: false,
    revoked: false,
    ttlSeconds: 300,
    ageSeconds: 45,
  });
  assert.equal(ok.eligible, true);
  assert.match(ok.prefixKey ?? '', /^[0-9a-f]{64}$/);

  const leaked = evaluatePrefixCacheEligibility({
    providerId: 'deepinfra',
    modelRevision: 'qwen/qwen4-35b-a3b-20261203',
    promptDigest: 'b'.repeat(64),
    policyVersion: 3,
    prefixCacheQualified: true,
    staticPrefixContainsPrivateContext: true,
    revoked: false,
    ttlSeconds: 300,
    ageSeconds: 10,
  });
  assert.equal(leaked.eligible, false);
  assert.equal(leaked.reasonCode, 'private_context_in_shared_prefix_forbidden');

  const revoked = evaluatePrefixCacheEligibility({
    providerId: 'deepinfra',
    modelRevision: 'qwen/qwen4-35b-a3b-20261203',
    promptDigest: 'b'.repeat(64),
    policyVersion: 3,
    prefixCacheQualified: true,
    staticPrefixContainsPrivateContext: false,
    revoked: true,
    ttlSeconds: 300,
    ageSeconds: 10,
  });
  assert.equal(revoked.eligible, false);
  assert.equal(revoked.reasonCode, 'prefix_revoked');

  const expired = evaluatePrefixCacheEligibility({
    providerId: 'deepinfra',
    modelRevision: 'qwen/qwen4-35b-a3b-20261203',
    promptDigest: 'b'.repeat(64),
    policyVersion: 3,
    prefixCacheQualified: true,
    staticPrefixContainsPrivateContext: false,
    revoked: false,
    ttlSeconds: 300,
    ageSeconds: 300,
  });
  assert.equal(expired.eligible, false);
  assert.equal(expired.reasonCode, 'prefix_ttl_expired');

  // Exact BigInt cold reserve vs cached read reconciliation (10k cached read at 10% rate)
  const recHit = reconcilePrefixCacheTurn({
    coldInputTokens: 2_000,
    cachedReadTokens: 8_000,
    cacheWriteTokens: 0,
    outputTokens: 1_000,
    coldInputRateMicroPerM: 1_500_000n, // $1.50 / 1M
    cachedReadRateMicroPerM: 150_000n, // $0.15 / 1M
    cacheWriteRateMicroPerM: 1_875_000n,
    outputRateMicroPerM: 7_500_000n, // $7.50 / 1M
  });
  // Cold reserve = 10,000 * 1.5 + 1,000 * 7.5 = 15,000 + 7,500 = 22,500 micro-USD
  assert.equal(recHit.coldReserveMicroUsd, 22_500n);
  // Actual = 2,000*1.5 + 8,000*0.15 + 7,500 = 3,000 + 1,200 + 7,500 = 11,700 micro-USD
  assert.equal(recHit.actualSettledMicroUsd, 11_700n);
  assert.equal(recHit.netCacheDeltaMicroUsd, 10_800n);
  assert.equal(recHit.measuredCacheHitRateBps, 8000);

  // Cache write turn can cost MORE than cold reserve (negative net delta tracked honestly!)
  const recWrite = reconcilePrefixCacheTurn({
    coldInputTokens: 2_000,
    cachedReadTokens: 0,
    cacheWriteTokens: 8_000,
    outputTokens: 500,
    coldInputRateMicroPerM: 1_500_000n,
    cachedReadRateMicroPerM: 150_000n,
    cacheWriteRateMicroPerM: 1_875_000n,
    outputRateMicroPerM: 7_500_000n,
  });
  assert.ok(recWrite.netCacheDeltaMicroUsd < 0n);
});

test('F37: deterministic fact reuse enforces exact AST/domain/branch/owner keys, transitive invalidation, and locks private answer cache OFF', () => {
  const store = new DeterministicFactReuseStore();
  assert.equal(store.privateAnswerCacheEnabled, false);

  const rootKey = {
    ownerId: 'owner-1',
    toolKind: 'symbolic_residual',
    toolRevision: 'sandbox-v1',
    normalizedAst: 'x**2 - 4',
    domain: 'R',
    units: 'dimensionless',
    assumptions: { x_positive: true },
    sourceRepresentationId: 'rep-doc-1',
    branchId: 'branch-positive',
    privacyEpoch: 1,
  };

  store.put({
    factId: 'fact-root',
    keyInput: rootKey,
    verifiedResult: { roots: [2] },
  });
  store.put({
    factId: 'fact-child',
    keyInput: { ...rootKey, normalizedAst: '2 * x + 1' },
    dependsOnFactIds: ['fact-root'],
    verifiedResult: { value: 5 },
  });

  // 1. Exact hit
  assert.equal(store.lookup(rootKey, { activePrivacyEpoch: 1 }).hit, true);

  // 2. Private answer cache request fails closed
  assert.equal(
    store.lookup(rootKey, { allowPrivateAnswerCache: true }).reasonCode,
    'private_answer_cache_forbidden',
  );

  // 3. Branch distinction, sign/domain change, or different owner MUST miss
  assert.equal(store.lookup({ ...rootKey, branchId: 'branch-negative' }).hit, false);
  assert.equal(store.lookup({ ...rootKey, domain: 'C' }).hit, false);
  assert.equal(store.lookup({ ...rootKey, ownerId: 'owner-2' }).hit, false);

  // 4. Epoch bump fences stale entry
  assert.equal(store.lookup(rootKey, { activePrivacyEpoch: 2 }).reasonCode, 'invalidated_or_revoked');

  // 5. Transitive dependency invalidation invalidates root AND child
  const invalidated = store.invalidateBySourceRepresentation('owner-1', 'rep-doc-1');
  assert.deepEqual(new Set(invalidated), new Set(['fact-root', 'fact-child']));
  assert.equal(store.lookup(rootKey).reasonCode, 'invalidated_or_revoked');
  assert.equal(store.lookup({ ...rootKey, normalizedAst: '2 * x + 1' }).reasonCode, 'invalidated_or_revoked');

  // S7-R1-F7 regressions: cross-owner indexId overwrite, NaN TTL, NaN epoch, and invalidated parent dep
  const reg = new OwnerIndexDedupRegistry();
  reg.register({
    indexId: 'shared-id',
    ownerId: 'owner-A',
    contentSha256: 'c'.repeat(64),
    representationId: 'rep-1',
    embeddingSpaceId: 'e5-small-v1',
    rightsVersion: 1,
    generation: 1,
    retired: false,
    revoked: false,
    pages: 1,
    tokens: 100,
    rawBytes: 1000,
    indexBytes: 500,
    vectorDimensions: 384,
    vectorCount: 2,
    lazyRenderCount: 0,
    documentIds: ['doc-1'],
  });
  assert.throws(() =>
    reg.register({
      indexId: 'shared-id',
      ownerId: 'owner-B',
      contentSha256: 'd'.repeat(64),
      representationId: 'rep-2',
      embeddingSpaceId: 'e5-small-v1',
      rightsVersion: 1,
      generation: 1,
      retired: false,
      revoked: false,
      pages: 1,
      tokens: 100,
      rawBytes: 1000,
      indexBytes: 500,
      vectorDimensions: 384,
      vectorCount: 2,
      lazyRenderCount: 0,
      documentIds: ['doc-2'],
    }),
  );

  assert.equal(
    evaluatePrefixCacheEligibility({
      providerId: 'deepinfra',
      modelRevision: 'qwen/qwen4-35b-a3b-20261203',
      promptDigest: 'b'.repeat(64),
      policyVersion: 3,
      prefixCacheQualified: true,
      staticPrefixContainsPrivateContext: false,
      revoked: false,
      ttlSeconds: Number.POSITIVE_INFINITY,
      ageSeconds: 10,
    }).eligible,
    false,
  );
  assert.equal(
    evaluatePrefixCacheEligibility({
      providerId: 'deepinfra',
      modelRevision: 'qwen/qwen4-35b-a3b-20261203',
      promptDigest: 'b'.repeat(64),
      policyVersion: 3,
      prefixCacheQualified: true,
      staticPrefixContainsPrivateContext: false,
      revoked: false,
      ttlSeconds: 300,
      ageSeconds: Number.NaN,
    }).eligible,
    false,
  );

  // NaN activePrivacyEpoch fails closed and invalidated parent dep is rejected
  const freshKey = { ...rootKey, normalizedAst: 'x + 1' };
  store.put({ factId: 'fact-fresh', keyInput: freshKey, verifiedResult: { v: 2 } });
  assert.equal(store.lookup(freshKey, { activePrivacyEpoch: Number.NaN }).reasonCode, 'invalidated_or_revoked');
  assert.throws(() =>
    store.put({
      factId: 'fact-bad-child',
      keyInput: { ...freshKey, normalizedAst: 'x + 2' },
      dependsOnFactIds: ['fact-root'], // already invalidated!
      verifiedResult: { v: 3 },
    }),
  );
});

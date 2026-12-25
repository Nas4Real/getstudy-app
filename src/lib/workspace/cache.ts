export interface CacheEntry<T> {
  readonly value: T;
  readonly updatedAt: number;
  readonly freshUntil: number;
  readonly expiresAt: number;
  readonly familyEpochAtWrite: number;
  readonly requestId: number;
}

export interface CacheReadResult<T> {
  readonly value: T;
  readonly fresh: boolean;
}

export interface CacheFetchOptions {
  readonly staleTimeMs?: number;
  readonly maxAgeMs?: number;
  readonly force?: boolean;
  readonly now?: number;
}

export interface CacheSetOptions {
  readonly staleTimeMs?: number;
  readonly maxAgeMs?: number;
  readonly now?: number;
}

export interface CacheWriteGuard {
  readonly ownerId: string;
  readonly sessionEpoch: number;
  readonly epoch: number;
  readonly capturedRequestId: number;
  readonly familyEpochs: ReadonlyMap<string, number>;
  readonly generations: ReadonlyMap<string, number>;
}

export const DEFAULT_STALE_TIME_MS = 30_000;
export const DEFAULT_MAX_AGE_MS = 5 * 60_000;
export const DEFAULT_MAX_ENTRIES_PER_ACCOUNT = 200;

interface InflightEntry {
  readonly promise: Promise<unknown>;
  readonly generation: number;
  readonly requestId: number;
}

interface AccountBucket {
  epoch: number;
  readonly entries: Map<string, CacheEntry<unknown>>;
  readonly inflight: Map<string, InflightEntry>;
  readonly activeFetches: Map<string, number>;
  readonly generations: Map<string, number>;
  readonly familyEpochs: Map<string, number>;
}

function normalizeOwnerId(ownerId: string): string | null {
  const trimmed = ownerId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeTtls(staleTimeMs?: number, maxAgeMs?: number): { stale: number; maxAge: number } {
  const stale =
    typeof staleTimeMs === 'number' && Number.isFinite(staleTimeMs) && staleTimeMs >= 0
      ? staleTimeMs
      : DEFAULT_STALE_TIME_MS;
  const rawMax =
    typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs) && maxAgeMs >= 0
      ? maxAgeMs
      : DEFAULT_MAX_AGE_MS;
  return { stale, maxAge: Math.max(stale, rawMax) };
}

/**
 * Maps any cache key or invalidation prefix into a bounded O(1) resource family.
 * Keeps `notifications:list:` and `notifications:count:` distinct so refreshing
 * the notifications list does not invalidate an in-flight count mirror guard,
 * while `invalidatePrefix(owner, 'notifications:')` invalidates both families.
 */
function extractFamily(keyOrPrefix: string): string {
  if (keyOrPrefix.startsWith('notifications:list')) return 'notifications:list:';
  if (keyOrPrefix.startsWith('notifications:count')) return 'notifications:count:';
  const colonIdx = keyOrPrefix.indexOf(':');
  if (colonIdx > 0) return keyOrPrefix.slice(0, colonIdx + 1);
  return '__default__';
}

function targetFamiliesForPrefix(prefix: string, existingFamilies: Iterable<string>): Set<string> {
  const targets = new Set<string>();
  if (prefix === 'notifications:') {
    targets.add('notifications:');
    targets.add('notifications:list:');
    targets.add('notifications:count:');
  } else {
    targets.add(extractFamily(prefix));
  }
  for (const existing of existingFamilies) {
    if (existing.startsWith(prefix)) {
      targets.add(existing);
    }
  }
  return targets;
}

/**
 * In-memory, strictly account-scoped cache using Option A client-only request fencing:
 *
 * Security & correctness invariants (C39, C48, H03):
 * - Every entry and in-flight promise is strictly partitioned by `ownerId`.
 * - Empty/blank `ownerId` bypasses caching completely (never shares a bucket).
 * - Global/per-owner `sessionEpoch` increments on `clearAccount` / `clearAll`, so:
 *   1. Pre-logout promises cannot repopulate the cache even if the same user signs back in.
 *   2. After an account-session transition, unversioned RSC `initialData` payloads are
 *      treated as non-authoritative until a fresh session-bound client fetch populates cache.
 * - Fixed O(1) per-family mutation epochs fence unversioned RSC payloads across ALL keys
 *   in a mutated resource family and are verified via `familyEpochAtWrite` on every read.
 * - Unique monotonic `requestId` + active-fetch generation pinning prevents an older
 *   in-flight fetch from overwriting newer state even after LRU eviction and key recreation.
 * - Internal metadata stays strictly O(1) bounded regardless of historical key churn.
 * - Rejected promises are never cached.
 */
export class AccountScopedCache {
  private readonly buckets = new Map<string, AccountBucket>();
  private readonly ownerSessionEpochs = new Map<string, number>();
  private readonly maxEntriesPerAccount: number;
  private globalClearEpoch = 0;
  private nextRequestId = 0;

  constructor(maxEntriesPerAccount: number = DEFAULT_MAX_ENTRIES_PER_ACCOUNT) {
    this.maxEntriesPerAccount = Math.max(1, Math.trunc(maxEntriesPerAccount));
  }

  private getSessionEpoch(owner: string): number {
    return this.globalClearEpoch + (this.ownerSessionEpochs.get(owner) ?? 0);
  }

  private getBucket(ownerId: string, create: true): AccountBucket;
  private getBucket(ownerId: string, create?: false): AccountBucket | undefined;
  private getBucket(ownerId: string, create = false): AccountBucket | undefined {
    let bucket = this.buckets.get(ownerId);
    if (!bucket && create) {
      bucket = {
        epoch: 1,
        entries: new Map(),
        inflight: new Map(),
        activeFetches: new Map(),
        generations: new Map(),
        familyEpochs: new Map(),
      };
      this.buckets.set(ownerId, bucket);
    }
    return bucket;
  }

  private getFamilyEpoch(bucket: AccountBucket | undefined, family: string): number {
    return bucket?.familyEpochs.get(family) ?? 0;
  }

  private bumpFamilyEpoch(bucket: AccountBucket, family: string): number {
    const next = (bucket.familyEpochs.get(family) ?? 0) + 1;
    bucket.familyEpochs.set(family, next);
    return next;
  }

  private bumpKeyGenerationIfActive(bucket: AccountBucket, key: string): number {
    const active = bucket.activeFetches.get(key) ?? 0;
    if (active > 0 || bucket.generations.has(key)) {
      const next = (bucket.generations.get(key) ?? 0) + 1;
      bucket.generations.set(key, next);
      return next;
    }
    return 0;
  }

  private pruneKeyGenerationIfIdle(bucket: AccountBucket, key: string): void {
    if ((bucket.activeFetches.get(key) ?? 0) === 0 && !bucket.entries.has(key)) {
      bucket.generations.delete(key);
    }
  }

  private evictIfNeeded(bucket: AccountBucket): void {
    while (bucket.entries.size > this.maxEntriesPerAccount) {
      const oldestKey = bucket.entries.keys().next().value;
      if (oldestKey === undefined) break;
      bucket.entries.delete(oldestKey);
      this.pruneKeyGenerationIfIdle(bucket, oldestKey);
    }
  }

  peek<T>(ownerId: string, key: string, now: number = Date.now()): CacheReadResult<T> | undefined {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key) return undefined;
    const bucket = this.getBucket(owner, false);
    if (!bucket) return undefined;
    const entry = bucket.entries.get(key);
    if (!entry) return undefined;
    const currentFamilyEpoch = this.getFamilyEpoch(bucket, extractFamily(key));
    if (now >= entry.expiresAt || entry.familyEpochAtWrite !== currentFamilyEpoch) {
      bucket.entries.delete(key);
      this.pruneKeyGenerationIfIdle(bucket, key);
      return undefined;
    }
    // Touch LRU order
    bucket.entries.delete(key);
    bucket.entries.set(key, entry);
    return {
      value: entry.value as T,
      fresh: now < entry.freshUntil,
    };
  }

  set<T>(ownerId: string, key: string, value: T, options?: CacheSetOptions): void {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key) return;
    const bucket = this.getBucket(owner, true);
    const now = options?.now ?? Date.now();
    const { stale, maxAge } = normalizeTtls(options?.staleTimeMs, options?.maxAgeMs);
    const familyEpochAtWrite = this.getFamilyEpoch(bucket, extractFamily(key));
    const requestId = ++this.nextRequestId;
    this.bumpKeyGenerationIfActive(bucket, key);
    bucket.inflight.delete(key);
    bucket.entries.delete(key);
    bucket.entries.set(key, {
      value,
      updatedAt: now,
      freshUntil: now + stale,
      expiresAt: now + maxAge,
      familyEpochAtWrite,
      requestId,
    });
    this.evictIfNeeded(bucket);
  }

  /**
   * Captures the current account session epoch, bucket epoch, family epochs,
   * and per-key generations before an async operation starts so secondary writes
   * via `setIfFresh` cannot bypass `invalidate*`, `set`, or `clearAccount`/`clearAll`.
   */
  captureGuard(ownerId: string, keys: readonly string[]): CacheWriteGuard {
    const owner = normalizeOwnerId(ownerId);
    const familyEpochs = new Map<string, number>();
    const generations = new Map<string, number>();
    if (!owner) {
      return {
        ownerId: '',
        sessionEpoch: 0,
        epoch: 0,
        capturedRequestId: 0,
        familyEpochs,
        generations,
      };
    }
    const bucket = this.getBucket(owner, true);
    const sessionEpoch = this.getSessionEpoch(owner);
    for (const key of keys) {
      const family = extractFamily(key);
      familyEpochs.set(family, this.getFamilyEpoch(bucket, family));
      generations.set(key, bucket.generations.get(key) ?? 0);
    }
    return {
      ownerId: owner,
      sessionEpoch,
      epoch: bucket.epoch,
      capturedRequestId: this.nextRequestId,
      familyEpochs,
      generations,
    };
  }

  /**
   * Writes to the cache ONLY if the account session & bucket were not cleared,
   * the key's family epoch was not bumped, and no newer write superseded `key`
   * since `guard` was captured. Returns `true` if written, `false` if rejected.
   */
  setIfFresh<T>(
    ownerId: string,
    key: string,
    value: T,
    guard: CacheWriteGuard,
    options?: CacheSetOptions,
  ): boolean {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key || owner !== guard.ownerId || guard.epoch === 0) return false;
    if (this.getSessionEpoch(owner) !== guard.sessionEpoch) return false;
    const bucket = this.buckets.get(owner);
    if (!bucket || bucket.epoch !== guard.epoch) return false;
    const family = extractFamily(key);
    const expectedFamilyEpoch = guard.familyEpochs.get(family) ?? 0;
    const currentFamilyEpoch = this.getFamilyEpoch(bucket, family);
    if (currentFamilyEpoch !== expectedFamilyEpoch) return false;
    const expectedGen = guard.generations.get(key) ?? 0;
    const currentGen = bucket.generations.get(key) ?? 0;
    if (currentGen !== expectedGen) return false;
    const existing = bucket.entries.get(key);
    if (existing && existing.requestId > guard.capturedRequestId) return false;

    const now = options?.now ?? Date.now();
    const { stale, maxAge } = normalizeTtls(options?.staleTimeMs, options?.maxAgeMs);
    const requestId = ++this.nextRequestId;
    bucket.entries.delete(key);
    bucket.entries.set(key, {
      value,
      updatedAt: now,
      freshUntil: now + stale,
      expiresAt: now + maxAge,
      familyEpochAtWrite: currentFamilyEpoch,
      requestId,
    });
    this.evictIfNeeded(bucket);
    return true;
  }

  /**
   * Returns true if `key`'s resource family has been mutated OR an account-session
   * transition occurred in this browser runtime, meaning unversioned RSC `initialData`
   * props must NOT be treated as authoritative.
   */
  hasBeenInvalidated(ownerId: string, key: string): boolean {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key) return false;
    if (this.getSessionEpoch(owner) > 0) return true;
    const bucket = this.getBucket(owner, false);
    if (!bucket) return false;
    return this.getFamilyEpoch(bucket, extractFamily(key)) > 0;
  }

  /**
   * Explicit freshness predicate for unversioned server-rendered `initialData` props (C39, C48).
   */
  canAcceptInitialData(ownerId: string, key: string): boolean {
    return !this.hasBeenInvalidated(ownerId, key);
  }

  /**
   * Seeds the cache only if no live (non-expired, epoch-matching) entry already exists
   * for this key and unversioned RSC initial data is still authoritative.
   */
  seed<T>(ownerId: string, key: string, value: T, options?: CacheSetOptions): void {
    const now = options?.now ?? Date.now();
    if (this.peek(ownerId, key, now) !== undefined) return;
    if (!this.canAcceptInitialData(ownerId, key)) return;
    this.set(ownerId, key, value, options);
  }

  fetch<T>(
    ownerId: string,
    key: string,
    loader: () => Promise<T>,
    options?: CacheFetchOptions,
  ): Promise<T> {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key) {
      return loader();
    }
    const now = options?.now ?? Date.now();
    const force = Boolean(options?.force);
    const { stale, maxAge } = normalizeTtls(options?.staleTimeMs, options?.maxAgeMs);
    const bucket = this.getBucket(owner, true);
    const family = extractFamily(key);

    if (!force) {
      const hit = this.peek<T>(owner, key, now);
      if (hit?.fresh) {
        return Promise.resolve(hit.value);
      }
      const existing = bucket.inflight.get(key);
      if (existing) {
        return existing.promise as Promise<T>;
      }
    } else {
      const nextGen = (bucket.generations.get(key) ?? 0) + 1;
      bucket.generations.set(key, nextGen);
      bucket.entries.delete(key);
      bucket.inflight.delete(key);
    }

    const sessionEpochAtStart = this.getSessionEpoch(owner);
    const epochAtStart = bucket.epoch;
    const familyEpochAtStart = this.getFamilyEpoch(bucket, family);
    const genAtStart = bucket.generations.get(key) ?? 0;
    const requestId = ++this.nextRequestId;
    bucket.activeFetches.set(key, (bucket.activeFetches.get(key) ?? 0) + 1);

    let rawPromise: Promise<T>;
    try {
      rawPromise = Promise.resolve(loader());
    } catch (syncError) {
      rawPromise = Promise.reject(syncError);
    }

    const finishActive = () => {
      const remaining = (bucket.activeFetches.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        bucket.activeFetches.delete(key);
        this.pruneKeyGenerationIfIdle(bucket, key);
      } else {
        bucket.activeFetches.set(key, remaining);
      }
    };

    const promise = rawPromise.then(
      (value) => {
        const currentBucket = this.buckets.get(owner);
        const existingEntry = bucket.entries.get(key);
        const currentInflight = bucket.inflight.get(key);
        const isStillCurrent =
          currentBucket === bucket &&
          this.getSessionEpoch(owner) === sessionEpochAtStart &&
          bucket.epoch === epochAtStart &&
          this.getFamilyEpoch(bucket, family) === familyEpochAtStart &&
          (bucket.generations.get(key) ?? 0) === genAtStart &&
          (!existingEntry || existingEntry.requestId <= requestId) &&
          (!currentInflight || currentInflight.requestId <= requestId);

        if (isStillCurrent) {
          const settledAt = options?.now ?? Date.now();
          bucket.entries.delete(key);
          bucket.entries.set(key, {
            value,
            updatedAt: settledAt,
            freshUntil: settledAt + stale,
            expiresAt: settledAt + maxAge,
            familyEpochAtWrite: familyEpochAtStart,
            requestId,
          });
          this.evictIfNeeded(bucket);
        }
        if (bucket.inflight.get(key)?.promise === promise) {
          bucket.inflight.delete(key);
        }
        finishActive();
        return value;
      },
      (error) => {
        if (bucket.inflight.get(key)?.promise === promise) {
          bucket.inflight.delete(key);
        }
        finishActive();
        throw error;
      },
    );

    bucket.inflight.set(key, { promise, generation: genAtStart, requestId });
    return promise;
  }

  invalidateKey(ownerId: string, key: string): void {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key) return;
    const bucket = this.getBucket(owner, true);
    this.bumpFamilyEpoch(bucket, extractFamily(key));
    this.bumpKeyGenerationIfActive(bucket, key);
    bucket.entries.delete(key);
    bucket.inflight.delete(key);
    this.pruneKeyGenerationIfIdle(bucket, key);
  }

  invalidatePrefix(ownerId: string, prefix: string): void {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !prefix) return;
    const bucket = this.getBucket(owner, true);
    const families = targetFamiliesForPrefix(prefix, bucket.familyEpochs.keys());
    for (const family of families) {
      this.bumpFamilyEpoch(bucket, family);
    }
    const keysToInvalidate = new Set<string>();
    for (const key of bucket.entries.keys()) {
      if (key.startsWith(prefix)) keysToInvalidate.add(key);
    }
    for (const key of bucket.inflight.keys()) {
      if (key.startsWith(prefix)) keysToInvalidate.add(key);
    }
    for (const key of bucket.activeFetches.keys()) {
      if (key.startsWith(prefix)) keysToInvalidate.add(key);
    }
    for (const key of keysToInvalidate) {
      this.bumpKeyGenerationIfActive(bucket, key);
      bucket.entries.delete(key);
      bucket.inflight.delete(key);
      this.pruneKeyGenerationIfIdle(bucket, key);
    }
  }

  invalidatePrefixes(ownerId: string, prefixes: readonly string[]): void {
    for (const prefix of prefixes) {
      this.invalidatePrefix(ownerId, prefix);
    }
  }

  clearAccount(ownerId: string): void {
    const owner = normalizeOwnerId(ownerId);
    if (!owner) return;
    const prevSessionEpoch = this.ownerSessionEpochs.get(owner) ?? 0;
    this.ownerSessionEpochs.set(owner, prevSessionEpoch + 1);
    // Keep ownerSessionEpochs bounded if many distinct test owners are created
    if (this.ownerSessionEpochs.size > 64) {
      const oldestOwner = this.ownerSessionEpochs.keys().next().value;
      if (oldestOwner !== undefined && oldestOwner !== owner) {
        this.ownerSessionEpochs.delete(oldestOwner);
      }
    }
    const bucket = this.buckets.get(owner);
    if (!bucket) return;
    bucket.epoch += 1;
    bucket.entries.clear();
    bucket.inflight.clear();
    bucket.activeFetches.clear();
    bucket.generations.clear();
    bucket.familyEpochs.clear();
    this.buckets.delete(owner);
  }

  clearAll(): void {
    this.globalClearEpoch += 1;
    this.ownerSessionEpochs.clear();
    for (const bucket of this.buckets.values()) {
      bucket.epoch += 1;
      bucket.entries.clear();
      bucket.inflight.clear();
      bucket.activeFetches.clear();
      bucket.generations.clear();
      bucket.familyEpochs.clear();
    }
    this.buckets.clear();
  }

  size(ownerId?: string): number {
    if (ownerId !== undefined) {
      const owner = normalizeOwnerId(ownerId);
      if (!owner) return 0;
      return this.buckets.get(owner)?.entries.size ?? 0;
    }
    let total = 0;
    for (const bucket of this.buckets.values()) {
      total += bucket.entries.size;
    }
    return total;
  }

  metadataSize(ownerId: string): number {
    const owner = normalizeOwnerId(ownerId);
    if (!owner) return 0;
    const bucket = this.buckets.get(owner);
    if (!bucket) return 0;
    return bucket.generations.size + bucket.familyEpochs.size + bucket.activeFetches.size;
  }

  inflightCount(ownerId?: string): number {
    if (ownerId !== undefined) {
      const owner = normalizeOwnerId(ownerId);
      if (!owner) return 0;
      return this.buckets.get(owner)?.inflight.size ?? 0;
    }
    let total = 0;
    for (const bucket of this.buckets.values()) {
      total += bucket.inflight.size;
    }
    return total;
  }
}

export const workspaceCache = new AccountScopedCache();

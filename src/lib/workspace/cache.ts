export interface CacheEntry<T> {
  readonly value: T;
  readonly updatedAt: number;
  readonly freshUntil: number;
  readonly expiresAt: number;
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
  readonly epoch: number;
  readonly generations: ReadonlyMap<string, number>;
}

export const DEFAULT_STALE_TIME_MS = 30_000;
export const DEFAULT_MAX_AGE_MS = 5 * 60_000;
export const DEFAULT_MAX_ENTRIES_PER_ACCOUNT = 200;

interface InflightEntry {
  readonly promise: Promise<unknown>;
  readonly generation: number;
}

interface AccountBucket {
  epoch: number;
  readonly entries: Map<string, CacheEntry<unknown>>;
  readonly inflight: Map<string, InflightEntry>;
  readonly generations: Map<string, number>;
  readonly invalidatedKeys: Set<string>;
  readonly invalidatedPrefixes: Set<string>;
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
 * In-memory, strictly account-scoped cache with in-flight request deduplication
 * and generation/epoch invalidation guards.
 *
 * Security & correctness invariants:
 * - Every entry and in-flight promise is strictly partitioned by `ownerId`.
 * - Empty/blank `ownerId` bypasses caching completely (never shares a bucket).
 * - `clearAccount(ownerId)` and `clearAll()` increment account epochs so any
 *   still-running pre-sign-out promise cannot repopulate the cache after settlement.
 * - `invalidateKey` / `invalidatePrefix` bump key generations so stale in-flight
 *   reads started before a mutation never overwrite fresh post-mutation state.
 * - Rejected promises are never cached.
 */
export class AccountScopedCache {
  private readonly buckets = new Map<string, AccountBucket>();
  private readonly maxEntriesPerAccount: number;

  constructor(maxEntriesPerAccount: number = DEFAULT_MAX_ENTRIES_PER_ACCOUNT) {
    this.maxEntriesPerAccount = Math.max(1, Math.trunc(maxEntriesPerAccount));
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
        generations: new Map(),
        invalidatedKeys: new Set(),
        invalidatedPrefixes: new Set(),
      };
      this.buckets.set(ownerId, bucket);
    }
    return bucket;
  }

  private bumpKeyGeneration(bucket: AccountBucket, key: string): number {
    const next = (bucket.generations.get(key) ?? 0) + 1;
    bucket.generations.set(key, next);
    return next;
  }

  private evictIfNeeded(bucket: AccountBucket): void {
    while (bucket.entries.size > this.maxEntriesPerAccount) {
      const oldestKey = bucket.entries.keys().next().value;
      if (oldestKey === undefined) break;
      bucket.entries.delete(oldestKey);
    }
  }

  peek<T>(ownerId: string, key: string, now: number = Date.now()): CacheReadResult<T> | undefined {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key) return undefined;
    const bucket = this.getBucket(owner, false);
    if (!bucket) return undefined;
    const entry = bucket.entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.expiresAt) {
      bucket.entries.delete(key);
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
    this.bumpKeyGeneration(bucket, key);
    bucket.inflight.delete(key);
    bucket.entries.delete(key);
    bucket.entries.set(key, {
      value,
      updatedAt: now,
      freshUntil: now + stale,
      expiresAt: now + maxAge,
    });
    this.evictIfNeeded(bucket);
  }

  /**
   * Captures the current account epoch and per-key generations before an async
   * operation starts so secondary writes via `setIfFresh` cannot bypass
   * `invalidate*` or `clearAccount`/`clearAll` guards.
   */
  captureGuard(ownerId: string, keys: readonly string[]): CacheWriteGuard {
    const owner = normalizeOwnerId(ownerId);
    const generations = new Map<string, number>();
    if (!owner) {
      return { ownerId: '', epoch: 0, generations };
    }
    const bucket = this.getBucket(owner, true);
    for (const key of keys) {
      const current = bucket.generations.get(key) ?? 0;
      bucket.generations.set(key, current);
      generations.set(key, current);
    }
    return { ownerId: owner, epoch: bucket.epoch, generations };
  }

  /**
   * Writes to the cache ONLY if the account bucket was not cleared (`epoch`
   * unchanged) and `key` was not invalidated (`generation` unchanged) since
   * `guard` was captured. Returns `true` if written, `false` if rejected.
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
    const bucket = this.buckets.get(owner);
    if (!bucket || bucket.epoch !== guard.epoch) return false;
    const expectedGen = guard.generations.get(key) ?? 0;
    const currentGen = bucket.generations.get(key) ?? 0;
    if (currentGen !== expectedGen) return false;
    const now = options?.now ?? Date.now();
    const { stale, maxAge } = normalizeTtls(options?.staleTimeMs, options?.maxAgeMs);
    bucket.entries.delete(key);
    bucket.entries.set(key, {
      value,
      updatedAt: now,
      freshUntil: now + stale,
      expiresAt: now + maxAge,
    });
    this.evictIfNeeded(bucket);
    return true;
  }

  /**
   * Returns true if `key` or a matching prefix has been invalidated in this
   * browser session, meaning stale RSC Router Cache `initialData` props must
   * not re-seed the cache on client-side tab switches.
   */
  hasBeenInvalidated(ownerId: string, key: string): boolean {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key) return false;
    const bucket = this.getBucket(owner, false);
    if (!bucket) return false;
    if (bucket.invalidatedKeys.has(key)) return true;
    for (const prefix of bucket.invalidatedPrefixes) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  /**
   * Seeds the cache only if no live (non-expired) entry already exists for this key
   * and the key/prefix has not been invalidated since page load.
   */
  seed<T>(ownerId: string, key: string, value: T, options?: CacheSetOptions): void {
    const now = options?.now ?? Date.now();
    if (this.peek(ownerId, key, now) !== undefined) return;
    if (this.hasBeenInvalidated(ownerId, key)) return;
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
      this.bumpKeyGeneration(bucket, key);
      bucket.entries.delete(key);
      bucket.inflight.delete(key);
    }

    const epochAtStart = bucket.epoch;
    const genAtStart = bucket.generations.get(key) ?? 0;

    let rawPromise: Promise<T>;
    try {
      rawPromise = Promise.resolve(loader());
    } catch (syncError) {
      rawPromise = Promise.reject(syncError);
    }

    const promise = rawPromise.then(
        (value) => {
          const currentBucket = this.buckets.get(owner);
          if (
            currentBucket === bucket &&
            bucket.epoch === epochAtStart &&
            (bucket.generations.get(key) ?? 0) === genAtStart
          ) {
            const settledAt = options?.now ?? Date.now();
            bucket.entries.delete(key);
            bucket.entries.set(key, {
              value,
              updatedAt: settledAt,
              freshUntil: settledAt + stale,
              expiresAt: settledAt + maxAge,
            });
            this.evictIfNeeded(bucket);
          }
          if (bucket.inflight.get(key)?.promise === promise) {
            bucket.inflight.delete(key);
          }
          return value;
        },
        (error) => {
          if (bucket.inflight.get(key)?.promise === promise) {
            bucket.inflight.delete(key);
          }
          throw error;
        },
      );

    bucket.inflight.set(key, { promise, generation: genAtStart });
    return promise;
  }

  invalidateKey(ownerId: string, key: string): void {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !key) return;
    const bucket = this.getBucket(owner, true);
    bucket.invalidatedKeys.add(key);
    this.bumpKeyGeneration(bucket, key);
    bucket.entries.delete(key);
    bucket.inflight.delete(key);
  }

  invalidatePrefix(ownerId: string, prefix: string): void {
    const owner = normalizeOwnerId(ownerId);
    if (!owner || !prefix) return;
    const bucket = this.getBucket(owner, true);
    bucket.invalidatedPrefixes.add(prefix);
    const keysToInvalidate = new Set<string>();
    for (const key of bucket.entries.keys()) {
      if (key.startsWith(prefix)) keysToInvalidate.add(key);
    }
    for (const key of bucket.inflight.keys()) {
      if (key.startsWith(prefix)) keysToInvalidate.add(key);
    }
    for (const key of bucket.generations.keys()) {
      if (key.startsWith(prefix)) keysToInvalidate.add(key);
    }
    for (const key of keysToInvalidate) {
      this.bumpKeyGeneration(bucket, key);
      bucket.entries.delete(key);
      bucket.inflight.delete(key);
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
    const bucket = this.buckets.get(owner);
    if (!bucket) return;
    bucket.epoch += 1;
    bucket.entries.clear();
    bucket.inflight.clear();
    bucket.generations.clear();
    bucket.invalidatedKeys.clear();
    bucket.invalidatedPrefixes.clear();
    this.buckets.delete(owner);
  }

  clearAll(): void {
    for (const bucket of this.buckets.values()) {
      bucket.epoch += 1;
      bucket.entries.clear();
      bucket.inflight.clear();
      bucket.generations.clear();
      bucket.invalidatedKeys.clear();
      bucket.invalidatedPrefixes.clear();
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

import { useCallback, useEffect, useRef, useState } from 'react';
import { workspaceCache } from '@/lib/workspace/cache';

export interface ResourceCacheOptions<T> {
  readonly ownerId: string;
  readonly key: string;
  readonly staleTimeMs?: number;
  readonly maxAgeMs?: number;
  readonly initialData?: T;
  /** Optional trigger that re-checks TTL staleness without forcing a reload when fresh. */
  readonly revalidateTrigger?: unknown;
}

export function useResource<T>(
  load: () => Promise<T>,
  version = 0,
  cache?: ResourceCacheOptions<T>,
) {
  const ownerId = cache?.ownerId;
  const cacheKey = cache?.key;
  const staleTimeMs = cache?.staleTimeMs;
  const maxAgeMs = cache?.maxAgeMs;
  const initialData = cache?.initialData;
  const revalidateTrigger = cache?.revalidateTrigger;

  const usableInitialData =
    initialData !== undefined &&
    (!ownerId || !cacheKey || workspaceCache.canAcceptInitialData(ownerId, cacheKey))
      ? initialData
      : undefined;

  const [value, setValue] = useState<T | undefined>(() => {
    if (ownerId && cacheKey) {
      const hit = workspaceCache.peek<T>(ownerId, cacheKey);
      if (hit) return hit.value;
    }
    return usableInitialData;
  });
  const [error, setError] = useState('');
  const [pending, setPending] = useState<boolean>(() => {
    if (ownerId && cacheKey) {
      const hit = workspaceCache.peek<T>(ownerId, cacheKey);
      if (hit?.fresh) return false;
    }
    return usableInitialData === undefined;
  });
  const [revision, setRevision] = useState(0);
  const lastLoadedRef = useRef<{ revision: number; version: number; ownerId?: string }>({
    revision: 0,
    version,
    ownerId,
  });
  const seededInitialRef = useRef<{ seeded: boolean; data: T | undefined }>({
    seeded: false,
    data: initialData,
  });
  const seqRef = useRef(0);

  const refresh = useCallback(() => {
    if (ownerId && cacheKey) {
      workspaceCache.invalidateKey(ownerId, cacheKey);
    }
    setRevision((current) => current + 1);
  }, [ownerId, cacheKey]);

  useEffect(() => {
    let active = true;
    const seq = ++seqRef.current;
    const prev = lastLoadedRef.current;
    const ownerChanged = prev.ownerId !== ownerId;
    const isForced = revision !== prev.revision || version !== prev.version;
    lastLoadedRef.current = { revision, version, ownerId };

    queueMicrotask(() => {
      if (!active || seq !== seqRef.current) return;

      if (ownerChanged) {
        seededInitialRef.current = { seeded: false, data: initialData };
        setValue(undefined);
      }

      if (ownerId && cacheKey) {
        const freshServerProps =
          initialData !== undefined &&
          !isForced &&
          (!seededInitialRef.current.seeded || seededInitialRef.current.data !== initialData);

        if (freshServerProps) {
          const isFirstSeed = !seededInitialRef.current.seeded;
          seededInitialRef.current = { seeded: true, data: initialData };
          if (workspaceCache.canAcceptInitialData(ownerId, cacheKey)) {
            if (isFirstSeed) {
              workspaceCache.seed(ownerId, cacheKey, initialData, { staleTimeMs, maxAgeMs });
            } else {
              // Fresh server bootstrap arrived while resource family is unmutated and session has not transitioned.
              workspaceCache.set(ownerId, cacheKey, initialData, { staleTimeMs, maxAgeMs });
              setValue(initialData);
              setError('');
              setPending(false);
              return;
            }
          }
        }

        if (!isForced) {
          const hit = workspaceCache.peek<T>(ownerId, cacheKey);
          if (hit) {
            setValue(hit.value);
            setError('');
            if (hit.fresh) {
              setPending(false);
              return;
            }
          }
        }

        setPending(true);
        setError('');
        void workspaceCache
          .fetch(ownerId, cacheKey, load, { staleTimeMs, maxAgeMs, force: isForced })
          .then(
            (data) => {
              if (active && seq === seqRef.current) setValue(data);
            },
            (cause: unknown) => {
              if (active && seq === seqRef.current) {
                setError(cause instanceof Error ? cause.message : 'Could not load this screen.');
              }
            },
          )
          .finally(() => {
            if (active && seq === seqRef.current) setPending(false);
          });
        return;
      }

      setPending(true);
      setError('');
      void load()
        .then(
          (data) => {
            if (active && seq === seqRef.current) setValue(data);
          },
          (cause: unknown) => {
            if (active && seq === seqRef.current) {
              setError(cause instanceof Error ? cause.message : 'Could not load this screen.');
            }
          },
        )
        .finally(() => {
          if (active && seq === seqRef.current) setPending(false);
        });
    });

    return () => {
      active = false;
    };
  }, [load, version, revision, ownerId, cacheKey, staleTimeMs, maxAgeMs, initialData, revalidateTrigger]);

  return { value, pending, error, refresh };
}

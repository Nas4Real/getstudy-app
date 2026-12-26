import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { browserSupabase } from '@/lib/supabase/client';
import { workspaceCache } from '@/lib/workspace/cache';
import { check, type SubjectRow } from '@/lib/workspace/data';
import {
  notificationDestination,
  notificationItem,
  readNotificationCounts,
  readNotifications,
  type NotificationCounts,
  type NotificationFilter,
  type NotificationItem,
} from '@/lib/workspace/notifications';
import { useResource } from '../workspace/useResource';
import type { PageType } from '@/types';

const NOTIFICATION_CACHE_TTL_MS = 30_000;

export type NotificationOpenAnchor = 'none' | 'desktop' | 'mobile';

export function useNotifications({
  section,
  ownerId,
  zone,
  subjects,
  version,
}: {
  section: PageType;
  ownerId: string;
  zone: string;
  subjects: SubjectRow[];
  version: number;
}) {
  const router = useRouter();
  const inbox = section === 'notifications';
  const [previousSection, setPreviousSection] = useState(section);
  const [filter, setFilter] = useState<NotificationFilter>('all');
  const [search, setSearch] = useState('');
  const [settledSearch, setSettledSearch] = useState('');
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const working = useRef(false);
  const refresh = useCallback(() => {
    workspaceCache.invalidatePrefix(ownerId, 'notifications:');
    setRevision((value) => value + 1);
  }, [ownerId]);
  const [openAnchor, setOpenAnchor] = useState<NotificationOpenAnchor>('none');
  const visible = openAnchor !== 'none';
  const toggleAnchor = useCallback((anchor: Exclude<NotificationOpenAnchor, 'none'>) => {
    setOpenAnchor((prev) => (prev === anchor ? 'none' : anchor));
  }, []);
  const close = useCallback(() => {
    setOpenAnchor('none');
  }, []);
  const setVisible = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setOpenAnchor((prev) => {
      const desired = typeof next === 'function' ? next(prev !== 'none') : next;
      return desired ? (prev === 'none' ? 'desktop' : prev) : 'none';
    });
  }, []);

  if (previousSection !== section) {
    setPreviousSection(section);
    setOpenAnchor('none');
    setFilter('all');
    setSearch('');
    setSettledSearch('');
    setPage(0);
    setActionError('');
  }

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const handleChange = () => setOpenAnchor('none');
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, []);

  useEffect(() => {
    if (search === settledSearch) return;
    const timer = window.setTimeout(() => {
      setSettledSearch(search);
      setPage(0);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [search, settledSearch]);

  const shouldGenerate = section === 'dashboard' || section === 'notifications';
  const countKey = shouldGenerate ? 'notifications:count:generated' : 'notifications:count';
  const mutationVersion = version + revision;

  const loadCount = useCallback(async () => {
    const client = browserSupabase();
    const mirrorGuard = workspaceCache.captureGuard(ownerId, ['notifications:count']);
    let generationFailed = false;
    if (shouldGenerate) {
      try {
        check(await client.rpc('refresh_notifications'));
        workspaceCache.invalidatePrefix(ownerId, 'notifications:list:');
      } catch {
        generationFailed = true;
      }
    }
    const counts: NotificationCounts = await readNotificationCounts(client);
    const result = {
      generated: shouldGenerate,
      version,
      revision,
      generatedAt: Date.now(),
      count: counts.unread,
      counts,
      generationFailed,
    };
    if (shouldGenerate) {
      // Guarded mirror write: blocked if sign-out/clearAccount or notifications invalidation happened mid-flight.
      workspaceCache.setIfFresh(ownerId, 'notifications:count', result, mirrorGuard, {
        staleTimeMs: NOTIFICATION_CACHE_TTL_MS,
      });
    }
    return result;
  }, [ownerId, shouldGenerate, version, revision]);

  const count = useResource(loadCount, mutationVersion, {
    ownerId,
    key: countKey,
    staleTimeMs: NOTIFICATION_CACHE_TTL_MS,
    revalidateTrigger: section,
  });

  // Wait for count when reminder generation is active/revalidating so readNotifications
  // never races ahead of refresh_notifications(); when count is already fresh, list runs immediately.
  const ready =
    !shouldGenerate ||
    (!count.pending &&
      count.value !== undefined &&
      count.value.generated &&
      count.value.version === version &&
      count.value.revision === revision);

  const listKey = JSON.stringify([filter, settledSearch, page, version, revision]);
  const loadList = useCallback(async () => {
    if ((!inbox && !visible) || !ready) return undefined;
    return { ...(await readNotifications(browserSupabase(), filter, settledSearch, page)), listKey };
  }, [inbox, visible, ready, filter, settledSearch, page, listKey]);

  const list = useResource(
    loadList,
    mutationVersion,
    (inbox || visible) && ready
      ? {
          ownerId,
          key: `notifications:list:${filter}:${settledSearch}:${page}`,
          staleTimeMs: NOTIFICATION_CACHE_TTL_MS,
        }
      : undefined,
  );

  const feed = list.value?.listKey === listKey ? list.value : undefined;
  const loading =
    !count.error && !list.error && (!ready || !feed || list.pending || search !== settledSearch);
  const emptyPage = !list.pending && feed?.rows.length === 0 && page > 0;
  useEffect(() => {
    if (!emptyPage) return;
    let active = true;
    queueMicrotask(() => {
      if (active) setPage((value) => Math.max(0, value - 1));
    });
    return () => {
      active = false;
    };
  }, [emptyPage]);

  const perform = useCallback(async (action: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setActionError('');
    try {
      await action();
    } catch {
      setActionError('Could not update notifications. Try again.');
    } finally {
      working.current = false;
      setBusy(false);
    }
  }, []);

  const update = useCallback((item: NotificationItem, values: { is_read?: boolean; dismissed?: boolean }) => {
    return perform(async () => {
      const client = browserSupabase();
      check(
        await client
          .from('notifications')
          .update(values)
          .eq('id', item.id)
          .eq('owner_id', ownerId)
          .eq('dismissed', false),
      );
      refresh();
    });
  }, [perform, ownerId, refresh]);

  const open = useCallback((item: NotificationItem) => {
    return perform(async () => {
      const row = feed?.rows.find(({ id }) => id === item.id);
      if (!row) return;
      const client = browserSupabase();
      const href = await notificationDestination(client, row, zone);
      if (!href) {
        setActionError('The item linked to this notification is no longer available.');
        return;
      }
      if (!item.read) {
        check(
          await client
            .from('notifications')
            .update({ is_read: true })
            .eq('id', item.id)
            .eq('owner_id', ownerId)
            .eq('dismissed', false),
        );
      }
      router.push(href);
      setOpenAnchor('none');
      refresh();
    });
  }, [perform, feed, zone, ownerId, router, refresh]);

  const items = useMemo(
    () =>
      (feed?.rows ?? []).map((row) =>
        notificationItem(row, subjects.find(({ id }) => id === row.subject_id)?.name, zone),
      ),
    [feed, subjects, zone],
  );

  const counts = useMemo(
    () => count.value?.counts ?? { all: 0, unread: 0, announcement: 0, exam: 0, task: 0 },
    [count.value?.counts],
  );

  const unreadCount = count.value?.count ?? 0;
  const error =
    actionError ||
    (count.error || list.error
      ? 'Could not load notifications. Try again.'
      : ready && count.value?.generationFailed
        ? 'Could not refresh reminders. Try again.'
        : '');
  const hasNext = feed?.hasNext ?? false;

  const retry = useCallback(() => {
    setActionError('');
    refresh();
  }, [refresh]);

  const changeFilter = useCallback((value: NotificationFilter) => {
    setFilter(value);
    setPage(0);
  }, []);

  const toggle = useCallback((item: NotificationItem) => update(item, { is_read: !item.read }), [update]);
  const dismiss = useCallback((item: NotificationItem) => update(item, { dismissed: true }), [update]);
  const markAll = useCallback(
    () =>
      perform(async () => {
        check(
          await browserSupabase()
            .from('notifications')
            .update({ is_read: true })
            .eq('owner_id', ownerId)
            .eq('is_read', false)
            .eq('dismissed', false),
        );
        setPage(0);
        refresh();
      }),
    [perform, ownerId, refresh],
  );

  return useMemo(() => ({
    openAnchor,
    visible,
    setVisible,
    toggleAnchor,
    close,
    search,
    setSearch,
    filter,
    page,
    busy,
    loading,
    open,
    items,
    unreadCount,
    counts,
    error,
    retry,
    hasNext,
    setPage,
    changeFilter,
    toggle,
    dismiss,
    markAll,
  }), [
    openAnchor,
    visible,
    setVisible,
    toggleAnchor,
    close,
    search,
    filter,
    page,
    busy,
    loading,
    open,
    items,
    unreadCount,
    counts,
    error,
    retry,
    hasNext,
    changeFilter,
    toggle,
    dismiss,
    markAll,
  ]);
}

export type NotificationFeed = ReturnType<typeof useNotifications>;

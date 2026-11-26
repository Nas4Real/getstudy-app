import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { browserSupabase } from '@/lib/supabase/client';
import { check, type SubjectRow } from '@/lib/workspace/data';
import { notificationDestination, notificationItem, readNotifications, readUnreadCount,
  type NotificationFilter, type NotificationItem } from '@/lib/workspace/notifications';
import { useResource } from '../workspace/useResource';
import type { PageType } from '@/types';

export function useNotifications({ section, ownerId, zone, subjects, version }: {
  section: PageType; ownerId: string; zone: string; subjects: SubjectRow[]; version: number;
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
  const refresh = () => setRevision((value) => value + 1);
  const [visible, setVisible] = useState(false);

  if (previousSection !== section) {
    setPreviousSection(section);
    setVisible(false);
    setFilter('all');
    setSearch('');
    setSettledSearch('');
    setPage(0);
    setActionError('');
  }

  useEffect(() => {
    if (search === settledSearch) return;
    const timer = window.setTimeout(() => { setSettledSearch(search); setPage(0); }, 250);
    return () => window.clearTimeout(timer);
  }, [search, settledSearch]);

  const loadCount = useCallback(async () => {
    const client = browserSupabase();
    let generationFailed = false;
    if (section === 'dashboard' || section === 'notifications') {
      try { check(await client.rpc('refresh_notifications')); }
      catch { generationFailed = true; }
    }
    return { section, version, revision, count: await readUnreadCount(client), generationFailed };
  }, [section, version, revision]);
  const count = useResource(loadCount, 0);
  const ready = count.value?.section === section && count.value.version === version && count.value.revision === revision;
  const listKey = JSON.stringify([section, filter, settledSearch, page, version, revision]);
  const loadList = useCallback(async () => {
    if ((!inbox && !visible) || !ready) return undefined;
    return { ...await readNotifications(browserSupabase(), filter, settledSearch, page), listKey };
  }, [inbox, visible, ready, filter, settledSearch, page, listKey]);
  const list = useResource(loadList, 0);
  const feed = list.value?.listKey === listKey ? list.value : undefined;
  const loading = !count.error && !list.error && (!ready || !feed || list.pending || search !== settledSearch);
  const emptyPage = !list.pending && feed?.rows.length === 0 && page > 0;
  useEffect(() => {
    if (emptyPage) setPage((value) => Math.max(0, value - 1));
  }, [emptyPage]);

  async function perform(action: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setActionError('');
    try { await action(); }
    catch { setActionError('Could not update notifications. Try again.'); }
    finally { working.current = false; setBusy(false); }
  }

  function update(item: NotificationItem, values: { is_read?: boolean; dismissed?: boolean }) {
    return perform(async () => {
      const client = browserSupabase();
      check(await client.from('notifications').update(values).eq('id', item.id).eq('owner_id', ownerId).eq('dismissed', false));
      refresh();
    });
  }

  function open(item: NotificationItem) {
    return perform(async () => {
      const row = feed?.rows.find(({ id }) => id === item.id);
      if (!row) return;
      const client = browserSupabase();
      const href = await notificationDestination(client, row, zone);
      if (!href) {
        setActionError('The item linked to this notification is no longer available.');
        return;
      }
      if (!item.read) check(await client.from('notifications').update({ is_read: true })
        .eq('id', item.id).eq('owner_id', ownerId).eq('dismissed', false));
      router.push(href);
      setVisible(false);
      refresh();
    });
  }

  return {
    visible, setVisible, search, setSearch, filter, page, busy, loading, open,
    items: (feed?.rows ?? []).map((row) => notificationItem(row, subjects.find(({ id }) => id === row.subject_id)?.name, zone)),
    unreadCount: count.value?.count ?? 0,
    error: actionError || (count.error || list.error ? 'Could not load notifications. Try again.' :
      ready && count.value?.generationFailed ? 'Could not refresh reminders. Try again.' : ''),
    retry: () => { setActionError(''); refresh(); },
    hasNext: feed?.hasNext ?? false,
    setPage,
    changeFilter: (value: NotificationFilter) => { setFilter(value); setPage(0); },
    toggle: (item: NotificationItem) => update(item, { is_read: !item.read }),
    dismiss: (item: NotificationItem) => update(item, { dismissed: true }),
    markAll: () => perform(async () => {
      check(await browserSupabase().from('notifications').update({ is_read: true })
        .eq('owner_id', ownerId).eq('is_read', false).eq('dismissed', false));
      setPage(0);
      refresh();
    }),
  };
}

export type NotificationFeed = ReturnType<typeof useNotifications>;

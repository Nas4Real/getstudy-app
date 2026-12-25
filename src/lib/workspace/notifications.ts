import type { Tables } from '@backend/database.types';
import { check, type Client } from './data';
import { instantDate, shiftDate, workspaceToday } from './dates';

export type NotificationRow = Tables<'notifications'>;
export type NotificationFilter = 'all' | 'unread' | 'announcement' | 'exam' | 'task' | 'session';
export const notificationPageSize = 25;
export const notificationGroups = ['Today', 'Yesterday', 'Earlier'] as const;

export async function readNotifications(client: Client, filter: NotificationFilter, search: string, page: number) {
  const query = client.from('notifications').select('*').eq('dismissed', false)
    .order('created_at', { ascending: false }).order('id', { ascending: false });
  if (filter === 'unread') query.eq('is_read', false);
  else if (filter !== 'all') query.eq('category', filter);
  const term = search.trim();
  if (term) {
    const pattern = JSON.stringify(term.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
    query.or(`title.imatch.${pattern},message.imatch.${pattern}`);
  }
  const offset = page * notificationPageSize;
  const rows = check(await query.range(offset, offset + notificationPageSize)) ?? [];
  return { rows: rows.slice(0, notificationPageSize), hasNext: rows.length > notificationPageSize };
}

export async function readUnreadCount(client: Client) {
  const result = await client.from('notifications').select('id', { count: 'exact', head: true })
    .eq('dismissed', false).eq('is_read', false);
  check(result);
  return result.count ?? 0;
}

export interface NotificationCounts {
  all: number;
  unread: number;
  announcement: number;
  exam: number;
  task: number;
}

export async function readNotificationCounts(client: Client): Promise<NotificationCounts> {
  const raw = check(await client.rpc('get_notification_counts'));
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const toInt = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0);
  return {
    all: toInt(obj.all),
    unread: toInt(obj.unread),
    announcement: toInt(obj.announcement),
    exam: toInt(obj.exam),
    task: toInt(obj.task),
  };
}

const notificationFormatters = new Map<string, Intl.DateTimeFormat>();

function formatNotificationTimestamp(value: string, zone: string): string {
  let fmt = notificationFormatters.get(zone);
  if (!fmt) {
    if (notificationFormatters.size >= 32) {
      const oldest = notificationFormatters.keys().next().value;
      if (oldest !== undefined) notificationFormatters.delete(oldest);
    }
    fmt = new Intl.DateTimeFormat(undefined, {
      timeZone: zone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
    notificationFormatters.set(zone, fmt);
  }
  return fmt.format(new Date(value));
}

export function notificationItem(row: NotificationRow, subject: string | undefined, zone: string) {
  const today = workspaceToday(zone);
  const created = instantDate(row.created_at, zone);
  const dateGroup = created === today ? 'Today' : created === shiftDate(today, 'day', -1) ? 'Yesterday' : 'Earlier';
  const timestamp = formatNotificationTimestamp(row.created_at, zone);
  return { id: row.id, type: row.category, title: row.title, message: row.message, subject, timestamp,
    dateGroup, read: row.is_read, actionLabel: row.category === 'task' ? 'View task' : row.category === 'exam' ? 'View exam' : 'View class' };
}

export type NotificationItem = ReturnType<typeof notificationItem>;

export async function notificationDestination(client: Client, row: NotificationRow, zone: string) {
  if (row.category === 'task') {
    const task = check(await client.from('tasks').select('id').eq('id', row.source_id).maybeSingle());
    return task ? '/tasks?' + new URLSearchParams({ task: task.id }) : undefined;
  }
  const kind = row.category === 'exam' ? 'exam' : 'university';
  const event = check(await client.from('calendar_events').select('id,starts_at').eq('id', row.source_id)
    .eq('kind', kind).maybeSingle());
  return event ? '/calendar?' + new URLSearchParams({ date: instantDate(event.starts_at, zone), event: event.id }) : undefined;
}

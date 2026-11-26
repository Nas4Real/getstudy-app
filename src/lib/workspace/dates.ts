import { Temporal } from '@js-temporal/polyfill';
import type { CalendarViewType } from '@/types';

export function workspaceToday(zone: string) {
  return Temporal.Now.plainDateISO(zone).toString();
}

export function calendarRange(date: string, view: CalendarViewType) {
  const selected = Temporal.PlainDate.from(date);
  if (view === 'day') return { from: date, through: date };
  const start = view === 'month' ? selected.with({ day: 1 }) : selected;
  const monday = start.subtract({ days: start.dayOfWeek - 1 });
  return { from: monday.toString(), through: monday.add({ days: view === 'week' ? 6 : 41 }).toString() };
}

export function shiftDate(date: string, view: CalendarViewType, direction: number) {
  const selected = Temporal.PlainDate.from(date);
  return selected.add(view === 'month' ? { months: direction } : { days: direction * (view === 'week' ? 7 : 1) }).toString();
}

export function eventInstants(date: string, start: string, minutes: string, zone: string) {
  const duration = Number(minutes);
  if (!Number.isInteger(duration) || duration < 1 || duration > 1440) throw new Error('Choose a valid duration.');
  const local = Temporal.PlainDateTime.from(date + 'T' + start);
  const startsAt = local.toZonedDateTime(zone, { disambiguation: 'reject' }).toInstant();
  return { starts_at: startsAt.toString(), ends_at: startsAt.add({ minutes: duration }).toString() };
}

export function instantDate(value: string, zone: string) {
  return Temporal.Instant.from(value).toZonedDateTimeISO(zone).toPlainDate().toString();
}

export function printDate(value: string, options: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }) {
  return new Intl.DateTimeFormat('en', { ...options, timeZone: 'UTC' }).format(new Date(value + 'T12:00:00Z'));
}

export function printTime(value: string, zone: string) {
  return new Intl.DateTimeFormat('en', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
}

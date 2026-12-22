import type { CalendarViewType } from '@/types';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const CLOCK_TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;
const MAX_FORMATTER_CACHE = 128;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${JSON.stringify(options)}`;
  let fmt = formatterCache.get(key);
  if (fmt) return fmt;
  if (formatterCache.size >= MAX_FORMATTER_CACHE) {
    const oldestKey = formatterCache.keys().next().value;
    if (oldestKey !== undefined) formatterCache.delete(oldestKey);
  }
  fmt = new Intl.DateTimeFormat(locale, options);
  formatterCache.set(key, fmt);
  return fmt;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function parseIsoDateParts(value: string): { year: number; month: number; day: number } {
  const match = ISO_DATE_RE.exec(value);
  if (!match) throw new RangeError(`Invalid ISO date: ${value}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid calendar date: ${value}`);
  }
  return { year, month, day };
}

function formatUtcDate(ms: number): string {
  const d = new Date(ms);
  return `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function getZonedParts(utcMs: number, zone: string) {
  const fmt = getFormatter('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of fmt.formatToParts(new Date(utcMs))) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }
  return { year, month, day, hour, minute, second };
}

function getZoneOffsetMs(utcMs: number, zone: string): number {
  const p = getZonedParts(utcMs, zone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  // Strip sub-second jitter from utcMs when computing zone offset.
  const wholeUtcMs = Math.floor(utcMs / 1000) * 1000;
  return asUtc - wholeUtcMs;
}

export function isValidIsoDate(value: string): boolean {
  try {
    parseIsoDateParts(value);
    return true;
  } catch {
    return false;
  }
}

export function workspaceToday(zone: string): string {
  const p = getZonedParts(Date.now(), zone);
  return `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function calendarRange(date: string, view: CalendarViewType) {
  const { year, month, day } = parseIsoDateParts(date);
  if (view === 'day') return { from: date, through: date };
  const startUtc = Date.UTC(year, month - 1, view === 'month' ? 1 : day);
  const dow = new Date(startUtc).getUTCDay(); // 0=Sun..6=Sat
  const offsetFromMonday = dow === 0 ? 6 : dow - 1;
  const mondayMs = startUtc - offsetFromMonday * 86_400_000;
  const spanDays = view === 'week' ? 6 : 41;
  return {
    from: formatUtcDate(mondayMs),
    through: formatUtcDate(mondayMs + spanDays * 86_400_000),
  };
}

export function shiftDate(date: string, view: CalendarViewType, direction: number): string {
  const { year, month, day } = parseIsoDateParts(date);
  if (view === 'month') {
    const totalMonths = year * 12 + (month - 1) + direction;
    const targetYear = Math.floor(totalMonths / 12);
    const targetMonthIndex = ((totalMonths % 12) + 12) % 12;
    const daysInTargetMonth = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
    const clampedDay = Math.min(day, daysInTargetMonth);
    return `${pad4(targetYear)}-${pad2(targetMonthIndex + 1)}-${pad2(clampedDay)}`;
  }
  const deltaDays = direction * (view === 'week' ? 7 : 1);
  return formatUtcDate(Date.UTC(year, month - 1, day + deltaDays));
}

export function zonedDateTimeToIso(date: string, time: string, zone: string): string {
  const { year, month, day } = parseIsoDateParts(date);
  const timeMatch = CLOCK_TIME_RE.exec(time);
  if (!timeMatch) throw new RangeError(`Invalid clock time: ${time}`);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = timeMatch[3] ? Number(timeMatch[3]) : 0;
  if (hour > 23 || minute > 59 || second > 59) {
    throw new RangeError(`Invalid clock time: ${time}`);
  }

  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, second);
  // Anchor probes around the zone-shifted UTC instant so both sides of a DST
  // transition are always bracketed regardless of timezone offset magnitude.
  const approxUtc = targetWallMs - getZoneOffsetMs(targetWallMs, zone);
  const probes = [
    approxUtc,
    approxUtc - 4 * 3_600_000,
    approxUtc + 4 * 3_600_000,
  ];
  const candidates = new Set<number>();
  for (const probe of probes) {
    const off1 = getZoneOffsetMs(probe, zone);
    const cand1 = targetWallMs - off1;
    candidates.add(cand1);
    const off2 = getZoneOffsetMs(cand1, zone);
    candidates.add(targetWallMs - off2);
  }

  const matches: number[] = [];
  for (const cand of candidates) {
    const p = getZonedParts(cand, zone);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute &&
      p.second === second
    ) {
      matches.push(cand);
    }
  }

  if (matches.length === 0) {
    throw new RangeError(`Non-existent local time ${date}T${time} in time zone ${zone}.`);
  }
  if (matches.length > 1) {
    throw new RangeError(`Ambiguous local time ${date}T${time} in time zone ${zone}.`);
  }
  return new Date(matches[0]).toISOString().replace(/\.000Z$/, 'Z');
}

export function eventInstants(date: string, start: string, minutes: string, zone: string) {
  const duration = Number(minutes);
  if (!Number.isInteger(duration) || duration < 1 || duration > 1440) throw new Error('Choose a valid duration.');
  const startsAtIso = zonedDateTimeToIso(date, start, zone);
  const endsAtIso = new Date(Date.parse(startsAtIso) + duration * 60_000).toISOString().replace(/\.000Z$/, 'Z');
  return { starts_at: startsAtIso, ends_at: endsAtIso };
}

export function instantDate(value: string, zone: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new RangeError(`Invalid instant: ${value}`);
  const p = getZonedParts(ms, zone);
  return `${pad4(p.year)}-${pad2(p.month)}-${pad2(p.day)}`;
}

export function printDate(value: string, options: Intl.DateTimeFormatOptions = { weekday: 'short', month: 'short', day: 'numeric' }) {
  return getFormatter('en', { ...options, timeZone: 'UTC' }).format(new Date(value + 'T12:00:00Z'));
}

export function printMediumDate(value: string) {
  return getFormatter('en', { dateStyle: 'medium' }).format(new Date(value));
}

export function printTime(value: string, zone: string) {
  return getFormatter('en', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
}

export function printClockTime(value: string, zone: string) {
  return getFormatter('en-US', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
    .format(new Date(value))
    .replace(/[\u202f\u00a0]/g, ' ');
}

export function formatClockHHMM(value: string) {
  const [rawH, rawM] = value.split(':');
  const h = Number(rawH);
  const m = Number(rawM);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return value;
  const normalizedH = ((h % 24) + 24) % 24;
  const period = normalizedH >= 12 ? 'PM' : 'AM';
  const hour12 = normalizedH % 12 === 0 ? 12 : normalizedH % 12;
  return `${String(hour12).padStart(2, '0')}:${String(Math.max(0, Math.min(59, m))).padStart(2, '0')} ${period}`;
}

export function formatSessionDuration(startsAt?: string, endsAt?: string) {
  if (!startsAt || !endsAt) return undefined;
  const startMs = Date.parse(startsAt);
  const endMs = Date.parse(endsAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return undefined;
  const totalMins = Math.round((endMs - startMs) / 60000);
  if (totalMins <= 0) return undefined;
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  return `${mins}m`;
}

export function formatStartsIn(startsAt?: string, nowMs = Date.now()) {
  if (!startsAt) return undefined;
  const startMs = Date.parse(startsAt);
  if (!Number.isFinite(startMs)) return undefined;
  const diffMs = startMs - nowMs;
  if (diffMs <= 0) return undefined;
  const totalMins = Math.ceil(diffMs / 60000);
  if (totalMins <= 1) return 'STARTING NOW';
  if (totalMins < 60) return `STARTS IN ${totalMins}M`;
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return mins > 0 ? `STARTS IN ${hours}H ${mins}M` : `STARTS IN ${hours}H`;
}

export function formatSessionKindLabel(kind?: string) {
  if (kind === 'university') return 'Class';
  if (kind === 'revision') return 'Revision';
  if (kind === 'exam') return 'Exam';
  return kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : 'Session';
}

export function formatRelativeDueDate(dueDate: string, today?: string) {
  if (!today || !isValidIsoDate(dueDate) || !isValidIsoDate(today)) {
    return dueDate;
  }
  const d1 = parseIsoDateParts(today);
  const d2 = parseIsoDateParts(dueDate);
  const diffDays = Math.round(
    (Date.UTC(d2.year, d2.month - 1, d2.day) - Date.UTC(d1.year, d1.month - 1, d1.day)) / 86_400_000,
  );
  if (diffDays < 0) return 'Overdue';
  if (diffDays === 0) return 'Due today';
  if (diffDays === 1) return 'Tomorrow';
  if (diffDays <= 6) return printDate(dueDate, { weekday: 'long' });
  return printDate(dueDate, { month: 'short', day: 'numeric' });
}

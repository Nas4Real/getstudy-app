import type { SessionData } from '@/types';

export interface CalendarSession extends SessionData {
  id: string;
  startsAt: string;
  endsAt: string;
  startTime: string;
  endTime: string;
  endDate: string;
  durationMinutes: number;
  coefficient?: number;
  allowedMaterial?: string;
}

export function sessionsForDate(sessions: CalendarSession[], date: string) {
  // Multi-day sessions appear on each day they overlap.
  return sessions.filter((session) => session.date <= date && session.endDate >= date);
}

// Keep the database ID and actual instants, clipping only the visible part at midnight.
export function daySegments(sessions: CalendarSession[], date: string) {
  return sessionsForDate(sessions, date).map(session => ({
    ...session,
    startTime: session.date < date ? '00:00' : session.startTime,
    endTime: session.endDate > date || session.endTime === '00:00' ? '24:00' : session.endTime,
    isExam: session.type === 'exam',
  }));
}

export function timeInMinutes(time: string) {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

// Keep a common column width until the last overlapping session in the group ends.
export function positionSessions<T extends CalendarSession>(sessions: T[], minMinutes = 0) {
  const positioned: { session: T; lane: number; columns: number }[] = [];
  const ends: number[] = [];
  let groupStart = 0;
  let groupEnd = 0;
  const finishGroup = () => {
    for (let i = groupStart; i < positioned.length; i++) positioned[i].columns = ends.length;
    ends.length = 0;
    groupStart = positioned.length;
  };
  for (const session of [...sessions].sort((a, b) => a.startTime.localeCompare(b.startTime))) {
    const start = timeInMinutes(session.startTime);
    const end = Math.max(start + minMinutes, timeInMinutes(session.endTime));
    if (start >= groupEnd) finishGroup();
    const available = ends.findIndex(time => time <= start);
    const lane = available < 0 ? ends.length : available;
    ends[lane] = end;
    groupEnd = Math.max(groupEnd, end);
    positioned.push({ session, lane, columns: 1 });
  }
  finishGroup();
  return positioned;
}

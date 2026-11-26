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

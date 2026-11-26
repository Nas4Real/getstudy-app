import React from 'react';
import { CalendarHeader } from './CalendarHeader';
import { WeekView } from './WeekView';
import { DayView } from './DayView';
import { MonthView } from './MonthView';
import { calendarRange, shiftDate } from '@/lib/workspace/dates';
import type { CalendarViewType, SessionData } from '@/types';
import { sessionsForDate, type CalendarSession } from './calendarEvents';

interface CalendarViewProps {
  currentView: CalendarViewType;
  date: string;
  today: string;
  sessions: CalendarSession[];
  nextExam?: CalendarSession;
  onViewChange: (view: CalendarViewType) => void;
  onDateChange: (date: string) => void;
  onOpenNewSession: (date: string) => void;
  onSelectSession: (session: SessionData) => void;
}

export const CalendarView: React.FC<CalendarViewProps> = ({
  currentView, date, today, sessions, nextExam, onViewChange, onDateChange,
  onOpenNewSession, onSelectSession,
}) => {
  const range = calendarRange(date, currentView);
  const currentRange = calendarRange(today, currentView);

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col h-full w-full overflow-hidden">
      <CalendarHeader
        currentView={currentView}
        date={date}
        today={today}
        from={range.from}
        through={range.through}
        isCurrentPeriod={range.from === currentRange.from}
        onViewChange={onViewChange}
        onOpenNewSession={() => onOpenNewSession(date)}
        onPrevPeriod={() => onDateChange(shiftDate(date, currentView, -1))}
        onNextPeriod={() => onDateChange(shiftDate(date, currentView, 1))}
        onSelectPeriodOffset={(offset) => onDateChange(shiftDate(today, currentView, offset))}
      />

      <div className="flex-1 min-h-0 flex overflow-hidden">
        {currentView === 'day' && (
          <DayView
            date={date}
            today={today}
            events={sessionsForDate(sessions, date)}
            nextExam={nextExam}
            onSelectSession={onSelectSession}
            onOpenNewSession={() => onOpenNewSession(date)}
          />
        )}
        {currentView === 'week' && (
          <WeekView
            from={range.from}
            today={today}
            sessions={sessions}
            onSelectSession={onSelectSession}
            onOpenNewSession={onOpenNewSession}
          />
        )}
        {currentView === 'month' && (
          <MonthView
            date={date}
            today={today}
            sessions={sessions}
            onOpenDay={(day) => {
              onDateChange(day);
              onViewChange('day');
            }}
            onSelectSession={onSelectSession}
          />
        )}
      </div>
    </div>
  );
};

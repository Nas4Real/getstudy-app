import React, { lazy, Suspense } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { CalendarHeader } from './CalendarHeader';
import { WeekView } from './WeekView';
import { calendarRange, shiftDate } from '@/lib/workspace/dates';
import type { CalendarViewType, SessionData } from '@/types';
import { sessionsForDate, type CalendarSession } from './calendarEvents';
// Lazy-load non-default calendar views so initial WeekView load skips DayView/MonthView & KaTeX
const DayView = lazy(() => import('./DayView').then((m) => ({ default: m.DayView })));
const MonthView = lazy(() => import('./MonthView').then((m) => ({ default: m.MonthView })));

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
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT_WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export const CalendarView: React.FC<CalendarViewProps> = ({
  currentView, date, today, sessions, nextExam, onViewChange, onDateChange,
  onOpenNewSession, onSelectSession,
}) => {
  const { from } = calendarRange(date, 'week');
  const changePeriod = (step: number) => onDateChange(shiftDate(date, currentView, step));
  const sharedWeekDays = Array.from({ length: 7 }, (_, idx) => {
    const offset = shiftDate(from, 'day', idx);
    const d = new Date(offset + 'T12:00:00');
    const isToday = offset === today;
    const isSelected = currentView === 'day' ? offset === date : isToday;
    const hasExam = sessionsForDate(sessions, offset).some(event => event.type === 'exam');

    return {
      offset,
      shortDay: SHORT_WEEKDAY_NAMES[d.getDay()],
      dayNum: d.getDate(),
      isToday,
      isSelected,
      hasExam,
      ariaLabel: `${WEEKDAY_NAMES[d.getDay()]}, ${MONTH_NAMES[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`,
    };
  });
  function handleSelectSharedDay(selected: string) {
    onDateChange(selected);
    onViewChange('day');
  }
  const isDayOrWeek = currentView === 'day' || currentView === 'week';

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col h-full w-full overflow-hidden bg-black font-jakarta">
      <CalendarHeader
        currentView={currentView}
        onViewChange={onViewChange}
        date={date} today={today} onToday={() => onDateChange(today)}
        onOpenNewSession={() => onOpenNewSession(date)}
      />

      {isDayOrWeek ? (
        <div
          style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
          className="flex-1 min-h-0 flex flex-col px-4 sm:px-8 py-4 sm:py-5 pb-20 md:pb-6 overflow-x-auto overflow-y-hidden scrollbar-hide bg-black font-jakarta gap-3.5"
        >
          {/* SINGLE SHARED UNIFIED OBSIDIAN TABLE (Static Top Days Header across Day & Week Views) */}
          <div
            className={`flex-1 min-h-0 w-full ${
              currentView === 'week' ? 'min-w-[780px] lg:min-w-0' : ''
            } rounded-2xl bg-[#000000] border border-white/[0.15] shadow-[inset_0_1px_0_0_rgba(255,255,255,0.05)] overflow-hidden flex flex-col`}
          >
            {/* STATIC PINNED DAYS HEADER — Identical Geometry in Day & Week Views */}
            <nav
              aria-label="Select day of week"
              className="shrink-0 flex items-stretch border-b border-white/[0.12] bg-[#050507] z-30"
            >
              {/* Left Corner: Prev / Next Steppers — Exact Width of WeekView Hours Rail */}
              <div className="w-[78px] sm:w-[86px] shrink-0 flex items-center justify-center gap-0.5 border-r border-white/[0.08] px-1">
                <button
                  id="btn-prev-period"
                  type="button"
                  onClick={() => changePeriod(-1)}
                  aria-label={currentView === 'week' ? 'Previous week' : 'Previous day'}
                  title={currentView === 'week' ? 'Previous week' : 'Previous day'}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
                >
                  <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                </button>
                <button
                  id="btn-next-period"
                  type="button"
                  onClick={() => changePeriod(1)}
                  aria-label={currentView === 'week' ? 'Next week' : 'Next day'}
                  title={currentView === 'week' ? 'Next week' : 'Next day'}
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
                >
                  <ChevronRight className="w-4 h-4" aria-hidden="true" />
                </button>
              </div>

              {/* 7 Equal Day Columns — Aligned Pixel-for-Pixel with WeekView Grid */}
              <div className="flex-1 grid grid-cols-7 divide-x divide-white/[0.08] min-w-0">
                {sharedWeekDays.map((day) => {
                  const isHighlight = day.isSelected;
                  return (
                    <button
                      key={day.offset}
                      type="button"
                      onClick={() => handleSelectSharedDay(day.offset)}
                      aria-label={day.hasExam ? day.ariaLabel + ', scheduled exam' : day.ariaLabel}
                      aria-pressed={day.isSelected}
                      className={`relative flex items-center justify-center gap-2 sm:gap-2.5 py-3.5 sm:py-4 px-2 transition-colors cursor-pointer min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/30 ${
                        isHighlight
                          ? 'bg-[#0c0c12]'
                          : 'bg-[#050507] hover:bg-[#09090e]'
                      }`}
                    >
                      <span
                        className={`text-[13.5px] sm:text-[15px] font-jakarta font-bold uppercase tracking-[0.08em] leading-none ${
                          day.isToday
                            ? 'text-[#facc15]'
                            : isHighlight
                              ? 'text-white'
                              : 'text-zinc-400'
                        }`}
                      >
                        {day.shortDay}
                      </span>
                      <span
                        className={`text-[17px] sm:text-[19px] font-space font-bold tabular-nums tracking-[-0.02em] leading-none ${
                          isHighlight || day.isToday ? 'text-white' : 'text-white/80'
                        }`}
                      >
                        {String(day.dayNum).padStart(2, '0')}
                      </span>
                      {day.hasExam && (
                        <span
                          className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      {isHighlight && (
                        <span
                          className={`absolute inset-x-4 bottom-0 h-[2px] rounded-t-full ${
                            day.isToday ? 'bg-[#facc15]' : 'bg-white'
                          }`}
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            </nav>

            {/* Attached Body Directly Underneath the Static Days Header */}
            <div className="flex-1 min-h-0 flex overflow-hidden">
              {currentView === 'day' ? (
                <Suspense fallback={<div className="flex-1 bg-black" />}>
                  <DayView
                    onSelectSession={onSelectSession}
                    key={date} date={date} sessions={sessions} nextExam={nextExam}
                    onOpenNewSession={() => onOpenNewSession(date)}
                  />
                </Suspense>
              ) : (
                <WeekView
                  onSelectSession={onSelectSession}
                  onOpenNewSession={onOpenNewSession}
                  from={from} today={today} sessions={sessions}
                />
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex overflow-hidden">
          <Suspense fallback={<div className="flex-1 bg-black" />}>
            <MonthView
              onSelectSession={onSelectSession}
              key={date} date={date} today={today} sessions={sessions}
              onPrevMonth={() => changePeriod(-1)}
              onNextMonth={() => changePeriod(1)}
            />
          </Suspense>
        </div>
      )}
    </div>
  );
};

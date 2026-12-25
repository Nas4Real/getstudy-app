import type React from 'react';
import { Plus } from 'lucide-react';
import { NotificationBell } from '../notifications/NotificationBell';
import type { CalendarViewType } from '@/types';
import { calendarRange } from '@/lib/workspace/dates';

interface CalendarHeaderProps {
  currentView: CalendarViewType;
  onViewChange: (view: CalendarViewType) => void;
  onOpenNewSession: () => void;
  date: string;
  today: string;
  onToday: () => void;
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export const CalendarHeader: React.FC<CalendarHeaderProps> = ({
  currentView,
  onViewChange,
  onOpenNewSession,
  date, today, onToday,
}) => {
  const getDateDisplay = () => {
    const selected = new Date(date + 'T12:00:00');
    if (currentView !== 'week') return MONTH_NAMES[selected.getMonth()] + ' ' + selected.getFullYear();
    const { from, through } = calendarRange(date, 'week');
    const start = new Date(from + 'T12:00:00');
    const end = new Date(through + 'T12:00:00');
    return start.getDate() + ' ' + MONTH_NAMES[start.getMonth()] + ' – ' +
      end.getDate() + ' ' + MONTH_NAMES[end.getMonth()] + ' ' + end.getFullYear();
  };
  return (
    <>
      <header
        style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
        className="px-4 sm:px-8 pt-6 sm:pt-7 pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shrink-0 bg-black font-jakarta relative z-30"
      >
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            Calendar
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Here&apos;s what&apos;s happening with your studies today.
          </p>
        </div>

        <div className="flex items-center gap-2.5 sm:gap-3 w-full sm:w-auto justify-end shrink-0">
          <NotificationBell />
          {/* New Session Button */}
          <button
            type="button"
            onClick={onOpenNewSession}
            id="cta-new-session"
            className="flex-1 sm:flex-initial justify-center bg-white hover:bg-zinc-200 text-black px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-all shadow-sm active:scale-95 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span>New Session</span>
          </button>
        </div>
      </header>

      {/* Top Navigation Sub-Bar — Identical height across Day / Week / Month */}
      <div
        style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
        className="px-4 sm:px-8 pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shrink-0 border-b border-white/[0.08] bg-black font-jakarta"
      >
        <div className="flex items-center gap-3 min-w-0 flex-wrap">
          <h2
            id="calendar-title"
            className="text-[20px] sm:text-[22px] font-bold font-space text-white tracking-[-0.025em] leading-none whitespace-nowrap"
          >
            {getDateDisplay()}
          </h2>

          {date !== today && (
            <button
              type="button"
              onClick={onToday}
              className="px-3 py-1 rounded-full bg-[#000000] border border-[#facc15]/45 text-[12px] font-jakarta font-bold text-[#facc15] hover:bg-[#facc15]/10 transition-colors cursor-pointer whitespace-nowrap leading-none"
            >
              Today
            </button>
          )}
        </div>

        <div className="flex items-center justify-start sm:justify-end shrink-0">
          <div className="flex items-center bg-[#000000] border border-white/[0.16] rounded-full p-1">
            {(['day', 'week', 'month'] as CalendarViewType[]).map((view) => (
              <button
                key={view}
                type="button"
                onClick={() => onViewChange(view)}
                className={`px-4 py-1.5 rounded-full text-[13px] font-bold capitalize transition-colors cursor-pointer ${
                  currentView === view
                    ? 'bg-white text-black'
                    : 'text-white/55 hover:text-white'
                }`}
              >
                {view}
              </button>
            ))}
          </div>
        </div>
      </div>

    </>
  );
};

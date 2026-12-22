import React, { useState } from 'react';
import { Calendar, ChevronLeft, ChevronRight } from 'lucide-react';
import { FOCUS_RING, NUMERAL_STYLE } from '../common/uiTokens';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

const WEEKDAY_NAMES = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'] as const;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function formatShortCustomDate(dateStr: string): string {
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3) return dateStr;
  const [y, m, d] = parts;
  const dateObj = new Date(y, m - 1, d);
  return `${SHORT_DAYS[dateObj.getDay()]}, ${d} ${SHORT_MONTHS[m - 1]}`;
}

export interface DatePickerPopoverProps {
  value: string;
  todayIso: string;
  tomorrowIso: string;
  isOpen: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onToggleOpen: () => void;
  onChange: (isoDate: string) => void;
}

/**
 * Shared 1-click obsidian date selector (Today | Tomorrow | Calendar grid)
 * used by NewTaskModal and NewSessionModal.
 */
export const DatePickerPopover: React.FC<DatePickerPopoverProps> = ({
  value,
  todayIso,
  tomorrowIso,
  isOpen,
  containerRef,
  onToggleOpen,
  onChange,
}) => {
  const [calendarViewDate, setCalendarViewDate] = useState(() => {
    const [y, m] = value.split('-').map(Number);
    if (y && m) return new Date(y, m - 1, 1);
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });

  const isTodaySelected = value === todayIso;
  const isTomorrowSelected = value === tomorrowIso;
  const isCustomDate = !isTodaySelected && !isTomorrowSelected;

  const viewYear = calendarViewDate.getFullYear();
  const viewMonth = calendarViewDate.getMonth();
  const daysInCurrentMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const daysInPreviousMonth = new Date(viewYear, viewMonth, 0).getDate();
  const firstDayWeekday = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7;

  const [selectedY, selectedM, selectedD] = value ? value.split('-').map(Number) : [0, 0, 0];
  const [todayY, todayM, todayD] = todayIso.split('-').map(Number);

  const calendarCells: { day: number; month: number; year: number; isCurrentMonth: boolean }[] = [];
  for (let i = firstDayWeekday - 1; i >= 0; i--) {
    const prevDate = new Date(viewYear, viewMonth, 0);
    calendarCells.push({
      day: daysInPreviousMonth - i,
      month: prevDate.getMonth() + 1,
      year: prevDate.getFullYear(),
      isCurrentMonth: false,
    });
  }
  for (let d = 1; d <= daysInCurrentMonth; d++) {
    calendarCells.push({ day: d, month: viewMonth + 1, year: viewYear, isCurrentMonth: true });
  }
  const remainingDays = 7 - (calendarCells.length % 7);
  if (remainingDays < 7) {
    const nextDate = new Date(viewYear, viewMonth + 1, 1);
    for (let d = 1; d <= remainingDays; d++) {
      calendarCells.push({
        day: d,
        month: nextDate.getMonth() + 1,
        year: nextDate.getFullYear(),
        isCurrentMonth: false,
      });
    }
  }

  return (
    <div
      ref={containerRef}
      className="relative inline-flex items-center rounded-xl bg-[#000000] border border-white/[0.14] p-0.5"
    >
      <button
        type="button"
        onClick={() => onChange(todayIso)}
        className={`h-8 px-3 rounded-[9px] text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
          isTodaySelected ? 'bg-white/[0.12] text-white' : 'text-white/60 hover:text-white'
        }`}
      >
        Today
      </button>
      <button
        type="button"
        onClick={() => onChange(tomorrowIso)}
        className={`h-8 px-3 rounded-[9px] text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
          isTomorrowSelected ? 'bg-white/[0.12] text-white' : 'text-white/60 hover:text-white'
        }`}
      >
        Tomorrow
      </button>
      <button
        type="button"
        aria-label="Pick another date"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        onClick={() => {
          const [y, m] = value.split('-').map(Number);
          if (y && m) setCalendarViewDate(new Date(y, m - 1, 1));
          onToggleOpen();
        }}
        className={`h-8 px-2.5 rounded-[9px] inline-flex items-center gap-1.5 text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
          isCustomDate || isOpen ? 'bg-white/[0.12] text-white' : 'text-white/60 hover:text-white'
        }`}
        title="Pick a date"
      >
        <Calendar className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        {isCustomDate && (
          <span style={NUMERAL_STYLE} className="tabular-nums whitespace-nowrap">
            {formatShortCustomDate(value)}
          </span>
        )}
      </button>

      {isOpen && (
        <div className="absolute left-0 top-full mt-2 z-50 w-[268px] max-h-[min(20rem,36dvh)] overflow-y-auto overscroll-contain rounded-2xl border border-white/[0.16] bg-[#000000] p-3.5 select-none">
          <div className="flex items-center justify-between mb-2.5 px-1">
            <span className="text-[13.5px] font-bold text-white">
              {MONTH_NAMES[viewMonth]}{' '}
              <span style={NUMERAL_STYLE} className="tabular-nums">
                {viewYear}
              </span>
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setCalendarViewDate(new Date(viewYear, viewMonth - 1, 1))}
                aria-label="Previous month"
                className={`w-7 h-7 flex items-center justify-center rounded-lg hover:bg-white/[0.1] text-white/70 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                <ChevronLeft className="w-4 h-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => setCalendarViewDate(new Date(viewYear, viewMonth + 1, 1))}
                aria-label="Next month"
                className={`w-7 h-7 flex items-center justify-center rounded-lg hover:bg-white/[0.1] text-white/70 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-7 gap-1 mb-1 text-center">
            {WEEKDAY_NAMES.map((d) => (
              <span key={d} className="text-[11px] font-bold text-white/50 py-0.5">
                {d}
              </span>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1 text-center">
            {calendarCells.map((cell, idx) => {
              const isSelected =
                cell.year === selectedY && cell.month === selectedM && cell.day === selectedD;
              const isRealToday =
                cell.year === todayY && cell.month === todayM && cell.day === todayD;

              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() =>
                    onChange(
                      `${cell.year}-${String(cell.month).padStart(2, '0')}-${String(cell.day).padStart(2, '0')}`,
                    )
                  }
                  style={NUMERAL_STYLE}
                  className={`h-8 w-8 mx-auto rounded-lg text-[12.5px] font-semibold tabular-nums flex flex-col items-center justify-center relative transition-colors cursor-pointer ${FOCUS_RING} ${
                    isSelected
                      ? 'bg-white text-black font-bold'
                      : cell.isCurrentMonth
                      ? 'text-white/90 hover:bg-white/[0.1]'
                      : 'text-white/35 hover:bg-white/[0.06] hover:text-white/75'
                  }`}
                >
                  <span>{cell.day}</span>
                  {isRealToday && !isSelected && (
                    <span className="absolute bottom-1 w-1 h-1 rounded-full bg-white" />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

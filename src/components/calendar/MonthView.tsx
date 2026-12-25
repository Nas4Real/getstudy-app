import React, { useState } from 'react';
import { X, Clock, MapPin, ChevronLeft, ChevronRight } from 'lucide-react';
import { Dialog } from '../common/Dialog';
import { daySegments, type CalendarSession } from './calendarEvents';

interface MonthViewProps {
  date: string;
  today: string;
  sessions: CalendarSession[];
  onSelectSession: (session: CalendarSession) => void;
  onPrevMonth: () => void;
  onNextMonth: () => void;
}

interface MonthCell {
  key: string;
  dayNum: number;
  isCurrentMonth: boolean;
  isToday: boolean;
  dateLabel: string;
  events: ReturnType<typeof daySegments>;
}

interface SubjectPalette {
  solidBg: string;
  inkText: string;
  hex: string;
}

const SUBJECT_PALETTES: Record<string, SubjectPalette> = {
  analyse: {
    solidBg: 'bg-[#22d3ee]',
    inkText: 'text-[#22d3ee]',
    hex: '#06b6d4',
  },
  algèbre: {
    solidBg: 'bg-[#f472b6]',
    inkText: 'text-[#f472b6]',
    hex: '#ec4899',
  },
  physique: {
    solidBg: 'bg-[#34d399]',
    inkText: 'text-[#34d399]',
    hex: '#10b981',
  },
  mécanique: {
    solidBg: 'bg-[#60a5fa]',
    inkText: 'text-[#60a5fa]',
    hex: '#3b82f6',
  },
  méthodologie: {
    solidBg: 'bg-[#fbbf24]',
    inkText: 'text-[#fbbf24]',
    hex: '#f59e0b',
  },
  informatique: {
    solidBg: 'bg-[#c084fc]',
    inkText: 'text-[#c084fc]',
    hex: '#c084fc',
  },
};

const EXAM_PALETTE: SubjectPalette = {
  solidBg: 'bg-[#f87171]',
  inkText: 'text-[#f87171]',
  hex: '#ef4444',
};

const getSubjectPalette = (subject: string, isExam?: boolean): SubjectPalette => {
  if (isExam) return EXAM_PALETTE;
  const key = subject.toLowerCase();
  if (key.includes('ana')) return SUBJECT_PALETTES.analyse;
  if (key.includes('alg')) return SUBJECT_PALETTES['algèbre'];
  if (key.includes('phy')) return SUBJECT_PALETTES.physique;
  if (key.includes('méc') || key.includes('mec')) return SUBJECT_PALETTES['mécanique'];
  if (key.includes('méth') || key.includes('meth')) return SUBJECT_PALETTES['méthodologie'];
  if (key.includes('info')) return SUBJECT_PALETTES.informatique;
  return SUBJECT_PALETTES.analyse;
};

const WEEKDAY_HEADERS: { short: string; full: string }[] = [
  { short: 'Mon', full: 'Monday' },
  { short: 'Tue', full: 'Tuesday' },
  { short: 'Wed', full: 'Wednesday' },
  { short: 'Thu', full: 'Thursday' },
  { short: 'Fri', full: 'Friday' },
  { short: 'Sat', full: 'Saturday' },
  { short: 'Sun', full: 'Sunday' },
];

const getIsoWeekNumber = (date: Date): number => {
  const target = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  return Math.ceil((((target.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
};

const MONTH_FULL_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

const buildMonthCells = (date: string, today: string, sessions: CalendarSession[]) => {
  const firstOfMonth = new Date(date.slice(0, 7) + '-01T12:00:00');
  const year = firstOfMonth.getFullYear();
  const month = firstOfMonth.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const leadingCount = (firstOfMonth.getDay() + 6) % 7;
  const prevMonthDays = new Date(year, month, 0).getDate();
  const totalCells = leadingCount + daysInMonth > 35 ? 42 : 35;
  const rowsCount: 5 | 6 = totalCells === 42 ? 6 : 5;

  const cells: MonthCell[] = [];
  const weekNumbers: number[] = [];

  for (let row = 0; row < rowsCount; row++) {
    const mondayOffset = row * 7 - leadingCount + 1;
    weekNumbers.push(getIsoWeekNumber(new Date(year, month, mondayOffset)));
  }

  for (let i = 0; i < totalCells; i++) {
    if (i < leadingCount) {
      const dayNum = prevMonthDays - leadingCount + i + 1;
      cells.push({
        key: `prev-${year}-${month}-${dayNum}`,
        dayNum,
        isCurrentMonth: false,
        isToday: false,
        dateLabel: '',
        events: [],
      });
    } else if (i < leadingCount + daysInMonth) {
      const dayNum = i - leadingCount + 1;
      const isoDay = date.slice(0, 8) + String(dayNum).padStart(2, '0');
      const cellDate = new Date(year, month, dayNum);
      const dateLabel = `${MONTH_FULL_DAYS[cellDate.getDay()]} ${dayNum} ${MONTH_NAMES[month]}`;
      cells.push({
        key: `cur-${year}-${month}-${dayNum}`,
        dayNum,
        isCurrentMonth: true,
        isToday: isoDay === today,
        dateLabel,
        events: daySegments(sessions, isoDay),
      });
    } else {
      const dayNum = i - leadingCount - daysInMonth + 1;
      cells.push({
        key: `next-${year}-${month}-${dayNum}`,
        dayNum,
        isCurrentMonth: false,
        isToday: false,
        dateLabel: '',
        events: [],
      });
    }
  }

  return { cells, rowsCount, weekNumbers };
};

export const MonthView: React.FC<MonthViewProps> = ({
  date, today, sessions, onSelectSession, onPrevMonth, onNextMonth,
}) => {
  const [expandedDayKey, setExpandedDayKey] = useState<string | null>(null);
  const { cells, rowsCount, weekNumbers } = buildMonthCells(date, today, sessions);
  const expandedDayCell = expandedDayKey
    ? cells.find((c) => c.key === expandedDayKey) || null
    : null;
  const todayCellIdx = cells.findIndex((cell) => cell.isToday);
  const todayColIdx = todayCellIdx >= 0 ? todayCellIdx % 7 : -1;
  const todayRowIdx = todayCellIdx >= 0 ? Math.floor(todayCellIdx / 7) : -1;

  const examCols = Array.from({ length: 7 }, (_, colIdx) =>
    cells.some(
      (cell, idx) =>
        idx % 7 === colIdx && cell.isCurrentMonth && cell.events.some((ev) => ev.isExam)
    )
  );

  const weekRows = Array.from({ length: rowsCount }, (_, rowIdx) => ({
    weekNum: weekNumbers[rowIdx],
    isCurrentWeek: rowIdx === todayRowIdx,
    days: cells.slice(rowIdx * 7, rowIdx * 7 + 7),
  }));

  return (
    <div
      id="view-month"
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="flex-1 min-h-0 overflow-x-auto overflow-y-auto px-4 sm:px-8 py-4 sm:py-5 pb-20 md:pb-6 scrollbar-hide flex flex-col gap-3.5 bg-black font-jakarta"
    >
      {/* Monthly Obsidian Grid — Pixel-Matched Unified Table & Days Header to WeekView */}
      <div className="min-w-[980px] xl:min-w-0 flex-1 rounded-2xl bg-[#000000] border border-white/[0.15] shadow-[inset_0_1px_0_0_rgba(255,255,255,0.05)] overflow-x-hidden overflow-y-auto flex flex-col scrollbar-hide">
        {/* Static Pinned Days Header — Adapted Directly from WeekView */}
        <nav
          aria-label="Days of the week"
          className="shrink-0 flex items-stretch border-b border-white/[0.12] bg-[#050507] sticky top-0 z-30"
        >
          {/* Left Corner: Prev / Next Month Steppers — Exact Width of WeekView Hours Rail */}
          <div className="w-[78px] sm:w-[86px] shrink-0 flex items-center justify-center gap-0.5 border-r border-white/[0.08] px-1">
            <button
              id="btn-prev-period"
              type="button"
              onClick={onPrevMonth}
              aria-label="Previous month"
              title="Previous month"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
            >
              <ChevronLeft className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              id="btn-next-period"
              type="button"
              onClick={onNextMonth}
              aria-label="Next month"
              title="Next month"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30"
            >
              <ChevronRight className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {/* 7 Equal Weekday Columns — Exact Height, Font Size & Colors of WeekView */}
          <div className="flex-1 grid grid-cols-7 divide-x divide-white/[0.08] min-w-0">
            {WEEKDAY_HEADERS.map((day, idx) => {
              const isTodayCol = idx === todayColIdx;
              const hasExam = examCols[idx];
              return (
                <div
                  key={day.short}
                  className={`relative flex items-center justify-center gap-2 sm:gap-2.5 py-3.5 sm:py-4 px-2 min-h-[47px] sm:min-h-[51px] transition-colors min-w-0 ${
                    isTodayCol ? 'bg-[#0c0c12]' : 'bg-[#050507]'
                  }`}
                >
                  <span
                    className={`text-[13.5px] sm:text-[15px] font-jakarta font-bold uppercase tracking-[0.08em] leading-none ${
                      isTodayCol ? 'text-[#facc15]' : 'text-zinc-400'
                    }`}
                  >
                    {day.short}
                  </span>
                  {hasExam && (
                    <span
                      className="w-1.5 h-1.5 rounded-full bg-red-400 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  {isTodayCol && (
                    <span
                      className="absolute inset-x-4 bottom-0 h-[2px] rounded-t-full bg-[#facc15]"
                      aria-hidden="true"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </nav>

        {/* Monthly Grid Rows with Left ISO Week Rail */}
        <div className="flex-1 flex flex-col divide-y divide-white/[0.06] bg-[#050507]">
          {weekRows.map((row) => (
            <div key={`week-${row.weekNum}`} className="flex-1 flex min-h-[160px]">
              {/* Left Week Number Cell — Exact Width & Font Size of WeekView Hours Rail */}
              <div
                className={`w-[78px] sm:w-[86px] shrink-0 border-r border-white/[0.08] flex items-start justify-center pt-3.5 select-none ${
                  row.isCurrentWeek ? 'bg-[#0a0a0f]' : 'bg-[#050507]'
                }`}
              >
                <span
                  className={`text-[15px] sm:text-[16px] font-space font-bold tabular-nums tracking-[-0.02em] ${
                    row.isCurrentWeek ? 'text-[#facc15]' : 'text-zinc-400'
                  }`}
                >
                  S{String(row.weekNum).padStart(2, '0')}
                </span>
              </div>

              {/* 7 Day Cells */}
              <div className="flex-1 grid grid-cols-7 divide-x divide-white/[0.08]">
                {row.days.map((cell) => {
                  if (!cell.isCurrentMonth) {
                    return (
                      <div key={cell.key} className="p-2.5 sm:p-3 opacity-45 bg-[#030305] overflow-hidden">
                        <span className="text-[17px] sm:text-[19px] font-space font-bold text-zinc-600 pl-0.5 leading-none tabular-nums tracking-[-0.02em]">
                          {String(cell.dayNum).padStart(2, '0')}
                        </span>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={cell.key}
                      className={`p-2.5 sm:p-3 flex flex-col gap-2 transition-colors min-w-0 overflow-hidden ${
                        cell.isToday
                          ? 'bg-[#0c0c12] relative'
                          : 'hover:bg-white/[0.02] group'
                      }`}
                    >
                      {/* Day Numeral Row — Exact Same Font Size as WeekView Day Numerals */}
                      <div className="flex items-center justify-between gap-2 shrink-0">
                        {cell.isToday ? (
                          <span className="w-8 h-8 text-[17px] sm:text-[19px] font-space font-bold bg-[#facc15] text-black flex items-center justify-center rounded-full tabular-nums tracking-[-0.02em] leading-none">
                            {String(cell.dayNum).padStart(2, '0')}
                          </span>
                        ) : (
                          <span className="text-[17px] sm:text-[19px] font-space font-bold text-white/80 pl-0.5 leading-none tabular-nums tracking-[-0.02em] group-hover:text-white transition-colors">
                            {String(cell.dayNum).padStart(2, '0')}
                          </span>
                        )}
                      </div>

                      {/* Observatory Plate Sessions (Max 2 Visible + "+N more" Overflow) */}
                      {cell.events.length > 0 && (
                        <div className="flex flex-col gap-1.5 min-w-0">
                          {cell.events.slice(0, 2).map((ev, evIdx) => {
                            const palette = getSubjectPalette(ev.subject, ev.isExam);
                            const openSession = () => onSelectSession(ev);

                            return (
                              <button
                                key={`${cell.key}-ev-${evIdx}`}
                                type="button"
                                onClick={openSession} title={ev.title} aria-label={ev.title + " " + ev.time}
                                className="group/ev w-full rounded-[8px] bg-[#121214] hover:bg-white border border-[#27272a] hover:border-white px-2.5 py-[7px] flex items-center text-left cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                              >
                                <span
                                  className={`text-[13.5px] font-jakarta font-bold tracking-[-0.015em] leading-none truncate transition-colors duration-150 ${palette.inkText} group-hover/ev:text-black`}
                                >
                                  {ev.subject}
                                </span>
                              </button>
                            );
                          })}

                          {cell.events.length > 2 && (
                            <button
                              type="button"
                              onClick={() => setExpandedDayKey(cell.key)}
                              className="w-full px-2 py-[5px] rounded-[6px] flex items-center justify-between text-[12px] font-space font-bold text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                            >
                              <span>+{cell.events.length - 2} more</span>
                              <ChevronRight className="w-3.5 h-3.5 opacity-60 shrink-0" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Day Overflow Sessions Popup (Triggered by "+N more") */}
      {expandedDayCell && (
        <Dialog label={`Sessions for ${expandedDayCell.dateLabel}`} onClose={() => setExpandedDayKey(null)}>
          <div
            style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
            className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
            onClick={() => setExpandedDayKey(null)}
          >
            <section
              tabIndex={-1}
              data-autofocus
              onClick={(e) => e.stopPropagation()}
              className="relative w-full max-w-[460px] max-h-[82vh] rounded-2xl bg-[#050507] border border-white/[0.14] overflow-hidden flex flex-col outline-none"
            >
              <div className="px-6 pt-5 pb-4 bg-[#000000] border-b border-white/[0.1] flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="text-[20px] font-extrabold text-white tracking-[-0.025em] leading-tight truncate">
                    {expandedDayCell.dateLabel}
                  </h3>
                  <p className="text-[13.5px] font-space font-semibold text-white/55 mt-1 tabular-nums">
                    {expandedDayCell.events.length} sessions scheduled
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setExpandedDayKey(null)}
                  aria-label="Close day sessions"
                  className="w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] flex items-center justify-center transition-colors cursor-pointer shrink-0"
                >
                  <X className="w-[18px] h-[18px]" aria-hidden="true" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto px-6 py-4 divide-y divide-white/[0.08]">
                {expandedDayCell.events.map((ev, idx) => {
                  const palette = getSubjectPalette(ev.subject, ev.isExam);
                  return (
                    <button
                      key={`modal-ev-${idx}`}
                      type="button"
                      onClick={() => {
                        setExpandedDayKey(null);
                        onSelectSession(ev);
                      }}
                      className="w-full py-3.5 first:pt-1 last:pb-1 flex items-center justify-between gap-3 text-left group cursor-pointer transition-colors"
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <span
                          style={{ backgroundColor: palette.hex }}
                          className="w-2.5 h-2.5 rounded-full mt-1.5 shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="text-[15.5px] font-bold text-white group-hover:text-white truncate leading-snug">
                            {ev.subject}
                          </div>
                          <div className="flex items-center flex-wrap gap-x-3 gap-y-1 mt-1 text-[13px] text-white/60 font-medium">
                            <span className="inline-flex items-center gap-1 font-space tabular-nums">
                              <Clock className="w-3.5 h-3.5 text-white/45" aria-hidden="true" />
                              {ev.time}
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <MapPin className="w-3.5 h-3.5 text-white/45" aria-hidden="true" />
                              {ev.room}
                            </span>
                          </div>
                        </div>
                      </div>
                      <ChevronRight
                        className="w-4 h-4 text-white/40 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0"
                        aria-hidden="true"
                      />
                    </button>
                  );
                })}
              </div>

              <div className="px-6 py-3.5 bg-[#000000] border-t border-white/[0.1] flex justify-end">
                <button
                  type="button"
                  onClick={() => setExpandedDayKey(null)}
                  className="px-5 py-2 rounded-full bg-white hover:bg-white/90 text-black text-[13.5px] font-bold transition-colors cursor-pointer"
                >
                  Done
                </button>
              </div>
            </section>
          </div>
        </Dialog>
      )}
    </div>
  );
};

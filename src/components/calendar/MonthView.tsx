import React from 'react';
import { Temporal } from '@js-temporal/polyfill';
import type { SessionData } from '@/types';
import { sessionsForDate, type CalendarSession } from './calendarEvents';

interface MonthViewProps {
  date: string;
  today: string;
  sessions: CalendarSession[];
  onOpenDay: (date: string) => void;
  onSelectSession: (session: SessionData) => void;
}

const WEEKDAY_HEADERS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];

export const MonthView: React.FC<MonthViewProps> = ({
  date, today, sessions, onOpenDay, onSelectSession,
}) => {
  const first = Temporal.PlainDate.from(date).with({ day: 1 });
  const leadingDays = first.dayOfWeek - 1;
  const rowsCount = leadingDays + first.daysInMonth > 35 ? 6 : 5;
  const cells = Array.from({ length: rowsCount * 7 }, (_, index) => {
    const day = first.add({ days: index - leadingDays });
    const key = day.toString();
    return { key, dayNum: day.day, isCurrentMonth: day.month === first.month,
      isToday: key === today, events: sessionsForDate(sessions, key) };
  });
  const exams = sessions.filter((session) => session.type === 'exam' && session.date.startsWith(date.slice(0, 7)));
  return (
    <div id="view-month" className="flex-1 overflow-x-auto overflow-y-auto p-2 sm:p-4 md:p-8 pb-20 md:pb-8 scrollbar-hide flex flex-col">
      {exams.length > 0 && (
        <div className="mb-3.5 py-2.5 sm:py-3 px-4 sm:px-5 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-between gap-3 text-rose-300 shrink-0 animate-in fade-in duration-200 shadow-sm">
          <div className="flex items-center gap-3 min-w-0">
            <iconify-icon icon="lucide:alert-circle" width="20" className="text-rose-400 shrink-0" />
            <div className="min-w-0">
              <div className="font-bold text-white text-[14px] sm:text-[14.5px] tracking-tight leading-none">
                Examination Period Active
              </div>
              <div className="text-[12.5px] sm:text-[13px] font-semibold text-rose-200 mt-1 leading-tight truncate">
                {exams.map((exam) => exam.title).join(' • ')}
              </div>
            </div>
          </div>
          <span className="text-[11px] text-rose-300 font-bold px-2.5 py-1 rounded-full bg-rose-500/20 border border-rose-500/35 shrink-0">
            Exams Active
          </span>
        </div>
      )}

      <div className="min-w-[650px] flex-1 bg-cardBg rounded-xl border border-borderPanel overflow-hidden shadow-inner flex flex-col">
        <div className="grid grid-cols-7 border-b border-borderPanel bg-panel shrink-0">
          {WEEKDAY_HEADERS.map((day, idx) => (
            <div
              key={day}
              className={`py-3 text-center ${idx < 6 ? 'border-r border-borderPanel' : ''}`}
            >
              <span className="text-[12px] font-bold text-textSubtle uppercase tracking-widest">
                {day}
              </span>
            </div>
          ))}
        </div>

        <div
          className={`flex-1 grid grid-cols-7 bg-panel ${
            rowsCount === 6 ? 'grid-rows-6' : 'grid-rows-5'
          }`}
        >
          {cells.map((cell, idx) => {
            const isLastCol = idx % 7 === 6;
            const borderCol = isLastCol ? '' : 'border-r';

            if (!cell.isCurrentMonth) {
              return (
                <div
                  key={cell.key}
                  className={`p-2 ${borderCol} border-b border-borderPanel opacity-60 bg-black/20`}
                >
                  <span className="text-[14px] font-bold text-zinc-400 pl-1">
                    {cell.dayNum}
                  </span>
                </div>
              );
            }

            return (
              <div
                key={cell.key}
                className={`p-2 ${borderCol} border-b flex flex-col gap-1 cursor-pointer ${
                  cell.isToday
                    ? 'border-[#3f3f46] bg-cardBg shadow-inner relative'
                    : 'border-borderPanel hover:bg-cardBg group'
                }`}
              >
                {cell.isToday ? (
                  <div className="flex items-center justify-between mb-1">
                    <button type="button" onClick={() => onOpenDay(cell.key)} className="text-[12px] font-bold bg-white text-black w-6 h-6 flex items-center justify-center rounded-full">
                      {cell.dayNum}
                    </button>
                    {cell.events.length > 0 && <div className="h-1.5 w-1.5 rounded-full bg-analyse" />}
                  </div>
                ) : (
                  <button type="button" onClick={() => onOpenDay(cell.key)} className="text-left text-[14px] font-bold text-zinc-400 pl-1 group-hover:text-white">
                    {cell.dayNum}
                  </button>
                )}

                {cell.events.map((event) => (
                  <button
                    key={event.id}
                    type="button"
                    onClick={() => onSelectSession(event)}
                    className={`event-card px-3 py-1.5 flex items-center gap-2 ${cell.isToday ? '' : 'mt-1'} ${
                      (event.type === 'exam')
                        ? 'bg-rose-500/15 border border-rose-500/40 text-rose-200'
                        : event.attended
                        ? 'bg-emerald-500/10 border border-emerald-500/30'
                        : cell.isToday
                        ? 'bg-[#001f29] border border-analyse/40'
                        : ''
                    }`}
                  >
                    {event.attended ? (
                      <iconify-icon icon="lucide:check" width="12" className="text-emerald-400 shrink-0" />
                    ) : (
                      <span className="dot shrink-0" style={{ backgroundColor: event.subjectColor }} />
                    )}
                    <span className="text-[12px] font-bold text-white truncate tracking-tight">
                      {event.title}
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

import React from 'react';
import type { SessionData } from '@/types';
import { shiftDate } from '@/lib/workspace/dates';
import { sessionsForDate, type CalendarSession } from './calendarEvents';

interface WeekViewProps {
  from: string;
  today: string;
  sessions: CalendarSession[];
  onSelectSession: (session: SessionData) => void;
  onOpenNewSession: (date: string) => void;
}

const WEEKDAY_HEADERS = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];

export const WeekView: React.FC<WeekViewProps> = ({ from, today, sessions, onSelectSession, onOpenNewSession }) => {
  const weekDays = WEEKDAY_HEADERS.map((shortName, index) => {
    const date = shiftDate(from, 'day', index);
    return { shortName, date, dateNum: Number(date.slice(-2)), isToday: date === today,
      sessions: sessionsForDate(sessions, date) };
  });
  const exams = sessions.filter((session) => session.type === 'exam');
  return (
    <div id="view-week" className="flex-1 overflow-x-auto overflow-y-auto p-2 sm:p-4 md:p-6 pb-20 md:pb-6 scrollbar-hide flex flex-col">
      {exams.length > 0 && (
        <div className="mb-3.5 py-2.5 sm:py-3 px-4 sm:px-5 rounded-xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-between gap-3 text-rose-300 shrink-0 animate-in fade-in duration-200 shadow-sm">
          <div className="flex items-center gap-3 min-w-0">
            <iconify-icon icon="lucide:alert-circle" width="20" className="text-rose-400 shrink-0" />
            <div className="min-w-0">
              <div className="font-bold text-white text-[14px] sm:text-[14.5px] tracking-tight leading-none">
                Exam Week — {exams.length} {exams.length === 1 ? 'Exam' : 'Exams'} Scheduled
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

      {/* 7-Day Grid (100% identical to original layout) */}
      <div className="min-w-[850px] xl:min-w-0 flex-1 grid grid-cols-7 bg-panel rounded-2xl border border-borderPanel overflow-hidden divide-x divide-borderPanel shadow-inner">
        {weekDays.map((day) => (
          <div
            key={day.shortName}
            className={`flex flex-col h-full relative ${
              day.isToday ? 'bg-cardBg z-10 border-x border-zinc-700 shadow-2xl' : 'bg-panel'
            }`}
          >
            {day.isToday && (
              <div className="absolute top-0 left-0 right-0 h-0.5 bg-zinc-300 z-30" />
            )}

            {/* Day Header */}
            <div
              className={`flex flex-col items-center py-4 sm:py-5 border-b border-borderPanel ${
                day.isToday ? 'bg-cardBg' : 'bg-panel'
              }`}
            >
              <span
                className={`text-xs sm:text-sm font-bold uppercase tracking-wider ${
                  day.isToday ? 'text-zinc-200' : 'text-zinc-400'
                }`}
              >
                {day.shortName}
              </span>
              {day.isToday ? (
                <span className="text-sm sm:text-base font-bold text-black bg-white w-8 h-8 sm:w-9 sm:h-9 flex items-center justify-center rounded-full mt-1.5 shadow-sm">
                  {day.dateNum}
                </span>
              ) : (
                <span className="text-base sm:text-lg font-bold text-zinc-300 mt-1.5">
                  {day.dateNum}
                </span>
              )}
            </div>

            {/* Day Sessions List */}
            <div className="flex flex-col gap-3 p-3 sm:p-3.5 overflow-y-auto scrollbar-hide flex-1">
              {day.sessions.length === 0 ? (
                /* Empty state placeholder for empty/break week */
                <div
                  onClick={() => onOpenNewSession(day.date)}
                  className="flex-1 flex flex-col items-center justify-center py-10 sm:py-12 px-3 text-center border border-dashed border-[#26262e] rounded-2xl m-1 group hover:border-zinc-600 hover:bg-zinc-900/30 transition-all cursor-pointer"
                >
                  <div className="w-12 h-12 sm:w-13 sm:h-13 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center text-zinc-300 mb-3 shadow-inner group-hover:border-zinc-700 group-hover:text-white group-hover:scale-105 transition-all">
                    <iconify-icon icon="lucide:calendar-plus" width="22" />
                  </div>
                  <span className="text-[13.5px] sm:text-[14.5px] font-bold text-zinc-200 group-hover:text-white tracking-tight transition-colors">
                    No classes
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenNewSession(day.date);
                    }}
                    className="mt-3 px-3.5 py-1.5 rounded-xl bg-[#222228] hover:bg-zinc-700 text-zinc-200 hover:text-white text-[12px] sm:text-[12.5px] font-bold transition-all shadow-sm flex items-center gap-1 cursor-pointer active:scale-95"
                  >
                    <iconify-icon icon="lucide:plus" width="13" />
                    <span>Add</span>
                  </button>
                </div>
              ) : (
                day.sessions.map((sess) => (
                  <button
                    key={sess.id}
                    type="button"
                    onClick={() => onSelectSession(sess)}
                    className={`event-card w-full text-left p-3.5 sm:p-4 rounded-xl flex flex-col cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none transition-all shadow-sm ${
                      (sess.type === 'exam')
                        ? 'bg-[#1b0911] border border-rose-500/60 ring-1 ring-rose-500/30 hover:border-rose-400'
                        : sess.attended
                        ? 'bg-[#0e0e11] border border-emerald-500/30 opacity-90 hover:opacity-100 hover:border-emerald-500/50'
                        : 'hover:bg-zinc-800/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 leading-none">
                      <div className="flex items-center gap-2">
                        {sess.attended ? (
                          <iconify-icon icon="lucide:check-circle-2" width="14" className="text-emerald-400 shrink-0" />
                        ) : (
                          <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: sess.subjectColor }} />
                        )}
                        <span className="text-xs sm:text-sm font-semibold text-zinc-200">{sess.time}</span>
                      </div>
                      <span className="text-xs font-semibold text-zinc-400 bg-zinc-800/80 px-2 py-0.5 rounded-md border border-zinc-700/50">
                        {sess.durationMinutes} min
                      </span>
                    </div>
                    <h3 className="text-sm sm:text-[15px] font-semibold text-white leading-snug mt-2.5">
                      {sess.title}
                    </h3>
                    <div className="flex items-center justify-between gap-1.5 flex-wrap mt-2">
                      <span className="text-xs sm:text-sm font-medium truncate" style={{ color: sess.subjectColor }}>
                        {sess.subject}
                      </span>
                      {sess.type === 'exam' && sess.coefficient !== undefined && (
                        <span className="text-[11px] font-bold px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 border border-rose-500/40">
                          COEFF {sess.coefficient}
                        </span>
                      )}
                      {sess.attended && (
                        <span className="text-[11px] font-bold px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                          Attended
                        </span>
                      )}
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

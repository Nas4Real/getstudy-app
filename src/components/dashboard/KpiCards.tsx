import React from 'react';
import { Calendar, CheckCircle2, ChevronRight, Clock, Smile, Sparkles } from 'lucide-react';
import { formatSessionKindLabel } from '@/lib/workspace/dates';
import type { ExamData, SessionData } from '@/types';

interface KpiCardsProps {
  onSelectExam?: () => void;
  onSelectSession?: () => void;
  onNavigateToTasks?: () => void;
  exam?: ExamData;
  session?: SessionData;
  pending: number;
  completed: number;
  dueToday: number;
  urgent: number;
}

export const KpiCards: React.FC<KpiCardsProps> = ({
  onSelectExam,
  onSelectSession,
  onNavigateToTasks,
  exam,
  session,
  pending,
  completed,
  dueToday,
  urgent,
}) => {
  const taskState = pending > 0 ? 'active' : completed > 0 ? 'all-done' : 'empty';
  const sessionStatusLabel =
    session?.status === 'current'
      ? session.type === 'university'
        ? 'IN CLASS'
        : 'IN PROGRESS'
      : session
        ? session.startsIn ?? 'TODAY'
        : 'ALL CLEAR';

  return (
    <div
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="flex flex-col gap-4 w-full font-jakarta"
    >
      {/* Section Title */}
      <h2 className="text-2xl sm:text-[26px] font-extrabold text-white tracking-[-0.025em] leading-tight px-0.5">
        Today&apos;s Focus
      </h2>

      {/* Main KPI Cards Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6 w-full">
        {/* Card 1: Upcoming Exam */}
        {!exam ? (
          <button
            type="button"
            onClick={onSelectExam}
            className="w-full text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-6 flex flex-col justify-between shadow-sm hover:border-zinc-500 hover:bg-white/[0.02] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between w-full">
              <span className="text-xs sm:text-sm font-bold tracking-wider text-white uppercase">
                UPCOMING EXAM
              </span>
              <span className="text-xs sm:text-[13px] font-bold text-zinc-400 tracking-wider uppercase">
                NONE SOON
              </span>
            </div>

            <div className="my-3 flex flex-col gap-1">
              <div className="text-xl sm:text-2xl font-bold text-white leading-tight tracking-tight group-hover:text-zinc-200 transition-colors">
                No Exams Due
              </div>
              <div className="text-sm font-medium text-zinc-400">
                No upcoming exams scheduled
              </div>
            </div>

            <div className="flex items-center justify-between text-[13px] text-zinc-300 pt-3.5 border-t border-white/[0.06] w-full gap-3">
              <span className="flex items-center gap-1.5 font-medium text-zinc-300 truncate">
                <Smile className="w-[15px] h-[15px] text-emerald-400 shrink-0" aria-hidden="true" />
                <span className="truncate">All clear • Keep up pace</span>
              </span>
              <div className="flex items-center gap-1.5 text-sm sm:text-[15px] font-bold text-zinc-300 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0">
                <span>Calendar</span>
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </div>
            </div>
          </button>
        ) : (
          <button
            type="button"
            onClick={onSelectExam}
            className="w-full text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-6 flex flex-col justify-between shadow-sm hover:border-red-500/50 hover:bg-red-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-red-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between w-full">
              <span className="text-xs sm:text-sm font-bold tracking-wider text-white uppercase">
                UPCOMING EXAM
              </span>
              <span className="text-xs sm:text-[14.5px] font-extrabold text-red-400 tracking-wider uppercase">
                {exam.countdown.toUpperCase()}
              </span>
            </div>

            <div className="my-3 flex flex-col gap-1">
              <div className="text-xl sm:text-2xl font-bold text-white leading-tight tracking-tight group-hover:text-red-200 transition-colors truncate">
                {exam.title}
              </div>
              <div className="flex items-center gap-2 text-base sm:text-[16.5px] flex-wrap text-zinc-300">
                <span className="font-bold text-red-400">{exam.subject}</span>
              </div>
            </div>

            <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] w-full gap-2">
              <div className="flex items-center gap-2 text-sm sm:text-[15.5px] font-bold text-white tracking-tight tabular-nums whitespace-nowrap shrink-0">
                <Clock className="w-4 h-4 text-red-400 shrink-0" aria-hidden="true" />
                <span>{exam.time}</span>
              </div>
              <div className="flex items-center gap-1.5 text-sm sm:text-[15px] font-extrabold text-red-400 group-hover:text-red-300 group-hover:translate-x-0.5 transition-all shrink-0">
                <span>Details</span>
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </div>
            </div>
          </button>
        )}

        {/* Card 2: Next Session */}
        <button
          type="button"
          onClick={onSelectSession}
          className="w-full text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-6 flex flex-col justify-between shadow-sm hover:border-sky-500/50 hover:bg-sky-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none min-h-[168px]"
        >
          <div className="flex items-center justify-between gap-2 w-full">
            <span className="text-xs sm:text-sm font-bold tracking-wider text-white uppercase whitespace-nowrap">
              NEXT SESSION
            </span>
            <span
              className={`text-xs sm:text-[14.5px] font-extrabold tracking-wider uppercase tabular-nums whitespace-nowrap ${
                session ? 'text-[#38bdf8]' : 'text-zinc-400'
              }`}
            >
              {sessionStatusLabel}
            </span>
          </div>

          <div className="my-3 flex flex-col gap-1">
            <div className="text-xl sm:text-2xl font-bold text-white leading-tight tracking-tight group-hover:text-cyan-200 transition-colors truncate">
              {session?.title ?? 'No more sessions'}
            </div>
            <div className="flex items-center gap-2 text-base sm:text-[16.5px] flex-wrap text-zinc-300">
              {session ? (
                <span className="font-bold text-[#38bdf8]">
                  {formatSessionKindLabel(session.type)}
                </span>
              ) : (
                <span className="text-sm font-medium text-zinc-400">Nothing else scheduled today</span>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] w-full gap-2">
            <div className="flex items-center gap-2 text-sm sm:text-[15.5px] font-bold text-white tracking-tight tabular-nums whitespace-nowrap shrink-0">
              {session ? (
                <Clock className="w-4 h-4 text-[#38bdf8] shrink-0" aria-hidden="true" />
              ) : (
                <Calendar className="w-4 h-4 text-[#38bdf8] shrink-0" aria-hidden="true" />
              )}
              <span>{session?.time ?? 'View calendar'}</span>
            </div>
            <div className="flex items-center gap-1.5 text-sm sm:text-[15px] font-extrabold text-[#38bdf8] group-hover:text-sky-300 group-hover:translate-x-0.5 transition-all shrink-0">
              <span>Schedule</span>
              <ChevronRight className="w-4 h-4" aria-hidden="true" />
            </div>
          </div>
        </button>

        {/* Card 3: Active Tasks */}
        {taskState === 'empty' ? (
          <button
            type="button"
            onClick={onNavigateToTasks}
            className="w-full text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-6 flex flex-col justify-between shadow-sm hover:border-zinc-500 hover:bg-white/[0.02] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between w-full">
              <span className="text-xs sm:text-sm font-bold tracking-wider text-white uppercase">
                ACTIVE TASKS
              </span>
              <span className="text-xs sm:text-[13px] font-bold text-zinc-400 tracking-wider uppercase">
                NONE DUE
              </span>
            </div>

            <div className="my-3 flex items-baseline gap-3">
              <div className="text-[36px] sm:text-[40px] font-extrabold text-white leading-none tracking-tight tabular-nums group-hover:text-zinc-200 transition-colors">
                00
              </div>
              <div className="text-base sm:text-[17px] font-bold text-zinc-400 tracking-tight">
                remaining
              </div>
            </div>

            <div className="flex items-center justify-between text-[13px] pt-3.5 border-t border-white/[0.06] w-full gap-3">
              <span className="flex items-center gap-1.5 text-zinc-400 font-medium truncate">
                <Sparkles className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                <span className="truncate">No deadlines due today</span>
              </span>
              <div className="flex items-center gap-1.5 text-sm sm:text-[15px] font-bold text-zinc-300 group-hover:text-white group-hover:translate-x-0.5 transition-all shrink-0">
                <span>View Tasks</span>
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </div>
            </div>
          </button>
        ) : taskState === 'all-done' ? (
          <button
            type="button"
            onClick={onNavigateToTasks}
            className="w-full text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-6 flex flex-col justify-between shadow-sm hover:border-emerald-500/50 hover:bg-emerald-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between w-full">
              <span className="text-xs sm:text-sm font-bold tracking-wider text-white uppercase">
                ACTIVE TASKS
              </span>
              <span className="text-xs sm:text-[14.5px] font-extrabold text-emerald-400 tracking-wider uppercase">
                100% DONE
              </span>
            </div>

            <div className="my-3 flex items-baseline gap-3">
              <div className="text-[36px] sm:text-[40px] font-extrabold text-white leading-none tracking-tight tabular-nums group-hover:text-emerald-200 transition-colors">
                00
              </div>
              <div className="text-base sm:text-[17px] font-bold text-emerald-400 tracking-tight">
                remaining ({completed} done)
              </div>
            </div>

            <div className="flex items-center justify-between text-[13px] pt-3.5 border-t border-white/[0.06] w-full gap-3">
              <span className="flex items-center gap-1.5 text-emerald-400 font-medium truncate">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">You&apos;re completely caught up</span>
              </span>
              <div className="flex items-center gap-1.5 text-sm sm:text-[15px] font-bold text-emerald-400 group-hover:text-emerald-300 group-hover:translate-x-0.5 transition-all shrink-0">
                <span>View Tasks</span>
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </div>
            </div>
          </button>
        ) : (
          <button
            type="button"
            onClick={onNavigateToTasks}
            className="w-full text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-6 flex flex-col justify-between shadow-sm hover:border-amber-500/50 hover:bg-amber-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between w-full">
              <span className="text-xs sm:text-sm font-bold tracking-wider text-white uppercase">
                ACTIVE TASKS
              </span>
              <span className="text-xs sm:text-[14.5px] font-extrabold text-amber-400 tracking-wider uppercase">
                {dueToday} DUE TODAY
              </span>
            </div>

            <div className="my-3 flex items-baseline gap-3">
              <div className="text-[36px] sm:text-[40px] font-extrabold text-white leading-none tracking-tight tabular-nums group-hover:text-amber-200 transition-colors">
                {String(pending).padStart(2, '0')}
              </div>
              <div className="text-base sm:text-[17px] font-bold text-zinc-100 tracking-tight">
                remaining
              </div>
            </div>

            <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] w-full gap-3">
              <span className="text-xs sm:text-[13.5px] font-extrabold text-amber-400 uppercase tracking-wider tabular-nums">
                {urgent} URGENT
              </span>
              <div className="flex items-center gap-1.5 text-sm sm:text-[15px] font-extrabold text-amber-400 group-hover:text-amber-300 group-hover:translate-x-0.5 transition-all shrink-0">
                <span>Tasks</span>
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </div>
            </div>
          </button>
        )}
      </div>
    </div>
  );
};

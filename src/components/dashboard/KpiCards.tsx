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
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 2xl:gap-6 w-full">
        {/* Card 1: Upcoming Exam */}
        {!exam ? (
          <button
            type="button"
            onClick={onSelectExam}
            className="w-full min-w-0 text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-5 2xl:p-6 flex flex-col justify-between shadow-sm hover:border-emerald-500/50 hover:bg-emerald-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between gap-2 w-full">
              <span className="text-xs 2xl:text-sm font-bold tracking-wider text-white uppercase whitespace-nowrap">
                UPCOMING EXAM
              </span>
              <span className="text-xs 2xl:text-[14.5px] font-extrabold text-emerald-400 tracking-wider uppercase whitespace-nowrap">
                NONE SOON
              </span>
            </div>

            <div className="my-3 flex flex-col gap-1">
              <div className="text-xl 2xl:text-2xl font-bold text-white leading-tight tracking-tight group-hover:text-emerald-200 transition-colors">
                No Exams Due
              </div>
              <div className="text-[14.5px] 2xl:text-base font-medium text-zinc-200 leading-snug">
                No upcoming exams scheduled
              </div>
            </div>

            <div className="flex items-center justify-between text-[13px] 2xl:text-[14.5px] pt-3.5 border-t border-white/[0.06] w-full gap-2">
              <span className="flex items-center gap-1.5 font-semibold text-emerald-300 min-w-0">
                <Smile className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
                <span className="truncate">All clear • Keep up pace</span>
              </span>
              <div className="flex items-center gap-1 text-[13px] 2xl:text-[14.5px] font-extrabold text-emerald-400 group-hover:text-emerald-300 group-hover:translate-x-0.5 transition-all shrink-0 whitespace-nowrap">
                <span>Calendar</span>
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </div>
            </div>
          </button>
        ) : (
          <button
            type="button"
            onClick={onSelectExam}
            className="w-full min-w-0 text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-5 2xl:p-6 flex flex-col justify-between shadow-sm hover:border-red-500/50 hover:bg-red-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-red-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between gap-2 w-full">
              <span className="text-xs 2xl:text-sm font-bold tracking-wider text-white uppercase whitespace-nowrap">
                UPCOMING EXAM
              </span>
              <span className="text-xs 2xl:text-[14.5px] font-extrabold text-red-400 tracking-wider uppercase whitespace-nowrap">
                {exam.countdown.toUpperCase()}
              </span>
            </div>

            <div className="my-3 flex flex-col gap-1 min-w-0">
              <div className="text-xl 2xl:text-2xl font-bold text-white leading-tight tracking-tight group-hover:text-red-200 transition-colors truncate">
                {exam.title}
              </div>
              <div className="flex items-center gap-2 text-[15px] 2xl:text-[16.5px] flex-wrap text-zinc-300">
                <span className="font-bold text-red-400 truncate">{exam.subject}</span>
              </div>
            </div>

            <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] w-full gap-2 min-w-0">
              <div className="flex items-center gap-1.5 text-[13px] 2xl:text-[14.5px] font-bold text-white tracking-tight tabular-nums min-w-0">
                <Clock className="w-4 h-4 text-red-400 shrink-0" aria-hidden="true" />
                <span className="truncate">{exam.time}</span>
              </div>
              <div className="flex items-center gap-1 text-[13px] 2xl:text-[14.5px] font-extrabold text-red-400 group-hover:text-red-300 group-hover:translate-x-0.5 transition-all shrink-0 whitespace-nowrap">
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
          className={`w-full min-w-0 text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-5 2xl:p-6 flex flex-col justify-between shadow-sm transition-all group cursor-pointer focus-visible:ring-2 focus-visible:outline-none min-h-[168px] ${
            session
              ? 'hover:border-sky-500/50 hover:bg-sky-500/[0.03] focus-visible:ring-cyan-400'
              : 'hover:border-emerald-500/50 hover:bg-emerald-500/[0.03] focus-visible:ring-emerald-400'
          }`}
        >
          <div className="flex items-center justify-between gap-2 w-full">
            <span className="text-xs 2xl:text-sm font-bold tracking-wider text-white uppercase whitespace-nowrap">
              NEXT SESSION
            </span>
            <span
              className={`text-xs 2xl:text-[14.5px] font-extrabold tracking-wider uppercase tabular-nums whitespace-nowrap ${
                session ? 'text-[#38bdf8]' : 'text-emerald-400'
              }`}
            >
              {sessionStatusLabel}
            </span>
          </div>

          <div className="my-3 flex flex-col gap-1 min-w-0">
            <div
              className={`text-xl 2xl:text-2xl font-bold text-white leading-tight tracking-tight transition-colors truncate ${
                session ? 'group-hover:text-cyan-200' : 'group-hover:text-emerald-200'
              }`}
            >
              {session?.title ?? 'No more sessions'}
            </div>
            <div className="flex items-center gap-2 text-[15px] 2xl:text-[16.5px] flex-wrap text-zinc-300">
              {session ? (
                <span className="font-bold text-[#38bdf8]">
                  {formatSessionKindLabel(session.type)}
                </span>
              ) : (
                <span className="text-[14.5px] 2xl:text-base font-medium text-zinc-200 leading-snug">
                  Nothing else scheduled today
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] w-full gap-2 min-w-0">
            <div
              className={`flex items-center gap-1.5 text-[13px] 2xl:text-[14.5px] tracking-tight tabular-nums min-w-0 ${
                session ? 'font-bold text-white' : 'font-semibold text-emerald-300'
              }`}
            >
              {session ? (
                <Clock className="w-4 h-4 text-[#38bdf8] shrink-0" aria-hidden="true" />
              ) : (
                <Calendar className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate">{session?.time ?? 'View calendar'}</span>
            </div>
            <div
              className={`flex items-center gap-1 text-[13px] 2xl:text-[14.5px] font-extrabold group-hover:translate-x-0.5 transition-all shrink-0 whitespace-nowrap ${
                session
                  ? 'text-[#38bdf8] group-hover:text-sky-300'
                  : 'text-emerald-400 group-hover:text-emerald-300'
              }`}
            >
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
            className="w-full min-w-0 text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-5 2xl:p-6 flex flex-col justify-between shadow-sm hover:border-emerald-500/50 hover:bg-emerald-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between gap-2 w-full">
              <span className="text-xs 2xl:text-sm font-bold tracking-wider text-white uppercase whitespace-nowrap">
                ACTIVE TASKS
              </span>
              <span className="text-xs 2xl:text-[14.5px] font-extrabold text-emerald-400 tracking-wider uppercase whitespace-nowrap">
                NONE DUE
              </span>
            </div>

            <div className="my-3 flex items-baseline gap-3">
              <div className="text-[36px] 2xl:text-[40px] font-extrabold text-white leading-none tracking-tight tabular-nums group-hover:text-emerald-200 transition-colors">
                00
              </div>
              <div className="text-base 2xl:text-[17px] font-bold text-emerald-400 tracking-tight">
                remaining
              </div>
            </div>

            <div className="flex items-center justify-between text-[13px] 2xl:text-[14.5px] pt-3.5 border-t border-white/[0.06] w-full gap-2 min-w-0">
              <span className="flex items-center gap-1.5 text-emerald-300 font-semibold min-w-0">
                <Sparkles className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
                <span className="truncate">No deadlines today</span>
              </span>
              <div className="flex items-center gap-1 text-[13px] 2xl:text-[14.5px] font-extrabold text-emerald-400 group-hover:text-emerald-300 group-hover:translate-x-0.5 transition-all shrink-0 whitespace-nowrap">
                <span>Tasks</span>
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </div>
            </div>
          </button>
        ) : taskState === 'all-done' ? (
          <button
            type="button"
            onClick={onNavigateToTasks}
            className="w-full min-w-0 text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-5 2xl:p-6 flex flex-col justify-between shadow-sm hover:border-emerald-500/50 hover:bg-emerald-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-emerald-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between gap-2 w-full">
              <span className="text-xs 2xl:text-sm font-bold tracking-wider text-white uppercase whitespace-nowrap">
                ACTIVE TASKS
              </span>
              <span className="text-xs 2xl:text-[14.5px] font-extrabold text-emerald-400 tracking-wider uppercase whitespace-nowrap">
                100% DONE
              </span>
            </div>

            <div className="my-3 flex items-baseline gap-3">
              <div className="text-[36px] 2xl:text-[40px] font-extrabold text-white leading-none tracking-tight tabular-nums group-hover:text-emerald-200 transition-colors">
                00
              </div>
              <div className="text-base 2xl:text-[17px] font-bold text-emerald-400 tracking-tight">
                remaining ({completed} done)
              </div>
            </div>

            <div className="flex items-center justify-between text-[13px] 2xl:text-[14.5px] pt-3.5 border-t border-white/[0.06] w-full gap-2 min-w-0">
              <span className="flex items-center gap-1.5 text-emerald-300 font-semibold min-w-0">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
                <span className="truncate">Completely caught up</span>
              </span>
              <div className="flex items-center gap-1 text-[13px] 2xl:text-[14.5px] font-bold text-emerald-400 group-hover:text-emerald-300 group-hover:translate-x-0.5 transition-all shrink-0 whitespace-nowrap">
                <span>Tasks</span>
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </div>
            </div>
          </button>
        ) : (
          <button
            type="button"
            onClick={onNavigateToTasks}
            className="w-full min-w-0 text-left bg-[#060609] border border-white/[0.08] rounded-2xl shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] p-5 2xl:p-6 flex flex-col justify-between shadow-sm hover:border-amber-500/50 hover:bg-amber-500/[0.03] transition-all group cursor-pointer focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:outline-none min-h-[168px]"
          >
            <div className="flex items-center justify-between gap-2 w-full">
              <span className="text-xs 2xl:text-sm font-bold tracking-wider text-white uppercase whitespace-nowrap">
                ACTIVE TASKS
              </span>
              <span className="text-xs 2xl:text-[14.5px] font-extrabold text-amber-400 tracking-wider uppercase whitespace-nowrap">
                {dueToday} DUE TODAY
              </span>
            </div>

            <div className="my-3 flex items-baseline gap-3">
              <div className="text-[36px] 2xl:text-[40px] font-extrabold text-white leading-none tracking-tight tabular-nums group-hover:text-amber-200 transition-colors">
                {String(pending).padStart(2, '0')}
              </div>
              <div className="text-base 2xl:text-[17px] font-bold text-zinc-100 tracking-tight">
                remaining
              </div>
            </div>

            <div className="flex items-center justify-between pt-3.5 border-t border-white/[0.06] w-full gap-2 min-w-0">
              <span className="text-xs 2xl:text-[13.5px] font-extrabold text-amber-400 uppercase tracking-wider tabular-nums whitespace-nowrap">
                {urgent} URGENT
              </span>
              <div className="flex items-center gap-1 text-[13px] 2xl:text-[14.5px] font-extrabold text-amber-400 group-hover:text-amber-300 group-hover:translate-x-0.5 transition-all shrink-0 whitespace-nowrap">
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

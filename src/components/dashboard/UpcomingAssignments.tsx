import React from 'react';
import { printDate } from '@/lib/workspace/dates';
import type { ExamData } from '../../types';

interface UpcomingAssignmentsProps {
  exams: ExamData[];
  onSelectExam: (exam: ExamData) => void;
  onViewAllTasks: () => void;
}

export const UpcomingAssignments: React.FC<UpcomingAssignmentsProps> = ({
  exams,
  onSelectExam,
  onViewAllTasks,
}) => {
  return (
    <section className="bg-[#101012] border border-[#25252b] rounded-[24px] p-6 sm:p-7 flex flex-col shadow-sm">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 mb-5">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="text-lg sm:text-xl font-bold text-white tracking-tight shrink-0 whitespace-nowrap">
            Exams & Tests
          </h2>
          {exams.length === 0 ? (
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-[#1b1b20] text-zinc-400 border border-[#2c2c34] shrink-0 tabular-nums">
              0 Upcoming
            </span>
          ) : (
            <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-[#1b1b20] text-zinc-300 border border-[#2c2c34] shrink-0 tabular-nums">
              {exams.length} Upcoming
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onViewAllTasks}
          className="text-xs sm:text-[13px] font-semibold text-zinc-400 hover:text-white transition-colors cursor-pointer shrink-0 whitespace-nowrap"
        >
          View All
        </button>
      </div>

      {/* Clean list */}
      {exams.length === 0 ? (
        <div className="py-12 sm:py-14 px-6 text-center flex flex-col items-center justify-center bg-[#141418] border border-[#27272e] rounded-2xl">
          <div className="w-14 h-14 rounded-2xl bg-[#1b1b21] border border-[#2c2c36] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
            <iconify-icon icon="lucide:award" width="26" />
          </div>
          <h3 className="text-lg sm:text-xl font-bold text-white mb-2 tracking-tight">No upcoming exams</h3>
          <p className="text-sm text-zinc-400 max-w-sm mb-6 leading-relaxed">
            No exams or major assessments scheduled in the near future. Keep reviewing your course chapters.
          </p>
          <button
            type="button"
            onClick={onViewAllTasks}
            className="px-6 py-2.5 rounded-full bg-[#1a1a20] hover:bg-[#24242c] text-zinc-100 hover:text-white border border-zinc-700/80 hover:border-zinc-500 text-sm font-bold transition-all cursor-pointer flex items-center gap-2 shadow-md active:scale-95"
          >
            <iconify-icon icon="lucide:calendar-days" width="16" />
            <span>Open Calendar</span>
          </button>
        </div>
      ) : (
        /* MINIMAL ROWS: Clean, divided list with zero nested box fatigue */
        <div className="divide-y divide-[#1e1e24] flex flex-col">
          {exams.map((exam) => (
            <button
              key={exam.id}
              type="button"
              onClick={() => onSelectExam(exam)}
              className="w-full text-left py-4 sm:py-4.5 px-3.5 sm:px-4 rounded-xl hover:bg-[#16161c] transition-all cursor-pointer group flex items-start justify-between gap-3.5 focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
            >
              <div className="flex items-start gap-3.5 min-w-0 flex-1">
                {/* Subject Pip */}
                <span
                  className="w-3 h-3 rounded-full mt-1.5 shrink-0 ring-4 ring-black/40"
                  style={{ backgroundColor: exam.subjectColor }}
                  title={exam.subject}
                />

                <div className="flex flex-col gap-1.5 min-w-0 flex-1">
                  {/* Title */}
                  <h3 className="text-[15.5px] sm:text-base font-bold text-white group-hover:text-cyan-300 transition-colors leading-snug tracking-tight">
                    {exam.title}
                  </h3>

                  {/* Metadata Subline: Subject • Date • Time • Room */}
                  <div className="flex items-center gap-2 text-[13px] sm:text-[13.5px] text-zinc-400 flex-wrap">
                    <span className="text-zinc-200 font-semibold">{exam.subject}</span>
                    <span className="text-textSubtle">•</span>
                    <span className="text-zinc-300 font-medium tabular-nums">
                      {printDate(exam.date, { month: 'short', day: 'numeric' })}
                    </span>
                    <span className="text-textSubtle">•</span>
                    <span className="tabular-nums text-zinc-400">
                      {exam.time.replace(/ AM(?=.*-)/, '').replace(/ PM(?=.*-)/, '')}
                    </span>
                    {exam.room && (
                      <span className="text-zinc-400 flex items-center gap-1.5 ml-0.5">
                        <iconify-icon icon="lucide:map-pin" width="13" className="text-textSubtle shrink-0" />
                        <span>{exam.room.split('•')[0].trim()}</span>
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Urgency Pill on Right */}
              <span
                className={`text-xs sm:text-[12.5px] font-bold px-3 py-1 rounded-full shrink-0 tabular-nums mt-0.5 ${
                  exam.isUrgent
                    ? 'bg-red-500/15 text-red-400 border border-red-500/30'
                    : 'bg-[#1b1b22] text-zinc-300 border border-[#2c2c36]'
                }`}
              >
                {exam.countdown}
              </span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
};

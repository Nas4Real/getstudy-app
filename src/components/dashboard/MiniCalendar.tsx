import React, { useState } from 'react';
import type { ExamData, TaskData } from '../../types';

const DAYS_OF_WEEK = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const MONTH_LABEL = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const DAY_LABEL = new Intl.DateTimeFormat('en', { month: 'long', day: 'numeric', timeZone: 'UTC' });

interface MiniCalendarProps {
  date: string;
  exams: ExamData[];
  tasks: TaskData[];
  onSelectDate: (date: string) => void;
}

export const MiniCalendar: React.FC<MiniCalendarProps> = ({ date, exams, tasks, onSelectDate }) => {
  const [monthOffset, setMonthOffset] = useState(0);
  const today = new Date(date + 'T12:00:00Z');
  const month = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + monthOffset, 1));
  const firstOffset = (month.getUTCDay() + 6) % 7;
  const cells = Array.from({ length: 42 }, (_, index) => {
    const cellDate = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1 - firstOffset + index));
    const iso = cellDate.toISOString().slice(0, 10);
    return {
      iso,
      day: cellDate.getUTCDate(),
      label: DAY_LABEL.format(cellDate),
      isCurrentMonth: cellDate.getUTCMonth() === month.getUTCMonth(),
      isSelected: iso === date,
      hasExam: exams.some((item) => item.date === iso),
      hasTask: tasks.some((item) => item.dueDate === iso),
    };
  });

  return (
    <section className="bg-[#101012] border border-[#25252b] rounded-[24px] p-6 sm:p-7 flex flex-col shadow-sm">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg sm:text-xl font-bold text-white tracking-tight">{MONTH_LABEL.format(month)}</h3>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className="w-9 h-9 rounded-xl hover:bg-[#1a1a20] flex items-center justify-center text-zinc-400 hover:text-white transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
            aria-label="Previous month"
            onClick={() => setMonthOffset((offset) => offset - 1)}
          >
            <iconify-icon icon="lucide:chevron-left" width="18" />
          </button>
          <button
            type="button"
            className="w-9 h-9 rounded-xl hover:bg-[#1a1a20] flex items-center justify-center text-zinc-400 hover:text-white transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
            aria-label="Next month"
            onClick={() => setMonthOffset((offset) => offset + 1)}
          >
            <iconify-icon icon="lucide:chevron-right" width="18" />
          </button>
        </div>
      </div>

      {/* Event Legend */}
      <div className="flex items-center gap-5 sm:gap-6 mb-5 text-[13.5px] sm:text-[14px] font-semibold text-zinc-200 flex-wrap">
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-red-500 ring-2 ring-red-500/30" />
          <span className="text-zinc-200">Exam</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-[#38bdf8] ring-2 ring-sky-500/30" />
          <span className="text-zinc-200">Task</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 ring-2 ring-emerald-500/30" />
          <span className="text-zinc-200">Holiday</span>
        </div>
      </div>

      {/* Days of Week */}
      <div className="grid grid-cols-7 gap-y-2 text-center">
        {DAYS_OF_WEEK.map((day) => (
          <div
            key={day}
            className="text-xs sm:text-[13px] font-bold text-zinc-400 uppercase tracking-wider py-1.5"
          >
            {day}
          </div>
        ))}

        {/* Days grid */}
        {cells.map((d) => {
          if (!d.isCurrentMonth) {
            return (
              <div key={d.iso} className="flex justify-center py-1.5">
                <span className="w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center text-[13px] sm:text-[13.5px] font-medium text-zinc-600 cursor-default select-none">
                  {d.day}
                </span>
              </div>
            );
          }

          if (d.isSelected) {
            return (
              <div key={d.iso} className="flex justify-center py-1.5 relative">
                <button
                  type="button"
                  className="w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center rounded-full text-[13.5px] sm:text-[14px] font-extrabold bg-white text-black shadow-md ring-4 ring-white/15 cursor-pointer hover:bg-zinc-200 transition-all focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
                  aria-label={d.label + ', today'}
                  onClick={() => onSelectDate(d.iso)}
                >
                  {d.day}
                </button>
              </div>
            );
          }

          return (
            <div key={d.iso} className="flex justify-center py-1.5 relative">
              <button
                type="button"
                className="w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center rounded-full text-[13.5px] sm:text-[14px] font-semibold text-zinc-200 hover:bg-[#1c1c24] hover:text-white transition-all cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
                aria-label={d.label}
                onClick={() => onSelectDate(d.iso)}
              >
                {d.day}
              </button>
              {d.hasExam && (
                <span
                  className="absolute bottom-1 w-2 h-2 rounded-full bg-red-500 ring-2 ring-[#101012] shadow-[0_0_8px_rgba(239,68,68,0.7)]"
                  title="Exam scheduled"
                />
              )}
              {d.hasTask && !d.hasExam && (
                <span
                  className="absolute bottom-1 w-2 h-2 rounded-full bg-[#38bdf8] ring-2 ring-[#101012] shadow-[0_0_8px_rgba(56,189,248,0.7)]"
                  title="Task due"
                />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
};

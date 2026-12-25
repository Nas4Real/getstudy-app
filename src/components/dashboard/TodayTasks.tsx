import type React from 'react';
import { Check, CheckCircle2, ChevronRight, Plus } from 'lucide-react';
import { formatRelativeDueDate } from '@/lib/workspace/dates';
import type { TaskData } from '../../types';

interface TodayTasksProps {
  today?: string;
  onSelectTask: (task: TaskData) => void;
  onViewAllTasks: () => void;
  onOpenNewTask?: () => void;
  tasks: TaskData[];
  onToggleTask: (task: TaskData) => void;
}

export const TodayTasks: React.FC<TodayTasksProps> = ({
  today, tasks, onSelectTask, onToggleTask, onViewAllTasks, onOpenNewTask,
}) => {
  const completedCount = tasks.filter((t) => t.completed).length;
  const isAllTasksDone = tasks.length > 0 && completedCount === tasks.length;

  return (
    <section
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="w-full flex flex-col gap-4 font-jakarta"
    >
      {/* Section Title Outside Box (Matching Today's Focus & Today's Schedule) */}
      <div className="flex items-center justify-between gap-3 px-0.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="text-xl 2xl:text-[26px] font-extrabold text-white tracking-[-0.025em] leading-tight whitespace-nowrap">
            Today&apos;s Tasks
          </h2>
          {isAllTasksDone ? (
            <span className="text-xs 2xl:text-sm font-bold px-2.5 2xl:px-3.5 py-0.5 2xl:py-1 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0">
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
              <span>All Done</span>
            </span>
          ) : tasks.length === 0 ? (
            <span className="text-xs 2xl:text-sm font-bold px-2.5 2xl:px-3.5 py-0.5 2xl:py-1 rounded-full bg-white/[0.06] text-zinc-200 border border-white/[0.12] inline-flex items-center whitespace-nowrap shrink-0">
              0 Tasks
            </span>
          ) : (
            <span className="text-xs 2xl:text-sm font-bold px-2.5 2xl:px-3.5 py-0.5 2xl:py-1 rounded-full bg-white/[0.06] text-zinc-100 border border-white/[0.12] inline-flex items-center whitespace-nowrap shrink-0">
              {completedCount}/{tasks.length} Done
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onViewAllTasks}
          className="text-[13px] 2xl:text-sm font-bold text-zinc-300 hover:text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          View All
        </button>
      </div>

      <div className="bg-[#060609] border border-white/[0.08] rounded-2xl overflow-hidden shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] flex flex-col">

      {/* Celebratory Status Bar when all tasks are complete */}
      {isAllTasksDone && (
        <div className="px-6 py-3.5 bg-emerald-500/[0.08] border-b border-emerald-500/20 flex items-center justify-between text-sm text-emerald-200">
          <div className="flex items-center gap-2 font-semibold">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" aria-hidden="true" />
            <span>All tasks completed for today</span>
          </div>
          {onOpenNewTask && (
            <button
              type="button"
              onClick={onOpenNewTask}
              className="font-bold text-emerald-200 hover:text-white transition-colors cursor-pointer flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Add New</span>
            </button>
          )}
        </div>
      )}

      {tasks.length === 0 ? (
        <div className="py-12 sm:py-14 px-6 text-center flex flex-col items-center justify-center">
          <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
            <CheckCircle2 className="w-[26px] h-[26px]" aria-hidden="true" />
          </div>
          <h3 className="text-xl sm:text-2xl font-bold text-white mb-2.5 tracking-tight">No tasks for today</h3>
          <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md mb-7 leading-relaxed">
            You have no deadlines due today. Plan ahead or take time to review past material.
          </p>
          <button
            type="button"
            onClick={onOpenNewTask || onViewAllTasks}
            className="px-7 py-3 rounded-full bg-white text-black text-[15px] sm:text-base font-bold hover:bg-zinc-200 transition-all shadow-md cursor-pointer flex items-center gap-2 active:scale-95"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span>Add Task</span>
          </button>
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-white/[0.06]">
          {tasks.map((task) => {
            const isCompleted = task.completed;
            const isOverdue = !isCompleted && Boolean(today && task.dueDate < today);
            const isDueToday = !isCompleted && (!today || task.dueDate === today);
            const isUrgent = !isCompleted && (isOverdue || isDueToday);
            const dueLabel = isCompleted ? 'Completed' : formatRelativeDueDate(task.dueDate, today);
            const dueTone = isCompleted
              ? 'text-emerald-400/80'
              : isUrgent
                ? 'text-red-400'
                : 'text-amber-400';

            return (
              <div
                key={task.id}
                className={`flex items-center justify-between group px-5 sm:px-6 py-5 sm:py-6 transition-colors gap-3 ${
                  isUrgent
                    ? 'bg-red-500/[0.055] hover:bg-red-500/[0.085]'
                    : 'hover:bg-white/[0.025]'
                } ${isCompleted ? 'opacity-50' : ''}`}
              >
                {/* Accessible Checkbox */}
                <button
                  type="button"
                  onClick={() => onToggleTask(task)}
                  aria-label={isCompleted ? `Mark ${task.title} as incomplete` : `Mark ${task.title} as completed`}
                  className="group/chk w-8 h-8 flex items-center justify-center shrink-0 rounded-lg focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none cursor-pointer"
                >
                  <div
                    className={`w-5 h-5 rounded-md border-[2px] flex items-center justify-center transition-all duration-200 transform active:scale-90 ${
                      isCompleted
                        ? 'bg-emerald-500 border-emerald-500 text-black'
                        : isUrgent
                        ? 'border-red-400/80 group-hover/chk:bg-red-500/10'
                        : 'border-zinc-500 group-hover/chk:border-zinc-300'
                    }`}
                  >
                    <Check
                      className={`w-[13px] h-[13px] text-black font-extrabold stroke-[3] transition-all duration-150 transform ${
                        isCompleted ? 'scale-100 opacity-100' : 'scale-0 opacity-0'
                      }`}
                      aria-hidden="true"
                    />
                  </div>
                </button>

                {/* Task Details Button */}
                <button
                  type="button"
                  onClick={() => onSelectTask(task)}
                  className="flex-1 flex items-center justify-between min-w-0 text-left p-1 -m-1 rounded-xl focus-visible:ring-2 focus-visible:ring-zinc-400 focus-visible:outline-none cursor-pointer"
                >
                  <div className="flex flex-col gap-1 min-w-0 flex-1 mr-2">
                    <h3
                      className={`text-xl sm:text-[21px] font-bold transition-all duration-200 leading-snug tracking-tight truncate ${
                        isCompleted
                          ? 'text-zinc-500 line-through decoration-zinc-500'
                          : 'text-white group-hover:text-zinc-200'
                      }`}
                    >
                      {task.title}
                    </h3>
                    <div className="flex items-center overflow-hidden text-ellipsis whitespace-nowrap">
                      <span
                        className={`text-[13.5px] sm:text-sm font-extrabold uppercase tracking-wider tabular-nums shrink-0 ${dueTone}`}
                      >
                        {dueLabel}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {/* Render bigger refined pill priority badge when active */}
                    {!isCompleted && (
                      <span
                        className={`px-4 py-1.5 rounded-full text-[15px] sm:text-base font-extrabold tracking-tight whitespace-nowrap ${
                          task.priority === 'High'
                            ? 'bg-red-500/15 text-red-400 border border-red-500/35'
                            : task.priority === 'Medium'
                            ? 'bg-amber-500/15 text-amber-400 border border-amber-500/35'
                            : 'bg-zinc-800/90 text-zinc-300 border border-zinc-700/60'
                        }`}
                      >
                        {task.priority}
                      </span>
                    )}
                    <ChevronRight
                      className="w-4 h-4 text-zinc-400 group-hover:text-white group-hover:translate-x-0.5 transition-all"
                      aria-hidden="true"
                    />
                  </div>
                </button>
              </div>
            );
          })}
        </div>
      )}
      </div>
    </section>
  );
};

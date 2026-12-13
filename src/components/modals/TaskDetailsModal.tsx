import { workspaceToday } from '@/lib/workspace/dates';
import { useWorkspace } from '../workspace/WorkspaceContext';
import React, { memo } from 'react';
import {
  X,
  Check,
  Clock,
  Calendar,
  Trash2,
  RotateCcw,
  BookOpen,
  FolderKanban,
  FilePenLine,
  FlaskConical,
} from 'lucide-react';
import { Dialog } from '../common/Dialog';
import type { TaskData } from '../../types';

interface TaskDetailsModalProps {
  isOpen: boolean;
  task: TaskData | null;
  onClose: () => void;
  onComplete: () => void;
  onDelete: () => void;
  onSubtaskChange?: (id: string, completed: boolean) => void;
}

const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-1 focus-visible:ring-offset-[#050507]';

const renderTypeIcon = (type?: string) => {
  const t = (type || '').toLowerCase();
  if (t.includes('read')) return <BookOpen className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />;
  if (t.includes('project')) return <FolderKanban className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />;
  if (t.includes('lab')) return <FlaskConical className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />;
  return <FilePenLine className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />;
};

const TaskDetailsModalComponent: React.FC<TaskDetailsModalProps> = ({
  isOpen,
  task,
  onClose,
  onComplete,
  onDelete,
  onSubtaskChange,
}) => {
  const { zone } = useWorkspace();
  if (!isOpen || !task) return null;
  const data = task;
  const subtasks = task.subtasks ?? [];
  const isCompleted = task.completed;
  const taskType = data.type ?? 'Task';
  const dueDisplay = data.dueDate;
  const isOverdue = !isCompleted && data.dueDate < workspaceToday(zone);
  const completedCount = subtasks.filter((st) => st.completed).length;

  const isHigh = data.priority === 'High' && !isCompleted;
  const isMedium = data.priority === 'Medium' && !isCompleted;
  const activeBars = data.priority === 'High' ? 3 : data.priority === 'Medium' ? 2 : 1;
  const barColor = isCompleted
    ? 'bg-white/30'
    : isHigh
    ? 'bg-red-400'
    : isMedium
    ? 'bg-amber-400'
    : 'bg-white/45';

  function toggleSubtask(index: number) {
    const step = subtasks[index];
    if (step?.id) onSubtaskChange?.(step.id, !step.completed);
  }
  const handleToggleComplete = onComplete;
  return (
    <Dialog label="Task details" onClose={onClose}>
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={onClose}
      >
        <section
          tabIndex={-1}
          data-autofocus
          onClick={(e) => e.stopPropagation()}
          style={{ contain: 'layout paint style' }}
          className="relative w-full max-w-[540px] max-h-[88vh] rounded-2xl bg-[#050507] border border-white/[0.14] overflow-hidden flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          {/* Solid #000000 Framed Header */}
          <div className="px-6 sm:px-7 pt-6 pb-5 bg-[#000000] border-b border-white/[0.1]">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2
                  className={`text-[22px] sm:text-[24px] font-extrabold tracking-[-0.025em] leading-[1.2] ${
                    isCompleted ? 'text-white/45 line-through decoration-white/35' : 'text-white'
                  }`}
                >
                  {data.title}
                </h2>

                <div className="flex items-center flex-wrap gap-x-3 gap-y-2 mt-3 text-[14.5px]">
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className={`inline-flex items-center gap-1.5 font-bold tabular-nums ${
                      isOverdue ? 'text-red-400' : 'text-white/90'
                    }`}
                  >
                    {isOverdue ? (
                      <Clock className="w-4 h-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <Calendar className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
                    )}
                    <span>{dueDisplay}</span>
                  </span>

                  {data.subject && (
                    <>
                      <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />

                      <span className="font-bold text-white/90">
                        {data.subject}
                      </span>
                    </>
                  )}

                  <span className="w-px h-3.5 bg-white/[0.16] shrink-0" aria-hidden="true" />

                  <span className="inline-flex items-center gap-1.5 font-semibold text-white/80">
                    {renderTypeIcon(taskType)}
                    <span>{taskType}</span>
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close task details"
                title="Close (Esc)"
                className={`w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
              >
                <X className="w-[18px] h-[18px]" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Clean Body */}
          <div className="flex-1 overflow-y-auto overscroll-contain scrollbar-hide px-6 sm:px-7 py-5 flex flex-col gap-5">
            {/* Concise Overview + Priority Signal */}
            <div className="flex items-start justify-between gap-4">
              <p className="text-[15.5px] text-white/90 leading-[1.6] font-normal flex-1">
                {data.description || 'No notes added.'}
              </p>

              <span
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-[#000000] border border-white/[0.12] shrink-0 whitespace-nowrap ${
                  isCompleted ? 'text-white/40' : 'text-white/90'
                }`}
              >
                <span className="inline-flex items-end gap-[2.5px] h-3.5" aria-hidden="true">
                  <span className={`w-[2.5px] h-1.5 rounded-full ${activeBars >= 1 ? barColor : 'bg-white/15'}`} />
                  <span className={`w-[2.5px] h-2.5 rounded-full ${activeBars >= 2 ? barColor : 'bg-white/15'}`} />
                  <span className={`w-[2.5px] h-3.5 rounded-full ${activeBars >= 3 ? barColor : 'bg-white/15'}`} />
                </span>
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="text-[12px] font-bold uppercase tracking-[0.08em] leading-none"
                >
                  {data.priority}
                </span>
              </span>
            </div>

            {/* Clean Subtasks Checklist */}
            {subtasks.length > 0 && (
              <div className="pt-5 border-t border-white/[0.1] flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[18px] sm:text-[19px] font-extrabold text-white tracking-[-0.02em]">
                    Checklist
                  </h3>
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="text-[14px] font-bold text-white/60 tabular-nums"
                  >
                    {completedCount} / {subtasks.length}
                  </span>
                </div>

                <div className="divide-y divide-white/[0.08]">
                  {subtasks.map((st, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => toggleSubtask(idx)}
                      className={`w-full py-3 first:pt-1.5 last:pb-0.5 flex items-center gap-3.5 text-left group cursor-pointer transition-colors ${FOCUS_RING}`}
                    >
                      <span
                        className={`w-5 h-5 rounded-full border-[1.75px] flex items-center justify-center shrink-0 transition-colors ${
                          st.completed
                            ? 'bg-emerald-500 border-emerald-500 text-black'
                            : 'border-white/35 group-hover:border-white bg-transparent'
                        }`}
                      >
                        {st.completed && <Check className="w-3 h-3 stroke-[3]" aria-hidden="true" />}
                      </span>
                      <span
                        className={`text-[15.5px] font-medium leading-snug transition-colors ${
                          st.completed
                            ? 'text-white/40 line-through decoration-white/30'
                            : 'text-white group-hover:text-white'
                        }`}
                      >
                        {st.text}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Solid #000000 Footer */}
          <div className="px-6 sm:px-7 py-4 border-t border-white/[0.1] bg-[#000000] flex items-center justify-between gap-3 shrink-0">
            <button
              type="button"
              onClick={onDelete}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 -ml-2.5 rounded-lg text-[14px] font-semibold text-white/55 hover:text-red-400 hover:bg-red-500/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" />
              <span>Delete</span>
            </button>

            {isCompleted ? (
              <button
                type="button"
                onClick={handleToggleComplete}
                className={`group inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-[#050507] hover:bg-white/[0.08] border border-white/[0.16] hover:border-white/30 text-[14px] font-bold text-emerald-400 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                title="Click to reopen task"
              >
                <Check className="w-4 h-4 group-hover:hidden" aria-hidden="true" />
                <RotateCcw className="w-4 h-4 hidden group-hover:inline-block" aria-hidden="true" />
                <span className="group-hover:hidden">Completed</span>
                <span className="hidden group-hover:inline">Reopen</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleToggleComplete}
                className={`inline-flex items-center gap-2 px-6 py-2.5 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                <Check className="w-4 h-4 stroke-[2.75]" aria-hidden="true" />
                <span>Mark as done</span>
              </button>
            )}
          </div>
        </section>
      </div>
    </Dialog>
  );
};

export const TaskDetailsModal = memo(TaskDetailsModalComponent);

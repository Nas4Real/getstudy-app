import React, { useState, useEffect, useRef } from 'react';
import {
  BookOpen,
  Calendar,
  Check,
  ClipboardCheck,
  Clock,
  FilePenLine,
  FilterX,
  FlaskConical,
  FolderKanban,
  Layers,
  MoreVertical,
  PartyPopper,
  Pencil,
  Plus,
  RotateCcw,
  Timer,
  Trash2,
} from 'lucide-react';
import type { TaskData } from '../../types';
import { printDate, shiftDate } from '@/lib/workspace/dates';
import { NUMERAL_STYLE as LANDING_NUMERAL_STYLE } from '../common/uiTokens';
import { NotificationBell } from '../notifications/NotificationBell';

export type TaskFilter = 'pending' | 'completed' | 'all';

interface TasksViewProps {
  tasks: TaskData[];
  workspaceDate: string;
  pendingCount: number;
  completedCount: number;
  filter: TaskFilter;
  onFilter: (filter: TaskFilter) => void;
  onOpenNewTask: () => void;
  onSelectTask: (task: TaskData) => void;
  onToggleTask: (task: TaskData) => Promise<void>;
  onEditTask: (task: TaskData) => void;
  onDeleteTask: (task: TaskData) => void;
  onLoadMore?: () => void;
}

interface TaskItem extends TaskData {
  id: string;
  section: 'overdue' | 'today' | 'later';
  completed: boolean;
}

interface TaskTransition {
  task: TaskItem;
  phase: 'active' | 'exiting' | 'finished';
}

function formatDueDateDisplay(date: string, workspaceDate: string) {
  if (date === workspaceDate) return 'Today';
  if (date === shiftDate(workspaceDate, 'day', -1)) return 'Yesterday';
  if (date === shiftDate(workspaceDate, 'day', 1)) return 'Tomorrow';
  return printDate(date, { month: 'short', day: 'numeric' });
}

export const TasksView: React.FC<TasksViewProps> = ({
  tasks, workspaceDate, pendingCount, completedCount, filter, onFilter,
  onOpenNewTask, onSelectTask, onToggleTask, onEditTask, onDeleteTask, onLoadMore,
}) => {
  const [activeMenuTaskId, setActiveMenuTaskId] = useState<string | null>(null);
  const [menuPlacement, setMenuPlacement] = useState<'top' | 'bottom'>('bottom');
  const [transitioningTasks, setTransitioningTasks] = useState<Record<string, TaskTransition>>({});
  const [recentlyCompletedId, setRecentlyCompletedId] = useState<string | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const pending = useRef(new Set<string>());
  const filterRevision = useRef(0);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => {
    filterRevision.current += 1;
    timers.current.forEach(clearTimeout);
  }, []);

  useEffect(() => {
    if (!activeMenuTaskId) return;
    const closeOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setActiveMenuTaskId(null);
    };
    const close = () => setActiveMenuTaskId(null);
    document.addEventListener('mousedown', closeOutside);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      window.removeEventListener('resize', close);
    };
  }, [activeMenuTaskId]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setTransitioningTasks((activeTransitions) => {
        const settled = Object.entries(activeTransitions).filter(([id, transition]) => {
          if (transition.phase !== 'finished') return false;
          const saved = tasks.find((task) => task.id === id);
          return !saved || Boolean(saved.completed) === transition.task.completed;
        });
        if (!settled.length) return activeTransitions;
        const next = { ...activeTransitions };
        for (const [id] of settled) delete next[id];
        return next;
      });
    });
    return () => {
      active = false;
    };
  }, [tasks, transitioningTasks]);

  function later(action: () => void, delay: number) {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      action();
    }, delay);
    timers.current.add(timer);
  }

  async function toggleComplete(task: TaskItem) {
    if (pending.current.has(task.id) || transitioningTasks[task.id]) return;
    pending.current.add(task.id);
    const revision = filterRevision.current;
    const completed = !task.completed;
    const item = { ...task, completed };
    const leavesFilter = (filter === 'pending' && completed) || (filter === 'completed' && !completed);

    function showPhase(phase: TaskTransition['phase']) {
      setTransitioningTasks((active) => ({ ...active, [task.id]: { task: item, phase } }));
    }

    showPhase('active');
    if (completed) setRecentlyCompletedId(task.id);
    try {
      await onToggleTask(task);
      if (revision !== filterRevision.current) return;
      if (leavesFilter) later(() => showPhase('exiting'), 450);
      later(() => {
        setRecentlyCompletedId((active) => active === task.id ? null : active);
        showPhase('finished');
      }, leavesFilter ? 770 : 700);
    } catch {
      if (revision !== filterRevision.current) return;
      setRecentlyCompletedId((active) => active === task.id ? null : active);
      setTransitioningTasks((active) => {
        const next = { ...active };
        delete next[task.id];
        return next;
      });
    } finally {
      pending.current.delete(task.id);
    }
  }

  function handleFilterChange(nextFilter: TaskFilter) {
    if (filter === nextFilter) return;
    filterRevision.current += 1;
    timers.current.forEach(clearTimeout);
    timers.current.clear();
    setTransitioningTasks({});
    setRecentlyCompletedId(null);
    setActiveMenuTaskId(null);
    onFilter(nextFilter);
  }

  const handleToggleMenu = (e: React.MouseEvent, taskId: string) => {
    e.stopPropagation();
    if (activeMenuTaskId === taskId) {
      setActiveMenuTaskId(null);
    } else {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const spaceBelow = window.innerHeight - rect.bottom;
      setMenuPlacement(spaceBelow < 180 ? 'top' : 'bottom');
      setActiveMenuTaskId(taskId);
    }
  };

  const items = new Map<string, TaskItem>();
  for (const task of tasks) {
    if (!task.id) continue;
    const section = task.dueDate === workspaceDate ? 'today' : task.dueDate < workspaceDate ? 'overdue' : 'later';
    items.set(task.id, { ...task, id: task.id, section, completed: Boolean(task.completed) });
  }
  for (const [id, { task, phase }] of Object.entries(transitioningTasks)) {
    if (phase !== 'finished' || items.has(id)) items.set(id, task);
  }
  const totalCount = pendingCount + completedCount;
  const filteredTasks = Array.from(items.values()).filter((task) => {
    const transition = transitioningTasks[task.id];
    return (transition && transition.phase !== 'finished') || filter === 'all' || task.completed === (filter === 'completed');
  });
  const overdueTasks = filteredTasks.filter((task) => task.section === 'overdue');
  const todayTasks = filteredTasks.filter((task) => task.section === 'today');
  const laterTasks = filteredTasks.filter((task) => task.section === 'later');

  const isOverdueAllExiting = overdueTasks.length > 0 && overdueTasks.every((t) => transitioningTasks[t.id]?.phase === 'exiting');
  const isTodayAllExiting = todayTasks.length > 0 && todayTasks.every((t) => transitioningTasks[t.id]?.phase === 'exiting');
  const isLaterAllExiting = laterTasks.length > 0 && laterTasks.every((t) => transitioningTasks[t.id]?.phase === 'exiting');

  const getSectionBoxProps = (section: 'overdue' | 'today' | 'later') => {
    if (section === 'overdue') {
      return {
        className:
          'rounded-2xl flex flex-col bg-[#050507] border border-red-500/35 transition-colors',
        style: undefined,
      };
    }
    if (section === 'today') {
      return {
        className:
          'rounded-2xl flex flex-col bg-[#050507] border border-emerald-500/30 transition-colors',
        style: undefined,
      };
    }
    return {
      className:
        'rounded-2xl flex flex-col bg-[#050507] border border-white/[0.12] transition-colors',
      style: undefined,
    };
  };

  const renderPrioritySignalBadge = (task: TaskItem) => {
    const isHigh = task.priority === 'High' && !task.completed;
    const isMedium = task.priority === 'Medium' && !task.completed;
    const activeBars = task.priority === 'High' ? 3 : task.priority === 'Medium' ? 2 : 1;
    const barActiveColor = task.completed
      ? 'bg-white/30'
      : isHigh
      ? 'bg-red-400'
      : isMedium
      ? 'bg-amber-400'
      : 'bg-white/45';

    const badgeSurfaceClass = task.completed
      ? 'bg-[#000000] border-white/[0.06] text-white/35 opacity-60'
      : 'bg-[#000000] border-white/[0.12] text-white/85';

    return (
      <span
        className={`inline-flex items-center gap-2.5 px-4 py-2 rounded-xl border transition-colors shrink-0 whitespace-nowrap ${badgeSurfaceClass}`}
      >
        <span className="inline-flex items-end gap-[3px] h-4" aria-hidden="true">
          <span
            className={`w-[3.5px] h-2 rounded-full ${
              activeBars >= 1 ? barActiveColor : 'bg-white/15'
            }`}
          />
          <span
            className={`w-[3.5px] h-3 rounded-full ${
              activeBars >= 2 ? barActiveColor : 'bg-white/15'
            }`}
          />
          <span
            className={`w-[3.5px] h-4 rounded-full ${
              activeBars >= 3 ? barActiveColor : 'bg-white/15'
            }`}
          />
        </span>
        <span
          style={LANDING_NUMERAL_STYLE}
          className="text-[13.5px] font-extrabold uppercase tracking-[0.08em] leading-none"
        >
          {task.priority}
        </span>
      </span>
    );
  };

  const getCategoryIcon = (type?: string) => {
    const t = (type || '').toLowerCase();
    if (t.includes('read')) return BookOpen;
    if (t.includes('project')) return FolderKanban;
    if (t.includes('revis')) return RotateCcw;
    if (t.includes('lab')) return FlaskConical;
    return FilePenLine;
  };

  const renderTaskMetaRow = (task: TaskItem) => {
    const CategoryIcon = getCategoryIcon(task.type);
    return (
      <>
        {task.subjectId && (
          <span
            className="truncate text-[15px] sm:text-[15.5px] font-bold tracking-tight"
            style={{ color: task.subjectColor }}
          >
            {task.subject}
          </span>
        )}
        {task.type && (
          <>
            <span className="w-[1px] h-4 bg-white/[0.16] shrink-0" aria-hidden="true" />
            <span className="inline-flex items-center gap-2 text-[15px] sm:text-[15.5px] font-semibold text-white/90 tracking-tight">
              <CategoryIcon className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
              <span>{task.type}</span>
            </span>
          </>
        )}
        {task.estimatedTime && (
          <>
            <span className="w-[1px] h-4 bg-white/[0.16] shrink-0" aria-hidden="true" />
            <span
              style={LANDING_NUMERAL_STYLE}
              className="inline-flex items-center gap-2 text-[15px] sm:text-[15.5px] font-semibold text-white/80 tabular-nums tracking-tight"
            >
              <Timer className="w-4 h-4 text-white/55 shrink-0" aria-hidden="true" />
              <span>{task.estimatedTime}</span>
            </span>
          </>
        )}
      </>
    );
  };

  const renderTaskItem = (task: TaskItem) => {
    const isExiting = transitioningTasks[task.id]?.phase === 'exiting';
    const isRecentlyCompleted = recentlyCompletedId === task.id;

    return (
      <div
        key={task.id}
        style={{
          transitionProperty: 'all',
          transitionDuration: isExiting ? '320ms' : '260ms',
          transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
        }}
        className={`flex items-center justify-between gap-4 border-b border-white/[0.06] last:border-b-0 relative group last:rounded-b-2xl ${
          isExiting
            ? 'max-h-0 !p-0 !border-b-0 opacity-0 translate-x-4 overflow-hidden pointer-events-none'
            : 'max-h-[350px] p-5 sm:p-6 opacity-100 translate-x-0'
        } ${
          activeMenuTaskId === task.id ? 'z-30' : 'z-0'
        } ${
          isRecentlyCompleted
            ? 'bg-emerald-500/[0.07] shadow-[inset_0_0_24px_rgba(16,185,129,0.08)]'
            : task.completed && activeMenuTaskId !== task.id
            ? 'opacity-55 hover:opacity-100 bg-transparent'
            : 'hover:bg-white/[0.025]'
        }`}
      >
        <div className="flex items-start gap-4 flex-1 min-w-0">
          {/* Circular Checkbox Button */}
          <button
            type="button"
            aria-label={task.completed ? `Mark ${task.title} as incomplete` : `Mark ${task.title} as completed`}
            onClick={(e) => {
              e.stopPropagation();
              void toggleComplete(task);
            }}
            className="group/chk relative w-11 h-11 -ml-1.5 -mt-0.5 flex items-center justify-center shrink-0 rounded-xl focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none cursor-pointer"
          >
            {/* Ripple ping effect when freshly checkmarked */}
            {isRecentlyCompleted && (
              <span className="absolute w-8 h-8 rounded-full bg-emerald-400/35 animate-ping pointer-events-none" />
            )}

            <div
              className={`w-[24px] h-[24px] rounded-full border-[2px] flex items-center justify-center transition-all duration-300 transform active:scale-90 group-hover/chk:scale-105 ${
                task.completed
                  ? 'border-emerald-500 bg-emerald-500 text-black'
                  : 'border-zinc-600 group-hover/chk:border-white bg-transparent'
              }`}
            >
              <Check
                className={`w-3.5 h-3.5 text-black font-extrabold stroke-[3] transition-all duration-200 transform ${
                  task.completed
                    ? 'scale-100 opacity-100 rotate-0'
                    : 'scale-0 opacity-0 -rotate-45'
                }`}
                aria-hidden="true"
              />
            </div>
          </button>

          {/* Task Details Button (Keyboard Accessible) */}
          <button
            type="button"
            onClick={() => onSelectTask(task)}
            className="flex flex-col gap-1.5 flex-1 min-w-0 text-left p-1 -m-1 rounded-xl focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none cursor-pointer"
          >
            <h3
              className={`text-[18.5px] sm:text-[20px] font-bold tracking-tight leading-snug transition-all duration-300 truncate ${
                task.completed
                  ? 'text-zinc-500 line-through decoration-zinc-500 decoration-[1.5px]'
                  : 'text-white group-hover:text-zinc-100'
              }`}
            >
              {task.title}
            </h3>
            {task.description && (
              <p
                className={`text-[15px] sm:text-[15.5px] font-medium leading-relaxed line-clamp-2 transition-all duration-300 ${
                  task.completed
                    ? 'text-zinc-600 line-through decoration-zinc-600'
                    : 'text-zinc-200/90'
                }`}
              >
                {task.description}
              </p>
            )}
            <div
              className={`flex items-center gap-3.5 sm:gap-4 mt-2.5 flex-wrap transition-opacity duration-300 ${
                task.completed ? 'opacity-50' : 'opacity-100'
              }`}
            >
              <span
                className={`text-[15px] sm:text-[15.5px] font-bold tracking-tight flex items-center gap-2 transition-colors ${
                  task.section === 'overdue' && !task.completed
                    ? 'text-red-400'
                    : 'text-white/85'
                }`}
              >
                {task.section === 'overdue' ? (
                  <Clock className="w-4 h-4 shrink-0" aria-hidden="true" />
                ) : (
                  <Calendar className="w-4 h-4 shrink-0" aria-hidden="true" />
                )}
                {formatDueDateDisplay(task.dueDate, workspaceDate)}
              </span>

              {renderTaskMetaRow(task)}
            </div>
          </button>
        </div>

        {/* Right Controls: Bigger Signal Priority Badge + 3-Dots Menu */}
        <div className="flex items-center gap-2.5 sm:gap-3 shrink-0">
          {renderPrioritySignalBadge(task)}

          <div className="relative shrink-0">
            <button
              type="button"
              onClick={(e) => handleToggleMenu(e, task.id)}
              aria-label="Task options"
              className={`p-2 rounded-xl transition-all cursor-pointer ${
                activeMenuTaskId === task.id
                  ? 'text-white bg-white/[0.1] opacity-100'
                  : 'text-zinc-400 hover:text-white hover:bg-white/[0.08] opacity-100 sm:opacity-0 sm:group-hover:opacity-100'
              }`}
              title="Task options"
            >
              <MoreVertical className="w-[19px] h-[19px]" aria-hidden="true" />
            </button>

            {/* Floating Options Menu */}
            {activeMenuTaskId === task.id && (
              <div
                ref={menuRef}
                onClick={(e) => e.stopPropagation()}
                className={`absolute right-0 ${
                  menuPlacement === 'top' ? 'bottom-full mb-2' : 'top-full mt-2'
                } w-[196px] bg-[#08080c] border border-white/[0.14] rounded-xl shadow-[0_20px_50px_rgba(0,0,0,0.92),inset_0_1px_0_0_rgba(255,255,255,0.06)] z-50 p-1.5 flex flex-col gap-1 animate-in fade-in zoom-in-95 duration-100`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setActiveMenuTaskId(null);
                    onEditTask(task);
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2.5 text-[15px] font-semibold text-zinc-200 hover:text-white hover:bg-white/[0.07] rounded-lg transition-colors text-left cursor-pointer"
                >
                  <Pencil className="w-[17px] h-[17px] text-zinc-300 shrink-0" aria-hidden="true" />
                  Edit Task
                </button>

                <div className="h-[1px] bg-white/[0.08] my-0.5" />

                <button
                  type="button"
                  onClick={() => {
                    setActiveMenuTaskId(null);
                    onDeleteTask(task);
                  }}
                  className="w-full flex items-center gap-3 px-3.5 py-2.5 text-[15px] font-semibold text-red-400 hover:text-red-300 hover:bg-red-500/12 rounded-lg transition-colors text-left cursor-pointer"
                >
                  <Trash2 className="w-[17px] h-[17px] text-red-400 shrink-0" aria-hidden="true" />
                  Remove
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      id="page-tasks"
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="flex flex-col h-full w-full bg-black relative overflow-hidden font-jakarta"
    >
      {/* Header */}
      <header className="px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/[0.08] bg-black/95 sticky top-0 z-30">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">Tasks</h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">Manage your pending assignments and to-dos.</p>
        </div>
        <div className="flex items-center gap-3">
          <NotificationBell />
          <button
            onClick={onOpenNewTask}
            className="bg-white hover:bg-zinc-200 text-black px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-all shadow-sm active:scale-95 cursor-pointer"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span>New Task</span>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-20 md:pb-10 flex flex-col gap-6 sm:gap-8 scrollbar-hide">
        {/* Task Filters — Clean Borderless Typography Underline Tabs */}
        <div className="border-b border-white/[0.08] flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div
            className="flex items-center gap-8 sm:gap-10 overflow-x-auto scrollbar-hide"
            role="tablist"
            aria-label="Filter tasks"
          >
            {(
              [
                {
                  id: 'pending',
                  label: 'Pending',
                  count: pendingCount,
                  textActive: 'text-amber-300',
                  countActive: 'text-amber-200',
                  bar: 'bg-amber-400',
                  barHover: 'bg-amber-400/35',
                },
                {
                  id: 'completed',
                  label: 'Completed',
                  count: completedCount,
                  textActive: 'text-emerald-400',
                  countActive: 'text-emerald-300',
                  bar: 'bg-emerald-400',
                  barHover: 'bg-emerald-400/35',
                },
                {
                  id: 'all',
                  label: 'All Tasks',
                  count: totalCount,
                  textActive: 'text-white',
                  countActive: 'text-zinc-200',
                  bar: 'bg-white',
                  barHover: 'bg-white/30',
                },
              ] as const
            ).map((tab) => {
              const isActive = filter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => handleFilterChange(tab.id)}
                  className={`group/tab relative flex items-baseline gap-2.5 pt-2 pb-4 text-[18px] sm:text-[19px] tracking-tight transition-colors cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none ${
                    isActive
                      ? `${tab.textActive} font-bold`
                      : 'text-zinc-400 hover:text-zinc-100 font-medium'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className={`text-[16px] sm:text-[17px] font-bold tabular-nums transition-colors ${
                      isActive
                        ? tab.countActive
                        : 'text-zinc-400 group-hover/tab:text-zinc-200'
                    }`}
                  >
                    {tab.count}
                  </span>
                  <span
                    className={`absolute left-0 right-0 -bottom-[1px] h-[2.5px] rounded-full transition-all duration-200 ${
                      isActive
                        ? `${tab.bar} opacity-100`
                        : `${tab.barHover} opacity-0 group-hover/tab:opacity-100`
                    }`}
                  />
                </button>
              );
            })}
          </div>
        </div>

        {filteredTasks.length === 0 ? (
          totalCount === 0 ? (
            <div className="py-16 sm:py-20 px-6 text-center flex flex-col items-center justify-center max-w-md mx-auto animate-in fade-in zoom-in-95 duration-200">
              <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
                <ClipboardCheck className="w-6 h-6" aria-hidden="true" />
              </div>
              <h3 className="text-xl sm:text-2xl font-bold text-white mb-2.5 tracking-tight">
                No tasks on your plate yet
              </h3>
              <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md mb-7 leading-relaxed">
                Keep your coursework, problem sets, and revision deadlines organized in one clean schedule.
              </p>
              <button
                type="button"
                onClick={onOpenNewTask}
                className="px-7 py-3 rounded-full bg-white text-black text-[15px] sm:text-base font-bold hover:bg-zinc-200 transition-all shadow-md cursor-pointer inline-flex items-center gap-2 active:scale-95"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                <span>Create Your First Task</span>
              </button>
            </div>
          ) : filter === 'pending' && pendingCount === 0 && completedCount > 0 ? (
            <div className="py-16 sm:py-20 px-6 text-center flex flex-col items-center justify-center max-w-md mx-auto animate-in fade-in zoom-in-95 duration-200">
              <div className="w-14 h-14 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 mb-4 shadow-inner">
                <PartyPopper className="w-6 h-6" aria-hidden="true" />
              </div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 text-[12px] font-bold tracking-wide uppercase mb-3">
                <span className="w-2 h-2 rounded-full bg-emerald-400" />
                <span>All Caught Up</span>
              </div>
              <h3 className="text-xl sm:text-2xl font-bold text-white tracking-tight mb-2.5">
                Great job! All tasks completed
              </h3>
              <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md leading-relaxed mb-7">
                You have finished every pending task for today. Enjoy your free time or review completed items.
              </p>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => handleFilterChange('completed')}
                  className="px-6 py-3 rounded-full bg-[#060609] border border-white/[0.1] text-zinc-200 hover:text-white hover:bg-white/[0.06] font-bold text-[15px] transition-all shadow-sm cursor-pointer active:scale-95"
                >
                  View Completed ({completedCount})
                </button>
                <button
                  type="button"
                  onClick={onOpenNewTask}
                  className="px-7 py-3 rounded-full bg-white text-black font-bold text-[15px] sm:text-base hover:bg-zinc-200 transition-all shadow-md cursor-pointer active:scale-95 inline-flex items-center gap-2"
                >
                  <Plus className="w-4 h-4" aria-hidden="true" />
                  <span>New Task</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="py-16 sm:py-20 px-6 text-center flex flex-col items-center justify-center max-w-md mx-auto animate-in fade-in zoom-in-95 duration-200">
              <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
                <FilterX className="w-6 h-6" aria-hidden="true" />
              </div>
              <h3 className="text-xl sm:text-2xl font-bold text-white tracking-tight mb-2.5">
                No tasks matching this filter
              </h3>
              <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md leading-relaxed mb-7">
                You have no tasks in this view.
              </p>
              <button
                type="button"
                onClick={() => handleFilterChange('all')}
                className="px-7 py-3 rounded-full bg-white text-black text-[15px] sm:text-base font-bold hover:bg-zinc-200 transition-all shadow-md active:scale-95 cursor-pointer inline-flex items-center gap-2"
              >
                <Layers className="w-4 h-4" aria-hidden="true" />
                <span>Show All Tasks ({totalCount})</span>
              </button>
            </div>
          )
        ) : (
          <>
            {/* Overdue Section */}
            {overdueTasks.length > 0 && (
              <section className={`flex flex-col relative transition-opacity duration-300 ${isOverdueAllExiting ? 'opacity-0' : 'opacity-100'} ${overdueTasks.some(t => t.id === activeMenuTaskId) ? 'z-30' : 'z-10'}`}>
                <div {...getSectionBoxProps('overdue')}>
                  <div className="px-5 sm:px-6 py-3.5 bg-[#000000] border-b border-red-500/20 rounded-t-2xl flex items-center">
                    <h2 className="text-[15px] sm:text-[16px] font-extrabold text-red-400 uppercase tracking-[0.08em]">
                      Overdue
                    </h2>
                  </div>
                  {overdueTasks.map(renderTaskItem)}
                </div>
              </section>
            )}

            {/* Today Section */}
            {todayTasks.length > 0 && (
              <section className={`flex flex-col relative transition-opacity duration-300 ${isTodayAllExiting ? 'opacity-0' : 'opacity-100'} ${todayTasks.some(t => t.id === activeMenuTaskId) ? 'z-30' : 'z-10'}`}>
                <div {...getSectionBoxProps('today')}>
                  <div className="px-5 sm:px-6 py-3.5 bg-[#000000] border-b border-emerald-500/20 rounded-t-2xl flex items-center">
                    <h2 className="text-[15px] sm:text-[16px] font-extrabold text-emerald-400 uppercase tracking-[0.08em]">
                      Today
                    </h2>
                  </div>
                  {todayTasks.map(renderTaskItem)}
                </div>
              </section>
            )}

            {/* Later Section */}
            {laterTasks.length > 0 && (
              <section className={`flex flex-col relative transition-opacity duration-300 ${isLaterAllExiting ? 'opacity-0' : 'opacity-100'} ${laterTasks.some(t => t.id === activeMenuTaskId) ? 'z-30' : 'z-10'}`}>
                <div {...getSectionBoxProps('later')}>
                  <div className="px-5 sm:px-6 py-3.5 bg-[#000000] border-b border-white/[0.08] rounded-t-2xl flex items-center">
                    <h2 className="text-[15px] sm:text-[16px] font-extrabold text-white/75 uppercase tracking-[0.08em]">
                      Later
                    </h2>
                  </div>
                  {laterTasks.map(renderTaskItem)}
                </div>
              </section>
            )}
          </>
        )}
        {onLoadMore && (
          <button type="button" onClick={onLoadMore} className="mx-auto rounded-full border border-borderPanel px-5 py-2 text-sm font-semibold text-zinc-200 hover:bg-cardHover">
            Load more
          </button>
        )}
      </div>
    </div>
  );
};

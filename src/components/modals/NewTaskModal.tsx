import React, { useState, useEffect, useRef, memo } from 'react';
import {
  X,
  Plus,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Check,
  ListChecks,
  Tag,
  AlignLeft,
} from 'lucide-react';
import { Dialog } from '../common/Dialog';
import type { TaskData } from '../../types';

import { shiftDate } from '@/lib/workspace/dates';
interface NewTaskModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (task: TaskData) => Promise<void>;
  subjects: { id: string; name: string; color: string }[];
  initialDate: string;
  task?: TaskData;
}
const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[#050507]';

const PRIORITIES: {
  value: 'Low' | 'Medium' | 'High';
  label: string;
  bars: 1 | 2 | 3;
  barClass: string;
}[] = [
  { value: 'High', label: 'High', bars: 3, barClass: 'bg-red-400' },
  { value: 'Medium', label: 'Medium', bars: 2, barClass: 'bg-amber-400' },
  { value: 'Low', label: 'Low', bars: 1, barClass: 'bg-white/60' },
];

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const WEEKDAY_NAMES = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

const formatShortCustomDate = (dateStr: string) => {
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3) return dateStr;
  const [y, m, d] = parts;
  const dateObj = new Date(y, m - 1, d);
  const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return `${days[dateObj.getDay()]}, ${d} ${shortMonths[m - 1]}`;
};

const renderPriorityBars = (bars: 1 | 2 | 3, barClass: string) => (
  <span className="inline-flex items-end gap-[2.5px] h-3.5 shrink-0" aria-hidden="true">
    <span className={`w-[2.5px] h-1.5 rounded-full ${bars >= 1 ? barClass : 'bg-white/15'}`} />
    <span className={`w-[2.5px] h-2.5 rounded-full ${bars >= 2 ? barClass : 'bg-white/15'}`} />
    <span className={`w-[2.5px] h-3.5 rounded-full ${bars >= 3 ? barClass : 'bg-white/15'}`} />
  </span>
);

const NewTaskModalComponent: React.FC<NewTaskModalProps> = ({
  isOpen,
  onClose,
  onSubmit, subjects, initialDate, task,
}) => {
  const todayIso = initialDate;
  const tomorrowIso = shiftDate(todayIso, 'day', 1);
  const [saving, setSaving] = useState(false);
  const [title, setTitle] = useState(task?.title ?? '');
  const [titleError, setTitleError] = useState('');
  const [description, setDescription] = useState(task?.description ?? '');
  const [dueDate, setDueDate] = useState(task?.dueDate ?? todayIso);
  const [subject, setSubject] = useState(task?.subjectId ?? '');
  const [priority, setPriority] = useState<TaskData['priority']>(task?.priority ?? 'Medium');
  const [showNote, setShowNote] = useState(!!task?.description);
  const [subtasks, setSubtasks] = useState(() => (task?.subtasks ?? []).map((step, index) => ({
    ...step, id: step.id ?? 'draft-' + index, persistedId: step.id,
  })));
  const [openMenu, setOpenMenu] = useState<'date' | 'subject' | 'priority' | null>(null);

  const titleInputRef = useRef<HTMLInputElement>(null);
  const noteInputRef = useRef<HTMLTextAreaElement>(null);
  const dateRef = useRef<HTMLDivElement>(null);
  const subjectRef = useRef<HTMLDivElement>(null);
  const priorityRef = useRef<HTMLDivElement>(null);
  const [calendarViewDate, setCalendarViewDate] = useState(() => {
    const now = new Date(dueDate + 'T12:00:00');
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });

  useEffect(() => {
    if (!openMenu) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      const map = {
        date: dateRef,
        subject: subjectRef,
        priority: priorityRef,
      };
      const activeRef = map[openMenu];
      if (activeRef.current && !activeRef.current.contains(target)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [openMenu]);

  if (!isOpen) return null;

  const selectedSubject = subjects.find((s) => s.id === subject) || null;
  const selectedPriority = PRIORITIES.find((p) => p.value === priority) || PRIORITIES[1];
  const isTodaySelected = dueDate === todayIso;
  const isTomorrowSelected = dueDate === tomorrowIso;
  const isCustomDate = !isTodaySelected && !isTomorrowSelected;

  // Calendar grid
  const viewYear = calendarViewDate.getFullYear();
  const viewMonth = calendarViewDate.getMonth();
  const daysInCurrentMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const daysInPreviousMonth = new Date(viewYear, viewMonth, 0).getDate();
  const firstDayWeekday = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7;

  const [selectedY, selectedM, selectedD] = dueDate
    ? dueDate.split('-').map(Number)
    : [0, 0, 0];

  const [todayY, todayM, todayD] = todayIso.split('-').map(Number);

  const calendarCells: {
    day: number;
    month: number;
    year: number;
    isCurrentMonth: boolean;
  }[] = [];

  for (let i = firstDayWeekday - 1; i >= 0; i--) {
    const prevDate = new Date(viewYear, viewMonth, 0);
    calendarCells.push({
      day: daysInPreviousMonth - i,
      month: prevDate.getMonth() + 1,
      year: prevDate.getFullYear(),
      isCurrentMonth: false,
    });
  }
  for (let d = 1; d <= daysInCurrentMonth; d++) {
    calendarCells.push({
      day: d,
      month: viewMonth + 1,
      year: viewYear,
      isCurrentMonth: true,
    });
  }
  const remainingDays = 7 - (calendarCells.length % 7);
  if (remainingDays < 7) {
    const nextDate = new Date(viewYear, viewMonth + 1, 1);
    for (let d = 1; d <= remainingDays; d++) {
      calendarCells.push({
        day: d,
        month: nextDate.getMonth() + 1,
        year: nextDate.getFullYear(),
        isCurrentMonth: false,
      });
    }
  }

  const handleSelectDate = (y: number, m: number, d: number) => {
    setDueDate(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
    setOpenMenu(null);
  };

  const handleAddSubtask = () => {
    setSubtasks((prev) => [
      ...prev,
      {
        id: `st-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: '', completed: false, persistedId: undefined,
      },
    ]);
  };

  const handleRemoveSubtask = (id: string) => {
    setSubtasks((prev) => prev.filter((st) => st.id !== id));
  };

  const handleSubtaskTextChange = (id: string, text: string) => {
    setSubtasks((prev) => prev.map((st) => (st.id === id ? { ...st, text } : st)));
  };

  const handleClose = () => {
    if (!saving) onClose();
  };

  async function submitTask() {
    if (saving) return;
    if (!title.trim()) {
      setTitleError('Give your task a name first.');
      titleInputRef.current?.focus();
      return;
    }
    setSaving(true);
    setTitleError('');
    try {
      await onSubmit({
        id: task?.id, title: title.trim(), subject: selectedSubject?.name ?? 'No subject',
        subjectId: selectedSubject?.id, subjectColor: selectedSubject?.color, dueDate, priority,
        description: description.trim() || undefined,
        subtasks: subtasks.map(step => ({
          id: step.persistedId, text: step.text.trim(), completed: step.completed,
        })).filter(step => step.text),
      });
      onClose();
    } catch (cause) {
      setTitleError(cause instanceof Error ? cause.message : 'Could not save this task.');
    } finally {
      setSaving(false);
    }
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitTask();
  };

  return (
    <Dialog
      label={task ? "Edit Task" : "Add New Task"}
      onClose={() => {
        if (openMenu) {
          setOpenMenu(null);
        } else {
          handleClose();
        }
      }}
    >
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={handleClose}
      >
        <section
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[560px] rounded-2xl bg-[#050507] border border-white/[0.14] flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          <form onSubmit={handleSubmit} noValidate className="flex max-h-[90dvh] flex-col">
            {/* 1. Direct Quick-Capture Canvas (Type title -> Enter!) */}
            <div className="px-6 pt-5 pb-4 flex flex-col gap-1.5">
              <div className="flex items-start justify-between gap-3">
                <input
                  ref={titleInputRef}
                  id="quick-task-title"
                  type="text"
                  autoFocus
                  data-autofocus
                  value={title}
                  aria-label="Task title"
                  aria-invalid={!!titleError}
                  aria-describedby={titleError ? 'quick-task-error' : undefined}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (titleError) setTitleError('');
                  }}
                  placeholder="Task title..."
                  className="flex-1 min-w-0 bg-transparent text-[21px] sm:text-[22px] font-extrabold text-white placeholder:text-white/45 outline-none tracking-[-0.025em] leading-[1.25] caret-white"
                />

                <button
                  type="button"
                  onClick={handleClose}
                  aria-label="Close new task popup"
                  title="Close (Esc)"
                  className={`w-8 h-8 -mr-1 -mt-0.5 rounded-full text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                >
                  <X className="w-[18px] h-[18px]" aria-hidden="true" />
                </button>
              </div>

              {titleError && (
                <p id="quick-task-error" role="alert" className="text-[13px] font-medium text-red-400">
                  {titleError}
                </p>
              )}
            </div>

            {/* 2. One-Row Effortless Controls: 1-Click Date | Subject | Priority */}
            <div className="px-6 pb-4 flex items-center flex-wrap gap-2">
              {/* 1-Click Date Segmented Pill: Today | Tomorrow | Calendar */}
              <div
                ref={dateRef}
                className="relative inline-flex items-center rounded-xl bg-[#000000] border border-white/[0.14] p-0.5"
              >
                <button
                  type="button"
                  onClick={() => {
                    setDueDate(todayIso);
                    setOpenMenu(null);
                  }}
                  className={`h-8 px-3 rounded-[9px] text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                    isTodaySelected
                      ? 'bg-white/[0.12] text-white'
                      : 'text-white/60 hover:text-white'
                  }`}
                >
                  Today
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDueDate(tomorrowIso);
                    setOpenMenu(null);
                  }}
                  className={`h-8 px-3 rounded-[9px] text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                    isTomorrowSelected
                      ? 'bg-white/[0.12] text-white'
                      : 'text-white/60 hover:text-white'
                  }`}
                >
                  Tomorrow
                </button>
                <button
                  type="button"
                  aria-label="Pick another date"
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === 'date'}
                  onClick={() => {
                    try {
                      const [y, m] = dueDate.split('-').map(Number);
                      setCalendarViewDate(new Date(y, m - 1, 1));
                    } catch {
                      // ignore
                    }
                    setOpenMenu(openMenu === 'date' ? null : 'date');
                  }}
                  className={`h-8 px-2.5 rounded-[9px] inline-flex items-center gap-1.5 text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                    isCustomDate || openMenu === 'date'
                      ? 'bg-white/[0.12] text-white'
                      : 'text-white/60 hover:text-white'
                  }`}
                  title="Pick a date"
                >
                  <Calendar className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  {isCustomDate && (
                    <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                      {formatShortCustomDate(dueDate)}
                    </span>
                  )}
                </button>

                {openMenu === 'date' && (
                  <div className="absolute left-0 top-full mt-2 z-50 w-[268px] max-h-[min(20rem,36dvh)] overflow-y-auto overscroll-contain rounded-2xl border border-white/[0.16] bg-[#000000] p-3.5 select-none">
                    <div className="flex items-center justify-between mb-2.5 px-1">
                      <span className="text-[13.5px] font-bold text-white">
                        {MONTH_NAMES[viewMonth]}{' '}
                        <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                          {viewYear}
                        </span>
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setCalendarViewDate(new Date(viewYear, viewMonth - 1, 1))}
                          aria-label="Previous month"
                          className={`w-7 h-7 flex items-center justify-center rounded-lg hover:bg-white/[0.1] text-white/70 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                        >
                          <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setCalendarViewDate(new Date(viewYear, viewMonth + 1, 1))}
                          aria-label="Next month"
                          className={`w-7 h-7 flex items-center justify-center rounded-lg hover:bg-white/[0.1] text-white/70 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                        >
                          <ChevronRight className="w-4 h-4" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-7 gap-1 mb-1 text-center">
                      {WEEKDAY_NAMES.map((d) => (
                        <span key={d} className="text-[11px] font-bold text-white/50 py-0.5">
                          {d}
                        </span>
                      ))}
                    </div>

                    <div className="grid grid-cols-7 gap-1 text-center">
                      {calendarCells.map((cell, idx) => {
                        const isSelected =
                          cell.year === selectedY &&
                          cell.month === selectedM &&
                          cell.day === selectedD;
                        const isRealToday =
                          cell.year === todayY &&
                          cell.month === todayM &&
                          cell.day === todayD;

                        return (
                          <button
                            key={idx}
                            type="button"
                            onClick={() => handleSelectDate(cell.year, cell.month, cell.day)}
                            style={LANDING_NUMERAL_STYLE}
                            className={`h-8 w-8 mx-auto rounded-lg text-[12.5px] font-semibold tabular-nums flex flex-col items-center justify-center relative transition-colors cursor-pointer ${FOCUS_RING} ${
                              isSelected
                                ? 'bg-white text-black font-bold'
                                : cell.isCurrentMonth
                                ? 'text-white/90 hover:bg-white/[0.1]'
                                : 'text-white/35 hover:bg-white/[0.06] hover:text-white/75'
                            }`}
                          >
                            <span>{cell.day}</span>
                            {isRealToday && !isSelected && (
                              <span className="absolute bottom-1 w-1 h-1 rounded-full bg-white" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Priority Chip (exact 3-bar signal) */}
              <div ref={priorityRef} className="relative">
                <button
                  type="button"
                  aria-label={`Priority: ${priority}`}
                  aria-haspopup="listbox"
                  aria-expanded={openMenu === 'priority'}
                  onClick={() => setOpenMenu(openMenu === 'priority' ? null : 'priority')}
                  className={`h-9 px-3 rounded-xl bg-[#000000] border transition-colors inline-flex items-center gap-2 cursor-pointer select-none ${FOCUS_RING} ${
                    openMenu === 'priority'
                      ? 'border-white/40 text-white'
                      : 'border-white/[0.14] hover:border-white/30 text-white/90'
                  }`}
                >
                  {renderPriorityBars(selectedPriority.bars, selectedPriority.barClass)}
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="text-[12.5px] font-bold uppercase tracking-[0.07em] leading-none"
                  >
                    {selectedPriority.label}
                  </span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-white/55 transition-transform ${
                      openMenu === 'priority' ? 'rotate-180 text-white' : ''
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {openMenu === 'priority' && (
                  <div
                    role="listbox"
                    aria-label="Choose priority"
                    className="absolute right-0 top-full mt-2 z-50 w-[156px] rounded-xl border border-white/[0.16] bg-[#000000] p-1.5"
                  >
                    <div className="space-y-0.5">
                      {PRIORITIES.map((p) => {
                        const isSelected = p.value === priority;
                        return (
                          <button
                            key={p.value}
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => {
                              setPriority(p.value);
                              setOpenMenu(null);
                            }}
                            className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                              isSelected
                                ? 'bg-white/[0.08] text-white'
                                : 'text-white/85 hover:text-white hover:bg-white/[0.06]'
                            }`}
                          >
                            <span className="inline-flex items-center gap-2.5">
                              {renderPriorityBars(p.bars, p.barClass)}
                              <span
                                style={LANDING_NUMERAL_STYLE}
                                className="uppercase tracking-[0.07em]"
                              >
                                {p.label}
                              </span>
                            </span>
                            {isSelected && (
                              <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* 3. Progressive Optional Additions (Revealed ONLY if user clicks) */}
            {showNote && (
              <div className="px-6 pb-4">
                <div className="rounded-xl bg-[#000000] border border-white/[0.14] focus-within:border-white/35 px-3.5 py-2.5 flex items-start gap-2 transition-colors">
                  <textarea
                    ref={noteInputRef}
                    rows={2}
                    autoFocus
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    aria-label="Task note"
                    placeholder="Write a note, page numbers, or instructions..."
                    className="flex-1 bg-transparent text-[14.5px] font-medium text-white placeholder:text-white/45 outline-none resize-none leading-relaxed caret-white min-w-0"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setDescription('');
                      setShowNote(false);
                    }}
                    aria-label="Remove note"
                    title="Remove note"
                    className={`w-7 h-7 -mr-1 -mt-0.5 rounded-lg text-white/50 hover:text-red-400 hover:bg-red-500/[0.1] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            {/* Expanded Checklist (Only visible once user adds a step) */}
            {subtasks.length > 0 && (
              <div className="mx-6 mb-4 pt-3.5 border-t border-white/[0.09] flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-bold uppercase tracking-[0.08em] text-white/60">
                    Checklist{' '}
                    <span style={LANDING_NUMERAL_STYLE} className="tabular-nums text-white/50">
                      ({subtasks.length})
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={handleAddSubtask}
                    className={`inline-flex items-center gap-1 px-2 py-1 -mr-2 rounded-lg text-[13px] font-semibold text-white/80 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Add step</span>
                  </button>
                </div>

                <div className="max-h-[148px] overflow-y-auto overscroll-contain divide-y divide-white/[0.08] scrollbar-hide">
                  {subtasks.map((st, idx) => (
                    <div key={st.id} className="py-2 first:pt-0.5 last:pb-0.5 flex items-center gap-3">
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className="text-[13px] font-semibold text-white/45 tabular-nums shrink-0 select-none"
                      >
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <input
                        type="text"
                        autoFocus={idx === subtasks.length - 1 && st.text === ''}
                        value={st.text}
                        aria-label={`Checklist step ${idx + 1}`}
                        onChange={(e) => handleSubtaskTextChange(st.id, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddSubtask();
                          }
                          if (e.key === 'Backspace' && st.text === '' && subtasks.length > 1) {
                            e.preventDefault();
                            handleRemoveSubtask(st.id);
                          }
                        }}
                        placeholder={`Step ${idx + 1}...`}
                        className="flex-1 bg-transparent text-[14.5px] font-medium text-white placeholder:text-white/45 outline-none caret-white min-w-0"
                      />
                      <button
                        type="button"
                        onClick={() => handleRemoveSubtask(st.id)}
                        aria-label={`Remove step ${idx + 1}`}
                        className={`w-7 h-7 -mr-1 rounded-lg text-white/50 hover:text-red-400 hover:bg-red-500/[0.1] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 4. Framed #000000 Footer: Optional Quiet Triggers (Subject · Note · Checklist · More) + Primary CTA */}
            <div className="px-5 sm:px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] rounded-b-2xl flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap">
              <div className="flex items-center flex-wrap gap-0.5 sm:gap-1 -ml-2">
                {/* Optional Subject Picker (separated from Date & Priority) */}
                <div ref={subjectRef} className="relative">
                  <button
                    type="button"
                    aria-label={selectedSubject?.name ?? 'No subject'}
                    aria-haspopup="listbox"
                    aria-expanded={openMenu === 'subject'}
                    onClick={() => setOpenMenu(openMenu === 'subject' ? null : 'subject')}
                    className={`inline-flex items-center gap-1.5 h-8 px-2 rounded-lg text-[13px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                      openMenu === 'subject' || selectedSubject
                        ? 'bg-white/[0.08] text-white'
                        : 'text-white/65 hover:text-white hover:bg-white/[0.08]'
                    }`}
                  >
                    <Tag className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
                    {selectedSubject ? (
                      <span className="font-bold text-white">
                        {selectedSubject.name}
                      </span>
                    ) : (
                      <span>Subject</span>
                    )}
                    <ChevronDown
                      className={`w-3 h-3 text-white/50 transition-transform ${
                        openMenu === 'subject' ? 'rotate-180 text-white' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>

                  {openMenu === 'subject' && (
                    <div
                      role="group" aria-label="Choose subject (optional)"
                      className="absolute left-0 bottom-full mb-2 z-50 max-h-56 overflow-y-auto overscroll-contain w-[184px] rounded-xl border border-white/[0.16] bg-[#000000] p-1.5"
                    >
                      <div className="space-y-0.5">
                        <button
                          type="button"
                          aria-pressed={subject === ''}
                          onClick={() => {
                            setSubject('');
                            setOpenMenu(null);
                          }}
                          className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                            subject === ''
                              ? 'bg-white/[0.08] text-white'
                              : 'text-white/65 hover:text-white hover:bg-white/[0.06]'
                          }`}
                        >
                          <span>No subject</span>
                          {subject === '' && (
                            <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
                          )}
                        </button>

                        <div className="h-px bg-white/[0.08] my-1" />

                        {subjects.map((s) => {
                          const isSelected = s.id === subject;
                          return (
                            <button
                              key={s.id}
                              type="button"
                              aria-pressed={isSelected}
                              onClick={() => {
                                setSubject(s.id);
                                setOpenMenu(null);
                              }}
                              className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                                isSelected
                                  ? 'bg-white/[0.08] text-white'
                                  : 'text-white/85 hover:text-white hover:bg-white/[0.06]'
                              }`}
                            >
                              <span>{s.name}</span>
                              {isSelected && (
                                <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {!showNote && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowNote(true);
                      requestAnimationFrame(() => noteInputRef.current?.focus());
                    }}
                    className={`inline-flex items-center gap-1.5 h-8 px-2 rounded-lg text-[13px] font-semibold text-white/65 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <AlignLeft className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Note</span>
                  </button>
                )}

                {subtasks.length === 0 && (
                  <button
                    type="button"
                    onClick={handleAddSubtask}
                    className={`inline-flex items-center gap-1.5 h-8 px-2 rounded-lg text-[13px] font-semibold text-white/65 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <ListChecks className="w-4 h-4" aria-hidden="true" />
                    <span>Checklist</span>
                  </button>
                )}

              </div>

              <button
                type="submit" disabled={saving} aria-label={task ? "Save Task" : "Create Task"}
                className={`inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer shrink-0 ml-auto ${FOCUS_RING}`}
              >
                <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                <span>{saving ? 'Saving…' : task ? 'Save changes' : 'Add task'}</span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </Dialog>
  );
};

export const NewTaskModal = memo(NewTaskModalComponent);

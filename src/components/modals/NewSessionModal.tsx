import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  Plus,
  Check,
  Calendar,
  Clock,
  Timer,
  MapPin,
  Tag,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  BookOpen,
  GraduationCap,
  ClipboardCheck,
} from 'lucide-react';
import { Dialog } from '../common/Dialog';
import type { SessionType } from '../../types';
import { shiftDate } from '@/lib/workspace/dates';

export interface SessionFormValues {
  type: SessionType;
  title: string;
  subjectId: string;
  date: string;
  start: string;
  duration: string;
  room: string;
  professor: string;
  description: string;
  coefficient: string;
  allowedMaterial: string;
  formatGuidelines: string;
}

interface NewSessionModalProps {
  onClose: () => void;
  onSubmit: (session: SessionFormValues) => Promise<void>;
  subjects: { id: string; name: string; color: string }[];
  initialData: SessionFormValues;
  today: string;
  zone: string;
  mode?: 'create' | 'edit';
}
const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-1 focus-visible:ring-offset-[#050507]';

const SUBJECT_PILL_STYLES: Record<string, string> = {
  analyse: 'bg-sky-500/[0.12] border-sky-400/25 text-sky-300 hover:border-sky-400/45',
  algèbre: 'bg-rose-500/[0.12] border-rose-400/25 text-rose-300 hover:border-rose-400/45',
  physique: 'bg-emerald-500/[0.12] border-emerald-400/25 text-emerald-300 hover:border-emerald-400/45',
  mécanique: 'bg-indigo-500/[0.13] border-indigo-400/25 text-indigo-300 hover:border-indigo-400/45',
  méthodologie: 'bg-amber-500/[0.12] border-amber-400/25 text-amber-300 hover:border-amber-400/45',
  informatique: 'bg-violet-500/[0.13] border-violet-400/25 text-violet-300 hover:border-violet-400/45',
  chimie: 'bg-purple-500/[0.13] border-purple-400/25 text-purple-300 hover:border-purple-400/45',
  mathematics: 'bg-sky-500/[0.12] border-sky-400/25 text-sky-300 hover:border-sky-400/45',
};

const getSubjectPillClass = (subjectName: string) => {
  const key = subjectName.toLowerCase();
  for (const [k, cls] of Object.entries(SUBJECT_PILL_STYLES)) {
    if (key.includes(k.slice(0, 4))) return cls;
  }
  return 'bg-[#060609] border-white/[0.10] text-zinc-200 hover:border-white/[0.22]';
};

const SESSION_TYPE_TABS: {
  value: SessionType;
  label: string;
}[] = [
  { value: 'revision', label: 'Revision' },
  { value: 'university', label: 'Class' },
  { value: 'exam', label: 'Exam' },
];

const DURATION_OPTIONS = [
  { value: '30', label: '30 min' },
  { value: '45', label: '45 min' },
  { value: '60', label: '1 hour' },
  { value: '90', label: '1h 30m' },
  { value: '120', label: '2 hours', badge: 'Exam std.' },
  { value: '180', label: '3 hours', badge: 'DS' },
  { value: '240', label: '4 hours', badge: 'Concours' },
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
const QUICK_TIMES = ['08:00', '09:00', '10:00', '11:00', '14:00', '15:30', '17:00', '18:30'];
const HOURS_LIST = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES_LIST = ['00', '15', '30', '45'];
const formatShortCustomDate = (dateStr: string) => {
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3) return dateStr;
  const [y, m, d] = parts;
  const dateObj = new Date(y, m - 1, d);
  const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return `${days[dateObj.getDay()]}, ${d} ${shortMonths[m - 1]}`;
};

const renderTypeIcon = (type: SessionType) => {
  if (type === 'exam') return <ClipboardCheck className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
  if (type === 'university') return <GraduationCap className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
  return <BookOpen className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />;
};

type OpenMenu = 'date' | 'time' | 'duration' | 'subject' | null;

export const NewSessionModal: React.FC<NewSessionModalProps> = ({
  onClose, onSubmit, subjects, initialData, today, zone, mode = 'create',
}) => {
  const [sessionType, setSessionType] = useState(initialData.type);
  const [title, setTitle] = useState(initialData.title);
  const [subjectId, setSubjectId] = useState(initialData.subjectId);
  const [date, setDate] = useState(initialData.date);
  const [start, setStart] = useState(initialData.start);
  const [duration, setDuration] = useState(initialData.duration);
  const [room, setRoom] = useState(initialData.room);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const close = () => { if (!saving) onClose(); };
  const todayIso = today;
  const tomorrowIso = shiftDate(today, 'day', 1);
  const initialDateIso = initialData.date;
  const selectedSubject = subjects.find(s => s.id === subjectId) ?? subjects[0];
  const subject = selectedSubject?.name ?? '';
  const [showLocation, setShowLocation] = useState(() =>
    Boolean(initialData?.room && initialData.room.trim().length > 0)
  );
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);

  const locationInputRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLDivElement>(null);
  const timeRef = useRef<HTMLDivElement>(null);
  const durationRef = useRef<HTMLDivElement>(null);
  const subjectRef = useRef<HTMLDivElement>(null);

  const [calendarViewDate, setCalendarViewDate] = useState(() => {
    const [y, m] = initialDateIso.split('-').map(Number);
    if (y && m) return new Date(y, m - 1, 1);
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });

  useEffect(() => {
    if (!openMenu) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      const map = {
        date: dateRef,
        time: timeRef,
        duration: durationRef,
        subject: subjectRef,
      };
      const activeRef = map[openMenu];
      if (activeRef.current && !activeRef.current.contains(target)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [openMenu]);

  const handleTypeChange = (newType: SessionType) => {
    setSessionType(newType);
    if (mode === 'create') {
      if (newType === 'exam') setDuration('120');
      else if (newType === 'university') setDuration('90');
    }
  };

  const selectedDuration =
    DURATION_OPTIONS.find((d) => d.value === duration) || {
      value: duration,
      label: `${duration} min`,
    };

  const isTodaySelected = date === todayIso;
  const isTomorrowSelected = date === tomorrowIso;
  const isCustomDate = !isTodaySelected && !isTomorrowSelected;

  // Calendar grid
  const viewYear = calendarViewDate.getFullYear();
  const viewMonth = calendarViewDate.getMonth();
  const daysInCurrentMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const daysInPreviousMonth = new Date(viewYear, viewMonth, 0).getDate();
  const firstDayWeekday = (new Date(viewYear, viewMonth, 1).getDay() + 6) % 7;

  const [selectedY, selectedM, selectedD] = date ? date.split('-').map(Number) : [0, 0, 0];

  const [todayY, todayM, todayD] = today.split('-').map(Number);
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

  const [currentHour = '14', currentMinute = '00'] = start.split(':');

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !selectedSubject) return;
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const label = sessionType === 'exam' ? 'Exam' : sessionType === 'university' ? 'Class' : 'Revision';
    setSaving(true);
    setError('');
    try {
      await onSubmit({
        type: sessionType, title: title.trim() || `${label} : ${selectedSubject.name}`,
        subjectId: selectedSubject.id, date, start, duration, room: room.trim(),
        professor: text('professor'), description: text('description'),
        coefficient: text('coefficient'), allowedMaterial: text('materials'),
        formatGuidelines: text('guidelines'),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save the session.');
    } finally {
      setSaving(false);
    }
  };

  const dialogLabel =
    mode === 'edit'
      ? sessionType === 'exam'
        ? 'Edit exam'
        : sessionType === 'university'
        ? 'Edit class'
        : 'Edit session'
      : 'Schedule session';

  const submitLabel =
    mode === 'edit'
      ? 'Save'
      : sessionType === 'exam'
      ? 'Add exam'
      : sessionType === 'university'
      ? 'Add class'
      : 'Add session';

  return (
    <Dialog
      label={dialogLabel}
      onClose={() => {
        if (openMenu) {
          setOpenMenu(null);
        } else {
          close();
        }
      }}
    >
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85 backdrop-blur-[2px]"
        onClick={close}
      >
        <section
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[600px] rounded-2xl bg-[#060609] border border-white/[0.08] shadow-[0_24px_60px_-15px_rgba(0,0,0,0.95),inset_0_1px_0_0_rgba(255,255,255,0.05)] flex flex-col outline-none focus:outline-none focus-visible:outline-none animate-in fade-in zoom-in-[0.98] duration-100"
        >
          <form onSubmit={handleSubmit} className="flex flex-col max-h-[92dvh]">
            {/* 1. Framed #000000 Header: Type Pill Switcher + Close + Direct Title Input */}
            <div className="px-6 pt-5 pb-4 bg-[#000000] border-b border-white/[0.06] rounded-t-2xl flex flex-col gap-4">
              <div className="flex items-center justify-between gap-3">
                <div
                  role="tablist"
                  aria-label="Session category"
                  className="inline-flex items-center rounded-full bg-[#060609] border border-white/[0.08] p-1"
                >
                  {SESSION_TYPE_TABS.map((tab) => {
                    const isSelected = sessionType === tab.value;
                    return (
                      <button
                        key={tab.value}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        onClick={() => handleTypeChange(tab.value)}
                        className={`h-8 px-3.5 rounded-full text-[13px] font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${FOCUS_RING} ${
                          isSelected
                            ? 'bg-white text-black'
                            : 'text-zinc-400 hover:text-white'
                        }`}
                      >
                        <span
                          className={
                            isSelected && tab.value === 'exam'
                              ? 'text-red-600'
                              : isSelected
                              ? 'text-black'
                              : 'text-zinc-500'
                          }
                        >
                          {renderTypeIcon(tab.value)}
                        </span>
                        <span>{tab.label}</span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={close}
                  aria-label={`Close ${dialogLabel.toLowerCase()} popup`}
                  title="Close (Esc)"
                  className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors cursor-pointer shrink-0 bg-[#060609] border border-white/[0.08] text-zinc-400 hover:text-white hover:bg-white/[0.06] hover:border-white/[0.16] ${FOCUS_RING}`}
                >
                  <X className="w-[18px] h-[18px]" aria-hidden="true" />
                </button>
              </div>

              <input
                type="text"
                autoFocus
                data-autofocus
                value={title}
                aria-label="Session title"
                onChange={(e) => setTitle(e.target.value)}
                placeholder={
                  sessionType === 'exam'
                    ? 'Exam title (e.g. Algèbre Linéaire)...'
                    : sessionType === 'university'
                    ? 'Class title (e.g. Thermodynamics Lecture)...'
                    : 'Revision goal (e.g. Practice Problems Ch. 4)...'
                }
                className="w-full min-w-0 bg-transparent text-[22px] sm:text-[24px] font-extrabold text-white placeholder:text-zinc-600 outline-none tracking-[-0.025em] leading-[1.2] caret-white"
              />
            </div>

            {/* 2. Obsidian Body: 1-Click Date | Start Time | Duration + Optional Location */}
            <div className="px-6 py-5 flex flex-col gap-3.5">
              <div className="flex items-center flex-wrap gap-2">
                {/* 1-Click Date Segmented Pill: Today | Tomorrow | Calendar */}
                <div
                  ref={dateRef}
                  className="relative inline-flex items-center rounded-full bg-[#000000] border border-white/[0.08] p-1"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setDate(todayIso);
                      setOpenMenu(null);
                    }}
                    className={`h-8 px-3.5 rounded-full text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                      isTodaySelected
                        ? 'bg-white text-black'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDate(tomorrowIso);
                      setOpenMenu(null);
                    }}
                    className={`h-8 px-3.5 rounded-full text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                      isTomorrowSelected
                        ? 'bg-white text-black'
                        : 'text-zinc-400 hover:text-white'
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
                      const [y, m] = date.split('-').map(Number);
                      if (y && m) setCalendarViewDate(new Date(y, m - 1, 1));
                      setOpenMenu(openMenu === 'date' ? null : 'date');
                    }}
                    className={`h-8 px-3 rounded-full inline-flex items-center gap-1.5 text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${
                      isCustomDate || openMenu === 'date'
                        ? 'bg-white text-black'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    <Calendar className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    {isCustomDate && (
                      <span style={LANDING_NUMERAL_STYLE} className="tabular-nums whitespace-nowrap">
                        {formatShortCustomDate(date)}
                      </span>
                    )}
                  </button>

                  {openMenu === 'date' && (
                    <div className="absolute left-0 top-full mt-2 z-50 w-[268px] max-h-[min(20rem,36dvh)] overflow-y-auto overscroll-contain rounded-2xl border border-white/[0.10] bg-[#050507] shadow-[0_20px_50px_rgba(0,0,0,0.92)] p-3.5 select-none">
                      <div className="flex items-center justify-between mb-2.5 px-0.5">
                        <span className="text-[13.5px] font-bold text-white">
                          {MONTH_NAMES[viewMonth]} {viewYear}
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => setCalendarViewDate(new Date(viewYear, viewMonth - 1, 1))}
                            aria-label="Previous month"
                            className={`w-7 h-7 flex items-center justify-center rounded-full hover:bg-white/[0.08] text-zinc-400 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                          >
                            <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setCalendarViewDate(new Date(viewYear, viewMonth + 1, 1))}
                            aria-label="Next month"
                            className={`w-7 h-7 flex items-center justify-center rounded-full hover:bg-white/[0.08] text-zinc-400 hover:text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                          >
                            <ChevronRight className="w-4 h-4" aria-hidden="true" />
                          </button>
                        </div>
                      </div>

                      <div className="grid grid-cols-7 gap-1 mb-1 text-center">
                        {WEEKDAY_NAMES.map((d) => (
                          <span
                            key={d}
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[11px] font-bold text-zinc-500 py-0.5"
                          >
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
                              onClick={() => {
                                setDate(
                                  `${cell.year}-${String(cell.month).padStart(2, '0')}-${String(cell.day).padStart(2, '0')}`
                                );
                                setOpenMenu(null);
                              }}
                              style={LANDING_NUMERAL_STYLE}
                              className={`h-8 w-8 mx-auto rounded-lg text-[12.5px] font-semibold tabular-nums flex flex-col items-center justify-center relative transition-colors cursor-pointer ${FOCUS_RING} ${
                                isSelected
                                  ? 'bg-white text-black font-bold'
                                  : cell.isCurrentMonth
                                  ? 'text-zinc-200 hover:bg-white/[0.08]'
                                  : 'text-zinc-600 hover:bg-white/[0.05] hover:text-zinc-300'
                              }`}
                            >
                              <span>{cell.day}</span>
                              {isRealToday && !isSelected && (
                                <span className="absolute bottom-1 w-1 h-1 rounded-full bg-[#facc15]" />
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                {/* Start Time Picker Pill */}
                <div ref={timeRef} className="relative">
                  <button
                    type="button"
                    aria-label={`Start time: ${start}`}
                    aria-haspopup="dialog"
                    aria-expanded={openMenu === 'time'}
                    onClick={() => setOpenMenu(openMenu === 'time' ? null : 'time')}
                    className={`h-10 px-3.5 rounded-full bg-[#000000] border text-[13.5px] font-bold text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer ${FOCUS_RING} ${
                      openMenu === 'time'
                        ? 'border-white/30 bg-white/[0.04]'
                        : 'border-white/[0.08] hover:border-white/[0.2]'
                    }`}
                  >
                    <Clock className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                    <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                      {start}
                    </span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 text-zinc-500 transition-transform ${
                        openMenu === 'time' ? 'rotate-180 text-white' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>

                  {openMenu === 'time' && (
                    <div className="absolute left-0 sm:right-0 sm:left-auto top-full mt-2 z-50 w-[236px] rounded-2xl border border-white/[0.10] bg-[#050507] shadow-[0_20px_50px_rgba(0,0,0,0.92)] p-3.5 select-none">
                      <div
                        style={LANDING_NUMERAL_STYLE}
                        className="text-[11px] font-bold text-zinc-500 uppercase tracking-[0.08em] mb-1.5 px-0.5"
                      >
                        Quick Times
                      </div>
                      <div className="grid grid-cols-4 gap-1 mb-3 pb-2.5 border-b border-white/[0.06]">
                        {QUICK_TIMES.map((qt) => {
                          const isSelected = start === qt;
                          return (
                            <button
                              key={qt}
                              type="button"
                              onClick={() => {
                                setStart(qt);
                                setOpenMenu(null);
                              }}
                              style={LANDING_NUMERAL_STYLE}
                              className={`py-1 rounded-lg text-[11.5px] font-bold tabular-nums transition-colors cursor-pointer text-center ${FOCUS_RING} ${
                                isSelected
                                  ? 'bg-white text-black'
                                  : 'bg-white/[0.04] hover:bg-white/[0.1] text-zinc-300 hover:text-white'
                              }`}
                            >
                              {qt}
                            </button>
                          );
                        })}
                      </div>

                      <div
                        style={LANDING_NUMERAL_STYLE}
                        className="grid grid-cols-2 gap-2 text-center text-[11px] font-bold text-zinc-500 uppercase tracking-[0.08em] mb-1"
                      >
                        <span>Hour</span>
                        <span>Minute</span>
                      </div>

                      <div className="grid grid-cols-2 gap-2">
                        <div className="max-h-[144px] overflow-y-auto pr-1 space-y-0.5 scrollbar-hide">
                          {HOURS_LIST.map((h) => {
                            const isSelected = h === currentHour;
                            return (
                              <button
                                key={h}
                                type="button"
                                onClick={() => setStart(`${h}:${currentMinute}`)}
                                style={LANDING_NUMERAL_STYLE}
                                className={`w-full py-1.5 rounded-lg text-[12.5px] font-semibold tabular-nums transition-colors cursor-pointer flex items-center justify-between px-2 ${FOCUS_RING} ${
                                  isSelected
                                    ? 'bg-white/[0.1] text-white font-bold'
                                    : 'text-zinc-400 hover:text-white hover:bg-white/[0.06]'
                                }`}
                              >
                                <span>{h}:00</span>
                                {isSelected && <Check className="w-3.5 h-3.5 text-white" aria-hidden="true" />}
                              </button>
                            );
                          })}
                        </div>

                        <div className="space-y-1">
                          {MINUTES_LIST.map((m) => {
                            const isSelected = m === currentMinute;
                            return (
                              <button
                                key={m}
                                type="button"
                                onClick={() => {
                                  setStart(`${currentHour}:${m}`);
                                  setOpenMenu(null);
                                }}
                                style={LANDING_NUMERAL_STYLE}
                                className={`w-full h-8 rounded-lg text-[12.5px] font-semibold tabular-nums transition-colors cursor-pointer flex items-center justify-between px-2.5 ${FOCUS_RING} ${
                                  isSelected
                                    ? 'bg-white text-black font-bold'
                                    : 'bg-white/[0.04] hover:bg-white/[0.1] text-zinc-300 hover:text-white'
                                }`}
                              >
                                <span>:{m}</span>
                                {isSelected && <Check className="w-3.5 h-3.5" aria-hidden="true" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Duration Picker Pill */}
                <div ref={durationRef} className="relative">
                  <button
                    type="button"
                    aria-label={`Duration: ${selectedDuration.label}`}
                    aria-haspopup="listbox"
                    aria-expanded={openMenu === 'duration'}
                    onClick={() => setOpenMenu(openMenu === 'duration' ? null : 'duration')}
                    className={`h-10 px-3.5 rounded-full bg-[#000000] border text-[13.5px] font-bold text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer ${FOCUS_RING} ${
                      openMenu === 'duration'
                        ? 'border-white/30 bg-white/[0.04]'
                        : 'border-white/[0.08] hover:border-white/[0.2]'
                    }`}
                  >
                    <Timer className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
                    <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                      {selectedDuration.label}
                    </span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 text-zinc-500 transition-transform ${
                        openMenu === 'duration' ? 'rotate-180 text-white' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>

                  {openMenu === 'duration' && (
                    <div
                      role="listbox"
                      aria-label="Choose duration"
                      className="absolute right-0 top-full mt-2 z-50 w-[196px] rounded-2xl border border-white/[0.10] bg-[#050507] shadow-[0_20px_50px_rgba(0,0,0,0.92)] p-1.5"
                    >
                      <div className="space-y-0.5">
                        {DURATION_OPTIONS.map((opt) => {
                          const isSelected = opt.value === duration;
                          return (
                            <button
                              key={opt.value}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              onClick={() => {
                                setDuration(opt.value);
                                setOpenMenu(null);
                              }}
                              style={LANDING_NUMERAL_STYLE}
                              className={`w-full flex items-center justify-between px-3 py-1.5 rounded-xl text-[13px] font-semibold tabular-nums transition-colors cursor-pointer ${FOCUS_RING} ${
                                isSelected
                                  ? 'bg-white/[0.1] text-white'
                                  : 'text-zinc-300 hover:text-white hover:bg-white/[0.06]'
                              }`}
                            >
                              <span className="inline-flex items-center gap-2">
                                <span>{opt.label}</span>
                                {opt.badge && sessionType === 'exam' && (
                                  <span className="text-[10.5px] font-bold uppercase tracking-wider text-red-400">
                                    {opt.badge}
                                  </span>
                                )}
                              </span>
                              {isSelected && <Check className="w-3.5 h-3.5 text-white shrink-0" aria-hidden="true" />}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Progressive Location Input */}
              {showLocation && (
                <div className="rounded-xl bg-[#000000] border border-white/[0.08] focus-within:border-white/25 px-3.5 h-11 flex items-center gap-2.5 transition-colors">
                  <MapPin className="w-4 h-4 text-zinc-500 shrink-0" aria-hidden="true" />
                  <input
                    ref={locationInputRef}
                    type="text"
                    value={room}
                    onChange={(e) => setRoom(e.target.value)}
                    aria-label="Room or location"
                    placeholder={
                      sessionType === 'exam'
                        ? 'Exam room (e.g. Amphi Schwartz)...'
                        : 'Room or location (e.g. Room 27 / Library)...'
                    }
                    className="flex-1 bg-transparent text-[14.5px] font-medium text-white placeholder:text-zinc-600 outline-none caret-white min-w-0"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setRoom('');
                      setShowLocation(false);
                    }}
                    aria-label="Remove location"
                    title="Remove location"
                    className={`w-7 h-7 -mr-1 rounded-full text-zinc-500 hover:text-red-400 hover:bg-red-500/[0.1] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>

          <details className="min-h-10 overflow-y-auto overscroll-contain mx-4 mb-4 rounded-xl border border-borderPanel bg-cardBg px-3 py-2 text-sm text-zinc-300 sm:mx-6">
            <summary className="cursor-pointer font-semibold">More session details</summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1">Start time ({zone})<input type="time" value={start} required onChange={(event) => setStart(event.target.value)} className="rounded-lg border border-borderPanel bg-panel p-2" /></label>
              <label className="grid gap-1">Duration (minutes)<input type="number" min={1} max={1440} value={duration} required onChange={(event) => setDuration(event.target.value)} className="rounded-lg border border-borderPanel bg-panel p-2" /></label>
              <label className="grid gap-1">Professor<input name="professor" defaultValue={initialData.professor} maxLength={240} className="rounded-lg border border-borderPanel bg-panel p-2" /></label>
              <label className="grid gap-1">Description<textarea name="description" defaultValue={initialData.description} maxLength={10000} className="rounded-lg border border-borderPanel bg-panel p-2" /></label>
              {sessionType === 'exam' && <>
                <label className="grid gap-1">Coefficient<input type="number" name="coefficient" defaultValue={initialData.coefficient} min={0.01} max={999} step="any" className="rounded-lg border border-borderPanel bg-panel p-2" /></label>
                <label className="grid gap-1">Allowed materials<input name="materials" defaultValue={initialData.allowedMaterial} maxLength={10000} className="rounded-lg border border-borderPanel bg-panel p-2" /></label>
                <label className="grid gap-1">Format guidelines (one per line)<textarea name="guidelines" defaultValue={initialData.formatGuidelines} className="rounded-lg border border-borderPanel bg-panel p-2" /></label>
              </>}
            </div>
          </details>

          {error && <p role="alert" className="mx-4 mb-3 text-sm text-rose-300 sm:mx-6">{error}</p>}
            {/* 3. Framed #000000 Footer: Subject Pill & Location Trigger + Cancel / Save CTA */}
            <div className="px-6 py-4 border-t border-white/[0.06] bg-[#000000] rounded-b-2xl flex items-center justify-between gap-3 flex-wrap sm:flex-nowrap">
              <div className="flex items-center flex-wrap gap-2">
                {/* Refined Subject Pill Picker */}
                <div ref={subjectRef} className="relative">
                  <button
                    type="button"
                    aria-label={`Subject: ${subject}`}
                    aria-haspopup="listbox"
                    aria-expanded={openMenu === 'subject'}
                    onClick={() => setOpenMenu(openMenu === 'subject' ? null : 'subject')}
                    className={`inline-flex items-center gap-1.5 h-9 px-3.5 rounded-full border text-[13px] font-bold transition-colors cursor-pointer ${FOCUS_RING} ${getSubjectPillClass(subject)}`}
                  >
                    <Tag className="w-3.5 h-3.5 shrink-0 opacity-80" aria-hidden="true" />
                    <span>{subject}</span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 opacity-70 transition-transform ${
                        openMenu === 'subject' ? 'rotate-180 opacity-100' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>

                  {openMenu === 'subject' && (
                    <div
                      role="listbox"
                      aria-label="Choose subject"
                      className="absolute left-0 bottom-full mb-2 z-50 max-h-56 overflow-y-auto overscroll-contain w-[192px] rounded-2xl border border-white/[0.10] bg-[#050507] shadow-[0_20px_50px_rgba(0,0,0,0.92)] p-1.5"
                    >
                      <div className="space-y-0.5">
                        {subjects.map((s) => {
                          const isSelected = s.id === subjectId;
                          return (
                            <button
                              key={s.id}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              onClick={() => {
                                setSubjectId(s.id);
                                setOpenMenu(null);
                              }}
                              className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                                isSelected
                                  ? 'bg-white/[0.08] text-white'
                                  : 'text-zinc-300 hover:text-white hover:bg-white/[0.06]'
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

                {!showLocation && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowLocation(true);
                      requestAnimationFrame(() => locationInputRef.current?.focus());
                    }}
                    className={`inline-flex items-center gap-1.5 h-9 px-3 rounded-full border border-white/[0.08] bg-[#060609] text-[13px] font-semibold text-zinc-400 hover:text-white hover:border-white/[0.2] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Location</span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2.5 shrink-0 ml-auto">
                <button
                  type="button"
                  onClick={close}
                  className={`px-4 py-2.5 rounded-full text-[14px] font-semibold text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  Cancel
                </button>
                <button
                  type="submit" disabled={saving || !selectedSubject}
                  className={`inline-flex items-center gap-1.5 px-6 py-2.5 rounded-full bg-white hover:bg-zinc-200 active:scale-[0.98] text-black text-[14.5px] font-bold transition-[background-color,transform] duration-100 cursor-pointer ${FOCUS_RING}`}
                >
                  {mode === 'edit' ? (
                    <Check className="w-4 h-4 stroke-[2.75]" aria-hidden="true" />
                  ) : (
                    <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                  )}
                  <span>{submitLabel}</span>
                </button>
              </div>
            </div>
          </form>
        </section>
      </div>
    </Dialog>
  );
};

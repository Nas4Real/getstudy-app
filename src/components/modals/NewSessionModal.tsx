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
  SlidersHorizontal,
  User,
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
  const [professor, setProfessor] = useState(initialData.professor);
  const [description, setDescription] = useState(initialData.description);
  const [coefficient, setCoefficient] = useState(initialData.coefficient);
  const [allowedMaterial, setAllowedMaterial] = useState(initialData.allowedMaterial);
  const [formatGuidelines, setFormatGuidelines] = useState(initialData.formatGuidelines);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const close = () => { if (!saving) onClose(); };
  const todayIso = today;
  const tomorrowIso = shiftDate(today, 'day', 1);
  const initialDateIso = initialData.date;
  const selectedSubject = subjects.find((s) => s.id === subjectId) ?? subjects[0];
  const subject = selectedSubject?.name ?? '';
  const [showLocation, setShowLocation] = useState(() =>
    Boolean(initialData?.room && initialData.room.trim().length > 0)
  );
  const [showDetails, setShowDetails] = useState(() =>
    Boolean(
      initialData?.professor?.trim() ||
      initialData?.description?.trim() ||
      initialData?.coefficient?.trim() ||
      initialData?.allowedMaterial?.trim() ||
      initialData?.formatGuidelines?.trim()
    )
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
    const label = sessionType === 'exam' ? 'Exam' : sessionType === 'university' ? 'Class' : 'Revision';
    setSaving(true);
    setError('');
    try {
      await onSubmit({
        type: sessionType,
        title: title.trim() || `${label} : ${selectedSubject.name}`,
        subjectId: selectedSubject.id,
        date,
        start,
        duration,
        room: room.trim(),
        professor: professor.trim(),
        description: description.trim(),
        coefficient: sessionType === 'exam' ? coefficient.trim() : '',
        allowedMaterial: sessionType === 'exam' ? allowedMaterial.trim() : '',
        formatGuidelines: sessionType === 'exam' ? formatGuidelines.trim() : '',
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
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={close}
      >
        <section
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[560px] rounded-2xl bg-[#050507] border border-white/[0.14] flex flex-col outline-none focus:outline-none focus-visible:outline-none"
        >
          <form onSubmit={handleSubmit} className="flex max-h-[90dvh] flex-col">
            {/* 1. Direct Quick-Capture Canvas (matches NewTaskModal & NewSubjectModal) */}
            <div className="px-6 pt-5 pb-4 flex flex-col gap-3.5">
              <div className="flex items-center justify-between gap-3">
                <div
                  role="tablist"
                  aria-label="Session category"
                  className="inline-flex items-center rounded-xl bg-[#000000] border border-white/[0.14] p-0.5"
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
                        className={`h-8 px-3 rounded-[9px] text-[13px] font-bold inline-flex items-center gap-1.5 transition-colors cursor-pointer ${FOCUS_RING} ${
                          isSelected
                            ? 'bg-white/[0.12] text-white'
                            : 'text-white/60 hover:text-white'
                        }`}
                      >
                        <span
                          className={
                            isSelected && tab.value === 'exam'
                              ? 'text-red-400'
                              : isSelected
                              ? 'text-white'
                              : 'text-white/50'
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
                  className={`w-8 h-8 -mr-1 rounded-full text-white/65 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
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
                    ? 'Exam title...'
                    : sessionType === 'university'
                    ? 'Class title...'
                    : 'Revision title...'
                }
                className="w-full min-w-0 bg-transparent text-[21px] sm:text-[22px] font-extrabold text-white placeholder:text-white/45 outline-none tracking-[-0.025em] leading-[1.25] caret-white"
              />
            </div>

            {/* 2. One-Row Core Controls: 1-Click Date | Start Time | Duration */}
            <div className="px-6 pb-4 flex items-center flex-wrap gap-2">
              {/* 1-Click Date Segmented Pill: Today | Tomorrow | Calendar */}
              <div
                ref={dateRef}
                className="relative inline-flex items-center rounded-xl bg-[#000000] border border-white/[0.14] p-0.5"
              >
                <button
                  type="button"
                  onClick={() => {
                    setDate(todayIso);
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
                    setDate(tomorrowIso);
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
                    const [y, m] = date.split('-').map(Number);
                    if (y && m) setCalendarViewDate(new Date(y, m - 1, 1));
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
                    <span style={LANDING_NUMERAL_STYLE} className="tabular-nums whitespace-nowrap">
                      {formatShortCustomDate(date)}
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

              {/* Start Time Chip */}
              <div ref={timeRef} className="relative">
                <button
                  type="button"
                  aria-label={`Start time: ${start}`}
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === 'time'}
                  onClick={() => setOpenMenu(openMenu === 'time' ? null : 'time')}
                  className={`h-9 px-3 rounded-xl bg-[#000000] border transition-colors inline-flex items-center gap-1.5 text-[13px] font-bold cursor-pointer select-none ${FOCUS_RING} ${
                    openMenu === 'time'
                      ? 'border-white/40 text-white'
                      : 'border-white/[0.14] hover:border-white/30 text-white/90'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5 text-white/55 shrink-0" aria-hidden="true" />
                  <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                    {start}
                  </span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-white/55 transition-transform ${
                      openMenu === 'time' ? 'rotate-180 text-white' : ''
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {openMenu === 'time' && (
                  <div className="absolute left-0 sm:right-0 sm:left-auto top-full mt-2 z-50 w-[236px] rounded-xl border border-white/[0.16] bg-[#000000] p-3.5 select-none">
                    <div className="flex items-center justify-between gap-2 mb-1.5 px-0.5">
                      <span
                        style={LANDING_NUMERAL_STYLE}
                        className="text-[11px] font-bold text-white/50 uppercase tracking-[0.08em]"
                      >
                        Quick Times
                      </span>
                      <span className="text-[10.5px] font-medium text-white/40 truncate max-w-[110px]" title={zone}>
                        {zone}
                      </span>
                    </div>
                    <div className="grid grid-cols-4 gap-1 mb-3 pb-2.5 border-b border-white/[0.08]">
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
                                : 'bg-white/[0.05] hover:bg-white/[0.12] text-white/80 hover:text-white'
                            }`}
                          >
                            {qt}
                          </button>
                        );
                      })}
                    </div>

                    <div
                      style={LANDING_NUMERAL_STYLE}
                      className="grid grid-cols-2 gap-2 text-center text-[11px] font-bold text-white/50 uppercase tracking-[0.08em] mb-1"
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
                                  ? 'bg-white/[0.12] text-white font-bold'
                                  : 'text-white/65 hover:text-white hover:bg-white/[0.06]'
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
                                  : 'bg-white/[0.05] hover:bg-white/[0.12] text-white/80 hover:text-white'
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

              {/* Duration Chip */}
              <div ref={durationRef} className="relative">
                <button
                  type="button"
                  aria-label={`Duration: ${selectedDuration.label}`}
                  aria-haspopup="listbox"
                  aria-expanded={openMenu === 'duration'}
                  onClick={() => setOpenMenu(openMenu === 'duration' ? null : 'duration')}
                  className={`h-9 px-3 rounded-xl bg-[#000000] border transition-colors inline-flex items-center gap-1.5 text-[13px] font-bold cursor-pointer select-none ${FOCUS_RING} ${
                    openMenu === 'duration'
                      ? 'border-white/40 text-white'
                      : 'border-white/[0.14] hover:border-white/30 text-white/90'
                  }`}
                >
                  <Timer className="w-3.5 h-3.5 text-white/55 shrink-0" aria-hidden="true" />
                  <span style={LANDING_NUMERAL_STYLE} className="tabular-nums">
                    {selectedDuration.label}
                  </span>
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-white/55 transition-transform ${
                      openMenu === 'duration' ? 'rotate-180 text-white' : ''
                    }`}
                    aria-hidden="true"
                  />
                </button>

                {openMenu === 'duration' && (
                  <div
                    role="listbox"
                    aria-label="Choose duration"
                    className="absolute right-0 top-full mt-2 z-50 w-[196px] rounded-xl border border-white/[0.16] bg-[#000000] p-1.5"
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
                            className={`w-full flex items-center justify-between px-3 py-1.5 rounded-lg text-[13px] font-semibold tabular-nums transition-colors cursor-pointer ${FOCUS_RING} ${
                              isSelected
                                ? 'bg-white/[0.1] text-white'
                                : 'text-white/80 hover:text-white hover:bg-white/[0.06]'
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

            {/* 3. Progressive Optional Additions (Revealed ONLY on demand) */}
            {showLocation && (
              <div className="px-6 pb-4">
                <div className="rounded-xl bg-[#000000] border border-white/[0.14] focus-within:border-white/35 px-3.5 h-10 flex items-center gap-2.5 transition-colors">
                  <MapPin className="w-3.5 h-3.5 text-white/50 shrink-0" aria-hidden="true" />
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
                    className="flex-1 bg-transparent text-[14px] font-medium text-white placeholder:text-white/45 outline-none caret-white min-w-0"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setRoom('');
                      setShowLocation(false);
                    }}
                    aria-label="Remove location"
                    title="Remove location"
                    className={`w-7 h-7 -mr-1 rounded-lg text-white/50 hover:text-red-400 hover:bg-red-500/[0.1] flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            {showDetails && (
              <div className="px-6 py-3.5 border-t border-white/[0.08] flex flex-col gap-3 max-h-[42dvh] overflow-y-auto overscroll-contain scrollbar-hide">
                <div className="flex items-center justify-between">
                  <span className="text-[12.5px] font-bold uppercase tracking-[0.08em] text-white/55">
                    Details
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowDetails(false)}
                    className={`text-[12.5px] font-semibold text-white/55 hover:text-white px-2 py-0.5 -mr-2 rounded-md hover:bg-white/[0.06] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    Hide
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="flex items-center gap-2.5 h-10 px-3 rounded-xl bg-[#000000] border border-white/[0.14] focus-within:border-white/35 transition-colors">
                    <User className="w-3.5 h-3.5 text-white/50 shrink-0" aria-hidden="true" />
                    <input
                      type="text"
                      name="professor"
                      value={professor}
                      onChange={(e) => setProfessor(e.target.value)}
                      maxLength={240}
                      aria-label="Professor"
                      placeholder="Professor (optional)"
                      className="w-full bg-transparent text-[13.5px] font-medium text-white placeholder:text-white/45 outline-none caret-white"
                    />
                  </div>

                  {sessionType === 'exam' ? (
                    <div className="flex items-center gap-2.5 h-10 px-3 rounded-xl bg-[#000000] border border-white/[0.14] focus-within:border-white/35 transition-colors">
                      <span className="text-[12px] font-semibold text-white/50 shrink-0 select-none">
                        Coeff.
                      </span>
                      <input
                        type="number"
                        name="coefficient"
                        value={coefficient}
                        onChange={(e) => setCoefficient(e.target.value)}
                        min={0.01}
                        max={999}
                        step="any"
                        aria-label="Coefficient"
                        placeholder="e.g. 2"
                        style={LANDING_NUMERAL_STYLE}
                        className="w-full bg-transparent text-[13.5px] font-semibold text-white placeholder:text-white/45 outline-none tabular-nums caret-white"
                      />
                    </div>
                  ) : null}

                  <div className="sm:col-span-2 rounded-xl bg-[#000000] border border-white/[0.14] focus-within:border-white/35 px-3 py-2 transition-colors">
                    <textarea
                      name="description"
                      rows={2}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      maxLength={10000}
                      aria-label="Description"
                      placeholder="Notes, chapters, or objectives (optional)..."
                      className="w-full bg-transparent text-[13.5px] font-medium text-white placeholder:text-white/45 outline-none resize-none leading-relaxed caret-white"
                    />
                  </div>

                  {sessionType === 'exam' && (
                    <>
                      <div className="sm:col-span-2 flex items-center gap-2.5 h-10 px-3 rounded-xl bg-[#000000] border border-white/[0.14] focus-within:border-white/35 transition-colors">
                        <input
                          type="text"
                          name="materials"
                          value={allowedMaterial}
                          onChange={(e) => setAllowedMaterial(e.target.value)}
                          maxLength={10000}
                          aria-label="Allowed materials"
                          placeholder="Allowed materials (e.g. Calculator, formula sheet)"
                          className="w-full bg-transparent text-[13.5px] font-medium text-white placeholder:text-white/45 outline-none caret-white"
                        />
                      </div>

                      <div className="sm:col-span-2 rounded-xl bg-[#000000] border border-white/[0.14] focus-within:border-white/35 px-3 py-2 transition-colors">
                        <textarea
                          name="guidelines"
                          rows={2}
                          value={formatGuidelines}
                          onChange={(e) => setFormatGuidelines(e.target.value)}
                          aria-label="Format guidelines"
                          placeholder="Format guidelines (one per line)..."
                          className="w-full bg-transparent text-[13.5px] font-medium text-white placeholder:text-white/45 outline-none resize-none leading-relaxed caret-white"
                        />
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            {error && (
              <p role="alert" className="px-6 pb-3 text-[13px] font-medium text-red-400">
                {error}
              </p>
            )}

            {/* 4. Framed #000000 Footer (exact 1:1 match with NewTaskModal & NewSubjectModal) */}
            <div className="px-5 sm:px-6 py-3.5 border-t border-white/[0.1] bg-[#000000] rounded-b-2xl flex items-center justify-between gap-2 flex-wrap sm:flex-nowrap">
              <div className="flex items-center flex-wrap gap-0.5 sm:gap-1 -ml-2">
                {/* Quiet Subject Picker */}
                <div ref={subjectRef} className="relative">
                  <button
                    type="button"
                    aria-label={`Subject: ${subject}`}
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
                    <span className="font-bold text-white truncate max-w-[130px]">{subject}</span>
                    <ChevronDown
                      className={`w-3 h-3 text-white/50 transition-transform ${
                        openMenu === 'subject' ? 'rotate-180 text-white' : ''
                      }`}
                      aria-hidden="true"
                    />
                  </button>

                  {openMenu === 'subject' && (
                    <div
                      role="listbox"
                      aria-label="Choose subject"
                      className="absolute left-0 bottom-full mb-2 z-50 max-h-56 overflow-y-auto overscroll-contain w-[192px] rounded-xl border border-white/[0.16] bg-[#000000] p-1.5"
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

                {!showLocation && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowLocation(true);
                      requestAnimationFrame(() => locationInputRef.current?.focus());
                    }}
                    className={`inline-flex items-center gap-1.5 h-8 px-2 rounded-lg text-[13px] font-semibold text-white/65 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Location</span>
                  </button>
                )}

                {!showDetails && (
                  <button
                    type="button"
                    onClick={() => setShowDetails(true)}
                    className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-[13px] font-semibold text-white/65 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Details</span>
                  </button>
                )}
              </div>

              <button
                type="submit"
                disabled={saving || !selectedSubject}
                className={`inline-flex items-center gap-1.5 px-5 py-2 rounded-full bg-white hover:bg-white/90 text-black text-[14px] font-bold transition-colors cursor-pointer shrink-0 ml-auto disabled:opacity-50 ${FOCUS_RING}`}
              >
                {mode === 'edit' ? (
                  <Check className="w-4 h-4 stroke-[2.75]" aria-hidden="true" />
                ) : (
                  <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                )}
                <span>{saving ? 'Saving…' : submitLabel}</span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </Dialog>
  );
};

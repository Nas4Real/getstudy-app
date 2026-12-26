import React, { useEffect, useState } from 'react';
import { Bell, Calendar, Plus, X } from 'lucide-react';
import type { SessionData } from '../../types';
import { RichMathText } from '../common/LatexMath';
import { formatClockHHMM, printDate } from '@/lib/workspace/dates';
import { daySegments, type CalendarSession } from './calendarEvents';
import { useWorkspace } from '../workspace/WorkspaceContext';

interface DayViewProps {
  date: string;
  sessions: CalendarSession[];
  nextExam?: CalendarSession;
  onSelectSession: (session: SessionData) => void;
  onOpenNewSession: () => void;
}

interface DayNoteItem {
  id: string;
  text: string;
}

const formatDuration = (mins: number): string => {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
};

const parseTimeToMinutes = (timeStr: string): number => {
  const [hStr, mStr] = timeStr.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (Number.isNaN(h)) return 8 * 60;
  return h * 60 + (Number.isNaN(m) ? 0 : m);
};

const formatGap = (mins: number): string => {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m break`;
  if (h > 0) return `${h}h break`;
  return `${m}m break`;
};

function loadDayNotes(storageKey: string): DayNoteItem[] {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
    return Array.isArray(saved)
      ? saved.filter((note) => typeof note?.text === 'string' && typeof note.id === 'string')
      : [];
  } catch {
    return [];
  }
}

export const DayView: React.FC<DayViewProps> = ({ date, sessions, nextExam, onSelectSession, onOpenNewSession }) => {
  const { user, notify } = useWorkspace();
  const storageKey = 'getstudy:reminders:' + user.id + ':' + date;
  const [notesState, setNotesState] = useState<{ key: string; items: DayNoteItem[] }>(() => ({
    key: storageKey,
    items: loadDayNotes(storageKey),
  }));
  const [draftNote, setDraftNote] = useState('');

  useEffect(() => {
    if (notesState.key === storageKey) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setNotesState({ key: storageKey, items: loadDayNotes(storageKey) });
      setDraftNote('');
    });
    return () => {
      active = false;
    };
  }, [storageKey, notesState.key]);

  const notes = notesState.key === storageKey ? notesState.items : [];

  function saveNotes(next: DayNoteItem[]) {
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setNotesState({ key: storageKey, items: next });
      setDraftNote('');
    } catch { notify('Could not save reminders in this browser.'); }
  }
  const events = daySegments(sessions, date);
  const isEmpty = events.length === 0;
  const examInfo = {
    label: 'Next exam', badgeText: nextExam?.subject, title: nextExam?.title ?? 'No upcoming exam',
    date: nextExam?.date && /^\d{4}-\d{2}-\d{2}$/.test(nextExam.date) ? printDate(nextExam.date) : (nextExam?.date ?? '—'),
    time: nextExam?.time ?? '—', room: nextExam?.room ?? '—',
  };
  const handleAddNote = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftNote.trim();
    if (!trimmed) return;
    saveNotes([...notes, { id: crypto.randomUUID(), text: trimmed }]);
  };

  const handleDeleteNote = (id: string) => {
    saveNotes(notes.filter((n) => n.id !== id));
  };

  return (
    <div
      id="view-day"
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden scrollbar-hide bg-[#000000] text-zinc-200 font-jakarta"
    >
      {/* Unified Attached Table Body: Left Timetable | Right Exam & Reminders */}
      <div className="w-full min-h-full min-w-0 flex flex-col lg:flex-row items-stretch">
        {/* Left Attached Session Timetable */}
        <div className="flex-1 min-w-0 flex flex-col bg-[#000000]">
          {isEmpty ? (
            <div className="flex-1 py-16 sm:py-20 px-6 text-center flex flex-col items-center justify-center">
              <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
                <Calendar className="w-6 h-6" aria-hidden="true" />
              </div>
              <h3 className="text-xl sm:text-2xl font-bold text-white mb-2.5 tracking-tight">
                No sessions scheduled
              </h3>
              <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md mb-7 leading-relaxed">
                Your day is completely clear. Plan a study block or schedule a class.
              </p>
              <button
                type="button"
                onClick={onOpenNewSession}
                className="px-7 py-3 rounded-full bg-white text-black hover:bg-zinc-200 text-[15px] sm:text-base font-bold transition-all shadow-md cursor-pointer inline-flex items-center gap-2 active:scale-95"
              >
                <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
                <span>New Session</span>
              </button>
            </div>
          ) : (
            <div className="flex flex-col">
              {events.map((item, idx) => {
                const isActive = item.status === 'current';
                const isExamItem = Boolean(item.isExam);
                const isCompleted = item.status === 'past';
                const nextItem = events[idx + 1];
                const gapMins = nextItem
                  ? parseTimeToMinutes(nextItem.startTime) - parseTimeToMinutes(item.endTime)
                  : 0;
                const durationText = formatDuration(item.durationMinutes);

                const primaryTimeColor = isExamItem
                  ? 'text-red-400'
                  : isActive
                    ? 'text-[#facc15]'
                    : 'text-white';

                const statusTextColor = isExamItem
                  ? 'text-red-400'
                  : isActive
                    ? 'text-[#facc15]'
                    : isCompleted
                      ? 'text-emerald-400'
                      : 'text-sky-300/90';

                const rowTintClass = isExamItem
                  ? 'bg-red-500/[0.045] hover:bg-red-500/[0.08]'
                  : isActive
                    ? 'bg-[#facc15]/[0.035] hover:bg-[#facc15]/[0.065]'
                    : isCompleted
                      ? 'bg-emerald-400/[0.018] hover:bg-emerald-400/[0.045]'
                      : 'bg-[#000000] hover:bg-[#07070b]';

                return (
                  <React.Fragment key={item.id}>
                    <button
                      type="button"
                      onClick={() => onSelectSession(item)}
                      className={`w-full text-left flex flex-col sm:flex-row items-stretch transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/35 ${
                        !nextItem ? 'border-b border-white/[0.08]' : ''
                      } ${rowTintClass}`}
                    >
                      {/* Cell 1: Locked Display Hours */}
                      <div className="sm:w-[164px] shrink-0 sm:border-r sm:border-white/[0.09] px-5 pt-5 sm:py-6 flex sm:flex-col items-baseline sm:items-end justify-between sm:justify-center select-none gap-2 sm:gap-0">
                        <span
                          className={`text-[22px] sm:text-[24px] font-jakarta font-extrabold leading-none tabular-nums tracking-[-0.03em] whitespace-nowrap ${primaryTimeColor}`}
                        >
                          {formatClockHHMM(item.startTime)}
                        </span>
                        <span className="text-[14.5px] sm:text-[15px] font-jakarta font-bold text-white/75 leading-none tabular-nums tracking-[-0.02em] whitespace-nowrap sm:mt-2.5">
                          {formatClockHHMM(item.endTime)}
                        </span>
                      </div>

                      {/* Cell 2: Locked Split Subject + Optional Chapter · Status */}
                      <div className="flex-1 min-w-0 px-5 sm:px-6 py-3 sm:py-6 flex flex-col justify-center gap-2">
                        <h3
                          className={`text-[23px] sm:text-[26px] font-jakarta font-extrabold tracking-[-0.025em] leading-none truncate ${
                            isExamItem ? 'text-red-400' : 'text-white'
                          }`}
                        >
                          {item.subject}
                        </h3>
                        <div className="flex items-center gap-2.5 min-w-0 text-[15px] font-jakarta leading-snug">
                          {item.title && (
                            <>
                              <span className="font-semibold text-white/75 truncate min-w-0">
                                {item.title}
                              </span>
                              <span className="text-white/25 shrink-0" aria-hidden="true">
                                ·
                              </span>
                            </>
                          )}
                          <span className={`font-semibold whitespace-nowrap shrink-0 ${statusTextColor}`}>
                            {isActive
                              ? item.type === 'university'
                                ? 'In class'
                                : 'In progress'
                              : isCompleted
                                ? 'Completed'
                                : 'Upcoming'}
                          </span>
                        </div>
                      </div>

                      {/* Cell 3: Room + Bigger Duration */}
                      <div className="sm:w-[180px] shrink-0 sm:border-l sm:border-white/[0.09] px-5 sm:px-6 pb-5 sm:py-6 flex sm:flex-col items-baseline sm:items-end justify-between sm:justify-center text-right gap-1.5">
                        <span className="text-[18px] font-jakarta font-bold text-white tracking-[-0.015em] leading-tight whitespace-nowrap">
                          {item.room || '—'}
                        </span>
                        <span
                          className={`text-[17px] sm:text-[17.5px] font-space font-bold tabular-nums leading-tight whitespace-nowrap ${
                            isActive
                              ? 'text-[#facc15]'
                              : isCompleted
                                ? 'text-emerald-400/95'
                                : 'text-white/70'
                          }`}
                        >
                          {durationText}
                        </span>
                      </div>
                    </button>

                    {/* Attached Interstitial Break Row — Larger, Clearer Typography */}
                    {nextItem && (
                      <div className="flex items-stretch border-y border-white/[0.08] bg-[#050507] select-none">
                        <div className="hidden sm:block sm:w-[164px] shrink-0 border-r border-white/[0.09]" />
                        <div className="flex-1 px-6 py-3 flex items-center justify-center">
                          {gapMins > 0 && (
                            <span className="text-[14.5px] sm:text-[15px] font-space font-bold text-white/60 tabular-nums whitespace-nowrap">
                              {formatGap(gapMins)}
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </React.Fragment>
                );
              })}
            </div>
          )}
        </div>

        {/* Right Attached Column: Next Exam + Reminders (Add Input Directly After Last Reminder) */}
        <div className="w-full lg:w-[344px] xl:w-[372px] shrink-0 border-t lg:border-t-0 lg:border-l border-white/[0.12] bg-[#040406] flex flex-col">
          {/* Attached Next Exam Chamber */}
          <div className="border-b border-white/[0.12] shrink-0">
            <div className="px-5 py-4 bg-red-500/[0.035] border-b border-red-400/15">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[14.5px] sm:text-[15px] font-jakarta font-extrabold uppercase tracking-wider text-red-400">
                  {examInfo.label}
                </span>
                <span className="text-[14.5px] sm:text-[15px] font-space font-extrabold text-red-400 tracking-wider uppercase tabular-nums leading-none">
                  {examInfo.badgeText}
                </span>
              </div>
              <h3 className="text-[21px] sm:text-[22px] font-jakarta font-extrabold text-white tracking-[-0.025em] leading-snug mt-3">
                {examInfo.title}
              </h3>
            </div>

            <div className="divide-y divide-white/[0.07] text-[15.5px]">
              <div className="px-5 py-3.5 flex items-center justify-between gap-2">
                <span className="text-zinc-300 font-semibold">Date</span>
                <span className="font-jakarta font-bold text-white">{examInfo.date}</span>
              </div>
              <div className="px-5 py-3.5 flex items-center justify-between gap-2">
                <span className="text-zinc-300 font-semibold">Hours</span>
                <span className="font-space font-bold text-white tabular-nums">{examInfo.time}</span>
              </div>
              <div className="px-5 py-3.5 flex items-center justify-between gap-2">
                <span className="text-zinc-300 font-semibold">Room</span>
                <span className="font-jakarta font-bold text-white">{examInfo.room}</span>
              </div>
            </div>
          </div>

          {/* Attached Reminders Chamber — Input Sits Directly Below the Last Reminder */}
          <div className="flex flex-col">
            <div className="px-5 py-4 bg-[#facc15]/[0.025] border-b border-white/[0.09] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <Bell className="w-[18px] h-[18px] text-[#facc15] shrink-0" aria-hidden="true" />
                <h3 className="text-[17.5px] font-jakarta font-extrabold text-white tracking-tight">
                  Reminders
                </h3>
              </div>
              <span className="px-2.5 py-1 rounded-full bg-[#facc15]/[0.14] border border-[#facc15]/30 text-[13px] font-space font-bold text-[#facc15] tabular-nums leading-none">
                {notes.length}
              </span>
            </div>

            <div className="divide-y divide-white/[0.07]">
              {notes.length === 0 ? (
                <div className="px-5 py-6 text-[15px] text-zinc-400">
                  No reminders for this day.
                </div>
              ) : (
                notes.map((note, idx) => (
                  <div
                    key={note.id}
                    className="group px-5 py-4 flex items-start gap-3.5 hover:bg-[#facc15]/[0.03] transition-colors"
                  >
                    <span className="text-[14.5px] font-space font-bold text-[#facc15] tabular-nums mt-[2px] shrink-0 select-none">
                      {String(idx + 1).padStart(2, '0')}
                    </span>

                    <p className="flex-1 text-[16px] font-jakarta font-semibold text-white leading-[1.55]">
                      <RichMathText text={note.text} />
                    </p>

                    <button
                      type="button"
                      onClick={() => handleDeleteNote(note.id)}
                      aria-label="Delete reminder"
                      className="w-7 h-7 -mr-1 -mt-0.5 rounded-full text-zinc-500 hover:text-white hover:bg-white/[0.08] flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer shrink-0"
                    >
                      <X className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </div>
                ))
              )}
            </div>

            <form
              onSubmit={handleAddNote}
              className="px-4 py-3 bg-[#000000] border-y border-white/[0.09] flex items-center gap-2.5"
            >
              <input
                type="text"
                value={draftNote}
                onChange={(e) => setDraftNote(e.target.value)}
                placeholder="Add a reminder on this device..."
                aria-label="Add a reminder"
                className="flex-1 min-w-0 h-9 px-2 bg-transparent text-[15px] font-jakarta font-medium text-white placeholder:text-zinc-400 outline-none caret-[#facc15]"
              />
              <button
                type="submit"
                disabled={!draftNote.trim()}
                className={`h-9 px-4 rounded-full text-[13.5px] font-jakarta font-bold inline-flex items-center gap-1 transition-colors shrink-0 ${
                  draftNote.trim()
                    ? 'bg-[#facc15] text-black hover:bg-[#fde047] cursor-pointer'
                    : 'bg-white/[0.08] text-zinc-400 cursor-not-allowed'
                }`}
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Add</span>
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};

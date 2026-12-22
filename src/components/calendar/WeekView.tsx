import type React from 'react';
import { Plus } from 'lucide-react';
import { formatClockHHMM, shiftDate } from '@/lib/workspace/dates';
import { daySegments, positionSessions, timeInMinutes, type CalendarSession } from './calendarEvents';

const HOUR_HEIGHT = 112;
interface SubjectPalette {
  text: string;
  capBg: string;
}

const SUBJECT_PALETTES: Record<string, SubjectPalette> = {
  analyse: {
    text: 'text-sky-300',
    capBg: 'bg-sky-500/[0.15]',
  },
  algèbre: {
    text: 'text-rose-300',
    capBg: 'bg-rose-500/[0.15]',
  },
  physique: {
    text: 'text-emerald-300',
    capBg: 'bg-emerald-500/[0.15]',
  },
  mécanique: {
    text: 'text-indigo-300',
    capBg: 'bg-indigo-500/[0.16]',
  },
  méthodologie: {
    text: 'text-amber-300',
    capBg: 'bg-amber-500/[0.15]',
  },
  informatique: {
    text: 'text-violet-300',
    capBg: 'bg-violet-500/[0.16]',
  },
};

const EXAM_PALETTE: SubjectPalette = {
  text: 'text-red-300',
  capBg: 'bg-red-500/[0.20]',
};

const getSubjectPalette = (subject: string, isExam?: boolean): SubjectPalette => {
  if (isExam) return EXAM_PALETTE;
  const key = subject.toLowerCase();
  if (key.includes('ana')) return SUBJECT_PALETTES.analyse;
  if (key.includes('alg')) return SUBJECT_PALETTES['algèbre'];
  if (key.includes('phy')) return SUBJECT_PALETTES.physique;
  if (key.includes('méc') || key.includes('mec')) return SUBJECT_PALETTES['mécanique'];
  if (key.includes('méth') || key.includes('meth')) return SUBJECT_PALETTES['méthodologie'];
  if (key.includes('info')) return SUBJECT_PALETTES.informatique;
  return SUBJECT_PALETTES.analyse;
};


interface WeekViewProps {
  from: string;
  today: string;
  sessions: CalendarSession[];
  onOpenNewSession: (date: string) => void;
  onSelectSession: (session: CalendarSession) => void;
}

export const WeekView: React.FC<WeekViewProps> = ({ from, today, sessions, onOpenNewSession, onSelectSession }) => {
  const rawDays = Array.from({ length: 7 }, (_, index) => {
    const date = shiftDate(from, 'day', index);
    return { date, items: daySegments(sessions, date) };
  });
  let firstHour = 8;
  let lastHour = 18;
  for (const day of rawDays) {
    for (const item of day.items) {
      firstHour = Math.min(firstHour, Math.floor(timeInMinutes(item.startTime) / 60));
      lastHour = Math.max(lastHour, Math.ceil(timeInMinutes(item.endTime) / 60));
    }
  }
  const weekDays = rawDays.map(({ date, items }) => ({
    date,
    isToday: date === today,
    sessions: positionSessions(items, Math.ceil(30 * 60 / HOUR_HEIGHT)),
  }));
  const DAY_HOURS = Array.from({ length: lastHour - firstHour + 1 }, (_, i) => firstHour + i);
  const totalGridHeight = (lastHour - firstHour) * HOUR_HEIGHT;
  const timegridBody = (
    <div
      id="week-timegrid-scroll"
      className="flex-1 min-h-0 overflow-y-auto scrollbar-hide bg-[#050507]"
    >
      <div className="relative flex" style={{ height: `${totalGridHeight}px` }}>
        {/* Left Day-Hours Rail (Landing-Page Space Grotesk Numerals) */}
        <div className="w-[78px] sm:w-[86px] shrink-0 relative border-r border-white/[0.08] bg-[#050507] select-none">
          {DAY_HOURS.slice(0, -1).map((hour, idx) => (
            <div
              key={hour}
              style={{ top: `${idx * HOUR_HEIGHT}px`, height: `${HOUR_HEIGHT}px` }}
              className="absolute inset-x-0 flex items-start justify-center pt-3"
            >
              <span className="text-[13.5px] sm:text-[14.5px] font-space font-bold text-zinc-400 tabular-nums tracking-[-0.02em] whitespace-nowrap">
                {hour === 0 ? '12 AM' : hour < 12 ? `${hour} AM` : hour === 12 ? '12 PM' : `${hour - 12} PM`}
              </span>
            </div>
          ))}
        </div>

        {/* 7 Day Columns with Horizontal Hour Hairlines */}
        <div className="flex-1 relative grid grid-cols-7 divide-x divide-white/[0.08]">
          {/* Horizontal Hour Hairlines */}
          <div className="pointer-events-none absolute inset-0 z-0">
            {DAY_HOURS.slice(0, -1).map((hour, idx) => (
              <div
                key={hour}
                style={{ top: `${idx * HOUR_HEIGHT}px` }}
                className={`absolute inset-x-0 ${
                  idx === 0 ? '' : 'border-t border-white/[0.05]'
                }`}
              />
            ))}
          </div>

          {weekDays.map((day) => (
            <div
              key={day.date}
              className={`relative h-full ${
                day.isToday ? 'bg-[#09090d]/85' : 'bg-transparent'
              }`}
            >
              {day.sessions.length === 0 ? (
                <div className="absolute inset-0 p-2 flex flex-col">
                  <button
                    type="button"
                    onClick={() => onOpenNewSession(day.date)}
                    className="flex-1 flex flex-col items-center justify-center py-8 px-2 text-center border border-dashed border-white/[0.07] rounded-xl group hover:border-white/[0.18] hover:bg-white/[0.02] transition-all cursor-pointer"
                  >
                    <div className="w-10 h-10 rounded-xl bg-black border border-white/[0.08] flex items-center justify-center text-zinc-400 mb-2.5 group-hover:text-white group-hover:border-white/[0.18] transition-colors">
                      <Plus className="w-[18px] h-[18px]" aria-hidden="true" />
                    </div>
                    <span className="text-[13px] font-jakarta font-semibold text-zinc-400 group-hover:text-white transition-colors">
                      No classes
                    </span>
                  </button>
                </div>
              ) : (
                day.sessions.map(({ session: sess, lane, columns }) => {
                  const startMins = timeInMinutes(sess.startTime);
                  const endTime = sess.endTime;
                  const durMins = Math.max(1, timeInMinutes(endTime) - startMins);
                  const topPx = ((startMins - firstHour * 60) / 60) * HOUR_HEIGHT + 5;
                  const heightPx = Math.max(30, durMins / 60 * HOUR_HEIGHT - 10);
                  const width = 100 / columns;
                  const palette = getSubjectPalette(sess.subject, sess.isExam);
                  const openDetails = () => onSelectSession(sess);
                  const isCompactCard = heightPx < 160;

                  // Split Info Chamber: Colored Subject Cap + Room & Prof Top + Big Hours Bottom
                    const startLabel = formatClockHHMM(sess.startTime);
                    const endLabel = formatClockHHMM(endTime);
                    return (
                    <button
                      key={sess.id} aria-label={[sess.title, sess.subject, startLabel, endLabel].join(" ")} title={sess.title}
                      type="button"
                      onClick={openDetails}
                      style={{ left: 'calc(' + lane * width + '% + 4px)', width: 'calc(' + width + '% - 8px)', top: `${topPx}px`, height: `${heightPx}px` }}
                      className="absolute left-1.5 right-1.5 z-10 rounded-xl bg-[#050507] border border-white/[0.10] hover:border-white/[0.24] overflow-hidden flex flex-col text-left cursor-pointer transition-all shadow-[0_10px_28px_rgba(0,0,0,0.65)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30 group"
                    >
                      {heightPx < 135 || columns > 1 ? (
                        <div className={`flex h-full w-full flex-col justify-center px-1.5 gap-1 ${palette.capBg}`}>
                          <span className={`truncate text-sm font-bold ${palette.text}`}>{sess.subject}</span>
                          {heightPx >= 54 && <span className="truncate text-xs font-semibold">{sess.room || sess.title}</span>}
                          {heightPx >= 75 && <span className="truncate font-space text-[11px] tabular-nums">{startLabel.replace(/^0/, '')} – {endLabel.replace(/^0/, '')}</span>}
                        </div>
                      ) : <>
                      {/* Top Colored Subject Cap */}
                      <div
                        className={`px-3 py-2.5 flex items-center justify-between gap-1.5 ${palette.capBg}`}
                      >
                        <span className={`text-[16.5px] sm:text-[17.5px] font-jakarta font-extrabold tracking-tight leading-none truncate ${palette.text}`}>
                          {sess.subject}
                        </span>
                        {sess.isExam && (
                          <span className="text-[11.5px] font-space font-bold text-red-200 shrink-0">
                            {sess.coefficient ? 'C' + sess.coefficient : 'Exam'}
                          </span>
                        )}
                      </div>

                      {/* Obsidian Chamber: Room & Prof Top -> Divider -> Big Hours Bottom */}
                      <div className="flex-1 px-3 py-2.5 flex flex-col justify-between bg-[#050507] group-hover:bg-[#08080c] transition-colors min-w-0">
                        <div className="flex flex-col gap-0.5 min-w-0">
                          <span className="text-[14px] sm:text-[14.5px] font-jakarta font-bold text-white leading-tight truncate">
                            {sess.room || sess.title}
                          </span>
                          {sess.professor && (
                            <span className="text-[13px] sm:text-[13.5px] font-jakarta font-semibold text-zinc-200 leading-tight truncate">
                              {sess.professor}
                            </span>
                          )}
                        </div>

                        <div className="pt-2 border-t border-white/[0.08] flex flex-col min-w-0">
                          <span
                            className={`${
                              isCompactCard ? 'text-[16.5px] sm:text-[17.5px]' : 'text-[18px] sm:text-[19px]'
                            } font-space font-bold text-white leading-none tabular-nums tracking-[-0.025em] whitespace-nowrap`}
                          >
                            {startLabel}
                          </span>
                          <span className={`text-[13px] font-space font-semibold leading-none tabular-nums mt-1.5 whitespace-nowrap ${palette.text}`}>
                            to {endLabel}
                          </span>
                        </div>
                      </div>
                      </>}
                    </button>
                  );
                })
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );

    return (
      <div
        id="view-week"
        style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
        className="flex-1 min-h-0 flex flex-col font-jakarta"
      >
        {timegridBody}
      </div>
    );
};

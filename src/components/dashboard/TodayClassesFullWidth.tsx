import { memo } from 'react';
import { Calendar, ChevronRight, FileText, Paperclip } from 'lucide-react';
import { formatSessionKindLabel } from '@/lib/workspace/dates';
import type { SessionData, SessionDetailSection } from '../../types';

interface TodayClassesFullWidthProps {
  classes: SessionData[];
  onSelectSession: (session: SessionData, section?: SessionDetailSection) => void;
  onViewCalendar: () => void;
}

export const TodayClassesFullWidth = memo(({ classes, onSelectSession, onViewCalendar }: TodayClassesFullWidthProps) => {
  return (
    <section
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="w-full flex flex-col gap-4 font-jakarta"
    >
      {/* Section Title Outside Box (Matching Today's Focus & Today's Tasks) */}
      <div className="flex items-center justify-between gap-2 px-0.5">
        <h2 className="text-2xl sm:text-[26px] font-extrabold text-white tracking-[-0.025em] leading-tight whitespace-nowrap">
          Today&apos;s Schedule
        </h2>
      </div>

      {/* ========================================================================= */}
      {/* TODAY'S SCHEDULE - MINIMAL SLATS (Unified Details, Notes & Files Popup)   */}
      {/* ========================================================================= */}
      <div className="w-full bg-[#060609] border border-white/[0.08] rounded-2xl overflow-hidden shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] flex flex-col divide-y divide-white/[0.06]">
        {!classes.length && (
          <div className="py-12 sm:py-14 px-6 text-center flex flex-col items-center justify-center">
            <div className="w-14 h-14 rounded-2xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
              <Calendar className="w-6 h-6" aria-hidden="true" />
            </div>
            <h3 className="text-xl sm:text-2xl font-bold text-white mb-2.5 tracking-tight">
              No sessions today
            </h3>
            <p className="text-base sm:text-[17px] font-medium text-zinc-200 max-w-md mb-7 leading-relaxed">
              Your schedule is clear today. Plan a revision block or review upcoming classes.
            </p>
            <button
              type="button"
              onClick={onViewCalendar}
              className="px-7 py-3 rounded-full bg-white text-black text-[15px] sm:text-base font-bold hover:bg-zinc-200 transition-all shadow-md cursor-pointer inline-flex items-center gap-2 active:scale-95"
            >
              <span>Open Calendar</span>
              <ChevronRight className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        )}
        {classes.map((item) => {
          const isCurrent = item.status === 'current';
          const isPast = item.status === 'past';
          const notesCount = item.notes?.length ?? 0;
          const filesCount = item.filesCount ?? 0;
          const [startLabel, endLabel] = item.time.split('–').map((part) => part.trim());
          const liveLabel =
            item.type === 'university' ? 'NOW IN CLASS' : item.type === 'exam' ? 'NOW IN EXAM' : 'IN PROGRESS';

          return (
            <div
              key={item.id}
              onClick={() => onSelectSession(item, 'details')}
              className={`px-6 sm:px-7 py-6 sm:py-7 group transition-colors cursor-pointer flex items-center justify-between gap-3.5 sm:gap-4 ${
                isCurrent
                  ? 'bg-emerald-500/[0.06] hover:bg-emerald-500/[0.085]'
                  : 'hover:bg-white/[0.025]'
              }`}
            >
              {/* Left Column: Clean Stacked Times */}
              <div className="flex flex-col gap-1 shrink-0 min-w-[88px] sm:min-w-[98px] tabular-nums">
                <span className="text-[17px] sm:text-[18.5px] font-bold text-white tracking-tight whitespace-nowrap">
                  {startLabel}
                </span>
                <span className="text-[17px] sm:text-[18.5px] font-bold text-zinc-300 tracking-tight whitespace-nowrap">
                  {endLabel}
                </span>
              </div>

              {/* Center Column: Large Bold Title + Clear Notes & Files Tokens */}
              <div className="flex-1 flex flex-col gap-1.5 min-w-0 pr-1">
                <h3 className="text-xl sm:text-[22px] font-bold text-white tracking-tight group-hover:text-zinc-100 transition-colors truncate">
                  {item.title}
                </h3>

                <div className="flex items-center gap-2 text-[15px] sm:text-[15.5px] flex-wrap">
                  <span
                    className="font-bold shrink-0 whitespace-nowrap"
                    style={{ color: item.subjectColor ?? '#38bdf8' }}
                  >
                    {formatSessionKindLabel(item.type)}
                  </span>

                  {notesCount > 0 && (
                    <>
                      <span className="text-zinc-500 shrink-0" aria-hidden="true">•</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectSession(item, 'notes');
                        }}
                        className="inline-flex items-center gap-1.5 px-1.5 py-0.5 -my-0.5 rounded-md hover:bg-white/[0.06] text-white hover:text-amber-300 font-semibold transition-colors cursor-pointer group/note whitespace-nowrap"
                        title="Open session notes"
                      >
                        <FileText
                          className="w-[14px] h-[14px] text-amber-400 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="tracking-normal">
                          {notesCount === 1 ? '1 Note' : `${notesCount} Notes`}
                        </span>
                      </button>
                    </>
                  )}

                  {filesCount > 0 && (
                    <>
                      <span className="text-zinc-500 shrink-0" aria-hidden="true">•</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectSession(item, 'files');
                        }}
                        className="inline-flex items-center gap-1.5 px-1.5 py-0.5 -my-0.5 rounded-md hover:bg-white/[0.06] text-white hover:text-cyan-300 font-semibold transition-colors cursor-pointer group/file whitespace-nowrap"
                        title="Open attached files"
                      >
                        <Paperclip
                          className="w-3.5 h-3.5 text-cyan-400 shrink-0"
                          aria-hidden="true"
                        />
                        <span className="tracking-normal">
                          {filesCount === 1 ? '1 File' : `${filesCount} Files`}
                        </span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Right Column: Prominent Status & Unified Details Action */}
              <div className="flex flex-col items-end justify-center shrink-0 min-w-[100px] sm:min-w-[116px] text-right gap-1">
                {isCurrent ? (
                  <>
                    <span className="text-[13px] sm:text-sm font-extrabold text-emerald-400 uppercase tracking-wider whitespace-nowrap">
                      {liveLabel}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectSession(item, 'details');
                      }}
                      className="text-[15px] sm:text-base font-extrabold text-emerald-400 flex items-center gap-1 group-hover:translate-x-0.5 transition-transform cursor-pointer"
                    >
                      <span>Details</span>
                      <ChevronRight className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </>
                ) : isPast ? (
                  <>
                    <span className="text-[13px] sm:text-sm font-bold text-zinc-400 uppercase tracking-wider whitespace-nowrap">
                      COMPLETED
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectSession(item, 'details');
                      }}
                      className="text-[15px] sm:text-base font-bold text-zinc-300 group-hover:text-white flex items-center gap-1 group-hover:translate-x-0.5 transition-[color,transform] cursor-pointer"
                    >
                      <span>Details</span>
                      <ChevronRight className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </>
                ) : (
                  <>
                    <span
                      className="text-[13px] sm:text-sm font-extrabold uppercase tracking-wider tabular-nums whitespace-nowrap"
                      style={{ color: item.subjectColor ?? '#38bdf8' }}
                    >
                      {item.startsIn ?? 'UPCOMING'}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectSession(item, 'details');
                      }}
                      className="text-[15px] sm:text-base font-bold flex items-center gap-1 group-hover:translate-x-0.5 transition-transform cursor-pointer"
                      style={{ color: item.subjectColor ?? '#38bdf8' }}
                    >
                      <span>Details</span>
                      <ChevronRight className="w-4 h-4" aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
});

TodayClassesFullWidth.displayName = 'TodayClassesFullWidth';

import { memo } from 'react';
import { ChevronRight } from 'lucide-react';
import type { SessionData } from '../../types';

interface TodayClassesFullWidthProps {
  classes: SessionData[];
  onSelectSession: (session: SessionData) => void;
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
          {!classes.length && <button type="button" onClick={onViewCalendar}
            className="w-full p-8 text-center text-sm text-zinc-400 hover:text-white">
            No classes today · View calendar
          </button>}
        {classes.map((item) => {
            const isCurrent = item.status === 'current';
            const isPast = item.status === 'past';

            return (
              <div
                key={item.id}
                onClick={() => onSelectSession(item)}
                className={`px-6 sm:px-7 py-6 sm:py-7 group transition-colors cursor-pointer flex items-center justify-between gap-3.5 sm:gap-4 ${
                  isCurrent
                    ? 'bg-emerald-500/[0.06] hover:bg-emerald-500/[0.085]'
                    : 'hover:bg-white/[0.025]'
                }`}
              >
                {/* Left Column: Clean Stacked Times */}
                <div className="flex flex-col gap-1 shrink-0 min-w-[84px] sm:min-w-[92px] tabular-nums">
                  <span className="text-base sm:text-[17px] font-bold text-white tracking-tight whitespace-nowrap">
                    {item.time.split('–')[0]?.trim()}
                  </span>
                  <span className="text-base sm:text-[17px] font-bold text-zinc-400 tracking-tight whitespace-nowrap">
                    {item.time.split('–')[1]?.trim()}
                  </span>
                </div>

                {/* Center Column: Large Bold Title + Clear Notes & Files Tokens */}
                <div className="flex-1 flex flex-col gap-1.5 min-w-0 pr-1">
                  <h3 className="text-lg sm:text-[20px] font-bold text-white tracking-tight group-hover:text-zinc-100 transition-colors truncate">
                    {item.title}
                  </h3>

                  <div className="flex items-center gap-1.5 sm:gap-2 text-[13.5px] sm:text-[14px] flex-wrap">
                    <span
                      className="font-bold shrink-0 whitespace-nowrap"
                      style={{ color: item.subjectColor }}
                    >
                      {item.type === 'university' ? 'Class' : item.type === 'revision' ? 'Revision' : 'Exam'}
                    </span>

                  </div>
                </div>

                {/* Right Column: Prominent Status & Unified Details Action */}
                <div className="flex flex-col items-end justify-center shrink-0 min-w-[96px] sm:min-w-[108px] text-right gap-1">
                  {isCurrent ? (
                    <>
                      <span className="text-xs sm:text-[13px] font-extrabold text-emerald-400 uppercase tracking-wider">
                        NOW IN CLASS
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectSession(item);
                        }}
                        className="text-sm sm:text-[15px] font-extrabold text-emerald-400 flex items-center gap-1 group-hover:translate-x-0.5 transition-transform cursor-pointer"
                      >
                        <span>Details</span>
                        <ChevronRight className="w-4 h-4" aria-hidden="true" />
                      </button>
                    </>
                  ) : isPast ? (
                    <>
                      <span className="text-xs sm:text-[13px] font-bold text-zinc-500 uppercase tracking-wider">
                        COMPLETED
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectSession(item);
                        }}
                        className="text-sm sm:text-[15px] font-bold text-zinc-400 group-hover:text-white flex items-center gap-1 group-hover:translate-x-0.5 transition-[color,transform] cursor-pointer"
                      >
                        <span>Details</span>
                        <ChevronRight className="w-4 h-4" aria-hidden="true" />
                      </button>
                    </>
                  ) : (
                    <>
                      <span
                        className="text-xs sm:text-[13px] font-extrabold uppercase tracking-wider"
                        style={{ color: item.subjectColor }}
                      >
                        {item.room || item.subject}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectSession(item);
                        }}
                        className="text-sm sm:text-[15px] font-bold flex items-center gap-1 group-hover:translate-x-0.5 transition-transform cursor-pointer"
                        style={{ color: item.subjectColor }}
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

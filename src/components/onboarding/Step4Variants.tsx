import React from 'react';
import {
  Check,
  Calendar,
  Brain,
} from 'lucide-react';
import type { Step4ConfigState } from './onboardingData';

interface Step4VariantsProps {
  config: Step4ConfigState;
  onChange: (next: Step4ConfigState) => void;
  isAura: boolean;
  renderHeading: (lead: string, goldWord: string) => React.ReactNode;
  renderSurface: (children: React.ReactNode) => React.ReactNode;
}

export const Step4Variants: React.FC<Step4VariantsProps> = ({
  config,
  onChange,
  isAura,
  renderHeading,
  renderSurface,
}) => {
  const toggleModule = (view: Step4ConfigState['defaultView']) => {
    onChange({...config, defaultView:config.defaultView === view ? 'dashboard' : view});
  };

  return (
    <>
      {/* Heading & 1-line Subtitle */}
      <div className={`space-y-3.5 ${isAura ? 'text-center' : ''}`}>
        {renderHeading('Tune your', 'workspace.')}
        <p
          className={`text-lg sm:text-xl text-zinc-400 leading-relaxed ${
            isAura ? 'mx-auto max-w-[46ch]' : 'max-w-[52ch]'
          }`}
        >
          Choose a page to open after setup, or leave both off to open your dashboard.
        </p>
      </div>

      {/* Auto-Build Divided Rows (Matching Steps 2 & 3 Scale & Polish) */}
      {renderSurface(
        <div className="bg-black divide-y divide-white/[0.08]">
          {(
            [
              {
                key: 'calendar',
                label: 'Revision Calendar',
                sub: 'Open your schedule and plan your study blocks',
                icon: <Calendar className="w-6 h-6 sm:w-[26px] sm:h-[26px] text-cyan-400 shrink-0" />,
              },
              {
                key: 'flashcards',
                label: 'Formula Flashcards',
                sub: 'Review your flashcards',
                icon: <Brain className="w-6 h-6 sm:w-[26px] sm:h-[26px] text-purple-400 shrink-0" />,
              },
            ] as {
              key: Step4ConfigState['defaultView'];
              label: string;
              sub: string;
              icon: React.ReactNode;
            }[]
          ).map((mod) => {
            const active = config.defaultView === mod.key;
            return (
              <button
                key={mod.key}
                type="button"
                onClick={() => toggleModule(mod.key)}
                aria-pressed={active}
                className="group w-full min-h-[90px] sm:min-h-[100px] px-6 sm:px-8 py-5 sm:py-6 flex items-center justify-between gap-4 sm:gap-5 text-left hover:bg-white/[0.03] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/40"
              >
                <div className="flex items-center gap-4 sm:gap-5 min-w-0">
                  <div className="w-[52px] h-[52px] sm:w-14 sm:h-14 rounded-2xl bg-[#09090b] border border-white/[0.1] flex items-center justify-center shrink-0 shadow-inner">
                    {mod.icon}
                  </div>
                  <div className="min-w-0 space-y-1">
                    <div className="text-lg sm:text-[19px] font-bold text-white tracking-tight leading-snug truncate">
                      {mod.label}
                    </div>
                    <div className="text-sm sm:text-[15px] text-zinc-400 font-normal leading-snug truncate">
                      {mod.sub}
                    </div>
                  </div>
                </div>

                <span
                  className={`min-h-[42px] sm:min-h-[44px] px-5 sm:px-6 py-2 rounded-full text-sm font-bold inline-flex items-center gap-2 shrink-0 border transition-all duration-200 ${
                    active
                      ? 'bg-[#0a1510] group-hover:bg-[#0e2018] border-emerald-500/40 group-hover:border-emerald-400/60 text-emerald-400 shadow-[inset_0_1px_0_rgba(52,211,153,0.18),0_2px_12px_rgba(0,0,0,0.6)]'
                      : 'bg-[#0a0a0d] group-hover:bg-[#141418] border-white/15 group-hover:border-white/30 text-zinc-400 group-hover:text-white'
                  }`}
                >
                  {active && <Check className="w-4 h-4 text-emerald-400 shrink-0" />}
                  <span>{active ? 'On' : 'Off'}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
};

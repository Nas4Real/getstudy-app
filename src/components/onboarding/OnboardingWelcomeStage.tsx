import React from 'react';
import { m, AnimatePresence } from 'framer-motion';
import { ArrowRight } from 'lucide-react';
import type { WelcomeLoaderVariant } from './onboardingData';

const BrandStarSvg: React.FC<{ className?: string }> = ({ className = 'w-6 h-6' }) => (
  <svg viewBox="0 0 24 24" className={`${className} fill-current shrink-0`} aria-hidden="true">
    <path d="M12 2C12 7.5 16.5 12 22 12C16.5 12 12 16.5 12 22C12 16.5 7.5 12 2 12C7.5 12 12 7.5 12 2Z" />
  </svg>
);

export interface OnboardingWelcomeStageProps {
  loaderVariant: WelcomeLoaderVariant;
  isWelcomeDirect: boolean;
  loadPercent: number;
  prefersReducedMotion: boolean;
  onContinue: () => void;
}

export const OnboardingWelcomeStage: React.FC<OnboardingWelcomeStageProps> = ({
  loaderVariant,
  isWelcomeDirect,
  loadPercent,
  prefersReducedMotion,
  onContinue,
}) => (
  <m.div
    initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 14 }}
    animate={{ opacity: 1, y: 0 }}
    exit={
      prefersReducedMotion
        ? { opacity: 0 }
        : { opacity: 0, y: -14, filter: 'blur(6px)' }
    }
    transition={{ duration: 0.38, ease: [0.16, 1, 0.3, 1] }}
    className="w-full max-w-4xl mx-auto py-12 sm:py-20 px-4 text-center relative select-none"
  >
    <div className="relative space-y-9 sm:space-y-12">
      <div className="absolute -top-36 left-1/2 -translate-x-1/2 w-[920px] h-[340px] rounded-full blur-3xl pointer-events-none bg-[#facc15]/[0.09]" />

      <div className="relative z-10 flex items-center justify-center">
        <div className="w-14 h-14 rounded-full border border-yellow-400/35 bg-yellow-400/[0.07] shadow-[0_0_32px_rgba(250,204,21,0.2)] flex items-center justify-center">
          <BrandStarSvg className="w-6 h-6 text-[#facc15]" />
        </div>
      </div>

      <div className="relative z-10 space-y-5 max-w-3xl mx-auto">
        <h2 className="text-4xl sm:text-6xl md:text-7xl font-extrabold text-white tracking-tight leading-[1.06]">
          Begin your highest
          <span className="block sm:inline font-serif italic font-normal text-[#facc15] sm:ml-4">
            standard of study.
          </span>
        </h2>

        <p className="text-lg sm:text-2xl text-zinc-300 max-w-xl mx-auto leading-relaxed text-balance font-normal">
          A quiet space to think clearly, stay in flow, and do your best work.
        </p>
      </div>

      <div className="relative z-10 pt-6 w-full max-w-sm sm:max-w-md mx-auto flex flex-col items-center">
        {loaderVariant === 'telemetry' && (
          <div className="w-full flex flex-col items-center gap-3.5">
            <div className="relative w-full">
              <div className="absolute -inset-x-3 -top-1.5 -bottom-1.5 bg-[#facc15]/[0.08] blur-xl rounded-full pointer-events-none" />
              <div className="relative h-[3px] w-full rounded-full bg-white/[0.08] overflow-hidden shadow-[inset_0_1px_1px_rgba(0,0,0,0.9)]">
                {isWelcomeDirect ? (
                  <m.div
                    initial={{ x: '-100%' }}
                    animate={{ x: '100%' }}
                    transition={{ repeat: Infinity, duration: 2.2, ease: [0.16, 1, 0.3, 1] }}
                    className="w-1/2 h-full rounded-full bg-gradient-to-r from-transparent via-[#facc15] to-white shadow-[0_0_18px_rgba(250,204,21,0.85)]"
                  />
                ) : (
                  <m.div
                    initial={{ width: '0%' }}
                    animate={{ width: '100%' }}
                    transition={{ duration: 3.0, ease: [0.16, 1, 0.3, 1] }}
                    className="h-full rounded-full bg-gradient-to-r from-[#facc15]/30 via-[#facc15] to-white shadow-[0_0_18px_rgba(250,204,21,0.85)]"
                  />
                )}
              </div>
            </div>

            <div className="w-full flex items-center justify-between text-xs sm:text-[13px] font-mono tracking-wider px-0.5">
              <span className="text-zinc-400 uppercase tracking-[0.22em] font-medium flex items-center gap-2">
                <span className="w-1.5 h-1.5 rounded-full bg-[#facc15] animate-pulse" />
                Preparing your workspace
              </span>
              <span className="text-[#facc15] font-bold tabular-nums">
                {isWelcomeDirect ? '100%' : `${loadPercent}%`}
              </span>
            </div>
          </div>
        )}

        {loaderVariant === 'editorial' && (
          <div className="w-full flex flex-col items-center gap-4">
            <div className="relative w-full max-w-xs sm:max-w-sm md:max-w-md">
              <div className="relative h-[2px] w-full rounded-full bg-white/[0.08] overflow-hidden">
                <m.div
                  initial={{ left: '-50%' }}
                  animate={{ left: '100%' }}
                  transition={{ repeat: Infinity, duration: 2.2, ease: [0.35, 0.05, 0.25, 1] }}
                  className="absolute inset-y-0 w-1/2 rounded-full bg-gradient-to-r from-transparent via-[#facc15] to-transparent shadow-[0_0_16px_rgba(250,204,21,0.85)]"
                />
              </div>
            </div>

            <div className="flex items-center gap-2.5 sm:gap-3 text-sm sm:text-base font-jakarta tracking-wide">
              <span className="font-semibold text-white/90">Preparing your workspace</span>
              <span className="text-[#facc15]/80 text-xs select-none">✦</span>
              <span className="font-serif italic font-normal text-[#facc15] text-xl sm:text-2xl tracking-tight drop-shadow-[0_0_8px_rgba(250,204,21,0.25)]">
                calibrating focus
              </span>
            </div>
          </div>
        )}

        {loaderVariant === 'constellation' && (
          <div className="w-full flex flex-col items-center gap-4">
            <div className="grid grid-cols-3 gap-2.5 w-72 sm:w-80">
              {[0, 1, 2].map((idx) => {
                const isFilled = isWelcomeDirect || loadPercent >= (idx + 1) * 33;
                const isActive = !isWelcomeDirect && loadPercent >= idx * 33 && loadPercent < (idx + 1) * 33;
                return (
                  <div
                    key={idx}
                    className="relative h-[2.5px] rounded-full bg-white/[0.08] overflow-hidden shadow-[inset_0_1px_1px_rgba(0,0,0,0.8)]"
                  >
                    {isFilled ? (
                      <div className="h-full w-full rounded-full bg-gradient-to-r from-[#facc15]/60 to-[#facc15] shadow-[0_0_10px_rgba(250,204,21,0.7)]" />
                    ) : isActive ? (
                      <m.div
                        animate={{ opacity: [0.4, 1, 0.4] }}
                        transition={{ repeat: Infinity, duration: 0.9 }}
                        className="h-full w-full rounded-full bg-[#facc15]"
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="h-5 flex items-center justify-center">
              <AnimatePresence mode="wait">
                <m.p
                  key={isWelcomeDirect ? 'ready' : Math.floor(loadPercent / 34)}
                  initial={{ opacity: 0, y: 3 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -3 }}
                  transition={{ duration: 0.18 }}
                  className="text-xs sm:text-[13px] font-mono uppercase tracking-[0.2em] text-zinc-300 font-medium"
                >
                  {isWelcomeDirect
                    ? 'Workspace ready · Synchronized'
                    : loadPercent < 34
                    ? 'Preparing setup...'
                    : loadPercent < 68
                    ? 'Opening your workspace...'
                    : 'Finalizing workspace...'}
                </m.p>
              </AnimatePresence>
            </div>
          </div>
        )}
      </div>

      <div className="relative z-10 pt-2">
        <button
          type="button"
          onClick={onContinue}
          className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[0.04] hover:bg-white/[0.09] px-5 py-2.5 text-sm font-semibold text-zinc-200 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#facc15]"
        >
          <span>Continue now</span>
          <ArrowRight className="w-4 h-4" />
        </button>
      </div>
    </div>
  </m.div>
);

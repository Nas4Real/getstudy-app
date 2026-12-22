import React, { useEffect, useState, useCallback } from 'react';
import { LazyMotion, MotionConfig, domAnimation, m, AnimatePresence, useReducedMotion } from 'framer-motion';
import { ArrowRight, RotateCcw } from 'lucide-react';

interface SplashViewProps {
  onEnterApp: () => void;
  onNavigateLanding?: () => void;
  autoContinue?: boolean;
}

const BOOT_DURATION_MS = 2200;

const BOOT_STAGES: { threshold: number; label: string }[] = [
  { threshold: 0, label: 'Initializing workspace' },
  { threshold: 34, label: 'Preparing your view' },
  { threshold: 68, label: 'Opening GetStudy' },
  { threshold: 100, label: 'Workspace ready' },
];

const getStageLabel = (progress: number): string => {
  let label = BOOT_STAGES[0].label;
  for (const stage of BOOT_STAGES) {
    if (progress >= stage.threshold) {
      label = stage.label;
    }
  }
  return label;
};

const BrandStarMark: React.FC<{ className?: string }> = ({
  className = 'w-6 h-6 text-[#facc15]',
}) => (
  <svg viewBox="0 0 24 24" className={`${className} fill-current shrink-0`} aria-hidden="true">
    <path d="M12 2C12 7.5 16.5 12 22 12C16.5 12 12 16.5 12 22C12 16.5 7.5 12 2 12C7.5 12 12 7.5 12 2Z" />
  </svg>
);

export const SplashView: React.FC<SplashViewProps> = ({
  onEnterApp,
  onNavigateLanding,
  autoContinue = false,
}) => {
  const prefersReducedMotion = useReducedMotion();
  const [runKey, setRunKey] = useState(0);
  const [progress, setProgress] = useState(() => (prefersReducedMotion ? 100 : 0));

  const isReady = progress >= 100;

  const handleReplay = useCallback(() => {
    setProgress(prefersReducedMotion ? 100 : 0);
    setRunKey((prev) => prev + 1);
  }, [prefersReducedMotion]);

  useEffect(() => {
    if (prefersReducedMotion) {
      return;
    }

    let frameId = 0;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsed = now - startTime;
      const raw = Math.min(1, elapsed / BOOT_DURATION_MS);
      // Exponential ease-out curve for crisp, instrument-calibrated finish
      const eased = raw === 1 ? 1 : 1 - Math.pow(2, -8 * raw);
      const nextValue = Math.min(100, Math.round(eased * 100));
      setProgress(nextValue);

      if (raw < 1) {
        frameId = requestAnimationFrame(tick);
      } else {
        setProgress(100);
      }
    };

    frameId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frameId);
  }, [runKey, prefersReducedMotion]);

  useEffect(() => {
    if (!autoContinue || !isReady) return;
    const timer = window.setTimeout(() => {
      onEnterApp();
    }, 520);
    return () => window.clearTimeout(timer);
  }, [autoContinue, isReady, onEnterApp]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Enter' && isReady) {
        event.preventDefault();
        onEnterApp();
      } else if (event.key.toLowerCase() === 'r') {
        event.preventDefault();
        handleReplay();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isReady, onEnterApp, handleReplay]);

  const stageLabel = getStageLabel(progress);

  return (
    <MotionConfig reducedMotion="user">
      <LazyMotion features={domAnimation} strict>
        <div
          id="view-splash"
          className="min-h-[100dvh] w-full bg-black text-white relative overflow-hidden flex flex-col justify-between px-6 sm:px-10 py-6 sm:py-8 font-jakarta select-none selection:bg-white selection:text-black"
        >
      {/* Precision Observatory Geometric Calibration Rings (1px Hairlines) */}
      <div
        className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden"
        aria-hidden="true"
      >
        <svg
          viewBox="0 0 680 680"
          className="w-[540px] h-[540px] sm:w-[680px] sm:h-[680px] text-white"
          fill="none"
        >
          <circle
            cx="340"
            cy="340"
            r="176"
            stroke="currentColor"
            strokeOpacity="0.06"
            strokeWidth="1"
          />
          <circle
            cx="340"
            cy="340"
            r="268"
            stroke="currentColor"
            strokeOpacity="0.04"
            strokeWidth="1"
            strokeDasharray="2 6"
          />
          {/* Cardinal Calibration Ticks */}
          <line x1="340" y1="62" x2="340" y2="78" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1" />
          <line x1="340" y1="602" x2="340" y2="618" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1" />
          <line x1="62" y1="340" x2="78" y2="340" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1" />
          <line x1="602" y1="340" x2="618" y2="340" stroke="currentColor" strokeOpacity="0.16" strokeWidth="1" />
        </svg>
      </div>

      {/* Top Minimal Utility Bar */}
      <header className="relative z-10 w-full flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs font-mono text-zinc-500 tracking-[0.04em]">
          <span
            className={`w-1.5 h-1.5 rounded-full transition-colors duration-300 ${
              isReady ? 'bg-emerald-400' : 'bg-[#facc15]'
            }`}
          />
          <span>{isReady ? 'ONLINE' : 'BOOTING'}</span>
        </div>

        <div className="flex items-center gap-1">
          {onNavigateLanding && (
            <button
              type="button"
              onClick={onNavigateLanding}
              className="min-h-[44px] px-3.5 rounded-full text-[13px] font-medium text-zinc-400 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
            >
              Overview
            </button>
          )}
          <button
            type="button"
            onClick={onEnterApp}
            className="min-h-[44px] px-3.5 rounded-full text-[13px] font-semibold text-zinc-300 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
          >
            Skip
          </button>
        </div>
      </header>

      {/* Center Brand & Calibration Focal Stage */}
      <main className="relative z-10 flex-1 flex flex-col items-center justify-center py-8">
        <div key={runKey} className="w-full max-w-md flex flex-col items-center text-center">
          {/* Brand Emblem Housing */}
          <m.div
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
            className="w-16 h-16 rounded-2xl bg-[#09090b] border border-[#27272a] flex items-center justify-center mb-7"
          >
            <m.div
              initial={prefersReducedMotion ? { rotate: 0 } : { rotate: -35, scale: 0.85 }}
              animate={{ rotate: 0, scale: 1 }}
              transition={{ duration: 0.65, ease: [0.16, 1, 0.3, 1] }}
            >
              <BrandStarMark className="w-7 h-7 text-[#facc15]" />
            </m.div>
          </m.div>

          {/* Wordmark */}
          <m.h1
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, delay: 0.08, ease: [0.16, 1, 0.3, 1] }}
            className="text-[42px] sm:text-[54px] font-jakarta font-extrabold tracking-[-0.035em] leading-none text-white"
          >
            GetStudy
          </m.h1>

          {/* Calm Subtitle */}
          <m.p
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.45, delay: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className="mt-3.5 text-[15px] sm:text-[16px] text-zinc-400 font-normal tracking-[-0.01em] max-w-xs"
          >
            Your academic cockpit for rigorous STEM study.
          </m.p>

          {/* Instrument Progress Rail */}
          <m.div
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.35, delay: 0.22 }}
            className="mt-10 w-full max-w-[280px] flex flex-col gap-3"
          >
            <div
              role="progressbar"
              aria-label="Workspace loading progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress}
              className="h-[2px] w-full rounded-full bg-[#1f1f22] overflow-hidden"
            >
              <div
                style={{ width: `${progress}%` }}
                className={`h-full rounded-full transition-[background-color] duration-300 ${
                  isReady ? 'bg-[#facc15]' : 'bg-white'
                }`}
              />
            </div>

            <div className="flex items-center justify-between gap-3 text-[12px] font-mono tracking-[0.04em]">
              <AnimatePresence mode="wait" initial={false}>
                <m.span
                  key={stageLabel}
                  initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 3 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: -3 }}
                  transition={{ duration: 0.16 }}
                  className={isReady ? 'text-zinc-200' : 'text-zinc-500'}
                >
                  {stageLabel}
                </m.span>
              </AnimatePresence>

              <span className="font-semibold text-zinc-300 tabular-nums shrink-0">
                {String(progress).padStart(2, '0')}%
              </span>
            </div>
          </m.div>

          {/* Ready Action Controls (Fixed height container avoids vertical jump) */}
          <div className="mt-9 min-h-[48px] flex items-center justify-center">
            <AnimatePresence>
              {isReady && (
                <m.div
                  initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 4 }}
                  transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
                  className="flex items-center gap-2.5"
                >
                  <button
                    type="button"
                    onClick={onEnterApp}
                    className="group min-h-[44px] px-6 rounded-full bg-white hover:bg-zinc-200 active:scale-[0.98] text-black text-[14px] font-bold tracking-[-0.01em] inline-flex items-center gap-2 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                  >
                    <span>Enter Workspace</span>
                    <ArrowRight
                      className="w-4 h-4 transition-transform duration-150 group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </button>

                  <button
                    type="button"
                    onClick={handleReplay}
                    aria-label="Replay splash animation"
                    className="min-h-[44px] px-4 rounded-full bg-[#121214] hover:bg-[#18181b] border border-[#27272a] hover:border-zinc-600 text-zinc-300 hover:text-white text-[13px] font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/60"
                  >
                    <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Replay</span>
                  </button>
                </m.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </main>

      {/* Quiet Bottom Status Line */}
      <footer className="relative z-10 w-full flex items-center justify-between gap-4 text-[11.5px] font-mono text-zinc-600 tracking-[0.04em]">
        <span>GETSTUDY · V2.4</span>
        <span className="hidden sm:inline">
          {isReady ? 'ENTER TO CONTINUE · R TO REPLAY' : 'CALIBRATING ENVIRONMENT'}
        </span>
      </footer>
        </div>
      </LazyMotion>
    </MotionConfig>
  );
};

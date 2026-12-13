import { useSetupFiles } from './useSetupFiles';
import React, { useState, useRef, useEffect, useCallback } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import {
  Upload,
  Check,
  ArrowRight,
  ArrowLeft,
  Loader2,
  Plus,
} from 'lucide-react';
import {
  PLAN_CONFIGS,
  parseOnboardingVariantFromUrl,
  parseOnboardingStepFromUrl,
  parseWelcomeLoaderFromUrl,
  DEFAULT_STEP4_CONFIG,
  parseStep4VariantFromUrl,
  type WelcomeLoaderVariant,
  type OnboardingVariant,
  type OnboardingStep,
  type PlanTierId,
  type BillingCycleId,
  type CalendarProviderId,
  type Step4ConfigState,
} from './onboardingData';
import { Step4Variants } from './Step4Variants';
import { UploadedFilesList } from './UploadedFilesList';


interface OnboardingViewProps {
  initialUserName?: string;
  ownerId: string;
  onComplete: (view: Step4ConfigState['defaultView']) => void;
  onSkipToDashboard: () => void;
}

const BrandStarSvg: React.FC<{ className?: string }> = ({
  className = 'w-4 h-4 text-[#facc15]',
}) => (
  <svg viewBox="0 0 24 24" className={`${className} fill-current shrink-0`} aria-hidden="true">
    <path d="M12 2C12 7.5 16.5 12 22 12C16.5 12 12 16.5 12 22C12 16.5 7.5 12 2 12C7.5 12 12 7.5 12 2Z" />
  </svg>
);

const PillarCornerNotch: React.FC<{
  tone: 'emerald' | 'gold';
  label: string;
  billingCycle: BillingCycleId;
  reducedMotion: boolean;
}> = ({ tone, label, billingCycle, reducedMotion }) => {
  const isGold = tone === 'gold';
  const patternId = isGold ? 'ob-hatch-pro-gold' : 'ob-hatch-starter-emerald';

  return (
    <div className="absolute -top-[1px] -right-[1px] z-20 pointer-events-none" aria-hidden="true">
      <svg
        width="200"
        height="52"
        viewBox="0 0 200 52"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="block"
      >
        <defs>
          <pattern
            id={patternId}
            width={isGold ? '6' : '7'}
            height={isGold ? '6' : '7'}
            patternTransform="rotate(45 0 0)"
            patternUnits="userSpaceOnUse"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2={isGold ? '6' : '7'}
              stroke={isGold ? 'rgba(161, 98, 7, 0.22)' : 'rgba(4, 120, 87, 0.14)'}
              strokeWidth="0.8"
            />
          </pattern>
        </defs>
        <path
          d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46 L 200 0 Z"
          fill={isGold ? '#facc15' : '#34d399'}
        />
        <path
          d="M 0 0 C 16 0 20 12 22 22 C 24 33 32 46 48 46 L 200 46 L 200 0 Z"
          fill={`url(#${patternId})`}
        />
      </svg>
      <div className="absolute top-[11px] right-[18px] flex items-center gap-2 text-black font-black text-base sm:text-[17px] font-jakarta tracking-tight">
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={`${tone}-${billingCycle}`}
            initial={reducedMotion ? { opacity: 1 } : { opacity: 0, y: 3 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reducedMotion ? { opacity: 1 } : { opacity: 0, y: -3 }}
            transition={{ duration: 0.18 }}
          >
            {label}
          </motion.span>
        </AnimatePresence>
        <BrandStarSvg className="w-[17px] h-[17px] text-black" />
      </div>
    </div>
  );
};

const GoogleCalendarIcon: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <svg viewBox="0 0 24 24" className={`${className} shrink-0`} aria-hidden="true">
    <path d="M7 7H17V17H7Z" fill="#FFFFFF" />
    <path d="M6.5 3H17V7H7V17H3V6.5C3 4.57 4.57 3 6.5 3Z" fill="#4285F4" />
    <path d="M17 3H17.5C19.43 3 21 4.57 21 6.5V7H17V3Z" fill="#1967D2" />
    <path d="M17 7H21V17H17V7Z" fill="#FBBC04" />
    <path d="M3 17H7V21H6.5C4.57 21 3 19.43 3 17.5V17Z" fill="#188038" />
    <path d="M7 17H17V21H7V17Z" fill="#34A853" />
    <path d="M17 17H21L17 21V17Z" fill="#EA4335" />
    <path
      d="M8.6 10C9 9.4 9.6 9.2 10.3 9.2C11.2 9.2 11.8 9.7 11.8 10.4C11.8 11.1 11.2 11.6 10.2 11.7C11.3 11.8 11.9 12.3 11.9 13.2C11.9 14.1 11.2 14.7 10.2 14.7C9.4 14.7 8.8 14.4 8.5 13.9"
      fill="none"
      stroke="#1A73E8"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M13.4 10.3L14.7 9.3V14.6"
      fill="none"
      stroke="#1A73E8"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const OutlookIcon: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <svg viewBox="0 0 24 24" className={`${className} shrink-0`} aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="3" fill="none" stroke="#60a5fa" strokeWidth="1.7" />
    <path
      d="M3.5 7.5L12 13l8.5-5.5"
      fill="none"
      stroke="#60a5fa"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const AppleIcon: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <svg viewBox="0 0 24 24" className={`${className} shrink-0 text-zinc-100`} aria-hidden="true">
    <path
      fill="currentColor"
      d="M16.7 12.7c0-2.1 1.7-3.1 1.8-3.2-1-1.4-2.5-1.6-3-1.7-1.3-.1-2.5.8-3.1.8-.7 0-1.7-.8-2.8-.7-1.4 0-2.7.8-3.4 2.1-1.5 2.5-.4 6.2 1 8.3.7 1 1.5 2.1 2.6 2.1 1 0 1.4-.7 2.7-.7 1.2 0 1.6.7 2.7.7 1.1 0 1.8-1 2.5-2 .8-1.1 1.1-2.2 1.1-2.3-.1 0-2.1-.8-2.1-3.4zM14.6 6.6c.6-.7 1-1.7.9-2.6-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.6 1 .1 1.9-.5 2.5-1.3z"
    />
  </svg>
);

const NotionIcon: React.FC<{ className?: string }> = ({ className = 'w-5 h-5' }) => (
  <svg viewBox="0 0 24 24" className={`${className} shrink-0`} aria-hidden="true">
    <rect x="3" y="3" width="18" height="18" rx="3.5" fill="#ffffff" />
    <path d="M8.2 16.6V7.4h2l4 6.1V7.4H16v9.2h-1.9l-4.1-6.2v6.2H8.2z" fill="#09090b" />
  </svg>
);

const IntegrationTooltipIcon: React.FC<{
  label: string;
  align?: 'center' | 'end';
  children: React.ReactNode;
}> = ({ label, align = 'center', children }) => (
  <span
    tabIndex={0}
    aria-label={label}
    className="group/tip relative inline-flex items-center justify-center rounded-md transition-transform duration-150 ease-out hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#facc15]/60"
  >
    {children}
    <span
      role="tooltip"
      className={`pointer-events-none absolute bottom-full mb-2.5 z-30 px-2.5 py-1 rounded-lg bg-[#121216] border border-white/[0.13] text-xs font-semibold text-white whitespace-nowrap tracking-tight opacity-0 translate-y-1 scale-95 group-hover/tip:opacity-100 group-hover/tip:translate-y-0 group-hover/tip:scale-100 group-focus-visible/tip:opacity-100 group-focus-visible/tip:translate-y-0 group-focus-visible/tip:scale-100 transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] ${
        align === 'end' ? 'right-0' : 'left-1/2 -translate-x-1/2'
      }`}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-0 inset-x-2 h-px bg-gradient-to-r from-transparent via-white/20 to-transparent"
      />
      <span>{label}</span>
      <span
        aria-hidden="true"
        className={`absolute -bottom-1 w-2 h-2 rotate-45 bg-[#121216] border-r border-b border-white/[0.13] ${
          align === 'end' ? 'right-2' : 'left-1/2 -translate-x-1/2'
        }`}
      />
    </span>
  </span>
);

interface QuietAiSurfaceProps {
  shimmerBorder?: boolean;
  className?: string;
  children: React.ReactNode;
}

const QuietAiSurface: React.FC<QuietAiSurfaceProps> = ({
  className = '',
  children,
}) => {
  return (
    <div
      className={`relative rounded-2xl border border-white/[0.1] bg-black shadow-[0_16px_40px_rgba(0,0,0,0.8)] overflow-hidden ${className}`}
    >
      <div className="relative h-full rounded-2xl bg-black overflow-hidden">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 inset-x-10 h-px bg-gradient-to-r from-transparent via-white/15 to-transparent"
        />
        <div className="relative z-10 h-full">{children}</div>
      </div>
    </div>
  );
};

export const OnboardingView: React.FC<OnboardingViewProps> = ({
  initialUserName = '',
  onComplete, ownerId, onSkipToDashboard,
}) => {
  const prefersReducedMotion = Boolean(useReducedMotion());
  const [variant] = useState<OnboardingVariant>(parseOnboardingVariantFromUrl);
  const initialStep = parseOnboardingStepFromUrl();
  const [step, setStep] = useState<OnboardingStep>(initialStep);
  const [hasChosenPlan, setHasChosenPlan] = useState<boolean>(initialStep > 1);

  const userName = initialUserName;
  const selectedPlan = 'free';
  const [billingCycle, setBillingCycle] = useState<BillingCycleId>('yearly');
  const [activatingPlan, setActivatingPlan] = useState<PlanTierId | null>(null);
  const isWelcomeDirect = false;
  const [loadPercent, setLoadPercent] = useState(0);
  const [loaderVariant] = useState<WelcomeLoaderVariant>(parseWelcomeLoaderFromUrl);
  const [isDraggingTimetable, setIsDraggingTimetable] = useState(false);
  const [isDraggingCourses, setIsDraggingCourses] = useState(false);
  const setup = useSetupFiles(ownerId);
  const { timetableFiles, setTimetableFiles, courseFiles, setCourseFiles,
    canAddMoreTimetables, canAddMoreCourses, busy:isBuildingWorkspace } = setup;
  const handleDroppedTimetables = (files:FileList|null) => setup.select('schedule',files);
  const handleDroppedCourses = (files:FileList|null) => setup.select('course',files);
  const pickTimetable = () => setup.timetable.current?.click();
  const pickCourse = () => setup.courses.current?.click();

  // Step 4: Study Rhythm / Exam Target / Auto-Build Cockpit
  const [step4Config, setStep4Config] = useState<Step4ConfigState>(() => ({
    ...DEFAULT_STEP4_CONFIG,
    variant: parseStep4VariantFromUrl(),
  }));

  const activeQuota = PLAN_CONFIGS[selectedPlan];

  const syncUrl = useCallback(
    (nextVariant: OnboardingVariant, nextStep: OnboardingStep, nextPlan: PlanTierId) => {
      if (typeof window === 'undefined') return;
      const url = new URL(window.location.href);
      url.searchParams.set('variant', nextVariant);
      url.searchParams.set('step', String(nextStep));
      url.searchParams.set('plan', nextPlan);
      url.searchParams.delete('planLayout');
      window.history.replaceState(window.history.state, '', url.toString());
    },
    []
  );

  const goToStep = (nextStep: OnboardingStep) => {
    if (nextStep > 1 && !hasChosenPlan) return;
    if (welcomeTimerRef.current) {
      window.clearTimeout(welcomeTimerRef.current);
      welcomeTimerRef.current = null;
    }
    setActivatingPlan(null);
    setStep(nextStep);
    syncUrl(variant, nextStep, selectedPlan);
  };


  const welcomeTimerRef = useRef<number | null>(null);

  const handleWelcomeContinue = useCallback(() => {
    if (welcomeTimerRef.current) {
      window.clearTimeout(welcomeTimerRef.current);
      welcomeTimerRef.current = null;
    }
    const targetPlan = selectedPlan;
    setHasChosenPlan(true);
    setActivatingPlan(null);
    setStep(2);
    syncUrl(variant, 2, targetPlan);
  }, [variant, syncUrl]);

  useEffect(() => {
    if (activatingPlan && !isWelcomeDirect) {
      welcomeTimerRef.current = window.setTimeout(() => {
        handleWelcomeContinue();
      }, prefersReducedMotion ? 150 : 2200);
    }
    return () => {
      if (welcomeTimerRef.current) {
        window.clearTimeout(welcomeTimerRef.current);
      }
    };
  }, [activatingPlan, isWelcomeDirect, prefersReducedMotion, handleWelcomeContinue]);

  useEffect(() => {
    if (activatingPlan && !isWelcomeDirect) {
      if (prefersReducedMotion) {
        setLoadPercent(100);
        return;
      }
      setLoadPercent(0);
      const start = Date.now();
      const duration = 2050;
      const interval = window.setInterval(() => {
        const elapsed = Date.now() - start;
        const p = Math.min(100, Math.round((elapsed / duration) * 100));
        setLoadPercent(p);
        if (p >= 100) window.clearInterval(interval);
      }, 35);
      return () => window.clearInterval(interval);
    }
  }, [activatingPlan, isWelcomeDirect, prefersReducedMotion]);

  const handleLaunchWorkspace = async () => {
    if (await setup.save()) onComplete(step4Config.defaultView);
  };
  const fileCount = timetableFiles.length + courseFiles.length;
  const isAura = variant === 'aura';
  const useShimmerBorder = variant === 'shimmer' || variant === 'aura';

  const renderHeading = (lead: string, goldWord: string) => (
    <h1
      className={`text-5xl sm:text-6xl font-extrabold text-white tracking-[-0.03em] leading-[1.06] font-jakarta text-balance ${
        isAura ? 'text-center' : 'text-left'
      }`}
    >
      {lead}{' '}
      <span className="font-serif italic font-bold text-[#facc15] whitespace-nowrap">
        {goldWord}
      </span>
    </h1>
  );

  // Landing-page style Billing Toggle: Monthly on the LEFT, Annual on the RIGHT with floating Gold badge
  const renderBillingToggle = () => (
    <div className="pt-5 self-start sm:self-auto shrink-0">
      <div
        role="tablist"
        aria-label="Billing frequency toggle"
        className="relative inline-flex items-center p-1.5 rounded-full bg-[#08080c] border border-white/[0.1]"
      >
        {/* Left Tab: Monthly */}
        <button
          type="button"
          role="tab"
          aria-selected={billingCycle === 'monthly'}
          onClick={() => setBillingCycle('monthly')}
          className="relative z-10 min-h-[48px] px-6 sm:px-7 py-2.5 rounded-full text-sm sm:text-base font-bold transition-colors duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#facc15]"
        >
          {billingCycle === 'monthly' && (
            <motion.div
              layoutId="onboardingBillingActivePill"
              className="absolute inset-0 bg-white rounded-full -z-10"
              transition={
                prefersReducedMotion
                  ? { duration: 0 }
                  : { type: 'spring', stiffness: 450, damping: 32 }
              }
            />
          )}
          <span
            className={`transition-colors duration-200 ${
              billingCycle === 'monthly'
                ? 'text-black font-extrabold'
                : 'text-zinc-400 hover:text-white font-semibold'
            }`}
          >
            Monthly
          </span>
        </button>

        {/* Right Tab: Annual with Landing-Page Floating Gold Badge */}
        <div className="relative inline-flex">
          <div
            aria-hidden="true"
            className="absolute -top-5 left-1/2 -translate-x-1/2 z-0 flex items-center gap-1 px-3 py-0.5 rounded-full bg-[#facc15] border border-yellow-200/90 text-black text-xs font-extrabold font-jakarta tracking-wide whitespace-nowrap pointer-events-none"
          >
            <BrandStarSvg className="w-3 h-3 text-black" />
            <span>Academic Year</span>
          </div>

          <button
            type="button"
            role="tab"
            aria-selected={billingCycle === 'yearly'}
            onClick={() => setBillingCycle('yearly')}
            className="relative z-10 min-h-[48px] px-6 sm:px-7 py-2.5 rounded-full text-sm sm:text-base font-bold transition-colors duration-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#facc15]"
          >
            {billingCycle === 'yearly' && (
              <motion.div
                layoutId="onboardingBillingActivePill"
                className="absolute inset-0 bg-white rounded-full -z-10"
                transition={
                  prefersReducedMotion
                    ? { duration: 0 }
                    : { type: 'spring', stiffness: 450, damping: 32 }
                }
              />
            )}
            <span
              className={`inline-flex items-center gap-1.5 transition-colors duration-200 ${
                billingCycle === 'yearly'
                  ? 'text-black font-extrabold'
                  : 'text-zinc-400 hover:text-white font-semibold'
              }`}
            >
              <span>Annual</span>
              <span
                className={
                  billingCycle === 'yearly'
                    ? 'text-amber-700 font-extrabold'
                    : 'text-[#facc15] font-bold'
                }
              >
                -25%
              </span>
            </span>
          </button>
        </div>
      </div>
    </div>
  );

  const motionProps = prefersReducedMotion
    ? { initial: { opacity: 1 }, animate: { opacity: 1 }, exit: { opacity: 1 } }
    : {
        initial: { opacity: 0, y: 8, filter: 'blur(4px)' },
        animate: { opacity: 1, y: 0, filter: 'blur(0px)' },
        exit: { opacity: 0, y: -6, filter: 'blur(3px)' },
        transition: { duration: 0.24, ease: [0.16, 1, 0.3, 1] as [number, number, number, number] },
      };

  const priceSwapMotion = prefersReducedMotion
    ? { initial: { opacity: 1 }, animate: { opacity: 1 }, exit: { opacity: 1 } }
    : {
        initial: {
          opacity: 0,
          y: billingCycle === 'yearly' ? -10 : 10,
          filter: 'blur(4px)',
        },
        animate: { opacity: 1, y: 0, filter: 'blur(0px)' },
        exit: {
          opacity: 0,
          y: billingCycle === 'yearly' ? 10 : -10,
          filter: 'blur(4px)',
        },
        transition: { duration: 0.22, ease: [0.16, 1, 0.3, 1] as [number, number, number, number] },
      };

  const primaryCtaLabel =
    step < 4 ? 'Continue' : isBuildingWorkspace ? 'Saving…' : fileCount ? 'Save files and continue' : 'Open workspace';

  const getTierPrice = (id: PlanTierId) =>
    billingCycle === 'yearly' ? PLAN_CONFIGS[id].yearlyPrice : PLAN_CONFIGS[id].monthlyPrice;

  return (
    <div
      data-landing="true"
      className="relative min-h-[100dvh] w-full bg-black text-white font-jakarta selection:bg-[#facc15] selection:text-black antialiased flex flex-col justify-between overflow-hidden"
    >
      <input hidden type="file" accept=".pdf,.jpg,.jpeg,.png" ref={setup.timetable}
        onChange={event => { handleDroppedTimetables(event.target.files); event.target.value=''; }} />
      <input hidden type="file" multiple accept=".pdf" ref={setup.courses}
        onChange={event => { handleDroppedCourses(event.target.files); event.target.value=''; }} />
      <div className="absolute inset-0 pointer-events-none" aria-hidden="true">
        <div
          className={`absolute -top-28 left-1/2 -translate-x-1/2 rounded-full blur-3xl transition-opacity duration-500 ${
            isAura
              ? 'w-[820px] h-[360px] bg-[#facc15]/[0.05]'
              : variant === 'shimmer'
              ? 'w-[680px] h-[260px] bg-white/[0.02]'
              : 'opacity-0'
          }`}
        />
      </div>

      {/* Minimal Top Bar */}
      <header className="relative z-10 w-full max-w-7xl mx-auto px-6 sm:px-12 py-6 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <span className="text-white text-xl sm:text-2xl font-extrabold tracking-tight">
            GetStudy
          </span>
          <BrandStarSvg className="w-4 h-4 sm:w-5 sm:h-5 text-[#facc15]" />
        </div>

        {/* Clean 4-Step Hairlines (Locked on Step 1 until user chooses a plan) */}
        <nav aria-label="Setup steps" className="flex items-center gap-2.5">
          {([1, 2, 3, 4] as OnboardingStep[]).map((s) => {
            const active = step === s;
            const passed = step > s;
            const locked = (s > 1 && !hasChosenPlan) || Boolean(activatingPlan);
            return (
              <button
                key={s}
                type="button"
                disabled={locked || isBuildingWorkspace}
                onClick={() => goToStep(s)}
                aria-label={`Step ${s} of 4`}
                aria-current={active ? 'step' : undefined}
                className={`py-2.5 px-0.5 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#facc15]/60 ${
                  locked ? 'cursor-not-allowed' : 'cursor-pointer'
                }`}
              >
                <span
                  className={`block h-1.5 rounded-full transition-all duration-200 ${
                    active
                      ? 'w-10 bg-[#facc15]'
                      : passed
                      ? 'w-4 bg-zinc-500'
                      : 'w-4 bg-white/[0.14]'
                  }`}
                />
              </button>
            );
          })}
        </nav>

        <div className="flex items-center justify-end gap-3 min-w-[96px]">
          {!fileCount && (
            <button
              type="button"
              onClick={onSkipToDashboard}
              disabled={isBuildingWorkspace}
              className="text-sm text-zinc-400 hover:text-white cursor-pointer disabled:opacity-50"
            >
              Skip setup
            </button>
          )}
          {step > 1 && (
            <button
              type="button"
              disabled={isBuildingWorkspace} onClick={() => goToStep(1)}
              title="Change your plan"
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-bold border cursor-pointer transition-all duration-200 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#facc15]/60 bg-gradient-to-r from-[#facc15]/15 via-[#facc15]/25 to-[#facc15]/15 border-[#facc15]/50 hover:border-[#facc15] text-[#facc15] shadow-[0_0_16px_rgba(250,204,21,0.25)] hover:shadow-[0_0_24px_rgba(250,204,21,0.45)]"
            >
              <BrandStarSvg className="w-3.5 h-3.5 text-[#facc15] shrink-0" />
              <span className="font-extrabold tracking-wide font-jakarta">
                {activeQuota.name} Plan
              </span>
            </button>
          )}
        </div>
      </header>

      {/* Main Centered Generous Stage */}
      <main className="relative z-10 flex-1 flex items-center justify-center px-5 sm:px-8 py-4">
        <div
          className={`w-full transition-[max-width] duration-300 ${
            activatingPlan
              ? 'max-w-5xl'
              : step === 1
              ? 'max-w-[880px]'
              : 'max-w-[720px]'
          }`}
        >
          <AnimatePresence mode="wait">
            {activatingPlan ? (
              <motion.div
                key={`welcome-${activatingPlan}`}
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

                  {/* Serene Floating Brand Emblem */}
                  <div className="relative z-10 flex items-center justify-center">
                    <div className="w-14 h-14 rounded-full border border-yellow-400/35 bg-yellow-400/[0.07] shadow-[0_0_32px_rgba(250,204,21,0.2)] flex items-center justify-center">
                      <BrandStarSvg className="w-6 h-6 text-[#facc15]" />
                    </div>
                  </div>

                  {/* Headline */}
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

                  {/* Calibrated Luxury Loading System (3 Variants) */}
                  <div className="relative z-10 pt-6 w-full max-w-sm sm:max-w-md mx-auto flex flex-col items-center">
                    {/* VARIANT 1: TELEMETRY (Cockpit Instrument Precision) */}
                    {loaderVariant === 'telemetry' && (
                      <div className="w-full flex flex-col items-center gap-3.5">
                        <div className="relative w-full">
                          <div className="absolute -inset-x-3 -top-1.5 -bottom-1.5 bg-[#facc15]/[0.08] blur-xl rounded-full pointer-events-none" />
                          <div className="relative h-[3px] w-full rounded-full bg-white/[0.08] overflow-hidden shadow-[inset_0_1px_1px_rgba(0,0,0,0.9)]">
                            {isWelcomeDirect ? (
                              <motion.div
                                initial={{ x: '-100%' }}
                                animate={{ x: '100%' }}
                                transition={{
                                  repeat: Infinity,
                                  duration: 2.2,
                                  ease: [0.16, 1, 0.3, 1],
                                }}
                                className="w-1/2 h-full rounded-full bg-gradient-to-r from-transparent via-[#facc15] to-white shadow-[0_0_18px_rgba(250,204,21,0.85)]"
                              />
                            ) : (
                              <motion.div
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

                    {/* VARIANT 2: EDITORIAL (Minimalist Monograph & Italic Serif) */}
                    {loaderVariant === 'editorial' && (
                      <div className="w-full flex flex-col items-center gap-4">
                        <div className="relative w-full max-w-xs sm:max-w-sm md:max-w-md">
                          <div className="relative h-[2px] w-full rounded-full bg-white/[0.08] overflow-hidden">
                            <motion.div
                              initial={{ left: '-50%' }}
                              animate={{ left: '100%' }}
                              transition={{
                                repeat: Infinity,
                                duration: 2.2,
                                ease: [0.35, 0.05, 0.25, 1],
                              }}
                              className="absolute inset-y-0 w-1/2 rounded-full bg-gradient-to-r from-transparent via-[#facc15] to-transparent shadow-[0_0_16px_rgba(250,204,21,0.85)]"
                            />
                          </div>
                        </div>

                        <div className="flex items-center gap-2.5 sm:gap-3 text-sm sm:text-base font-jakarta tracking-wide">
                          <span className="font-semibold text-white/90">
                            Preparing your workspace
                          </span>
                          <span className="text-[#facc15]/80 text-xs select-none">✦</span>
                          <span className="font-serif italic font-normal text-[#facc15] text-xl sm:text-2xl tracking-tight drop-shadow-[0_0_8px_rgba(250,204,21,0.25)]">
                            calibrating focus
                          </span>
                        </div>
                      </div>
                    )}

                    {/* VARIANT 3: CONSTELLATION (3-Stage Calibrated Triad) */}
                    {loaderVariant === 'constellation' && (
                      <div className="w-full flex flex-col items-center gap-4">
                        {/* 3 Synchronized Segmented Hairlines */}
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
                                  <motion.div
                                    animate={{ opacity: [0.4, 1, 0.4] }}
                                    transition={{ repeat: Infinity, duration: 0.9 }}
                                    className="h-full w-full rounded-full bg-[#facc15]"
                                  />
                                ) : null}
                              </div>
                            );
                          })}
                        </div>

                        {/* Triad Live Stage Label */}
                        <div className="h-5 flex items-center justify-center">
                          <AnimatePresence mode="wait">
                            <motion.p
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
                            </motion.p>
                          </AnimatePresence>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="relative z-10 pt-2">
                    <button
                      type="button"
                      onClick={handleWelcomeContinue}
                      className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/[0.04] hover:bg-white/[0.09] px-5 py-2.5 text-sm font-semibold text-zinc-200 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#facc15]"
                    >
                      <span>Continue now</span>
                      <ArrowRight className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              </motion.div>
            ) : (
              <motion.div
                key={`${step}-${variant}`}
                {...motionProps}
                className="space-y-6 sm:space-y-7"
              >
              {/* ========================================================= */}
              {/* PAGE 1: CHOOSE YOUR PLAN (Landing-Page Twin Pillars)      */}
              {/* ========================================================= */}
              {step === 1 && (
                <>
                  <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-5">
                    <div className={`space-y-3 ${isAura ? 'text-center sm:text-left' : ''}`}>
                      {renderHeading(
                        userName ? `${userName}, choose your` : 'Choose your',
                        'plan.'
                      )}
                      <p className="text-lg text-zinc-300 leading-relaxed text-pretty">
                        Start free today. Paid plans are previews only.
                      </p>
                    </div>

                    {renderBillingToggle()}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 items-stretch sm:pt-2">
                    {(['starter', 'pro'] as PlanTierId[]).map((tierId) => {
                      const cfg = PLAN_CONFIGS[tierId];
                      const isPro = tierId === 'pro';
                      const notchLabel = isPro
                        ? billingCycle === 'yearly'
                          ? 'Save 25%'
                          : 'Popular'
                        : billingCycle === 'yearly'
                        ? 'Save 22%'
                        : 'Individual';

                      return (
                        <div
                          key={tierId}
                          className={`relative rounded-3xl bg-gradient-to-b from-white/[0.03] to-white/[0.01] bg-[#060609] p-7 sm:p-8 flex flex-col justify-between gap-6 border transition-[transform,border-color,box-shadow] duration-300 ease-out overflow-hidden ${
                            isPro
                              ? 'border-yellow-400/40 hover:border-yellow-400/70 sm:-translate-y-1.5 shadow-[0_20px_50px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(250,204,21,0.18)] hover:shadow-[0_28px_60px_rgba(0,0,0,0.95)]'
                              : 'border-emerald-500/35 hover:border-emerald-400/60 shadow-[0_20px_50px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(52,211,153,0.18)] hover:shadow-[0_25px_60px_rgba(0,0,0,0.95)]'
                          }`}
                        >
                          {/* Landing-Page Flush Curved Corner Notch with Diagonal Hatch */}
                          <PillarCornerNotch
                            tone={isPro ? 'gold' : 'emerald'}
                            label={notchLabel}
                            billingCycle={billingCycle}
                            reducedMotion={prefersReducedMotion}
                          />

                          <div className="space-y-5">
                            {/* Title */}
                            <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight mt-0.5">
                              {cfg.name}
                            </h2>

                            {/* Animated Pricing Row (Landing Page Style) */}
                            <div className="space-y-1.5">
                              <div className="h-16 flex items-center overflow-hidden">
                                <AnimatePresence mode="wait" initial={false}>
                                  <motion.div
                                    key={`${tierId}-${billingCycle}`}
                                    {...priceSwapMotion}
                                    className="flex items-baseline gap-2.5"
                                  >
                                    {billingCycle === 'yearly' && (
                                      <span className="text-3xl sm:text-4xl font-normal text-zinc-400 line-through decoration-zinc-400 decoration-2 tabular-nums mr-0.5">
                                        {cfg.monthlyPrice}
                                      </span>
                                    )}
                                    <span className="text-5xl sm:text-6xl font-extrabold text-white tracking-tight tabular-nums">
                                      {getTierPrice(tierId)}
                                    </span>
                                    <span className="text-sm sm:text-base font-semibold text-zinc-200 ml-1">
                                      / month (USD)
                                    </span>
                                  </motion.div>
                                </AnimatePresence>
                              </div>

                              <div className="h-5 flex items-center overflow-hidden">
                                <AnimatePresence mode="wait" initial={false}>
                                  <motion.p
                                    key={`${tierId}-note-${billingCycle}`}
                                    initial={
                                      prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 4 }
                                    }
                                    animate={{ opacity: 1, y: 0 }}
                                    exit={
                                      prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: -4 }
                                    }
                                    transition={{ duration: 0.18 }}
                                    className="text-xs sm:text-sm text-zinc-400 font-medium"
                                  >
                                    {billingCycle === 'yearly'
                                      ? cfg.yearlyBillingNote
                                      : cfg.monthlyBillingNote}
                                  </motion.p>
                                </AnimatePresence>
                              </div>
                            </div>

                            {/* Tagline */}
                            <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
                              {cfg.tagline}
                            </p>

                            {/* Landing-Page Capability Checklist */}
                            <div className="space-y-3.5 pt-5 border-t border-white/[0.08]">
                              <div className="text-xs font-extrabold text-zinc-200 tracking-wide">
                                {isPro ? 'Everything in Starter, plus:' : 'Included Capabilities:'}
                              </div>
                              <ul className="space-y-3 text-sm sm:text-base text-zinc-200">
                                {cfg.bullets.map((line, i) => (
                                  <li key={i} className="flex items-start gap-3">
                                    <Check
                                      className={`w-4 h-4 shrink-0 mt-1 ${
                                        isPro
                                          ? i < 2
                                            ? 'text-white'
                                            : 'text-[#facc15]'
                                          : 'text-emerald-400'
                                      }`}
                                    />
                                    <span
                                      className={
                                        isPro && i < 2 ? 'font-semibold text-white' : 'text-zinc-200'
                                      }
                                    >
                                      {line}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          </div>

                          <div className="space-y-5 pt-5 border-t border-white/[0.08]">
                            {/* Larger, Clearer Live Integrations Row & Icons */}
                            <div className="flex items-center justify-between gap-3">
                              <span className="text-sm sm:text-base font-semibold text-zinc-100">
                                Live integrations
                              </span>
                              <div className="flex items-center gap-3">
                                {isPro ? (
                                  <>
                                    <IntegrationTooltipIcon label="Notion">
                                      <NotionIcon className="w-6 h-6" />
                                    </IntegrationTooltipIcon>
                                    <IntegrationTooltipIcon label="Google Calendar">
                                      <GoogleCalendarIcon className="w-6 h-6" />
                                    </IntegrationTooltipIcon>
                                    <IntegrationTooltipIcon label="Apple Calendar">
                                      <AppleIcon className="w-6 h-6" />
                                    </IntegrationTooltipIcon>
                                    <IntegrationTooltipIcon label="Outlook Calendar" align="end">
                                      <OutlookIcon className="w-6 h-6" />
                                    </IntegrationTooltipIcon>
                                  </>
                                ) : (
                                  <IntegrationTooltipIcon label="Google Calendar" align="end">
                                    <GoogleCalendarIcon className="w-6 h-6" />
                                  </IntegrationTooltipIcon>
                                )}
                              </div>
                            </div>

                            {/* Landing-Page Matched Pillar CTA */}
                            <button
                              type="button"
                              disabled
                              title="Coming soon"
                              className={`w-full min-h-[54px] py-4 px-6 rounded-full text-sm sm:text-base inline-flex items-center justify-center gap-2 cursor-not-allowed opacity-70 ${
                                isPro
                                  ? 'bg-white text-black font-extrabold'
                                  : 'bg-[#121215] border border-emerald-500/40 text-white font-bold'
                              }`}
                            >
                              <span>Coming soon</span>
                              <ArrowRight
                                className={`w-4 h-4 group-hover:translate-x-0.5 transition-transform ${
                                  isPro ? 'text-black' : 'text-zinc-300'
                                }`}
                              />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={() => { setHasChosenPlan(true); setActivatingPlan('free'); }}
                    className="w-full rounded-full bg-white hover:bg-zinc-200 text-black font-bold py-4 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                  >
                    Continue for free
                  </button>
                </>
              )}

              {/* ========================================================= */}
              {/* PAGE 2: ADD YOUR SCHEDULE (Merged Timetable + Calendars)  */}
              {/* ========================================================= */}
              {step === 2 && (
                <>
                  <div className={`space-y-3.5 ${isAura ? 'text-center' : ''}`}>
                    {renderHeading('Add your', 'schedule.')}
                    <p
                      className={`text-lg sm:text-xl text-zinc-400 leading-relaxed ${
                        isAura ? 'mx-auto max-w-[48ch]' : 'max-w-[52ch]'
                      }`}
                    >
                      Save your timetable to Documents. Add calendar events manually in Calendar.
                    </p>
                  </div>

                  <QuietAiSurface shimmerBorder={useShimmerBorder}>
                    <div className="bg-black divide-y divide-white/[0.07]">
                      <div className="p-6 sm:p-7 space-y-4">
                        {timetableFiles.length === 0 ? (
                          <div
                            role="button"
                            tabIndex={0}
                            onDragOver={(e) => {
                              e.preventDefault();
                              setIsDraggingTimetable(true);
                            }}
                            onDragLeave={() => setIsDraggingTimetable(false)}
                            onDrop={(e) => {
                              e.preventDefault();
                              setIsDraggingTimetable(false);
                              handleDroppedTimetables(e.dataTransfer.files);
                            }}
                            onClick={pickTimetable}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                pickTimetable();
                              }
                            }}
                            aria-label="Upload timetable PDF, screenshot, or image"
                            className={`min-h-[190px] rounded-xl border border-dashed border-white/[0.14] hover:border-white/30 px-6 py-9 flex flex-col items-center justify-center text-center gap-3.5 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 ${
                              isDraggingTimetable ? 'bg-white/[0.04] border-white/40' : 'bg-black'
                            }`}
                          >
                            <div className="w-14 h-14 rounded-2xl bg-[#09090b] border border-white/[0.1] flex items-center justify-center text-zinc-200">
                              <Upload className="w-5 h-5" />
                            </div>
                            <div className="space-y-1">
                              <div className="text-base sm:text-lg font-semibold text-white">
                                Drop your timetable here, or{' '}
                                <span className="text-white underline underline-offset-4 hover:text-zinc-200">
                                  browse
                                </span>
                              </div>
                              <div className="text-sm text-zinc-400">
                              PDF, PNG or JPG · up to 50 MB
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-3.5">
                            <UploadedFilesList
                              files={timetableFiles}
                              scanningId={null}
                              onRemove={(id) =>
                                setTimetableFiles((prev) =>
                                  prev.filter((item) => item.id !== id)
                                )
                              }
                              onClearAll={() => setTimetableFiles([])}
                            />

                            {canAddMoreTimetables ? (
                              <button
                                type="button"
                                onDragOver={(e) => {
                                  e.preventDefault();
                                  setIsDraggingTimetable(true);
                                }}
                                onDragLeave={() => setIsDraggingTimetable(false)}
                                onDrop={(e) => {
                                  e.preventDefault();
                                  setIsDraggingTimetable(false);
                                  handleDroppedTimetables(e.dataTransfer.files);
                                }}
                                onClick={pickTimetable}
                                className={`w-full min-h-[50px] rounded-xl border border-dashed text-[15px] font-semibold transition-colors cursor-pointer flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 ${
                                  isDraggingTimetable
                                    ? 'border-white/40 bg-white/[0.04] text-white'
                                    : 'border-white/[0.15] hover:border-white/30 hover:bg-white/[0.025] text-zinc-200 hover:text-white'
                                }`}
                              >
                                <Plus className="w-4 h-4" />
                                <span>Add another schedule file</span>
                              </button>
                            ) : (
                              <div className="flex items-center justify-between gap-2 text-sm text-zinc-400 pt-1">
                                <span>{activeQuota.name} plan includes 1 timetable file.</span>
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="divide-y divide-white/[0.08]">
                        {(
                          [
                            {
                              id: 'google',
                              label: 'Google Calendar',
                              subtitle: 'Sync lectures, seminars & reminders',
                              icon: <GoogleCalendarIcon className="w-7 h-7 sm:w-8 sm:h-8" />,
                            },
                            {
                              id: 'apple',
                              label: 'Apple Calendar',
                              subtitle: 'iCloud timetable & native alerts',
                              icon: <AppleIcon className="w-7 h-7 sm:w-8 sm:h-8" />,
                            },
                            {
                              id: 'outlook',
                              label: 'Outlook / Microsoft 365',
                              subtitle: 'University student email & calendar schedule',
                              icon: <OutlookIcon className="w-7 h-7 sm:w-8 sm:h-8" />,
                            },
                          ] as { id: CalendarProviderId; label: string; subtitle: string; icon: React.ReactNode }[]
                        ).map((item) => {

                          return (
                            <button
                              key={item.id}
                              type="button"
                              disabled
                              className="w-full min-h-[82px] sm:min-h-[92px] px-6 sm:px-8 py-4.5 sm:py-5 flex items-center justify-between gap-4 text-left cursor-not-allowed opacity-75"
                            >
                              <div className="flex items-center gap-4 sm:gap-5 min-w-0">
                                <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-[#09090b] border border-white/[0.1] flex items-center justify-center shrink-0 shadow-inner">
                                  {item.icon}
                                </div>
                                <div className="min-w-0 space-y-0.5 sm:space-y-1">
                                  <div className="text-base sm:text-lg font-semibold text-white tracking-tight">
                                    {item.label}
                                  </div>
                                  <div className="text-xs sm:text-sm text-zinc-400 font-normal">
                                    {item.subtitle}
                                  </div>
                                </div>
                              </div>

                            <span className="px-5 py-2 rounded-full text-sm font-bold border border-white/15 text-zinc-400">Coming soon</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </QuietAiSurface>
                </>
              )}

              {/* ========================================================= */}
              {/* PAGE 3: ADD YOUR COURSES (Multi-PDF Quotas + Notion)      */}
              {/* ========================================================= */}
              {step === 3 && (
                <>
                  <div className={`space-y-3.5 ${isAura ? 'text-center' : ''}`}>
                    {renderHeading('Add your', 'courses.')}
                    <p
                      className={`text-lg sm:text-xl text-zinc-400 leading-relaxed ${
                        isAura ? 'mx-auto max-w-[48ch]' : 'max-w-[52ch]'
                      }`}
                    >
                      Choose up to two course PDFs to save privately in Documents.
                    </p>
                  </div>

                  <QuietAiSurface shimmerBorder={useShimmerBorder}>
                    <div className="bg-black divide-y divide-white/[0.07]">
                      <div className="p-6 sm:p-7 space-y-4">
                        {courseFiles.length === 0 ? (
                          <div
                            role="button"
                            tabIndex={0}
                            onDragOver={(e) => {
                              e.preventDefault();
                              setIsDraggingCourses(true);
                            }}
                            onDragLeave={() => setIsDraggingCourses(false)}
                            onDrop={(e) => {
                              e.preventDefault();
                              setIsDraggingCourses(false);
                              handleDroppedCourses(e.dataTransfer.files);
                            }}
                            onClick={pickCourse}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                pickCourse();
                              }
                            }}
                            aria-label="Upload course syllabus or lecture PDF"
                            className={`min-h-[190px] rounded-xl border border-dashed border-white/[0.14] hover:border-white/30 px-6 py-9 flex flex-col items-center justify-center text-center gap-3.5 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 ${
                              isDraggingCourses ? 'bg-white/[0.04] border-white/40' : 'bg-black'
                            }`}
                          >
                            <div className="w-14 h-14 rounded-2xl bg-[#09090b] border border-white/[0.1] flex items-center justify-center text-zinc-200">
                              <Upload className="w-5 h-5" />
                            </div>
                            <div className="space-y-1">
                              <div className="text-base sm:text-lg font-semibold text-white">
                                Drop course PDFs here, or{' '}
                                <span className="text-white underline underline-offset-4 hover:text-zinc-200">
                                  browse
                                </span>
                              </div>
                              <div className="text-sm text-zinc-400">
                                {activeQuota.maxCourseFiles === null
                                  ? 'Unlimited syllabi, slides & problem sets'
                                  : `Up to ${activeQuota.maxCourseFiles} files included on ${activeQuota.name}`}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-3.5">
                            <UploadedFilesList
                              files={courseFiles}
                              scanningId={null}
                              onRemove={(id) =>
                                setCourseFiles((prev) =>
                                  prev.filter((item) => item.id !== id)
                                )
                              }
                              onClearAll={() => setCourseFiles([])}
                            />

                            {canAddMoreCourses ? (
                              <button
                                type="button"
                                onDragOver={(e) => {
                                  e.preventDefault();
                                  setIsDraggingCourses(true);
                                }}
                                onDragLeave={() => setIsDraggingCourses(false)}
                                onDrop={(e) => {
                                  e.preventDefault();
                                  setIsDraggingCourses(false);
                                  handleDroppedCourses(e.dataTransfer.files);
                                }}
                                onClick={pickCourse}
                                className={`w-full min-h-[50px] rounded-xl border border-dashed text-[15px] font-semibold transition-colors cursor-pointer flex items-center justify-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 ${
                                  isDraggingCourses
                                    ? 'border-white/40 bg-white/[0.04] text-white'
                                    : 'border-white/[0.15] hover:border-white/30 hover:bg-white/[0.025] text-zinc-200 hover:text-white'
                                }`}
                              >
                                <Plus className="w-4 h-4" />
                                <span>Add more course files</span>
                              </button>
                            ) : (
                              <div className="rounded-xl border border-[#facc15]/30 bg-[#facc15]/[0.04] px-4 py-3 flex items-center justify-between gap-3 text-sm">
                                <span className="text-zinc-200">
                                  Reached {activeQuota.maxCourseFiles}-file limit on {activeQuota.name}.
                                </span>
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled
                        className="w-full min-h-[82px] sm:min-h-[92px] px-6 sm:px-8 py-4.5 sm:py-5 flex items-center justify-between gap-4 text-left cursor-not-allowed opacity-75"
                      >
                        <div className="flex items-center gap-4 sm:gap-5 min-w-0">
                          <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-[#09090b] border border-white/[0.1] flex items-center justify-center shrink-0 shadow-inner">
                            <NotionIcon className="w-7 h-7 sm:w-8 sm:h-8" />
                          </div>
                          <div className="min-w-0 space-y-0.5 sm:space-y-1">
                            <div className="text-base sm:text-lg font-semibold text-white tracking-tight">
                              Notion Workspace
                            </div>
                            <div className="text-xs sm:text-sm text-zinc-400 font-normal">
                            Notes, syllabi &amp; open tasks
                            </div>
                          </div>
                        </div>

                        <span className="px-5 py-2 rounded-full text-sm font-bold border border-white/15 text-zinc-400">Coming soon</span>
                      </button>
                    </div>
                  </QuietAiSurface>
                </>
              )}

              {/* ========================================================= */}
              {/* PAGE 4: STUDY RHYTHM / EXAM TARGET / AUTO-BUILD COCKPIT   */}
              {/* ========================================================= */}
              {step === 4 && (
                <>
                  <Step4Variants
                    config={step4Config}
                    onChange={setStep4Config}
                    isAura={isAura}
                    renderHeading={renderHeading}
                    renderSurface={(children) => (
                      <QuietAiSurface shimmerBorder={useShimmerBorder}>
                        {children}
                      </QuietAiSurface>
                    )}
                  />

                  <p className={`text-sm text-zinc-400 ${isAura ? 'text-center' : ''}`}>
                    {fileCount ? `${fileCount} selected. Continuing will save your files to Documents.`
                      : 'You can add files anytime in Documents.'}
                  </p>
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>

        {/* Action Bar on Steps 2-4 (Step 1 uses direct 1-click pillar CTAs) */}
        {setup.error && <p role="alert" className="pt-4 text-rose-300">{setup.error}</p>}
        {step > 1 && !activatingPlan && (
            <div className="mt-8 pt-6 border-t border-white/[0.07] flex items-center justify-between gap-4">
              <button
                type="button"
                disabled={isBuildingWorkspace} onClick={() => goToStep((step - 1) as OnboardingStep)}
                className="min-h-[52px] px-3 -ml-3 text-base font-medium text-zinc-400 hover:text-white inline-flex items-center gap-2 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 rounded-xl"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Back</span>
              </button>

              {step < 4 ? (
                <button
                  type="button"
                  onClick={() => goToStep((step + 1) as OnboardingStep)}
                  className="group min-h-[52px] px-9 py-3.5 rounded-full bg-white hover:bg-zinc-100 text-zinc-950 text-base font-bold inline-flex items-center gap-2.5 cursor-pointer shadow-[0_4px_24px_rgba(255,255,255,0.18)] hover:shadow-[0_4px_28px_rgba(255,255,255,0.25)] transition-all duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                >
                  <span>{primaryCtaLabel}</span>
                  <ArrowRight className="w-4 h-4 stroke-[2.2] text-zinc-950 group-hover:translate-x-0.5 transition-transform duration-150" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={isBuildingWorkspace}
                  onClick={handleLaunchWorkspace}
                  className="group min-h-[52px] px-9 py-3.5 rounded-full bg-white hover:bg-zinc-100 disabled:opacity-70 text-zinc-950 text-base font-bold inline-flex items-center gap-2.5 cursor-pointer shadow-[0_4px_24px_rgba(255,255,255,0.18)] hover:shadow-[0_4px_28px_rgba(255,255,255,0.25)] transition-all duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/50 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                >
                  {isBuildingWorkspace ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin text-zinc-950" />
                      <span>{primaryCtaLabel}</span>
                    </>
                  ) : (
                    <>
                      <span>{primaryCtaLabel}</span>
                      <ArrowRight className="w-4 h-4 stroke-[2.2] text-zinc-950 group-hover:translate-x-0.5 transition-transform duration-150" />
                    </>
                  )}
                </button>
              )}
            </div>
          )}
        </div>
      </main>

      {/* Footer: Clean breathing space */}
      <footer className="relative z-10 w-full max-w-7xl mx-auto px-6 sm:px-12 py-4 min-h-[52px]" />
    </div>
  );
};

export default OnboardingView;

export type OnboardingVariant = 'shimmer' | 'aura' | 'matte';
export type OnboardingStep = 1 | 2 | 3 | 4;
export type PlanTierId = 'free' | 'starter' | 'pro';
export type BillingCycleId = 'yearly' | 'monthly';
export type WelcomeVariantId = 'monolith' | 'distinction' | 'horizon';
export type CalendarProviderId = 'google' | 'apple' | 'outlook';
export type StudyWindowId = 'morning' | 'afternoon' | 'evening';
export type StudyFocusId = 'stay-ahead' | 'exams' | 'catch-up';
export type LearningStyleId = 'direct' | 'socratic' | 'exam' | 'structured';
export type RigorLevelId = 'rigorous' | 'balanced' | 'practical';

export interface UploadedFileItem {
  id: string;
  name: string;
  sizeLabel: string;
}

export interface PlanQuotaConfig {
  id: PlanTierId;
  name: string;
  tagline: string;
  yearlyPrice: string;
  monthlyPrice: string;
  yearlyBillingNote: string;
  monthlyBillingNote: string;
  maxTimetables: number | null; // null = unlimited
  maxCourseFiles: number | null; // null = unlimited
  allowGoogleCal: boolean;
  allowAllCalendars: boolean;
  allowNotion: boolean;
  bullets: string[];
}

export const PLAN_CONFIGS: Record<PlanTierId, PlanQuotaConfig> = {
  free: {
    id: 'free',
    name: 'Free',
    tagline: '1 timetable, 2 course PDFs & manual schedule.',
    yearlyPrice: '$0',
    monthlyPrice: '$0',
    yearlyBillingNote: 'Free forever · No credit card required',
    monthlyBillingNote: 'Free forever · No credit card required',
    maxTimetables: 1,
    maxCourseFiles: 2,
    allowGoogleCal: false,
    allowAllCalendars: false,
    allowNotion: false,
    bullets: [
      '1 class timetable & manual schedule',
      'Up to 2 course & syllabus PDF uploads',
      'KaTeX formula flashcards & study notes',
      'Local offline encrypted storage',
    ],
  },
  starter: {
    id: 'starter',
    name: 'Starter',
    tagline: 'AI scheduling, formula capture & daily revision.',
    yearlyPrice: '$7',
    monthlyPrice: '$9',
    yearlyBillingNote: '7-day free trial · $0 today, then $84/yr',
    monthlyBillingNote: '7-day free trial · $0 today, cancel anytime',
    maxTimetables: 1,
    maxCourseFiles: 10,
    allowGoogleCal: true,
    allowAllCalendars: false,
    allowNotion: false,
    bullets: [
      '1 class timetable & conflict-free calendar',
      'Up to 10 course & syllabus PDF uploads',
      'Course & TD task board with deadline alerts',
      'KaTeX formula flashcards & spaced recall',
      'Exam countdowns & daily revision targets',
    ],
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    tagline: 'Autonomous AI, live Notion & unlimited files.',
    yearlyPrice: '$12',
    monthlyPrice: '$16',
    yearlyBillingNote: '7-day free trial · $0 today, then $144/yr',
    monthlyBillingNote: '7-day free trial · $0 today, cancel anytime',
    maxTimetables: null,
    maxCourseFiles: null,
    allowGoogleCal: true,
    allowAllCalendars: true,
    allowNotion: true,
    bullets: [
      'Unlimited timetables, syllabi & TD PDFs',
      'Autonomous AI co-pilot & auto-scheduling',
      'Full Notion, Google, Apple & Outlook sync',
      'Unlimited LaTeX formula & proof extraction',
      'Retention heatmaps & exam mastery vault',
    ],
  },
};

export const SAMPLE_COURSE_FILES: { name: string; sizeLabel: string }[] = [
  { name: 'Calculus_II_Syllabus.pdf', sizeLabel: '340 KB' },
  { name: 'Linear_Algebra_Lecture_Notes.pdf', sizeLabel: '1.2 MB' },
  { name: 'Thermodynamics_Problem_Set.pdf', sizeLabel: '510 KB' },
  { name: 'Algorithms_Course_Outline.pdf', sizeLabel: '285 KB' },
];

export const SAMPLE_TIMETABLE_FILES: { name: string; sizeLabel: string }[] = [
  { name: 'Semester_Timetable.pdf', sizeLabel: '420 KB' },
  { name: 'Lab_Rotation_Schedule.png', sizeLabel: '680 KB' },
];

export const parseOnboardingVariantFromUrl = (): OnboardingVariant => {
  if (typeof window === 'undefined') return 'shimmer';
  const p = new URLSearchParams(window.location.search);
  const v = (p.get('variant') || '').toLowerCase();
  if (v === 'aura' || v === 'centered') return 'aura';
  if (v === 'matte' || v === 'hairline') return 'matte';
  return 'shimmer';
};

export const parseOnboardingStepFromUrl = (): OnboardingStep => {
  if (typeof window === 'undefined') return 1;
  const p = new URLSearchParams(window.location.search);
  const s = Number(p.get('step'));
  if (s === 1 || s === 2 || s === 3 || s === 4) return s;
  return 1;
};

export const parsePlanLayoutFromUrl = () => 'pillars-direct' as const;

export type WelcomeLoaderVariant = 'telemetry' | 'editorial' | 'constellation';

export const parseWelcomeLoaderFromUrl = (): WelcomeLoaderVariant => {
  if (typeof window === 'undefined') return 'editorial';
  const p = new URLSearchParams(window.location.search);
  const l = (p.get('loader') || p.get('load') || p.get('variant') || '').toLowerCase();
  if (l === 'telemetry' || l === 'cockpit' || l === '1' || l === 'v1') return 'telemetry';
  if (l === 'constellation' || l === 'stages' || l === 'triad' || l === '3' || l === 'v3') return 'constellation';
  return 'editorial';
};

export const parseWelcomeVariantFromUrl = (): WelcomeVariantId => {
  if (typeof window === 'undefined') return 'monolith';
  const p = new URLSearchParams(window.location.search);
  const v = (p.get('welcomeVariant') || p.get('wv') || p.get('variant') || '').toLowerCase();
  if (v === 'distinction' || v === 'engine' || v === '2' || v === 'v2') return 'distinction';
  if (v === 'horizon' || v === '3' || v === 'v3') return 'horizon';
  return 'monolith';
};

export const parseWelcomeFromUrl = (): PlanTierId | null => {
  if (typeof window === 'undefined') return null;
  const p = new URLSearchParams(window.location.search);
  const w = (p.get('welcome') || p.get('screen') || '').toLowerCase();
  if (w === 'pro' || w === 'welcome-pro' || w === 'true') return 'pro';
  if (w === 'starter' || w === 'welcome-starter') return 'starter';
  if (w === 'free' || w === 'welcome-free' || w === 'getstudy') return 'free';
  if (p.get('page') === 'welcome') return 'pro';
  return null;
};

export const parseInitialPlanFromUrl = (): PlanTierId => {
  if (typeof window === 'undefined') return 'pro';
  const p = new URLSearchParams(window.location.search);
  const plan = (p.get('plan') || '').toLowerCase();
  if (plan === 'starter') return 'starter';
  if (plan === 'free') return 'free';
  return 'pro';
};

export type Step4VariantId = 'rhythm' | 'exam' | 'cockpit';

export interface Step4ConfigState {
  variant: Step4VariantId;
  peakWindows: StudyWindowId[];
  dailyTarget: 'light' | 'standard' | 'intensive';
  blockDuration: 45 | 60 | 90 | 120;
  semesterMode: StudyFocusId;
  nextExamTitle: string;
  nextExamDate: string;
  nextExamCoeff: 2 | 3 | 4 | 5;
  reminderCadence: '14d' | '7d' | '48h';
  autoModules: {
    calendar: boolean;
    tasks: boolean;
    flashcards: boolean;
    radar: boolean;
  };
  defaultView: 'dashboard' | 'calendar' | 'flashcards';
}

export const DEFAULT_STEP4_CONFIG: Step4ConfigState = {
  variant: 'rhythm',
  peakWindows: ['morning', 'evening'],
  dailyTarget: 'standard',
  blockDuration: 90,
  semesterMode: 'exams',
  nextExamTitle: 'DS 3 · Algèbre Linéaire',
  nextExamDate: '2026-05-15',
  nextExamCoeff: 4,
  reminderCadence: '7d',
  autoModules: {
    calendar: true,
    tasks: true,
    flashcards: true,
    radar: true,
  },
  defaultView: 'dashboard',
};

export const parseStep4VariantFromUrl = (): Step4VariantId => {
  if (typeof window === 'undefined') return 'rhythm';
  const p = new URLSearchParams(window.location.search);
  const v = (p.get('step4') || p.get('s4') || '').toLowerCase();
  if (v === 'exam' || v === 'target' || v === '2' || v === 'v2') return 'exam';
  if (v === 'cockpit' || v === 'modules' || v === '3' || v === 'v3') return 'cockpit';
  if (v === 'rhythm' || v === '1' || v === 'v1') return 'rhythm';
  const saved = localStorage.getItem('getstudy_step4_variant');
  if (saved === 'rhythm' || saved === 'exam' || saved === 'cockpit') return saved;
  return 'rhythm';
};

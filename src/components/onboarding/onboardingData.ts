import {
  PLAN_CATALOG,
  type BillingCycleId,
  type PlanQuotaConfig,
  type PlanTierId,
} from '@/lib/plans/catalog';

export type { PlanTierId, BillingCycleId, PlanQuotaConfig };
export const PLAN_CONFIGS: Record<PlanTierId, PlanQuotaConfig> = PLAN_CATALOG;

export type OnboardingVariant = 'shimmer' | 'aura' | 'matte';
export type OnboardingStep = 1 | 2 | 3 | 4;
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

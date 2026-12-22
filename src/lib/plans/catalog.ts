export type PlanTierId = 'free' | 'starter' | 'pro';
export type BillingCycleId = 'yearly' | 'monthly';

export interface PlanQuotaConfig {
  readonly id: PlanTierId;
  readonly name: string;
  readonly tagline: string;
  readonly yearlyPrice: string;
  readonly monthlyPrice: string;
  readonly yearlySavingsLabel?: string;
  readonly monthlyBadgeLabel?: string;
  readonly yearlyBillingNote: string;
  readonly monthlyBillingNote: string;
  readonly maxTimetables: number | null; // null = unlimited
  readonly maxCourseFiles: number | null; // null = unlimited
  readonly allowGoogleCal: boolean;
  readonly allowAllCalendars: boolean;
  readonly allowNotion: boolean;
  readonly bullets: readonly string[];
}

/**
 * Canonical plan catalog shared across landing pricing and onboarding flows.
 */
export const PLAN_CATALOG: Record<PlanTierId, PlanQuotaConfig> = {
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
    yearlySavingsLabel: 'Save 22%',
    monthlyBadgeLabel: 'Individual',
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
    yearlySavingsLabel: 'Save 25%',
    monthlyBadgeLabel: 'Popular',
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

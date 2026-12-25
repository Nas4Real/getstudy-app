import { createHash } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import { canonicalSnapshotJson } from './account-reads.ts';
import { validateSafeLatexInput as validateSafeLatexText } from '../security/math-render-safety.ts';

/**
 * GetStudy AI V8.3 — Sprint 7 Study & Planning Workflows (All Gated OFF by Default Until Qualified):
 *   - F48: Grounded practice question / quiz generation + independent rubric validation
 *          + practice-mode solution hiding (zero pre-attempt leak).
 *   - F49: Grounded flashcard drafting (dedup, LaTeX safety, zero inferred chat rating)
 *          + versioned FSRS-5 optional scheduler challenger (`fsrsEnabled: false` default).
 *   - F51: Constrained timezone/DST-safe revision-plan skill (editable proposals only,
 *          zero silent scheduling, explicit priorities & snapshot freshness binding).
 *
 * Pure zero-I/O server module (uses node:crypto; never imported by browser components).
 */

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeComparisonText(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase();
}

function isValidSourceSpan(src: GroundedSourceSpanRef): boolean {
  return (
    Number.isSafeInteger(src.page) &&
    src.page >= 1 &&
    Number.isSafeInteger(src.startOffset) &&
    src.startOffset >= 0 &&
    Number.isSafeInteger(src.endOffset) &&
    src.endOffset > src.startOffset
  );
}

// ============================================================================
// F48 — Grounded Quiz Generation & Independent Rubric Validation
// ============================================================================

export interface GroundedSourceSpanRef {
  readonly sourceId: string;
  readonly representationId: string;
  readonly page: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface QuizOptionDraft {
  readonly optionId: string;
  readonly text: string;
}

export interface QuizItemDraft {
  readonly itemId: string;
  readonly kind: 'mcq' | 'short_answer';
  readonly difficulty: 'easy' | 'medium' | 'hard';
  readonly skillTags: readonly string[];
  readonly stem: string;
  readonly options?: readonly QuizOptionDraft[];
  readonly correctOptionId?: string | null;
  readonly correctAnswer: string;
  readonly alternateAcceptedAnswers?: readonly string[];
  readonly solutionSteps: readonly string[];
  readonly explanation: string;
  readonly sources: readonly GroundedSourceSpanRef[];
  readonly generatorModelFamily: string;
}

export interface IndependentQuizRubricCheck {
  readonly validatorModelFamily: string;
  readonly verdict: 'valid' | 'invalid' | 'ambiguous';
  readonly solvedAnswer: string;
  readonly ambiguousStem: boolean;
  readonly distractorOverlap: boolean;
  readonly verifiedSources: boolean;
}

export interface QuizValidationResult {
  readonly publishable: boolean;
  readonly reasons: readonly string[];
  readonly validatedItem: QuizItemDraft | null;
}

export interface StudentQuizView {
  readonly itemId: string;
  readonly kind: 'mcq' | 'short_answer';
  readonly difficulty: 'easy' | 'medium' | 'hard';
  readonly skillTags: readonly string[];
  readonly stem: string;
  readonly options?: readonly QuizOptionDraft[];
  readonly sources: readonly GroundedSourceSpanRef[];
  readonly solutionHidden: boolean;
  readonly correctOptionId?: string | null;
  readonly correctAnswer?: string;
  readonly alternateAcceptedAnswers?: readonly string[];
  readonly solutionSteps?: readonly string[];
  readonly explanation?: string;
}

export function validateQuizItemWithRubric(
  item: QuizItemDraft,
  rubric: IndependentQuizRubricCheck,
  allowedRepresentationKeys: ReadonlySet<string>,
): QuizValidationResult {
  const reasons: string[] = [];

  if (!item.stem.trim()) reasons.push('empty_stem');
  if (!item.correctAnswer.trim()) reasons.push('empty_correct_answer');
  if (item.sources.length === 0) reasons.push('missing_source_citations');

  for (const src of item.sources) {
    const repKey = `${src.sourceId}:${src.representationId}`;
    if (!allowedRepresentationKeys.has(repKey)) {
      reasons.push(`ungrounded_source:${repKey}`);
    }
    if (!isValidSourceSpan(src)) {
      reasons.push(`invalid_source_span:${src.sourceId}`);
    }
  }

  // S7-R1-F3: Validate alternateAcceptedAnswers non-empty AND safe math/LaTeX
  const alternates = item.alternateAcceptedAnswers ?? [];
  for (const alt of alternates) {
    if (!alt.trim()) {
      reasons.push('empty_alternate_answer');
      break;
    }
  }

  const textChecks = [
    item.stem,
    item.correctAnswer,
    ...alternates,
    item.explanation,
    ...item.solutionSteps,
    ...(item.options?.map((o) => o.text) ?? []),
  ];
  for (const t of textChecks) {
    const mathCheck = validateSafeLatexText(t);
    if (!mathCheck.safe) {
      reasons.push(`unsafe_math_or_html:${mathCheck.reason ?? 'blocked'}`);
      break;
    }
  }

  // S7-R1-F3: Case-insensitive trimmed independence check requiring both families non-empty
  const genFam = normalizeComparisonText(item.generatorModelFamily ?? '');
  const valFam = normalizeComparisonText(rubric.validatorModelFamily ?? '');
  if (!genFam || !valFam || genFam === valFam) {
    reasons.push('non_independent_rubric_validator');
  }
  if (rubric.verdict !== 'valid') reasons.push(`rubric_verdict_${rubric.verdict}`);
  if (rubric.ambiguousStem) reasons.push('ambiguous_stem');
  if (rubric.distractorOverlap) reasons.push('distractor_overlap');
  if (!rubric.verifiedSources) reasons.push('rubric_sources_unverified');

  const normCorrect = normalizeComparisonText(item.correctAnswer);
  const acceptedAnswers = new Set<string>(
    [normCorrect, ...alternates.map(normalizeComparisonText)].filter((s) => s.length > 0),
  );
  const normSolved = normalizeComparisonText(rubric.solvedAnswer ?? '');
  if (!normSolved || !acceptedAnswers.has(normSolved)) {
    reasons.push('rubric_solution_mismatch');
  }

  // MCQ structural + option-to-answer consistency checks (S7-R1-F3)
  if (item.kind === 'mcq') {
    const opts = item.options ?? [];
    if (opts.length < 3) {
      reasons.push('insufficient_mcq_options');
    } else {
      const seenText = new Set<string>();
      const optionById = new Map<string, QuizOptionDraft>();
      for (const opt of opts) {
        const norm = normalizeComparisonText(opt.text);
        if (!norm || seenText.has(norm)) reasons.push('duplicate_or_empty_mcq_option');
        if (!opt.optionId.trim() || optionById.has(opt.optionId)) reasons.push('duplicate_mcq_option_id');
        seenText.add(norm);
        optionById.set(opt.optionId, opt);
      }
      const selected = item.correctOptionId ? optionById.get(item.correctOptionId) : undefined;
      if (!selected) {
        reasons.push('missing_or_invalid_correct_option_id');
      } else {
        if (!acceptedAnswers.has(normalizeComparisonText(selected.text))) {
          reasons.push('correct_option_text_mismatch');
        }
        // S7-R2-N1: Ensure no distractor option matches an alternate accepted answer
        for (const opt of opts) {
          if (opt.optionId !== selected.optionId && acceptedAnswers.has(normalizeComparisonText(opt.text))) {
            reasons.push('distractor_matches_accepted_answer');
            break;
          }
        }
      }
    }
  }

  if (reasons.length > 0) {
    return { publishable: false, reasons, validatedItem: null };
  }
  return { publishable: true, reasons: [], validatedItem: item };
}

/**
 * Projects a validated quiz item for the student UI.
 * Fail-closed: solutions are revealed ONLY in `review` mode or after `attemptSubmitted === true`.
 */
export function projectQuizItemForStudent(
  item: QuizItemDraft,
  opts: { readonly mode: 'practice' | 'review'; readonly attemptSubmitted: boolean },
): StudentQuizView {
  const reveal = opts.mode === 'review' || (opts.mode === 'practice' && opts.attemptSubmitted === true);
  const base = {
    itemId: item.itemId,
    kind: item.kind,
    difficulty: item.difficulty,
    skillTags: item.skillTags,
    stem: item.stem,
    ...(item.options ? { options: item.options } : {}),
    sources: item.sources,
  };
  if (!reveal) {
    return { ...base, solutionHidden: true };
  }
  return {
    ...base,
    solutionHidden: false,
    correctOptionId: item.correctOptionId ?? null,
    correctAnswer: item.correctAnswer,
    alternateAcceptedAnswers: item.alternateAcceptedAnswers ?? [],
    solutionSteps: item.solutionSteps,
    explanation: item.explanation,
  };
}

// ============================================================================
// F49 — Grounded Flashcard Drafting & Versioned FSRS-5 Optional Challenger
// ============================================================================

export interface GroundedFlashcardDraft {
  readonly front: string;
  readonly back: string;
  readonly formula?: string | null;
  readonly codeSnippet?: string | null;
  readonly subjectId: string | null;
  readonly tags: readonly string[];
  readonly sources: readonly GroundedSourceSpanRef[];
}

export interface ValidatedFlashcardProposal {
  readonly digestSha256: string;
  readonly draft: GroundedFlashcardDraft;
  readonly confirmRequired: true;
  readonly inferredRating: null;
  readonly expiresAtUtc: string;
}

export function computeFlashcardContentDigest(draft: GroundedFlashcardDraft): string {
  return sha256Hex(
    canonicalSnapshotJson({
      subjectId: draft.subjectId,
      front: normalizeComparisonText(draft.front),
      back: normalizeComparisonText(draft.back),
      formula: draft.formula ? draft.formula.trim() : null,
      codeSnippet: draft.codeSnippet ? draft.codeSnippet.trim() : null,
    }),
  );
}

export function validateFlashcardDraftBatch(args: {
  readonly drafts: readonly GroundedFlashcardDraft[];
  readonly existingDigests: ReadonlySet<string>;
  readonly allowedRepresentationKeys: ReadonlySet<string>;
  readonly nowUtc: string;
  readonly ttlMinutes?: number;
}): {
  readonly accepted: readonly ValidatedFlashcardProposal[];
  readonly rejected: readonly { readonly index: number; readonly reasons: readonly string[] }[];
} {
  const ttlMinutes = args.ttlMinutes ?? 15;
  if (!Number.isSafeInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 1440) {
    throw new Error(`Invalid flashcard proposal ttlMinutes: ${ttlMinutes}`);
  }
  const expiresAtUtc = Temporal.Instant.from(args.nowUtc)
    .add({ seconds: ttlMinutes * 60 })
    .toString()
    .replace(/\.\d+Z$/, 'Z');
  const seenBatch = new Set<string>(args.existingDigests);
  const accepted: ValidatedFlashcardProposal[] = [];
  const rejected: { readonly index: number; readonly reasons: readonly string[] }[] = [];

  for (let i = 0; i < args.drafts.length; i += 1) {
    const d = args.drafts[i];
    const reasons: string[] = [];
    if (!d.front.trim()) reasons.push('empty_front');
    if (!d.back.trim()) reasons.push('empty_back');
    if (d.sources.length === 0) reasons.push('missing_source_citations');

    for (const s of d.sources) {
      const key = `${s.sourceId}:${s.representationId}`;
      if (!args.allowedRepresentationKeys.has(key)) {
        reasons.push(`ungrounded_source:${key}`);
      }
      if (!isValidSourceSpan(s)) {
        reasons.push(`invalid_source_span:${s.sourceId}`);
      }
    }

    for (const field of [d.front, d.back, d.formula ?? '']) {
      if (!field) continue;
      const safe = validateSafeLatexText(field);
      if (!safe.safe) {
        reasons.push(`unsafe_math_or_html:${safe.reason ?? 'blocked'}`);
        break;
      }
    }

    const digest = computeFlashcardContentDigest(d);
    if (seenBatch.has(digest)) {
      reasons.push('duplicate_card_blocked');
    }

    if (reasons.length > 0) {
      rejected.push({ index: i, reasons });
    } else {
      seenBatch.add(digest);
      accepted.push({
        digestSha256: digest,
        draft: d,
        confirmRequired: true,
        inferredRating: null,
        expiresAtUtc,
      });
    }
  }

  return { accepted, rejected };
}

export type FsrsRating = 1 | 2 | 3 | 4; // 1=Again, 2=Hard, 3=Good, 4=Easy

export interface FsrsCardState {
  readonly schedulerVersion: 'fsrs-5@v1';
  readonly stabilityDays: number;
  readonly difficulty: number; // 1..10
  readonly reps: number;
  readonly lapses: number;
  readonly lastReviewUtc: string | null;
}

export interface FsrsScheduleResult {
  readonly scheduled: boolean;
  readonly reasonCode: 'scheduled' | 'fsrs_challenger_disabled' | 'invalid_input';
  readonly nextState: FsrsCardState | null;
  readonly intervalDays: number | null;
  readonly nextReviewUtc: string | null;
  readonly retrievability: number | null;
}

// Standard FSRS-5 19-parameter default weights (open-spaced-repetition FSRS-5)
const FSRS5_W = [
  0.40255, 1.18385, 3.173, 15.69105, 7.1949, 0.5345, 1.4604, 0.0046, 1.54575, 0.1192,
  1.01925, 1.9395, 0.11, 0.29605, 2.2698, 0.2315, 2.9898, 0.51655, 0.6621,
] as const;
const FSRS5_FACTOR = 19 / 81;
const FSRS5_DECAY = -0.5;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function computeFsrsRetrievability(elapsedDays: number, stabilityDays: number): number {
  if (!Number.isFinite(elapsedDays) || !Number.isFinite(stabilityDays)) return 0;
  if (stabilityDays <= 0 || elapsedDays <= 0) return 1;
  return Math.pow(1 + (FSRS5_FACTOR * elapsedDays) / stabilityDays, FSRS5_DECAY);
}

/**
 * Pure versioned FSRS-5 optional challenger scheduler (`fsrsEnabled: false` default).
 * Validates rating (1..4), retention, integer maxIntervalDays, finite state, and
 * strictly rejects backdated timestamps (S7-R1-F4).
 */
export function scheduleFsrsReview(args: {
  readonly state: FsrsCardState | null;
  readonly rating: FsrsRating;
  readonly reviewedAtUtc: string;
  readonly fsrsEnabled: boolean;
  readonly desiredRetention?: number;
  readonly maxIntervalDays?: number;
}): FsrsScheduleResult {
  if (args.fsrsEnabled !== true) {
    return {
      scheduled: false,
      reasonCode: 'fsrs_challenger_disabled',
      nextState: null,
      intervalDays: null,
      nextReviewUtc: null,
      retrievability: null,
    };
  }

  const invalid: FsrsScheduleResult = {
    scheduled: false,
    reasonCode: 'invalid_input',
    nextState: null,
    intervalDays: null,
    nextReviewUtc: null,
    retrievability: null,
  };

  if (args.rating !== 1 && args.rating !== 2 && args.rating !== 3 && args.rating !== 4) {
    return invalid;
  }
  const retention = args.desiredRetention ?? 0.9;
  const maxInterval = args.maxIntervalDays ?? 365;
  if (
    !Number.isFinite(retention) ||
    retention <= 0.5 ||
    retention >= 0.99 ||
    !Number.isSafeInteger(maxInterval) ||
    maxInterval < 1 ||
    maxInterval > 36500
  ) {
    return invalid;
  }

  let nowInst: Temporal.Instant;
  try {
    nowInst = Temporal.Instant.from(args.reviewedAtUtc);
  } catch {
    return invalid;
  }

  const r = args.rating;
  let stability: number;
  let difficulty: number;
  let reps: number;
  let lapses: number;
  let retrievability: number;

  if (!args.state || args.state.reps === 0 || !args.state.lastReviewUtc) {
    stability = FSRS5_W[r - 1];
    difficulty = clamp(FSRS5_W[4] - Math.exp(FSRS5_W[5] * (r - 1)) + 1, 1, 10);
    reps = 1;
    lapses = r === 1 ? 1 : 0;
    retrievability = 1;
  } else {
    if (
      !Number.isFinite(args.state.stabilityDays) ||
      args.state.stabilityDays <= 0 ||
      !Number.isFinite(args.state.difficulty) ||
      args.state.difficulty < 1 ||
      args.state.difficulty > 10 ||
      !Number.isSafeInteger(args.state.reps) ||
      args.state.reps < 0 ||
      !Number.isSafeInteger(args.state.lapses) ||
      args.state.lapses < 0
    ) {
      return invalid;
    }

    let prevInst: Temporal.Instant;
    try {
      prevInst = Temporal.Instant.from(args.state.lastReviewUtc);
    } catch {
      return invalid;
    }
    if (nowInst.epochNanoseconds < prevInst.epochNanoseconds) {
      // S7-R1-F4: Reject backdated reviews instead of clamping to 0
      return invalid;
    }

    const elapsedDays = Number(nowInst.epochNanoseconds - prevInst.epochNanoseconds) / (86_400 * 1e9);
    retrievability = computeFsrsRetrievability(elapsedDays, args.state.stabilityDays);
    const prevD = args.state.difficulty;
    const prevS = Math.max(0.1, args.state.stabilityDays);

    const dInitGood = FSRS5_W[4] - Math.exp(FSRS5_W[5] * 2) + 1;
    const deltaD = -FSRS5_W[6] * (r - 3);
    const nextDMean = prevD + deltaD * ((10 - prevD) / 9);
    difficulty = clamp(FSRS5_W[7] * dInitGood + (1 - FSRS5_W[7]) * nextDMean, 1, 10);

    if (elapsedDays < 1) {
      // FSRS-5 same-day short-term stability update using w17 and w18 (S7-R1-N3)
      stability = Math.max(0.1, prevS * Math.exp(FSRS5_W[17] * (r - 3 + FSRS5_W[18])));
      lapses = r === 1 ? args.state.lapses + 1 : args.state.lapses;
    } else if (r === 1) {
      stability = Math.max(
        0.1,
        FSRS5_W[11] *
          Math.pow(difficulty, -FSRS5_W[12]) *
          (Math.pow(prevS + 1, FSRS5_W[13]) - 1) *
          Math.exp(FSRS5_W[14] * (1 - retrievability)),
      );
      lapses = args.state.lapses + 1;
    } else {
      const hardPenalty = r === 2 ? FSRS5_W[15] : 1;
      const easyBonus = r === 4 ? FSRS5_W[16] : 1;
      const sInc =
        1 +
        Math.exp(FSRS5_W[8]) *
          (11 - difficulty) *
          Math.pow(prevS, -FSRS5_W[9]) *
          (Math.exp(FSRS5_W[10] * (1 - retrievability)) - 1) *
          hardPenalty *
          easyBonus;
      stability = Math.max(0.1, prevS * sInc);
      lapses = args.state.lapses;
    }
    reps = args.state.reps + 1;
  }

  const rawInterval = (stability / FSRS5_FACTOR) * (Math.pow(retention, 1 / FSRS5_DECAY) - 1);
  if (!Number.isFinite(rawInterval)) return invalid;
  const intervalDays = clamp(Math.round(rawInterval), 1, maxInterval);
  const nextReviewUtc = nowInst
    .add({ seconds: intervalDays * 86_400 })
    .toString()
    .replace(/\.\d+Z$/, 'Z');

  return {
    scheduled: true,
    reasonCode: 'scheduled',
    nextState: {
      schedulerVersion: 'fsrs-5@v1',
      stabilityDays: Number(stability.toFixed(4)),
      difficulty: Number(difficulty.toFixed(4)),
      reps,
      lapses,
      lastReviewUtc: args.reviewedAtUtc,
    },
    intervalDays,
    nextReviewUtc,
    retrievability: Number(retrievability.toFixed(4)),
  };
}

// ============================================================================
// F51 — Constrained Timezone/DST-Safe Revision-Plan Skill (Proposals Only)
// ============================================================================

export interface RevisionGoalItem {
  readonly goalId: string;
  readonly subjectId: string;
  readonly title: string;
  readonly deadlineDate: string; // YYYY-MM-DD (local date in user's timeZone)
  readonly estimatedMinutes: number;
  readonly explicitPriority: 1 | 2 | 3; // 1 = highest, explicitly supplied by student
}

export interface CalendarBusyInterval {
  readonly startsAtUtc: string;
  readonly endsAtUtc: string;
}

export interface RevisionPlanInput {
  readonly ownerId: string;
  readonly timeZone: string;
  readonly startDate: string; // YYYY-MM-DD
  readonly horizonDays: number; // 1..30
  readonly dailyStartHour: number; // 0..23
  readonly dailyEndHour: number; // 1..24
  readonly dailyMaxMinutes: number;
  readonly sessionMinutes: number; // 30..180
  readonly goals: readonly RevisionGoalItem[];
  readonly busyIntervals: readonly CalendarBusyInterval[];
  readonly nowUtc: string;
  readonly ttlMinutes?: number;
}

export interface ProposedRevisionSession {
  readonly goalId: string;
  readonly subjectId: string;
  readonly title: string;
  readonly localDate: string;
  readonly startsAtUtc: string;
  readonly endsAtUtc: string;
  readonly durationMinutes: number;
}

export interface RevisionPlanProposalResult {
  readonly ok: boolean;
  readonly reasonCode:
    | 'proposal_ready'
    | 'explicit_priorities_required'
    | 'invalid_constraints';
  readonly proposalOnly: true;
  readonly autoScheduled: false;
  readonly snapshotSha256: string | null;
  readonly expiresAtUtc: string | null;
  readonly assumptions: readonly string[];
  readonly sessions: readonly ProposedRevisionSession[];
  readonly unscheduledGoalIds: readonly string[];
}

export function computeRevisionSnapshotSha256(input: RevisionPlanInput): string {
  return sha256Hex(
    canonicalSnapshotJson({
      ownerId: input.ownerId,
      timeZone: input.timeZone,
      startDate: input.startDate,
      horizonDays: input.horizonDays,
      dailyStartHour: input.dailyStartHour,
      dailyEndHour: input.dailyEndHour,
      dailyMaxMinutes: input.dailyMaxMinutes,
      sessionMinutes: input.sessionMinutes,
      goals: input.goals,
      busyIntervals: input.busyIntervals,
    }),
  );
}

/**
 * Generates a feasible, non-overlapping, timezone/DST-safe revision plan proposal.
 * Guarantees: proposals ONLY (never silently schedules), explicit priorities required,
 * exact next-day midnight for dailyEndHour === 24, full integer/date/timezone/busy validation,
 * never exceeds daily study cap, and binds exact snapshot SHA-256 + expiry (S7-R1-F5).
 */
export function generateConstrainedRevisionPlan(
  input: RevisionPlanInput,
): RevisionPlanProposalResult {
  const fail = (
    reasonCode: 'explicit_priorities_required' | 'invalid_constraints',
  ): RevisionPlanProposalResult => ({
    ok: false,
    reasonCode,
    proposalOnly: true,
    autoScheduled: false,
    snapshotSha256: null,
    expiresAtUtc: null,
    assumptions: [],
    sessions: [],
    unscheduledGoalIds: [],
  });

  const ttlMinutes = input.ttlMinutes ?? 15;
  if (
    !input.ownerId?.trim() ||
    !input.timeZone?.trim() ||
    !Number.isSafeInteger(input.horizonDays) ||
    input.horizonDays < 1 ||
    input.horizonDays > 30 ||
    !Number.isSafeInteger(input.dailyStartHour) ||
    input.dailyStartHour < 0 ||
    input.dailyStartHour > 23 ||
    !Number.isSafeInteger(input.dailyEndHour) ||
    input.dailyEndHour < 1 ||
    input.dailyEndHour > 24 ||
    input.dailyEndHour <= input.dailyStartHour ||
    !Number.isSafeInteger(input.dailyMaxMinutes) ||
    input.dailyMaxMinutes < 30 ||
    input.dailyMaxMinutes > 1440 ||
    !Number.isSafeInteger(input.sessionMinutes) ||
    input.sessionMinutes < 30 ||
    input.sessionMinutes > 180 ||
    input.sessionMinutes > input.dailyMaxMinutes ||
    !Number.isSafeInteger(ttlMinutes) ||
    ttlMinutes < 1 ||
    ttlMinutes > 1440
  ) {
    return fail('invalid_constraints');
  }

  let startPlain: Temporal.PlainDate;
  let nowInstant: Temporal.Instant;
  try {
    startPlain = Temporal.PlainDate.from(input.startDate);
    nowInstant = Temporal.Instant.from(input.nowUtc);
    // Validate timezone eagerly
    startPlain.toZonedDateTime({
      timeZone: input.timeZone,
      plainTime: Temporal.PlainTime.from({ hour: input.dailyStartHour, minute: 0 }),
    });
  } catch {
    return fail('invalid_constraints');
  }

  const seenGoalIds = new Set<string>();
  const normalizedGoals: RevisionGoalItem[] = [];
  for (const g of input.goals) {
    if (g.explicitPriority !== 1 && g.explicitPriority !== 2 && g.explicitPriority !== 3) {
      return fail('explicit_priorities_required');
    }
    if (
      !g.goalId?.trim() ||
      !g.subjectId?.trim() ||
      !g.title?.trim() ||
      seenGoalIds.has(g.goalId) ||
      !Number.isSafeInteger(g.estimatedMinutes) ||
      g.estimatedMinutes <= 0
    ) {
      return fail('invalid_constraints');
    }
    let deadlinePlain: Temporal.PlainDate;
    try {
      deadlinePlain = Temporal.PlainDate.from(g.deadlineDate);
    } catch {
      return fail('invalid_constraints');
    }
    seenGoalIds.add(g.goalId);
    normalizedGoals.push({ ...g, deadlineDate: deadlinePlain.toString() });
  }

  const busy: { readonly startNs: bigint; readonly endNs: bigint }[] = [];
  try {
    for (const b of input.busyIntervals) {
      const startNs = Temporal.Instant.from(b.startsAtUtc).epochNanoseconds;
      const endNs = Temporal.Instant.from(b.endsAtUtc).epochNanoseconds;
      if (endNs <= startNs) return fail('invalid_constraints');
      busy.push({ startNs, endNs });
    }
  } catch {
    return fail('invalid_constraints');
  }

  const remainingMinutes = new Map<string, number>();
  const sortedGoals = [...normalizedGoals].sort((a, b) => {
    const dl = a.deadlineDate.localeCompare(b.deadlineDate);
    if (dl !== 0) return dl;
    if (a.explicitPriority !== b.explicitPriority) return a.explicitPriority - b.explicitPriority;
    return a.goalId.localeCompare(b.goalId);
  });
  for (const g of sortedGoals) {
    remainingMinutes.set(g.goalId, g.estimatedMinutes);
  }

  const sessions: ProposedRevisionSession[] = [];
  const blockNs = BigInt(input.sessionMinutes) * 60_000_000_000n;

  for (let dayIdx = 0; dayIdx < input.horizonDays; dayIdx += 1) {
    const day = startPlain.add({ days: dayIdx });
    const dayStr = day.toString();
    let dayScheduledMinutes = 0;

    // Exact DST-safe window; dailyEndHour === 24 maps cleanly to next day 00:00 (S7-R1-F5)
    const winStart = day
      .toZonedDateTime({
        timeZone: input.timeZone,
        plainTime: Temporal.PlainTime.from({ hour: input.dailyStartHour, minute: 0 }),
      })
      .toInstant();
    const winEnd =
      input.dailyEndHour === 24
        ? day
            .add({ days: 1 })
            .toZonedDateTime({
              timeZone: input.timeZone,
              plainTime: Temporal.PlainTime.from({ hour: 0, minute: 0 }),
            })
            .toInstant()
        : day
            .toZonedDateTime({
              timeZone: input.timeZone,
              plainTime: Temporal.PlainTime.from({ hour: input.dailyEndHour, minute: 0 }),
            })
            .toInstant();

    let cursorNs = winStart.epochNanoseconds;
    const winEndNs = winEnd.epochNanoseconds;

    while (
      cursorNs + blockNs <= winEndNs &&
      dayScheduledMinutes + input.sessionMinutes <= input.dailyMaxMinutes
    ) {
      const slotEndNs = cursorNs + blockNs;
      const conflict = busy.find((b) => cursorNs < b.endNs && slotEndNs > b.startNs);
      if (conflict) {
        cursorNs = conflict.endNs > cursorNs ? conflict.endNs : cursorNs + 15n * 60_000_000_000n;
        continue;
      }

      const goal = sortedGoals.find(
        (g) => g.deadlineDate >= dayStr && (remainingMinutes.get(g.goalId) ?? 0) > 0,
      );
      if (!goal) break;

      const startsAtUtc = Temporal.Instant.fromEpochNanoseconds(cursorNs)
        .toString()
        .replace(/\.\d+Z$/, 'Z');
      const endsAtUtc = Temporal.Instant.fromEpochNanoseconds(slotEndNs)
        .toString()
        .replace(/\.\d+Z$/, 'Z');

      sessions.push({
        goalId: goal.goalId,
        subjectId: goal.subjectId,
        title: `Revision: ${goal.title}`,
        localDate: dayStr,
        startsAtUtc,
        endsAtUtc,
        durationMinutes: input.sessionMinutes,
      });

      const prevRem = remainingMinutes.get(goal.goalId) ?? 0;
      remainingMinutes.set(goal.goalId, Math.max(0, prevRem - input.sessionMinutes));
      dayScheduledMinutes += input.sessionMinutes;
      cursorNs = slotEndNs;
    }
  }

  const unscheduledGoalIds = sortedGoals
    .filter((g) => (remainingMinutes.get(g.goalId) ?? 0) > 0)
    .map((g) => g.goalId);

  const expiresAtUtc = nowInstant
    .add({ seconds: ttlMinutes * 60 })
    .toString()
    .replace(/\.\d+Z$/, 'Z');

  return {
    ok: true,
    reasonCode: 'proposal_ready',
    proposalOnly: true,
    autoScheduled: false,
    snapshotSha256: computeRevisionSnapshotSha256(input),
    expiresAtUtc,
    assumptions: [
      `Time zone: ${input.timeZone}`,
      `Daily cap: ${input.dailyMaxMinutes} min (${input.sessionMinutes}-min blocks between ${String(input.dailyStartHour).padStart(2, '0')}:00 and ${String(input.dailyEndHour).padStart(2, '0')}:00)`,
      'Ordering: earliest deadline first, then explicit student priority',
      'Proposals only: nothing is written to your calendar until you confirm',
    ],
    sessions,
    unscheduledGoalIds,
  };
}

export function isRevisionPlanFresh(
  plan: Pick<RevisionPlanProposalResult, 'snapshotSha256' | 'expiresAtUtc'>,
  currentSnapshotSha256: string,
  nowUtc: string,
): { readonly fresh: boolean; readonly reasonCode: 'fresh' | 'snapshot_stale' | 'plan_expired' } {
  if (!plan.snapshotSha256 || plan.snapshotSha256 !== currentSnapshotSha256) {
    return { fresh: false, reasonCode: 'snapshot_stale' };
  }
  if (!plan.expiresAtUtc) {
    return { fresh: false, reasonCode: 'plan_expired' };
  }
  try {
    const nowInst = Temporal.Instant.from(nowUtc);
    const expInst = Temporal.Instant.from(plan.expiresAtUtc);
    if (Temporal.Instant.compare(nowInst, expInst) >= 0) {
      return { fresh: false, reasonCode: 'plan_expired' };
    }
    return { fresh: true, reasonCode: 'fresh' };
  } catch {
    return { fresh: false, reasonCode: 'plan_expired' };
  }
}

// ============================================================================
// P1-04 — Bounded Server-Generated Hint Progression State (`study.hint`)
// ============================================================================

export type HintLevel = 1 | 2 | 3;

export interface HintState {
  readonly exerciseId: string;
  readonly conversationId: string;
  readonly hintLevel: HintLevel;
  readonly previousHints: readonly string[];
  readonly studentAttempt?: string;
  readonly solutionExplicitlyRequested: boolean;
}

export interface BuildHintStateInput {
  readonly exerciseId: string;
  readonly conversationId: string;
  readonly hintLevel?: number;
  readonly previousHints?: readonly string[];
  readonly studentAttempt?: string | null;
  readonly solutionExplicitlyRequested?: boolean;
}

const MAX_PREVIOUS_HINTS = 3;
const MAX_HINT_ENTRY_CHARS = 280;
const MAX_STUDENT_ATTEMPT_CHARS = 1500;
const SAFE_ENTITY_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function sanitizeHintText(raw: string, maxChars: number): string | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  const bounded = collapsed.slice(0, maxChars);
  if (!validateSafeLatexText(bounded).safe) return null;
  return bounded;
}

/**
 * Constructs a validated, bounded server-owned HintState bound to a specific exercise & conversation
 * so `study.hint` escalates deterministically (level 1 -> 2 -> 3) without repeating prior hints
 * or prematurely revealing the full solution.
 */
export function buildBoundedHintState(input: BuildHintStateInput): HintState {
  if (!input || !SAFE_ENTITY_ID_RE.test(input.exerciseId) || !SAFE_ENTITY_ID_RE.test(input.conversationId)) {
    throw new Error('invalid_hint_state_binding');
  }
  const cleanPrevious: string[] = [];
  if (Array.isArray(input.previousHints)) {
    for (const h of input.previousHints) {
      if (cleanPrevious.length >= MAX_PREVIOUS_HINTS) break;
      const safe = sanitizeHintText(h, MAX_HINT_ENTRY_CHARS);
      if (safe && !cleanPrevious.includes(safe)) {
        cleanPrevious.push(safe);
      }
    }
  }
  const rawLevel =
    typeof input.hintLevel === 'number' && Number.isSafeInteger(input.hintLevel)
      ? input.hintLevel
      : cleanPrevious.length + 1;
  const hintLevel = Math.min(3, Math.max(1, rawLevel)) as HintLevel;
  const attempt =
    typeof input.studentAttempt === 'string' && input.studentAttempt.trim().length > 0
      ? sanitizeHintText(input.studentAttempt, MAX_STUDENT_ATTEMPT_CHARS) ?? undefined
      : undefined;

  return Object.freeze({
    exerciseId: input.exerciseId,
    conversationId: input.conversationId,
    hintLevel,
    previousHints: Object.freeze(cleanPrevious),
    ...(attempt ? { studentAttempt: attempt } : {}),
    solutionExplicitlyRequested: input.solutionExplicitlyRequested === true,
  });
}

export function advanceHintState(
  current: HintState,
  deliveredHint: string,
  options: { readonly studentAttempt?: string | null; readonly solutionExplicitlyRequested?: boolean } = {},
): HintState {
  const safeHint = sanitizeHintText(deliveredHint, MAX_HINT_ENTRY_CHARS);
  const nextHints = safeHint
    ? [...current.previousHints, safeHint].slice(-MAX_PREVIOUS_HINTS)
    : [...current.previousHints];
  return buildBoundedHintState({
    exerciseId: current.exerciseId,
    conversationId: current.conversationId,
    hintLevel: Math.min(3, current.hintLevel + 1),
    previousHints: nextHints,
    studentAttempt: options.studentAttempt !== undefined ? options.studentAttempt : current.studentAttempt,
    solutionExplicitlyRequested:
      options.solutionExplicitlyRequested !== undefined
        ? options.solutionExplicitlyRequested
        : current.solutionExplicitlyRequested,
  });
}

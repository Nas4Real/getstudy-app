import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRevisionSnapshotSha256,
  generateConstrainedRevisionPlan,
  isRevisionPlanFresh,
  projectQuizItemForStudent,
  scheduleFsrsReview,
  validateFlashcardDraftBatch,
  validateQuizItemWithRubric,
} from '../src/lib/ai/study-workflows.ts';

test('F48: grounded quiz validator requires independent rubric agreement, blocks ambiguity/self-review/unsafe math, and hides answers in practice mode', () => {
  const allowedReps = new Set(['doc-1:rep-v1']);
  const baseItem = {
    itemId: 'q-1',
    kind: 'mcq',
    difficulty: 'medium',
    skillTags: ['integration', 'analysis'],
    stem: 'Compute $\\int_0^1 2x\\,dx$.',
    options: [
      { optionId: 'a', text: '0' },
      { optionId: 'b', text: '1' },
      { optionId: 'c', text: '2' },
    ],
    correctOptionId: 'b',
    correctAnswer: '1',
    alternateAcceptedAnswers: ['1.0'],
    solutionSteps: ['Antiderivative of $2x$ is $x^2$.', '$1^2 - 0^2 = 1$.'],
    explanation: 'By the Fundamental Theorem of Calculus, the value is $1$.',
    sources: [{ sourceId: 'doc-1', representationId: 'rep-v1', page: 2, startOffset: 10, endOffset: 55 }],
    generatorModelFamily: 'qwen4',
  };

  // 1. Valid independent rubric passes
  const ok = validateQuizItemWithRubric(
    baseItem,
    {
      validatorModelFamily: 'deepseek-v4',
      verdict: 'valid',
      solvedAnswer: '1.0',
      ambiguousStem: false,
      distractorOverlap: false,
      verifiedSources: true,
    },
    allowedReps,
  );
  assert.equal(ok.publishable, true);
  assert.ok(ok.validatedItem);

  // 2. Practice mode before attempt hides solution/answer completely (zero mode leak)
  const practiceHidden = projectQuizItemForStudent(ok.validatedItem, {
    mode: 'practice',
    attemptSubmitted: false,
  });
  assert.equal(practiceHidden.solutionHidden, true);
  assert.equal('correctAnswer' in practiceHidden, false);
  assert.equal('correctOptionId' in practiceHidden, false);
  assert.equal('solutionSteps' in practiceHidden, false);

  const practiceRevealed = projectQuizItemForStudent(ok.validatedItem, {
    mode: 'practice',
    attemptSubmitted: true,
  });
  assert.equal(practiceRevealed.solutionHidden, false);
  assert.equal(practiceRevealed.correctOptionId, 'b');

  // 3. Same model family (self-review), wrong solution, ambiguous stem, duplicate distractors, or ungrounded source fail closed
  const bad = validateQuizItemWithRubric(
    {
      ...baseItem,
      options: [
        { optionId: 'a', text: '1' },
        { optionId: 'b', text: '1' },
        { optionId: 'c', text: '2' },
      ],
      sources: [{ sourceId: 'doc-999', representationId: 'fake', page: 1, startOffset: 0, endOffset: 10 }],
    },
    {
      validatorModelFamily: 'qwen4',
      verdict: 'valid',
      solvedAnswer: '2',
      ambiguousStem: true,
      distractorOverlap: true,
      verifiedSources: false,
    },
    allowedReps,
  );
  assert.equal(bad.publishable, false);
  assert.ok(bad.reasons.includes('non_independent_rubric_validator'));
  assert.ok(bad.reasons.includes('ambiguous_stem'));
  assert.ok(bad.reasons.includes('rubric_solution_mismatch'));
  assert.ok(bad.reasons.includes('duplicate_or_empty_mcq_option'));
  assert.ok(bad.reasons.some((r) => r.startsWith('ungrounded_source:')));
});

test('F49: flashcard batch blocks duplicates/unsafe LaTeX/ungrounded cards with zero inferred rating, and FSRS-5 challenger is disabled by default', () => {
  const allowedReps = new Set(['doc-1:rep-v1']);
  const validDraft = {
    front: 'Derivative of $\\sin(x)$',
    back: '$\\cos(x)$',
    formula: '\\frac{d}{dx}\\sin(x)=\\cos(x)',
    codeSnippet: null,
    subjectId: 'subj-math',
    tags: ['calculus'],
    sources: [{ sourceId: 'doc-1', representationId: 'rep-v1', page: 1, startOffset: 0, endOffset: 25 }],
  };

  const batch = validateFlashcardDraftBatch({
    drafts: [
      validDraft,
      validDraft, // duplicate in same batch!
      { ...validDraft, front: 'XSS <script>alert(1)</script>', back: 'bad' },
    ],
    existingDigests: new Set(),
    allowedRepresentationKeys: allowedReps,
    nowUtc: '2026-12-16T12:00:00Z',
  });
  assert.equal(batch.accepted.length, 1);
  assert.equal(batch.accepted[0].confirmRequired, true);
  assert.equal(batch.accepted[0].inferredRating, null);
  assert.equal(batch.rejected.length, 2);
  assert.ok(batch.rejected[0].reasons.includes('duplicate_card_blocked'));
  assert.ok(batch.rejected[1].reasons.some((r) => r.startsWith('unsafe_math_or_html:')));

  // FSRS-5 disabled by default
  const off = scheduleFsrsReview({
    state: null,
    rating: 3,
    reviewedAtUtc: '2026-12-16T12:00:00Z',
    fsrsEnabled: false,
  });
  assert.equal(off.scheduled, false);
  assert.equal(off.reasonCode, 'fsrs_challenger_disabled');

  // FSRS-5 enabled: Good -> Good increases interval; Again triggers lapse and resets short interval
  const r1 = scheduleFsrsReview({
    state: null,
    rating: 3,
    reviewedAtUtc: '2026-12-16T12:00:00Z',
    fsrsEnabled: true,
  });
  assert.equal(r1.scheduled, true);
  assert.ok(r1.intervalDays >= 1);
  assert.equal(r1.nextState.schedulerVersion, 'fsrs-5@v1');

  const r2 = scheduleFsrsReview({
    state: r1.nextState,
    rating: 3,
    reviewedAtUtc: r1.nextReviewUtc,
    fsrsEnabled: true,
  });
  assert.equal(r2.scheduled, true);
  assert.ok(r2.intervalDays > r1.intervalDays);

  const lapse = scheduleFsrsReview({
    state: r2.nextState,
    rating: 1,
    reviewedAtUtc: r2.nextReviewUtc,
    fsrsEnabled: true,
  });
  assert.equal(lapse.scheduled, true);
  assert.equal(lapse.nextState.lapses, 1);
  assert.ok(lapse.intervalDays < r2.intervalDays);
});

test('F51: constrained revision planner produces non-overlapping DST-safe proposals only, respects daily caps, and invalidates on snapshot change/expiry', () => {
  const input = {
    ownerId: 'owner-1',
    timeZone: 'Europe/Paris',
    startDate: '2026-12-17',
    horizonDays: 3,
    dailyStartHour: 14,
    dailyEndHour: 18,
    dailyMaxMinutes: 120,
    sessionMinutes: 60,
    goals: [
      {
        goalId: 'g-exam',
        subjectId: 'subj-math',
        title: 'Fourier Series Exam',
        deadlineDate: '2026-12-18',
        estimatedMinutes: 120,
        explicitPriority: 1,
      },
      {
        goalId: 'g-td',
        subjectId: 'subj-phys',
        title: 'Optics TD3',
        deadlineDate: '2026-12-19',
        estimatedMinutes: 120,
        explicitPriority: 2,
      },
    ],
    busyIntervals: [
      // Blocks 14:00-15:00 CET (13:00-14:00 UTC) on Dec 17
      { startsAtUtc: '2026-12-17T13:00:00Z', endsAtUtc: '2026-12-17T14:00:00Z' },
    ],
    nowUtc: '2026-12-16T12:00:00Z',
  };

  const plan = generateConstrainedRevisionPlan(input);
  assert.equal(plan.ok, true);
  assert.equal(plan.proposalOnly, true);
  assert.equal(plan.autoScheduled, false);
  assert.equal(plan.sessions.length, 4);
  assert.deepEqual(plan.unscheduledGoalIds, []);

  // First session on Dec 17 MUST skip the 13:00-14:00 UTC busy slot!
  assert.equal(plan.sessions[0].startsAtUtc, '2026-12-17T14:00:00Z');
  assert.equal(plan.sessions[0].goalId, 'g-exam');
  assert.equal(plan.sessions[1].startsAtUtc, '2026-12-17T15:00:00Z');

  // Freshness checks: valid before expiry, stale if deadline changes, expired after 15 min
  const currentHash = computeRevisionSnapshotSha256(input);
  assert.equal(isRevisionPlanFresh(plan, currentHash, '2026-12-16T12:05:00Z').fresh, true);

  const mutatedHash = computeRevisionSnapshotSha256({
    ...input,
    goals: [{ ...input.goals[0], deadlineDate: '2026-12-17' }, input.goals[1]],
  });
  assert.equal(isRevisionPlanFresh(plan, mutatedHash, '2026-12-16T12:05:00Z').reasonCode, 'snapshot_stale');
  assert.equal(isRevisionPlanFresh(plan, currentHash, '2026-12-16T12:15:00Z').reasonCode, 'plan_expired');
});

test('S7-R1-F3/F4/F5 regressions: MCQ option mismatch, FSRS rating/backdate/NaN guards, and F51 24:00 midnight + invalid constraints', () => {
  const allowedReps = new Set(['doc-1:rep-v1']);
  // S7-R1-F3: MCQ correctOptionId pointing to wrong text, case-only model family bypass, negative/NaN span, empty/unsafe alternate
  const mismatchedMcq = validateQuizItemWithRubric(
    {
      itemId: 'q-bad',
      kind: 'mcq',
      difficulty: 'easy',
      skillTags: ['math'],
      stem: '2 + 2 = ?',
      options: [
        { optionId: 'a', text: '3' },
        { optionId: 'b', text: '4' },
        { optionId: 'c', text: '5' },
      ],
      correctOptionId: 'a', // text '3' != correctAnswer '4'!
      correctAnswer: '4',
      alternateAcceptedAnswers: ['  ', '<script>alert(1)</script>'],
      solutionSteps: ['2 + 2 = 4'],
      explanation: 'Sum is 4',
      sources: [{ sourceId: 'doc-1', representationId: 'rep-v1', page: 1, startOffset: -1, endOffset: 10 }],
      generatorModelFamily: 'qwen4',
    },
    {
      validatorModelFamily: ' Qwen4 ',
      verdict: 'valid',
      solvedAnswer: '4',
      ambiguousStem: false,
      distractorOverlap: false,
      verifiedSources: true,
    },
    allowedReps,
  );
  assert.equal(mismatchedMcq.publishable, false);
  assert.ok(mismatchedMcq.reasons.includes('correct_option_text_mismatch'));
  assert.ok(mismatchedMcq.reasons.includes('non_independent_rubric_validator'));
  assert.ok(mismatchedMcq.reasons.includes('empty_alternate_answer'));
  assert.ok(mismatchedMcq.reasons.some((r) => r.startsWith('invalid_source_span:')));

  // S7-R2-N1: Distractor option matching an alternateAcceptedAnswers value fails closed deterministically
  const distractorCollision = validateQuizItemWithRubric(
    {
      itemId: 'q-alt-collision',
      kind: 'mcq',
      difficulty: 'easy',
      skillTags: ['math'],
      stem: 'Compute $\\int_0^1 2x\\,dx$.',
      options: [
        { optionId: 'a', text: '1' },
        { optionId: 'b', text: '1.0' }, // matches alternateAcceptedAnswers!
        { optionId: 'c', text: '2' },
      ],
      correctOptionId: 'a',
      correctAnswer: '1',
      alternateAcceptedAnswers: ['1.0'],
      solutionSteps: ['1'],
      explanation: '1',
      sources: [{ sourceId: 'doc-1', representationId: 'rep-v1', page: 1, startOffset: 0, endOffset: 10 }],
      generatorModelFamily: 'qwen4',
    },
    {
      validatorModelFamily: 'deepseek-v4',
      verdict: 'valid',
      solvedAnswer: '1',
      ambiguousStem: false,
      distractorOverlap: false,
      verifiedSources: true,
    },
    allowedReps,
  );
  assert.equal(distractorCollision.publishable, false);
  assert.ok(distractorCollision.reasons.includes('distractor_matches_accepted_answer'));

  // S7-R1-F4: FSRS invalid rating, NaN retention/maxInterval, and backdated timestamp fail closed (no throw)
  assert.equal(
    scheduleFsrsReview({
      state: null,
      rating: 5,
      reviewedAtUtc: '2026-12-16T12:00:00Z',
      fsrsEnabled: true,
    }).reasonCode,
    'invalid_input',
  );
  assert.equal(
    scheduleFsrsReview({
      state: null,
      rating: 3,
      reviewedAtUtc: '2026-12-16T12:00:00Z',
      fsrsEnabled: true,
      desiredRetention: Number.NaN,
    }).reasonCode,
    'invalid_input',
  );
  const first = scheduleFsrsReview({
    state: null,
    rating: 3,
    reviewedAtUtc: '2026-12-16T12:00:00Z',
    fsrsEnabled: true,
  });
  assert.equal(
    scheduleFsrsReview({
      state: first.nextState,
      rating: 3,
      reviewedAtUtc: '2026-12-15T12:00:00Z', // backdated!
      fsrsEnabled: true,
    }).reasonCode,
    'invalid_input',
  );

  // S7-R1-F5: dailyEndHour === 24 fits exact 23:00-24:00 60-min block; bad dates/busy/NaN return invalid_constraints without throwing
  const midnightPlan = generateConstrainedRevisionPlan({
    ownerId: 'owner-1',
    timeZone: 'UTC',
    startDate: '2026-12-17',
    horizonDays: 1,
    dailyStartHour: 23,
    dailyEndHour: 24,
    dailyMaxMinutes: 60,
    sessionMinutes: 60,
    goals: [
      {
        goalId: 'g-late',
        subjectId: 'subj-1',
        title: 'Late Review',
        deadlineDate: '2026-12-18',
        estimatedMinutes: 60,
        explicitPriority: 1,
      },
    ],
    busyIntervals: [],
    nowUtc: '2026-12-16T12:00:00Z',
  });
  assert.equal(midnightPlan.ok, true);
  assert.equal(midnightPlan.sessions.length, 1);
  assert.equal(midnightPlan.sessions[0].endsAtUtc, '2026-12-18T00:00:00Z');

  assert.equal(
    generateConstrainedRevisionPlan({
      ownerId: 'owner-1',
      timeZone: 'Invalid/Zone',
      startDate: '2026-12-17',
      horizonDays: 1,
      dailyStartHour: 10,
      dailyEndHour: 12,
      dailyMaxMinutes: 60,
      sessionMinutes: 60,
      goals: [],
      busyIntervals: [],
      nowUtc: '2026-12-16T12:00:00Z',
    }).reasonCode,
    'invalid_constraints',
  );
  assert.equal(
    generateConstrainedRevisionPlan({
      ownerId: 'owner-1',
      timeZone: 'UTC',
      startDate: '2026-12-17',
      horizonDays: 1,
      dailyStartHour: 10,
      dailyEndHour: 12,
      dailyMaxMinutes: 60,
      sessionMinutes: 60,
      goals: [
        {
          goalId: 'g-bad-date',
          subjectId: 'subj-1',
          title: 'Bad',
          deadlineDate: 'tomorrow',
          estimatedMinutes: 60,
          explicitPriority: 1,
        },
      ],
      busyIntervals: [],
      nowUtc: '2026-12-16T12:00:00Z',
    }).reasonCode,
    'invalid_constraints',
  );
  assert.equal(
    generateConstrainedRevisionPlan({
      ownerId: 'owner-1',
      timeZone: 'UTC',
      startDate: '2026-12-17',
      horizonDays: 1,
      dailyStartHour: 10,
      dailyEndHour: 12,
      dailyMaxMinutes: 60,
      sessionMinutes: 60,
      goals: [],
      busyIntervals: [{ startsAtUtc: '2026-12-17T11:00:00Z', endsAtUtc: '2026-12-17T10:00:00Z' }],
      nowUtc: '2026-12-16T12:00:00Z',
    }).reasonCode,
    'invalid_constraints',
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyProactiveSituation,
  findNextConflictFreeSlot,
  parseExplicitExamDetails,
  planProactiveCoachTurn,
} from '../src/lib/ai/proactive-study-coach.ts';
import { routeStudentChatIntent } from '../src/lib/ai/chat-intent-router.ts';

// ---------------------------------------------------------------------------
// 1. 55-Case Multilingual Golden Evaluation Corpus (EN / FR / MSA / Darija)
//    Prioritizes PRECISION: 0 false positives on study questions, mixed intents,
//    Darija negations, frustration-about-math, greetings, or chat-only requests.
// ---------------------------------------------------------------------------

const POSITIVE_CORPUS = [
  // pause_and_resume (EN / FR / MSA / Darija)
  { q: "I'm too tired to continue this chapter, maybe another time", expected: 'pause_and_resume', lang: 'en' },
  { q: 'Too tired to keep studying right now, let us continue tomorrow', expected: 'pause_and_resume', lang: 'en' },
  { q: "My brain is fried, I need a break and I'll resume later", expected: 'pause_and_resume', lang: 'en' },
  { q: 'I am exhausted from studying calculus, maybe tomorrow', expected: 'pause_and_resume', lang: 'en' },
  { q: 'Je suis trop fatigué pour continuer ce chapitre, on reprend demain', expected: 'pause_and_resume', lang: 'fr' },
  { q: "J'en peux plus aujourd'hui, je continue une autre fois", expected: 'pause_and_resume', lang: 'fr' },
  { q: 'Je suis crevé, je vais arrêter pour ce soir et reprendre demain', expected: 'pause_and_resume', lang: 'fr' },
  { q: 'تعبان برشا نكملو غدوة', expected: 'pause_and_resume', lang: 'ar' },
  { q: 'انا متعب جدا اليوم، لنكمل الدراسة غدا', expected: 'pause_and_resume', lang: 'ar' },
  { q: 'Ta3eb barcha lyoum, nkemlou ghodwa', expected: 'pause_and_resume', lang: 'ar' },
  { q: 'T3ebt yesser, nwaqef tawa w nkemel ghodwa', expected: 'pause_and_resume', lang: 'ar' },

  // casual_exam_mention (EN / FR / MSA / Darija)
  { q: "J'ai un DS de maths vendredi", expected: 'casual_exam_mention', lang: 'fr' },
  { q: "J'ai un examen de physique demain à 14h pendant 2h", expected: 'casual_exam_mention', lang: 'fr' },
  { q: 'I have a math midterm on Friday', expected: 'casual_exam_mention', lang: 'en' },
  { q: 'I have a physics exam tomorrow from 14:00 to 16:00', expected: 'casual_exam_mention', lang: 'en' },
  { q: '3andi devoir maths nhar el jem3a', expected: 'casual_exam_mention', lang: 'ar' },
  { q: 'عندي امتحان فيزياء نهار الجمعة', expected: 'casual_exam_mention', lang: 'ar' },
  { q: 'عندي فرض مراقبة في الرياضيات غدوة', expected: 'casual_exam_mention', lang: 'ar' },

  // forgetting_material (EN / FR / MSA / Darija)
  { q: 'I keep forgetting these trigonometry formulas', expected: 'forgetting_material', lang: 'en' },
  { q: 'I always forget the derivatives in Calculus', expected: 'forgetting_material', lang: 'en' },
  { q: "J'oublie toujours les formules de physique", expected: 'forgetting_material', lang: 'fr' },
  { q: 'Je retiens jamais les théorèmes de maths', expected: 'forgetting_material', lang: 'fr' },
  { q: 'ديما ننسى قواعد الرياضيات', expected: 'forgetting_material', lang: 'ar' },
  { q: 'Dima nensa les formules mta3 physique', expected: 'forgetting_material', lang: 'ar' },

  // assignment_overwhelm (EN / FR / MSA / Darija)
  { q: 'This math homework is way too big, I do not know where to start', expected: 'assignment_overwhelm', lang: 'en' },
  { q: 'This assignment is huge and overwhelming', expected: 'assignment_overwhelm', lang: 'en' },
  { q: 'Ce devoir de physique est trop long, je sais pas par où commencer', expected: 'assignment_overwhelm', lang: 'fr' },
  { q: 'Cette tâche est énorme, je suis dépassé', expected: 'assignment_overwhelm', lang: 'fr' },
  { q: 'الواجب هذا طويل برشا ما عرفتش منين نبدا', expected: 'assignment_overwhelm', lang: 'ar' },

  // falling_behind (EN / FR / MSA / Darija)
  { q: 'I fell behind in Physics this week', expected: 'falling_behind', lang: 'en' },
  { q: 'I am so behind in Maths', expected: 'falling_behind', lang: 'en' },
  { q: "J'ai pris beaucoup de retard en Physique", expected: 'falling_behind', lang: 'fr' },
  { q: 'Je suis en retard dans le cours de maths', expected: 'falling_behind', lang: 'fr' },
  { q: 'تأخرت برشا في الفيزياء', expected: 'falling_behind', lang: 'ar' },
  { q: 'Rani retard barcha fel maths', expected: 'falling_behind', lang: 'ar' },
];

const NEGATIVE_SHIELD_CORPUS = [
  // Mixed-intent: real academic question MUST win (never hijack!)
  '3andi devoir maths ghodwa, fasarli les suites',
  'فسرلي الدرس وبعد نعملو برنامج مراجعة',
  'I have a math exam Friday, explain integration by parts',
  "J'ai un DS de maths vendredi, explique-moi les limites",
  'Je suis fatigué de ne pas comprendre cette intégrale',
  "I'm tired of not understanding eigenvalues, explain them",
  'I keep forgetting how to compute the determinant, show me step by step',
  'Why do I keep forgetting the chain rule? Explain it intuitively',
  'Comment résoudre cette équation différentielle ?',
  'Explique-moi le chapitre sur les suites et prépare un planning',
  'Fasarli kifeh na3mlou la dérivée de ln(x)',
  'كيفاش نحسب النهاية متاع هذه الدالة؟',

  // Negations across EN / FR / AR / Darija
  'Manich ta3eb',
  'Mouch ta3eb lyoum',
  'Je ne suis pas fatigué, on continue',
  "I'm not tired at all, let's keep going",
  'مش تعبان نكملو توة',
  'لست متعبا الآن',

  // Chat-only / explicit no-suggestions boundary
  'Je veux juste parler, pas de suggestions',
  "I'm just venting, no suggestions please",
  'نحب نحكي برك بلاش اقتراحات',

  // Ordinary greetings & workspace commands (handled by existing router)
  'Bonjour',
  'Aslema',
  'Add a task Finish lab report due tomorrow',
  'Schedule a revision session for Math tomorrow at 18:00',
  'What exams do I have this week?',
  'Show me my pending tasks',
];

test('Golden multilingual corpus: positive situations match with expected kind', () => {
  assert.ok(POSITIVE_CORPUS.length >= 30, 'expected >= 30 positive cases');
  for (const c of POSITIVE_CORPUS) {
    const res = classifyProactiveSituation(c.q);
    assert.equal(
      res.matched,
      true,
      `Expected positive match for "${c.q}", got matched=false (${res.reason})`,
    );
    assert.equal(
      res.situation,
      c.expected,
      `Expected situation=${c.expected} for "${c.q}", got ${res.situation}`,
    );
    assert.equal(
      res.language,
      c.lang,
      `Expected language=${c.lang} for "${c.q}", got ${res.language}`,
    );
  }
});

test('Golden multilingual corpus: 0 false positives on study questions, mixed intents, negations & chat-only', () => {
  assert.ok(NEGATIVE_SHIELD_CORPUS.length >= 25, 'expected >= 25 negative shield cases');
  for (const q of NEGATIVE_SHIELD_CORPUS) {
    const res = classifyProactiveSituation(q);
    assert.equal(
      res.matched,
      false,
      `FALSE POSITIVE on shield prompt "${q}" -> matched ${res.matched ? res.situation : 'none'}`,
    );
  }
});

test('Chat-only boundary returns empathetic reply flag without triggering any offer', () => {
  const fr = classifyProactiveSituation('Je veux juste parler, pas de suggestions');
  assert.equal(fr.matched, false);
  assert.equal(fr.reason, 'chat_only_boundary');
  assert.equal(fr.chatOnly, true);

  const en = classifyProactiveSituation("I'm just venting, no suggestions please");
  assert.equal(en.matched, false);
  assert.equal(en.chatOnly, true);
});

// ---------------------------------------------------------------------------
// 2. Strict 5-Condition Exam Scheduling (Amendment E)
// ---------------------------------------------------------------------------

test('Strict exam parser never invents start time or duration when omitted', () => {
  const base = { nowIso: '2026-05-11T10:00:00Z', timeZone: 'Africa/Tunis' }; // Monday

  // Missing both time and duration
  const vagueFr = parseExplicitExamDetails("J'ai un DS de maths vendredi", base);
  assert.equal(vagueFr.hasAllRequired, false);
  assert.ok(vagueFr.missingFields.includes('startTime'));
  assert.ok(vagueFr.missingFields.includes('duration'));
  assert.equal(vagueFr.approximateDate, '2026-05-15');

  // Has date + start time, but NO duration/end time -> MUST NOT emit create_exam!
  const missingDuration = parseExplicitExamDetails("J'ai un DS de maths demain à 14h", base);
  assert.equal(missingDuration.hasAllRequired, false);
  assert.deepEqual(missingDuration.missingFields, ['duration']);

  // Has unambiguous date + explicit start time + explicit duration -> OK
  const completeFr = parseExplicitExamDetails("J'ai un DS de maths demain à 14h pendant 2h", base);
  assert.equal(completeFr.hasAllRequired, true);
  assert.equal(completeFr.startsAtIso, '2026-05-12T13:00:00Z'); // Africa/Tunis UTC+1 -> 14:00 local = 13:00Z
  assert.equal(completeFr.endsAtIso, '2026-05-12T15:00:00Z');

  // Has unambiguous date + explicit start & end time -> OK
  const completeEn = parseExplicitExamDetails('I have a physics exam tomorrow from 14:00 to 15:30', base);
  assert.equal(completeEn.hasAllRequired, true);
  assert.equal(completeEn.startsAtIso, '2026-05-12T13:00:00Z');
  assert.equal(completeEn.endsAtIso, '2026-05-12T14:30:00Z');

  // Explicit ISO date + time + minutes duration -> OK
  const completeIso = parseExplicitExamDetails('Math exam on 2026-05-20 at 09:30 for 90 min', base);
  assert.equal(completeIso.hasAllRequired, true);
  assert.equal(completeIso.startsAtIso, '2026-05-20T08:30:00Z');
  assert.equal(completeIso.endsAtIso, '2026-05-20T10:00:00Z');
});

// ---------------------------------------------------------------------------
// 3. DST-Safe Conflict-Free Slot Finder (@js-temporal/polyfill)
// ---------------------------------------------------------------------------

test('findNextConflictFreeSlot respects 15-min transition buffer and skips busy windows', () => {
  // Monday 2026-05-11 15:00 Africa/Tunis (14:00Z). Prefer tomorrow (Tuesday 2026-05-12).
  // Block Tuesday 16:50-17:30 local (15:50Z-16:30Z) -> 17:00 slot conflicts (and 17:30+15m = 17:45).
  const slot = findNextConflictFreeSlot({
    nowIso: '2026-05-11T14:00:00Z',
    timeZone: 'Africa/Tunis',
    durationMinutes: 45,
    preferTomorrow: true,
    bufferMinutes: 15,
    existingEvents: [
      { startsAt: '2026-05-12T15:50:00Z', endsAt: '2026-05-12T16:30:00Z' }, // 16:50-17:30 Tunis
    ],
  });
  assert.ok(slot, 'expected a conflict-free slot');
  // Next preferred slot is Tuesday 18:30-19:15 Tunis (17:30Z-18:15Z)
  assert.equal(slot.startsAtIso, '2026-05-12T17:30:00Z');
  assert.equal(slot.endsAtIso, '2026-05-12T18:15:00Z');
});

test('findNextConflictFreeSlot preserves exact local wall-clock time across Europe/Paris DST spring-forward', () => {
  // Saturday 2026-03-28 20:00 CET (UTC+1 = 19:00Z). Sunday 2026-03-29 Europe/Paris switches to CEST (UTC+2)!
  // Tomorrow's 17:00 local in Europe/Paris MUST be 15:00Z (not 16:00Z!).
  const slot = findNextConflictFreeSlot({
    nowIso: '2026-03-28T19:00:00Z',
    timeZone: 'Europe/Paris',
    durationMinutes: 45,
    preferTomorrow: true,
    bufferMinutes: 15,
    existingEvents: [],
  });
  assert.ok(slot);
  assert.equal(slot.startsAtIso, '2026-03-29T15:00:00Z');
  assert.equal(slot.endsAtIso, '2026-03-29T15:45:00Z');
});

// ---------------------------------------------------------------------------
// 4. Planner Behavior, Subject-Compatible Attachment & Read-Only Navigation
// ---------------------------------------------------------------------------

test('planProactiveCoachTurn never attaches Maths PDF to a Physics session (subject mismatch)', () => {
  const mathSub = { id: '11111111-1111-4111-8111-111111111111', name: 'Mathematics' };
  const physSub = { id: '22222222-2222-4222-8222-222222222222', name: 'Physics' };
  const classified = classifyProactiveSituation('I fell behind in Physics this week');
  assert.equal(classified.matched, true);

  const plan = planProactiveCoachTurn({
    classified,
    nowIso: '2026-05-11T14:00:00Z',
    timeZone: 'Africa/Tunis',
    subjects: [mathSub, physSub],
    calendarEvents: [],
    incompleteTasks: [],
    dueFlashcardsCount: 0,
    activeDocument: {
      id: '33333333-3333-4333-8333-333333333333',
      subjectId: mathSub.id,
      fileName: 'Maths-Suites.pdf',
      title: 'Suites numériques',
    },
  });

  assert.equal(plan.candidate?.kind, 'mutation');
  assert.equal(plan.candidate?.actionKind, 'create_session');
  assert.equal(plan.candidate?.payload.subjectId, physSub.id);
  assert.equal(plan.candidate?.attachDocumentId, null, 'Maths PDF MUST NOT attach to Physics session');
});

test('planProactiveCoachTurn attaches active PDF ONLY when subject matches', () => {
  const mathSub = { id: '11111111-1111-4111-8111-111111111111', name: 'Mathématiques' };
  const classified = classifyProactiveSituation('Je suis trop fatigué pour continuer ce chapitre, on reprend demain');
  assert.equal(classified.matched, true);

  const plan = planProactiveCoachTurn({
    classified,
    nowIso: '2026-05-11T14:00:00Z',
    timeZone: 'Africa/Tunis',
    subjects: [mathSub],
    calendarEvents: [],
    incompleteTasks: [],
    dueFlashcardsCount: 0,
    activeDocument: {
      id: '33333333-3333-4333-8333-333333333333',
      subjectId: mathSub.id,
      fileName: 'Suites.pdf',
      title: 'Suites',
    },
  });

  assert.equal(plan.candidate?.kind, 'mutation');
  assert.equal(plan.candidate?.actionKind, 'create_session');
  assert.equal(plan.candidate?.attachDocumentId, '33333333-3333-4333-8333-333333333333');
  assert.equal(plan.candidate?.attachmentFileName, 'Suites.pdf');
});

test('planProactiveCoachTurn emits read-only navigation offer when due flashcards > 0', () => {
  const physSub = { id: '22222222-2222-4222-8222-222222222222', name: 'Physique' };
  const classified = classifyProactiveSituation("J'oublie toujours les formules de physique");
  assert.equal(classified.matched, true);

  const plan = planProactiveCoachTurn({
    classified,
    nowIso: '2026-05-11T14:00:00Z',
    timeZone: 'Africa/Tunis',
    subjects: [physSub],
    calendarEvents: [],
    incompleteTasks: [],
    dueFlashcardsCount: 7,
    activeDocument: null,
  });

  assert.equal(plan.candidate?.kind, 'navigation');
  assert.equal(plan.candidate?.navigationAction, 'open_flashcards');
  assert.equal(plan.candidate?.dueCount, 7);
  assert.equal(plan.candidate?.targetHref, `/flashcards?subject=${physSub.id}`);
});

test('planProactiveCoachTurn emits revision session + clarifying question (never create_exam) on vague exam mention', () => {
  const mathSub = { id: '11111111-1111-4111-8111-111111111111', name: 'Mathématiques' };
  const classified = classifyProactiveSituation("J'ai un DS de maths vendredi");
  assert.equal(classified.matched, true);

  const plan = planProactiveCoachTurn({
    classified,
    nowIso: '2026-05-11T10:00:00Z',
    timeZone: 'Africa/Tunis',
    subjects: [mathSub],
    calendarEvents: [],
    incompleteTasks: [],
    dueFlashcardsCount: 0,
    activeDocument: null,
  });

  assert.equal(plan.candidate?.kind, 'mutation');
  assert.equal(plan.candidate?.actionKind, 'create_session');
  assert.ok(plan.clarifyingQuestion && plan.clarifyingQuestion.includes('?'));
});

test('planProactiveCoachTurn emits add_task_subtasks targeting existing incomplete task on assignment overwhelm', () => {
  const mathSub = { id: '11111111-1111-4111-8111-111111111111', name: 'Mathématiques' };
  const task = {
    id: '44444444-4444-4444-8444-444444444444',
    title: 'Devoir maison Analyse',
    subjectId: mathSub.id,
    dueDate: '2026-05-14',
  };
  const classified = classifyProactiveSituation('Ce devoir de maths est trop long, je sais pas par où commencer');
  assert.equal(classified.matched, true);

  const plan = planProactiveCoachTurn({
    classified,
    nowIso: '2026-05-11T10:00:00Z',
    timeZone: 'Africa/Tunis',
    subjects: [mathSub],
    calendarEvents: [],
    incompleteTasks: [task],
    dueFlashcardsCount: 0,
    activeDocument: null,
  });

  assert.equal(plan.candidate?.kind, 'mutation');
  assert.equal(plan.candidate?.actionKind, 'add_task_subtasks');
  assert.equal(plan.candidate?.payload.parentTaskId, task.id);
  assert.equal(Array.isArray(plan.candidate?.payload.steps), true);
  assert.equal(plan.candidate?.payload.steps.length, 3);
});

// ---------------------------------------------------------------------------
// 5. Independent Review Regression Guards (Findings #3, #4, #5)
// ---------------------------------------------------------------------------

test('Regression #3: assignment_overwhelm for Physics NEVER mutates an unrelated Maths task', () => {
  const mathSub = { id: '11111111-1111-4111-8111-111111111111', name: 'Mathématiques' };
  const physSub = { id: '22222222-2222-4222-8222-222222222222', name: 'Physique' };
  const mathTask = {
    id: '44444444-4444-4444-8444-444444444444',
    title: 'Devoir maison Analyse',
    subjectId: mathSub.id,
    dueDate: '2026-05-14',
  };
  const classified = classifyProactiveSituation('Ce devoir de physique est trop long, je sais pas par où commencer');
  assert.equal(classified.matched, true);

  const plan = planProactiveCoachTurn({
    classified,
    nowIso: '2026-05-11T10:00:00Z',
    timeZone: 'Africa/Tunis',
    subjects: [mathSub, physSub],
    calendarEvents: [],
    incompleteTasks: [mathTask],
    dueFlashcardsCount: 0,
    activeDocument: null,
  });

  assert.equal(plan.candidate?.kind, 'mutation');
  assert.equal(plan.candidate?.actionKind, 'create_task_with_subtasks');
  assert.equal(plan.candidate?.payload.subjectId, physSub.id);
});

test('Regression #4: parseExplicitExamDetails inherits end meridiem ("from 2 to 4pm" -> 14:00-16:00, 120 min)', () => {
  const base = { nowIso: '2026-05-11T10:00:00Z', timeZone: 'Africa/Tunis' };
  const res = parseExplicitExamDetails('I have a math exam tomorrow from 2 to 4pm', base);
  assert.equal(res.hasAllRequired, true);
  assert.equal(res.durationMinutes, 120);
  assert.equal(res.startsAtIso, '2026-05-12T13:00:00Z'); // 14:00 Africa/Tunis = 13:00Z
  assert.equal(res.endsAtIso, '2026-05-12T15:00:00Z'); // 16:00 Africa/Tunis = 15:00Z
});

test('Regression #5: chat-intent-router preserves declarative obligations/tasks while routing vague exams to coach', () => {
  assert.equal(routeStudentChatIntent('Je dois finir mon devoir de maths demain').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('I need to finish my lab report tomorrow').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent('I have a homework due tomorrow').intent, 'workspace_action');
  assert.equal(routeStudentChatIntent("J'ai un DS de maths vendredi").intent, 'course_tutor');
  assert.equal(routeStudentChatIntent("J'ai un examen de physique demain à 9h pendant 2h").intent, 'workspace_action');
  assert.equal(
    routeStudentChatIntent('i have an exam tomorrow at 8am of maths subject about "Fourrier", duration 2h').intent,
    'workspace_action',
  );
});

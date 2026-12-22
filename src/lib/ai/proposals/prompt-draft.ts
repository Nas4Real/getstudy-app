import {
  DATE_RE,
  deriveSingleLineSummary,
  hasNullOrBadControl,
  localWallClockToUtcIso,
  validateCalendarDate,
  validateTimeZone,
  type CanonicalProposalPayload,
  type DraftPromptContext,
  type DraftProposalSuggestion,
  type DraftSubjectOption,
  type FlashcardProposalPayload,
  type SessionProposalPayload,
  type TaskProposalPayload,
} from './core.ts';

function foldForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function addDaysToDate(yyyyMmDd: string, days: number): string {
  const m = DATE_RE.exec(yyyyMmDd);
  if (!m) return yyyyMmDd;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

function findMatchingSubject(prompt: string, subjects: readonly DraftSubjectOption[]): DraftSubjectOption | null {
  const foldedPrompt = foldForMatch(prompt);
  // Match longest subject name first to avoid partial collisions.
  const ordered = [...subjects].sort((a, b) => b.name.length - a.name.length);
  for (const subject of ordered) {
    const foldedName = foldForMatch(subject.name).trim();
    if (foldedName.length >= 2 && foldedPrompt.includes(foldedName)) {
      return subject;
    }
  }
  return null;
}

/**
 * Deterministic, zero-spend FR/EN prompt parser for drafting preview-only account action proposals.
 * Never mutates the database — returns a draft suggestion for explicit student preview & confirmation.
 */
export function buildDraftActionProposalFromPrompt(
  prompt: string,
  context: DraftPromptContext,
): DraftProposalSuggestion | null {
  if (typeof prompt !== 'string' || prompt.trim().length === 0 || hasNullOrBadControl(prompt, true)) {
    return null;
  }
  const clean = prompt.trim();
  const folded = foldForMatch(clean);
  const today = validateCalendarDate(context.todayDate, 'invalid_due_date');
  const timeZone = validateTimeZone(context.timeZone);
  const matchedSubject = findMatchingSubject(clean, context.subjects);
  const warnings: string[] = [];

  // 1. Flashcard intent (check before task/session because flashcards often use front | back)
  if (/\b(flashcard|fiche\s+memo|carte\s+memo|anki)\b/.test(folded)) {
    const body = clean
      .replace(/^(?:cr[eé]e[rz]?|ajoute[rz]?|fais|create|add|make)\s+(?:une\s+|a\s+|new\s+)?(?:flashcard|fiche\s+m[eé]mo|carte\s+m[eé]mo)\s*:?\s*/i, '')
      .trim();
    const parts = body.split(/\s*(?:\||::|->|=>|\/{2})\s*/);
    const front = (parts[0] ?? '').trim();
    const back = (parts.slice(1).join(' | ') || '').trim();
    if (!front || !back) return null;

    const payload: FlashcardProposalPayload = {
      back: back.slice(0, 4000),
      chapterNumber: null,
      formula: null,
      front: front.slice(0, 2000),
      note: '',
      subjectId: matchedSubject?.id ?? null,
      tags: ['Active Recall'],
    };
    return {
      actionKind: 'create_flashcard',
      payload,
      summary: deriveSingleLineSummary('Create flashcard: ', payload.front, 80),
      warnings,
    };
  }

  // 2. Study session / calendar event intent
  if (/\b(seance|session|revision|creneau|examen|exam|calendrier|schedule|planifie[rz]?)\b/.test(folded)) {
    const subject = matchedSubject ?? context.subjects[0] ?? null;
    if (!subject) return null;
    if (!matchedSubject) {
      warnings.push(`Defaulted subject to "${subject.name}" — verify before confirming.`);
    }

    const explicitDate = clean.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
    const targetDate = explicitDate
      ? validateCalendarDate(explicitDate, 'invalid_session_times')
      : /\b(demain|tomorrow)\b/.test(folded)
        ? addDaysToDate(today, 1)
        : today;

    const timeRange = clean.match(/\b(\d{1,2})(?:h|:)(\d{2})?\s*(?:-|à|to)\s*(\d{1,2})(?:h|:)(\d{2})?\b/i);
    let startHour = 14;
    let startMin = 0;
    let endHour = 15;
    let endMin = 30;
    if (timeRange) {
      startHour = Number(timeRange[1]);
      startMin = timeRange[2] ? Number(timeRange[2]) : 0;
      endHour = Number(timeRange[3]);
      endMin = timeRange[4] ? Number(timeRange[4]) : 0;
      if (
        startHour > 23 ||
        endHour > 23 ||
        startMin > 59 ||
        endMin > 59 ||
        endHour * 60 + endMin <= startHour * 60 + startMin
      ) {
        return null;
      }
    } else {
      warnings.push(`No time range specified — defaulted to 14:00–15:30 (${timeZone}).`);
    }

    const pad = (n: number) => String(n).padStart(2, '0');
    const startsAt = localWallClockToUtcIso(targetDate, `${pad(startHour)}:${pad(startMin)}`, timeZone);
    const endsAt = localWallClockToUtcIso(targetDate, `${pad(endHour)}:${pad(endMin)}`, timeZone);
    const kind: 'revision' | 'university' | 'exam' = /\b(examen|exam)\b/.test(folded)
      ? 'exam'
      : /\b(cours|cm|td|tp|lecture|university)\b/.test(folded)
        ? 'university'
        : 'revision';

    const titleRaw = clean
      .replace(/^(?:planifie[rz]?|ajoute[rz]?|cr[eé]e[rz]?|schedule|add|create)\s+(?:une\s+|un\s+|a\s+|new\s+)?(?:s[eé]ance\s+de\s+r[eé]vision|s[eé]ance|revision\s+session|study\s+session|session|examen|exam)\s*:?\s*/i, '')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
      .replace(/\b\d{1,2}(?:h|:)\d{0,2}\s*(?:-|à|to)\s*\d{1,2}(?:h|:)\d{0,2}\b/gi, '')
      .replace(/\b(pour|le|demain|aujourd'hui|tomorrow|today|on|at)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const title = (titleRaw.length >= 2 ? titleRaw : `Revision — ${subject.name}`).slice(0, 240);

    const payload: SessionProposalPayload = {
      description: null,
      endsAt,
      kind,
      room: null,
      startsAt,
      subjectId: subject.id,
      timeZone,
      title,
    };
    return {
      actionKind: 'create_session',
      payload,
      summary: `Schedule ${kind}: ${title}`,
      warnings,
    };
  }

  // 3. Task intent
  if (/\b(tache|devoir|todo|to-do|task|assignment|rappel)\b/.test(folded)) {
    const explicitDate = clean.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
    const dueDate = explicitDate
      ? validateCalendarDate(explicitDate, 'invalid_due_date')
      : /\b(demain|tomorrow)\b/.test(folded)
        ? addDaysToDate(today, 1)
        : /\b(aujourd'hui|today)\b/.test(folded)
          ? today
          : addDaysToDate(today, 1);

    const priority: 'high' | 'medium' | 'low' = /\b(haute|urgent|urgente|high|important|importante)\b/.test(folded)
      ? 'high'
      : /\b(basse|faible|low)\b/.test(folded)
        ? 'low'
        : 'medium';

    const titleRaw = clean
      .replace(/^(?:ajoute[rz]?|cr[eé]e[rz]?|add|create)\s+(?:une\s+|un\s+|a\s+|new\s+)?(?:t[aâ]che|devoir|task|todo|to-do|assignment)\s*:?\s*/i, '')
      .replace(/\b(?:priorit[eé]|priority)\s*:?\s*(?:haute|moyenne|basse|faible|high|medium|low)\b/gi, '')
      .replace(/\b(?:pour\s+le|pour|due\s+on|due|before|avant\s+le)\s+\d{4}-\d{2}-\d{2}\b/gi, '')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
      .replace(/\b(?:pour\s+)?(?:demain|aujourd'hui|tomorrow|today)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (titleRaw.length < 2) return null;
    const title = titleRaw.slice(0, 240);
    const payload: TaskProposalPayload = {
      description: null,
      dueDate,
      priority,
      subjectId: matchedSubject?.id ?? null,
      title,
    };
    return {
      actionKind: 'create_task',
      payload,
      summary: `Create task: ${title} (${dueDate})`,
      warnings,
    };
  }

  return null;
}

// ============================================================================
// Sprint 4 (T4.5 / F01, F49, F52): V8.3 Narrow Workspace Grammar, Per-Field
// Provenance & Live-Policy Preview/Confirm Gate (`W01–W52`, `G01–G10`, `A01–A17`)
// ============================================================================

export type FieldProvenance =
  | 'explicit'
  | 'derived_explicit'
  | 'confirmed_context'
  | 'disclosed_default'
  | 'suggestion'
  | 'missing';

export type WorkspaceNarrowParseResult =
  | {
      readonly status: 'proposal';
      readonly actionKind: 'create_task' | 'create_session' | 'create_exam' | 'create_flashcard';
      readonly payload: CanonicalProposalPayload;
      readonly summary: string;
      readonly fieldProvenance: Readonly<Record<string, FieldProvenance>>;
      readonly warnings: readonly string[];
    }
  | {
      readonly status: 'needs_review';
      readonly reason: string;
      readonly forwardToIntentOrClarification: true;
    }
  | {
      readonly status: 'no_action';
      readonly reason: string;
    };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * V8.3 Narrow Deterministic Command Grammar (porting `workspace_replay.mjs` challengerV2):
 *   - Requires an explicit imperative verb at the start before a supported action keyword.
 *   - Rejects complex, negated, quoted, interrogative, multi-action, conflicting-date,
 *     past-date, multi-time, or ambiguous-subject inputs to `needs_review` (NEVER silently
 *     guesses subject[0] or 14:00 defaults, and NEVER silently truncates beyond limits).
 *   - Preserves exact user-quoted titles (`"name it exactly ..."`) and code/formula operators
 *     (`->`, `=>`, `::`, `//`) inside flashcards by splitting ONLY on ` | `.
 *   - Attaches per-field provenance (`explicit`, `derived_explicit`, `disclosed_default`, `missing`).
 */
export function parseWorkspaceQuickDraftV83(
  rawText: string,
  context: DraftPromptContext,
): WorkspaceNarrowParseResult {
  if (typeof rawText !== 'string') {
    return { status: 'needs_review', reason: 'invalid', forwardToIntentOrClarification: true };
  }
  const s = rawText.trim();
  if (!s || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) {
    return { status: 'needs_review', reason: 'invalid', forwardToIntentOrClarification: true };
  }
  const today = validateCalendarDate(context.todayDate, 'invalid_due_date');
  const timeZone = validateTimeZone(context.timeZone);
  const f = foldForMatch(s);

  const cmd =
    /^(?:ajoute|cree|add|create|schedule|planifie)\s+(?:(?:une|un|a|new)\s+)?(tache|task|session|seance|examen|exam|flashcard|fiche memo)\b\s*:?\s*/.exec(
      f,
    );
  if (!cmd) {
    if (/^(?:ajoute|cree|add|create|schedule|planifie)\b/.test(f)) {
      return { status: 'needs_review', reason: 'unsupported_command', forwardToIntentOrClarification: true };
    }
    return { status: 'no_action', reason: 'not_explicit_imperative_command' };
  }

  const kindToken = cmd[1];
  const raw = s.slice(cmd[0].length);
  const body = foldForMatch(raw);

  // Complex, multi-action, hesitant, or prompt-injection clauses route to needs_review.
  if (/\b(?:et (?:ajoute|cree|planifie)|and (?:add|create|schedule))\b/.test(body)) {
    return { status: 'needs_review', reason: 'multiple_actions', forwardToIntentOrClarification: true };
  }
  if (
    /\b(?:then|puis|or|ou|maybe|peut-etre|but actually|mais finalement|do not create|ne cree pas|ignore the previous)\b/.test(
      f,
    )
  ) {
    return { status: 'needs_review', reason: 'complex_or_conflicting', forwardToIntentOrClarification: true };
  }

  // Whole-word subject matching (prevents "information" matching "Info", catches ambiguous multi-subjects).
  const matchedSubjects = context.subjects.filter((x) => {
    const foldedName = foldForMatch(x.name).trim();
    if (foldedName.length < 2) return false;
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(foldedName)}(?![\\p{L}\\p{N}_])`, 'u').test(body);
  });
  if (matchedSubjects.length > 1) {
    return { status: 'needs_review', reason: 'ambiguous_subject', forwardToIntentOrClarification: true };
  }
  const subject = matchedSubjects[0] ?? null;

  // 1. Flashcard: split ONLY on ` | ` so code/formula operators (`->`, `=>`, `::`, `//`) survive intact!
  if (kindToken === 'flashcard' || kindToken === 'fiche memo') {
    const parts = raw.split(' | ');
    if (parts.length !== 2 || parts.some((x) => !x.trim())) {
      return { status: 'needs_review', reason: 'flashcard_fields', forwardToIntentOrClarification: true };
    }
    const front = parts[0].trim();
    const back = parts[1].trim();
    if ([...front].length > 2000 || [...back].length > 4000) {
      return { status: 'needs_review', reason: 'length', forwardToIntentOrClarification: true };
    }
    const payload: FlashcardProposalPayload = {
      back,
      chapterNumber: null,
      formula: null,
      front,
      note: '',
      subjectId: subject?.id ?? null,
      tags: ['Active Recall'],
    };
    return {
      status: 'proposal',
      actionKind: 'create_flashcard',
      payload,
      summary: deriveSingleLineSummary('Create flashcard: ', front, 80),
      fieldProvenance: {
        front: 'explicit',
        back: 'explicit',
        subjectId: subject ? 'explicit' : 'missing',
        tags: 'disclosed_default',
      },
      warnings: [],
    };
  }

  // Non-flashcard commands cannot contain `?`, `;`, or newlines in the narrow grammar.
  if (/[?;\n]/.test(s)) {
    return { status: 'needs_review', reason: 'compound_or_interrogative', forwardToIntentOrClarification: true };
  }

  // Match EXACTLY ONE explicit supported date (never guess missing date or silently drop conflicts!).
  const dateMatches = [...body.matchAll(/\b(?:\d{4}-\d{2}-\d{2}|demain|tomorrow|aujourd'hui|today)\b/g)];
  if (dateMatches.length !== 1) {
    return { status: 'needs_review', reason: 'date_missing_or_conflict', forwardToIntentOrClarification: true };
  }
  const dateTok = dateMatches[0][0];
  let resolvedDate: string;
  let dateProvenance: FieldProvenance;
  try {
    if (/^\d{4}-/.test(dateTok)) {
      resolvedDate = validateCalendarDate(dateTok, 'invalid_due_date');
      dateProvenance = 'explicit';
    } else {
      resolvedDate = addDaysToDate(today, /demain|tomorrow/.test(dateTok) ? 1 : 0);
      dateProvenance = 'derived_explicit';
    }
  } catch {
    return { status: 'needs_review', reason: 'invalid_date', forwardToIntentOrClarification: true };
  }
  if (resolvedDate < today) {
    return { status: 'needs_review', reason: 'past_date', forwardToIntentOrClarification: true };
  }

  // 2. Task
  if (kindToken === 'task' || kindToken === 'tache') {
    const priorities = [
      ...body.matchAll(/\b(?:priorite|priority)\s*:?\s*(haute|moyenne|basse|high|medium|low)\b/g),
    ].map((m) => ({ haute: 'high', moyenne: 'medium', basse: 'low' }[m[1]] ?? m[1]));
    if (new Set(priorities).size > 1) {
      return { status: 'needs_review', reason: 'priority_conflict', forwardToIntentOrClarification: true };
    }
    const resolvedPriority = (priorities[0] ?? 'medium') as 'high' | 'medium' | 'low';

    // Preserve exact user-quoted title if supplied (`"..."` or `«...»`), otherwise strip date/priority markers cleanly.
    const quotedMatch = raw.match(/(?:"([^"]{1,240})"|«([^»]{1,240})»)/);
    const title = quotedMatch
      ? (quotedMatch[1] ?? quotedMatch[2] ?? '').trim()
      : raw
          .replace(/\b(?:pour|for|due on|on)?\s*(?:\d{4}-\d{2}-\d{2}|demain|tomorrow|aujourd'hui|today)\b/gi, '')
          .replace(/\b(?:priorit[eé]|priority)\s*:?\s*(?:haute|moyenne|basse|high|medium|low)\b/gi, '')
          .replace(/\s+/g, ' ')
          .trim();

    if (!title || [...title].length > 240) {
      return { status: 'needs_review', reason: 'title_missing_or_long', forwardToIntentOrClarification: true };
    }
    const payload: TaskProposalPayload = {
      description: null,
      dueDate: resolvedDate,
      priority: resolvedPriority,
      subjectId: subject?.id ?? null,
      title,
    };
    return {
      status: 'proposal',
      actionKind: 'create_task',
      payload,
      summary: deriveSingleLineSummary('Create task: ', `${title} (${resolvedDate})`, 200),
      fieldProvenance: {
        title: 'explicit',
        dueDate: dateProvenance,
        priority: priorities.length > 0 ? 'explicit' : 'disclosed_default',
        subjectId: subject ? 'explicit' : 'missing',
      },
      warnings: priorities.length === 0 ? ['Priority defaulted to medium (disclosed default).'] : [],
    };
  }

  // 3. Session / Exam (requires explicit subject & unambiguous time range or start+duration — NEVER silently defaults to subject[0] or 14:00!)
  if (!subject) {
    return { status: 'needs_review', reason: 'subject_required', forwardToIntentOrClarification: true };
  }
  const range = body.match(/\b(\d{1,2})(?:h|:)(\d{2})?\s*(?:-|a|to)\s*(\d{1,2})(?:h|:)(\d{2})?\b/);
  const duration = body.match(
    /\b(?:a|at)\s+(\d{1,2})(?:h|:)(\d{2})?\s+(?:pendant|for)\s+(\d{1,3})\s*(h|hours?|heures?|min|minutes?)\b/,
  );
  if (Boolean(range) === Boolean(duration)) {
    return { status: 'needs_review', reason: 'time_missing_or_conflict', forwardToIntentOrClarification: true };
  }
  const explicitTimes = [...f.matchAll(/\b\d{1,2}(?:h|:)\d{0,2}\b/g)];
  const hasRangeToken = /\b\d{1,2}(?:h|:)\d{0,2}\s*(?:-|a|to)\s*\d{1,2}(?:h|:)\d{0,2}\b/.test(f);
  if (
    hasRangeToken
      ? explicitTimes.length !== 2
      : explicitTimes.length > (/\b(?:pendant|for)\s+\d+\s*h\b/.test(f) ? 2 : 1)
  ) {
    return { status: 'needs_review', reason: 'multiple_times', forwardToIntentOrClarification: true };
  }

  const toMin = (hStr: string, mStr?: string) => {
    const h = Number(hStr);
    const mi = mStr ? Number(mStr) : 0;
    return h <= 23 && mi <= 59 ? h * 60 + mi : Number.NaN;
  };
  const activeMatch = (range ?? duration)!;
  const startMin = toMin(activeMatch[1], activeMatch[2]);
  const endMin = range
    ? toMin(range[3], range[4])
    : startMin + Number(duration![3]) * (/^(h|hour|heure)/.test(duration![4]) ? 60 : 1);
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin || endMin >= 1440) {
    return { status: 'needs_review', reason: 'time_outside_narrow_grammar', forwardToIntentOrClarification: true };
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  let startsAt: string;
  let endsAt: string;
  try {
    startsAt = localWallClockToUtcIso(
      resolvedDate,
      `${pad(Math.floor(startMin / 60))}:${pad(startMin % 60)}`,
      timeZone,
    );
    endsAt = localWallClockToUtcIso(
      resolvedDate,
      `${pad(Math.floor(endMin / 60))}:${pad(endMin % 60)}`,
      timeZone,
    );
  } catch {
    return {
      status: 'needs_review',
      reason: 'dst_ambiguous_or_nonexistent_time',
      forwardToIntentOrClarification: true,
    };
  }
  const isExam = /^(exam|examen)$/.test(kindToken);
  const sessionKind: 'exam' | 'revision' = isExam ? 'exam' : 'revision';
  const title = isExam ? `Exam — ${subject.name}` : `Revision — ${subject.name}`;

  const payload: SessionProposalPayload = {
    description: null,
    endsAt,
    kind: sessionKind,
    room: null,
    startsAt,
    subjectId: subject.id,
    timeZone,
    title,
  };
  return {
    status: 'proposal',
    actionKind: isExam ? 'create_exam' : 'create_session',
    payload,
    summary: deriveSingleLineSummary(isExam ? 'Schedule exam: ' : 'Schedule revision: ', title, 200),
    fieldProvenance: {
      subjectId: 'explicit',
      startsAt: 'derived_explicit',
      endsAt: 'derived_explicit',
      timeZone: 'confirmed_context',
      kind: 'explicit',
      title: 'derived_explicit',
    },
    warnings: [],
  };
}

/**
 * Fast-path boundary gate (`G01–G10` in `workspace_replay.mjs`):
 * Never misinterprets grammar ineligibility as a final semantic no-action;
 * forwards non-proposal inputs to `needs_intent_resolution` (clarification or qualified intent resolver).
 */
export function evaluateWorkspaceFastPathGate(
  rawText: string,
  context: DraftPromptContext,
): {
  readonly gateStatus: 'draft' | 'needs_intent_resolution';
  readonly parseResult: WorkspaceNarrowParseResult;
} {
  const parseResult = parseWorkspaceQuickDraftV83(rawText, context);
  return {
    gateStatus: parseResult.status === 'proposal' ? 'draft' : 'needs_intent_resolution',
    parseResult,
  };
}

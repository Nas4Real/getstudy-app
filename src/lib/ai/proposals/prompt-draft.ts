import {
  DATE_RE,
  HEX_COLOR_RE,
  deriveSingleLineSummary,
  hasNullOrBadControl,
  localWallClockToUtcIso,
  validateCalendarDate,
  validateTimeZone,
  type CanonicalProposalPayload,
  type ChapterProposalPayload,
  type DraftPromptContext,
  type DraftProposalSuggestion,
  type DraftSubjectOption,
  type FlashcardProposalPayload,
  type SessionProposalPayload,
  type SubjectProposalPayload,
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

function escapeRegExpInline(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const SUBJECT_ALIAS_STEMS: readonly (readonly string[])[] = [
  ['math', 'maths', 'mathematics', 'mathematiques', 'mathematique'],
  ['phys', 'physics', 'physique'],
  ['chem', 'chemistry', 'chimie'],
  ['bio', 'biology', 'biologie', 'svt'],
  ['info', 'cs', 'informatique', 'computer science'],
  ['algo', 'algorithms', 'algorithmique'],
  ['alg', 'algebra', 'algebre'],
  ['ana', 'analysis', 'analyse'],
  ['eco', 'economics', 'economie'],
  ['philo', 'philosophy', 'philosophie'],
  ['hist', 'history', 'histoire'],
  ['geo', 'geography', 'geographie'],
  ['eng', 'english', 'anglais'],
  ['fr', 'french', 'francais'],
  ['ar', 'arabic', 'arabe'],
];

function findUniqueMatchingSubject(
  prompt: string,
  subjects: readonly DraftSubjectOption[],
): { readonly subject: DraftSubjectOption | null; readonly ambiguous: boolean } {
  const foldedPrompt = foldForMatch(prompt);
  const matches = subjects.filter((subject) => {
    const foldedName = foldForMatch(subject.name).trim();
    if (foldedName.length < 2) return false;
    const boundaryRe = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExpInline(foldedName)}(?![\\p{L}\\p{N}_])`, 'u');
    if (boundaryRe.test(foldedPrompt)) return true;
    // Check common academic aliases (e.g., "maths" <-> "Mathematics" / "Mathématiques")
    for (const group of SUBJECT_ALIAS_STEMS) {
      if (group.some((alias) => foldedName === alias || foldedName.startsWith(`${alias} `))) {
        if (
          group.some((alias) =>
            new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExpInline(alias)}(?![\\p{L}\\p{N}_])`, 'u').test(foldedPrompt),
          )
        ) {
          return true;
        }
      }
    }
    return false;
  });
  if (matches.length === 0) return { subject: null, ambiguous: false };
  if (matches.length === 1) return { subject: matches[0]!, ambiguous: false };
  // If one matched name strictly contains all other matched names (e.g. "Applied Physics" vs "Physics"), prefer the longest
  const ordered = [...matches].sort((a, b) => b.name.length - a.name.length);
  const longest = foldForMatch(ordered[0]!.name).trim();
  const allSubstrings = ordered.slice(1).every((m) => longest.includes(foldForMatch(m.name).trim()));
  if (allSubstrings) return { subject: ordered[0]!, ambiguous: false };
  return { subject: null, ambiguous: true };
}

/**
 * Extracts an explicitly named subject phrase (e.g. "of maths subject", "in physics", "de chimie")
 * when the prompt mentions a subject that isn't yet in the student's workspace.
 */
const MAX_PROPOSAL_PROMPT_CHARS = 4_000;

function trimEdgePunctuationAndSpace(input: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && /[-–—:,\s]/.test(input[start]!)) start += 1;
  while (end > start && /[-–—:,\s]/.test(input[end - 1]!)) end -= 1;
  return input.slice(start, end);
}

function normalizeLinearPrompt(input: string): string | null {
  if (typeof input !== 'string' || input.length > MAX_PROPOSAL_PROMPT_CHARS) {
    return null;
  }
  const collapsed = input.replace(/[ \t\f\v]+/g, ' ').trim();
  return collapsed.length > 0 ? collapsed : null;
}

export function extractExplicitMentionedSubjectName(prompt: string): string | null {
  const clean = normalizeLinearPrompt(prompt);
  if (!clean) return null;
  const patterns = [
    /\b(?:of|in|for)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9 -]{1,32}?)\s+(?:subject|course|class)\b/i,
    /\b(?:subject|mati[eè]re)\s*(?::\s*)?([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9 -]{1,32}?)(?:\s+(?:about|on|sur|for|at|tomorrow|today|demain|duration|dur[eé]e)|[,.;]|$)/i,
    /\b(?:chapter|chapitre|ch\.?)\s+[^,;]{1,80}?\s+(?:in|dans|for|pour|under|to)\s+(?:the\s+|la\s+|le\s+|l['’]|my\s+|ma\s+|mon\s+)?([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9 -]{1,32}?)\s*$/i,
    /\b(?:exam|midterm|examen|ds|partiel|contr[oô]le|session|s[eé]ance)\s+(?:of|in|on|de|d['’]|en)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ0-9 -]{1,28}?)(?:\s+(?:subject|about|sur|tomorrow|today|demain|vendredi|lundi|mardi|mercredi|jeudi|samedi|dimanche|monday|tuesday|wednesday|thursday|friday|saturday|sunday|at|[àa]\s+\d|duration|dur[eé]e|for|pendant)|[,.;]|$)/i,
  ];
  const stopWords = new Set([
    'tomorrow', 'today', 'demain', 'duration', 'duree', 'about', 'exam', 'examen', 'revision', 'study',
    'session', 'class', 'morning', 'afternoon', 'evening', 'next', 'this', 'my', 'the', 'a', 'an', 'un', 'une',
  ]);
  for (const re of patterns) {
    const m = clean.match(re);
    const raw = m?.[1]?.trim();
    if (!raw) continue;
    const folded = foldForMatch(raw);
    if (folded.length < 2 || stopWords.has(folded)) continue;
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }
  return null;
}

function parseExplicitDurationMinutes(text: string): number | null {
  // Arabic natural durations: "لمدة ساعتين" (2h), "لمدة ساعة" (1h), "لمدة 3 ساعات", "لمدة 90 دقيقة"
  if (/(?:لمدة\s+)?ساعت(?:ين|ان)/u.test(text)) return 120;
  const arHours = text.match(/(?:لمدة\s+)?(\d{1,2})\s*ساعات/u);
  if (arHours) {
    const mins = Number(arHours[1]) * 60;
    return mins >= 15 && mins <= 12 * 60 ? mins : null;
  }
  const arOneHour = text.match(/لمدة\s+ساعة(\s+ونصف)?/u);
  if (arOneHour) {
    return arOneHour[1] ? 90 : 60;
  }
  const arMins = text.match(/(?:لمدة\s+)?(\d{1,3})\s*(?:دقيقة|دقائق)/u);
  if (arMins) {
    const mins = Number(arMins[1]);
    return mins >= 15 && mins <= 12 * 60 ? mins : null;
  }
  // Latin durations: "duration 2h", "durée 1h30", "for 2 hours", "pendant 90 min"
  const compactHm = text.match(/(?<![\p{L}\p{N}_])(?:duration|dur[eé]e|for|pendant|de)\s*(?::\s*)?(\d{1,2})\s*h\s*(\d{2})(?![\p{L}\p{N}_])/iu);
  if (compactHm) {
    const mins = Number(compactHm[1]) * 60 + Number(compactHm[2]);
    return mins >= 15 && mins <= 12 * 60 ? mins : null;
  }
  const hoursMatch = text.match(/(?<![\p{L}\p{N}_])(?:duration|dur[eé]e|for|pendant)\s*(?::\s*)?(\d{1,2}(?:[.,]\d)?)\s*(?:h|hours?|hrs?|heures?)(?![\p{L}\p{N}_])/iu);
  if (hoursMatch) {
    const hrs = Number(hoursMatch[1]!.replace(',', '.'));
    if (!Number.isFinite(hrs)) return null;
    const mins = Math.round(hrs * 60);
    return mins >= 15 && mins <= 12 * 60 ? mins : null;
  }
  const minsMatch = text.match(/(?<![\p{L}\p{N}_])(?:duration|dur[eé]e|for|pendant)\s*(?::\s*)?(\d{1,3})\s*(?:min(?:ute)?s?|mn)(?![\p{L}\p{N}_])/iu);
  if (minsMatch) {
    const mins = Number(minsMatch[1]);
    return mins >= 15 && mins <= 12 * 60 ? mins : null;
  }
  return null;
}

const NAMED_COLOR_HEX: Readonly<Record<string, string>> = {
  blue: '#3B82F6',
  bleu: '#3B82F6',
  bleue: '#3B82F6',
  sky: '#0EA5E9',
  cyan: '#06B6D4',
  green: '#10B981',
  vert: '#10B981',
  verte: '#10B981',
  emerald: '#10B981',
  red: '#EF4444',
  rouge: '#EF4444',
  amber: '#F59E0B',
  orange: '#F97316',
  yellow: '#EAB308',
  jaune: '#EAB308',
  purple: '#A855F7',
  violet: '#8B5CF6',
  violette: '#8B5CF6',
  indigo: '#6366F1',
  pink: '#EC4899',
  rose: '#F43F5E',
  teal: '#14B8A6',
};

function parseCuedSubjectColor(text: string): { readonly color: string; readonly stripped: string; readonly explicit: boolean } {
  const hexCue = text.match(/(?:\b(?:color|colour|couleur|en)\s*(?::\s*)?)?(#[0-9a-fA-F]{6})\b/i);
  if (hexCue && HEX_COLOR_RE.test(hexCue[1]!)) {
    return {
      color: hexCue[1]!.toUpperCase(),
      stripped: text.replace(hexCue[0], ' ').replace(/\s+/g, ' ').trim(),
      explicit: true,
    };
  }
  const colorNames = Object.keys(NAMED_COLOR_HEX).join('|');
  // Require explicit color cue ("color green", "couleur vert", "in blue", "en rouge") so "Green Chemistry" stays untouched!
  const namedCue = new RegExp(`\\b(?:color|colour|couleur|in\\s+color|en\\s+couleur|en|in)\\s*(?::\\s*)?(${colorNames})\\b`, 'i');
  const m = text.match(namedCue);
  if (m) {
    const key = m[1]!.toLowerCase();
    const hex = NAMED_COLOR_HEX[key];
    if (hex) {
      return {
        color: hex,
        stripped: text.replace(m[0], ' ').replace(/\s+/g, ' ').trim(),
        explicit: true,
      };
    }
  }
  return { color: '#3B82F6', stripped: text, explicit: false };
}

function parseSubjectDraftFromPrompt(clean: string, folded: string): DraftProposalSuggestion | null {
  const warnings: string[] = [];
  let rest = clean
    .replace(
      /^(?:(?:ajoute[rz]?|cr[eé]e[rz]?|add|create|أضف|اضف|أنشئ|انشئ)\s+(?:(?:une|un|a|an|the|my|le|la|mon|ma)\s+)?(?:(?:nouvelle|nouveau|new)\s+)?|(?:nouvelle|nouveau|new)\s+)(?:subject|mati[eè]re|مادة(?:\s+جديدة)?)\s*(?::\s*)?/iu,
      '',
    )
    .trim();
  if (!rest) return null;

  // Coefficient (supports comma decimals like 2,5)
  let coefficient = 3;
  const coeffMatch = rest.match(/\b(?:coeff(?:icient)?|coef|weight|poids)\s*(?::\s*)?(\d{1,2}(?:[.,]\d{1,2})?)\b/i);
  if (coeffMatch) {
    const rawVal = Number(coeffMatch[1]!.replace(',', '.'));
    if (!Number.isFinite(rawVal) || rawVal < 0.5 || rawVal > 20) return null;
    coefficient = Math.round(rawVal * 2) / 2;
    rest = rest.replace(coeffMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  // Color (cue-only so subject names like "Green Chemistry" are never altered)
  const colorParsed = parseCuedSubjectColor(rest);
  const color = colorParsed.color;
  rest = colorParsed.stripped;

  // Optional professor / instructor
  let professor: string | null = null;
  const profMatch = rest.match(
    /(?:,|\s+)(?:with\s+)?(?:prof(?:essor|esseur)?|instructor|enseignant(?:e)?|dr\.?|mr\.?|mme\.?)\s*(?::\s*)?([^,;]{2,80})$/i,
  );
  if (profMatch) {
    professor = profMatch[1]!.trim().slice(0, 240);
    rest = rest.slice(0, profMatch.index).trim();
  }

  // Strip surrounding quotes if present
  const quoted = rest.match(/^(?:"([^"]{1,120})"|«([^»]{1,120})»)$/);
  const name = trimEdgePunctuationAndSpace(quoted ? (quoted[1] ?? quoted[2] ?? '') : rest)
    .trim()
    .slice(0, 120);
  if (name.length < 1 || hasNullOrBadControl(name, false)) return null;
  if (/\b(?:of\s+(?:the\s+)?(?:equation|formula|sentence))\b/i.test(folded)) return null;

  const payload: SubjectProposalPayload = {
    coefficient,
    color,
    name,
    professor,
  };
  return {
    actionKind: 'create_subject',
    payload,
    summary: deriveSingleLineSummary('Create subject: ', name, 120),
    warnings,
  };
}

function parseChapterDraftFromPrompt(
  clean: string,
  subjects: readonly DraftSubjectOption[],
): DraftProposalSuggestion | null {
  const warnings: string[] = [];
  const { subject, ambiguous } = findUniqueMatchingSubject(clean, subjects);
  if (ambiguous || !subject) return null;

  let rest = clean
    .replace(
      /^(?:(?:ajoute[rz]?|cr[eé]e[rz]?|add|create|أضف|اضف|أنشئ|انشئ)\s+(?:(?:une|un|a|an|the|my|le|la|mon|ma)\s+)?(?:(?:nouveau|nouvelle|new)\s+)?|(?:nouveau|nouvelle|new)\s+)(?:chapter|chapitre|ch\.?|فصل(?:اً|ا)?(?:\s+جديد(?:اً|ا)?)?)\s*/iu,
      '',
    )
    .trim();

  // Optional explicit chapter number (e.g. "3: Matrices", "#4 Limits", "n°2")
  let number: number | null = null;
  const numMatch = rest.match(/^(?:#|n°\s*|num(?:ero|ber)?\s*)?([1-9]\d{0,2})(?:\s*[:\-–—.]\s*|\s+)/i);
  if (numMatch) {
    const parsedNum = Number(numMatch[1]);
    if (Number.isSafeInteger(parsedNum) && parsedNum >= 1 && parsedNum <= 999) {
      number = parsedNum;
      rest = rest.slice(numMatch[0].length).trim();
    }
  } else {
    rest = rest.replace(/^[:\-–—]\s*/, '').trim();
  }

  // Optional difficulty cue
  let difficulty: ChapterProposalPayload['difficulty'] = null;
  const diffMatch = rest.match(
    /\b(?:difficulty|difficult[eé]|level|niveau)\s*(?::\s*)?(easy|medium|hard|facile|moyen(?:ne)?|difficile)\b/i,
  );
  if (diffMatch) {
    const tok = foldForMatch(diffMatch[1]!);
    difficulty =
      tok === 'easy' || tok === 'facile'
        ? 'easy'
        : tok === 'hard' || tok === 'difficile'
          ? 'hard'
          : 'medium';
    rest = rest.replace(diffMatch[0], ' ').replace(/\s+/g, ' ').trim();
  }

  // Strip trailing/leading "in/to/for/dans/pour/في <Subject>"
  const subjEsc = escapeRegExpInline(subject.name.trim());
  rest = trimEdgePunctuationAndSpace(
    rest
      .replace(new RegExp(`\\s+(?:in|to|for|under|dans|pour|en|de|du|في)\\s+(?:the\\s+|la\\s+|le\\s+|l['’]|my\\s+|ma\\s+|mon\\s+)?${subjEsc}\\s*$`, 'iu'), '')
      .replace(new RegExp(`^(?:in|to|for|under|dans|pour|en|de|du|في)\\s+(?:the\\s+|la\\s+|le\\s+|l['’]|my\\s+|ma\\s+|mon\\s+)?${subjEsc}\\s*(?:[:\\-–—]\\s*)?`, 'iu'), ''),
  ).trim();

  const quoted = rest.match(/^(?:"([^"]{1,240})"|«([^»]{1,240})»)$/);
  const title = (quoted ? (quoted[1] ?? quoted[2] ?? '') : rest).trim().slice(0, 240);
  if (title.length < 1 || hasNullOrBadControl(title, false)) return null;

  const payload: ChapterProposalPayload = {
    description: null,
    difficulty,
    level: 'not_started',
    number,
    subjectId: subject.id,
    title,
  };
  return {
    actionKind: 'create_chapter',
    payload,
    summary: deriveSingleLineSummary(
      'Create chapter: ',
      number !== null ? `Ch. ${number} — ${title} (${subject.name})` : `${title} (${subject.name})`,
      180,
    ),
    warnings,
  };
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  sunday: 0, dimanche: 0,
  monday: 1, lundi: 1,
  tuesday: 2, mardi: 2,
  wednesday: 3, mercredi: 3,
  thursday: 4, jeudi: 4,
  friday: 5, vendredi: 5,
  saturday: 6, samedi: 6,
};

function resolveNaturalDate(clean: string, folded: string, today: string, fallbackDays: number, errCode: string): string {
  const explicitDate = clean.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
  if (explicitDate) return validateCalendarDate(explicitDate, errCode);

  const inDays = folded.match(/\b(?:in|dans)\s+(\d{1,2})\s+(?:days?|jours?)\b/) ?? clean.match(/بعد\s+(\d{1,2})\s+(?:يوم|ايام|أيام)/u);
  if (inDays) {
    const offset = Number(inDays[1]);
    if (Number.isSafeInteger(offset) && offset >= 0 && offset <= 90) {
      return addDaysToDate(today, offset);
    }
  }

  if (/\b(?:demain|tomorrow)\b/.test(folded) || /غد[اً]?/u.test(clean)) {
    return addDaysToDate(today, 1);
  }
  if (/\b(?:apres-demain|day\s+after\s+tomorrow)\b/.test(folded)) {
    return addDaysToDate(today, 2);
  }
  if (/\b(?:aujourd['’]?hui|today)\b/.test(folded) || /اليوم/u.test(clean)) {
    return today;
  }

  const weekdayMatch = folded.match(/\b(?:next\s+|ce\s+|pour\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday|dimanche|lundi|mardi|mercredi|jeudi|vendredi|samedi)(?:\s+prochain)?\b/);
  if (weekdayMatch) {
    const targetDow = WEEKDAY_MAP[weekdayMatch[1]!];
    const m = DATE_RE.exec(today);
    if (targetDow !== undefined && m) {
      const base = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      const currentDow = base.getUTCDay();
      let delta = (targetDow - currentDow + 7) % 7;
      if (delta === 0) delta = 7;
      return addDaysToDate(today, delta);
    }
  }

  return addDaysToDate(today, fallbackDays);
}

function parseClockHourMin(rawHour: string, rawMin: string | undefined, meridiem: string | undefined): { h: number; m: number } | null {
  let h = Number(rawHour);
  const m = rawMin ? Number(rawMin) : 0;
  if (!Number.isSafeInteger(h) || !Number.isSafeInteger(m) || m < 0 || m > 59) return null;
  if (meridiem) {
    const lower = meridiem.toLowerCase();
    if (h < 1 || h > 12) return null;
    if (lower === 'pm' && h !== 12) h += 12;
    if (lower === 'am' && h === 12) h = 0;
  } else if (h < 0 || h > 23) {
    return null;
  }
  return { h, m };
}

function splitFlashcardFrontBack(body: string): { front: string; back: string } | null {
  // Prefer explicit non-math separators (|, ::, //) so math arrows (->, =>) stay intact inside formulas!
  if (/(?:\||::|\/{2})/.test(body)) {
    const parts = body.split(/\s*(?:\||::|\/{2})\s*/);
    const front = (parts[0] ?? '').trim();
    const back = parts.slice(1).join(' | ').trim();
    return front && back ? { front, back } : null;
  }
  // Fallback to arrow separator ONLY if there is a single arrow and it does not look like a math signature ("f: R -> R")
  const arrowMatches = body.match(/\s(?:->|=>)\s/g);
  if (arrowMatches && arrowMatches.length === 1 && !/\b[a-zA-Z]\s*:\s*[^|\r\n]{1,64}(?:->|=>)/.test(body)) {
    const parts = body.split(/\s(?:->|=>)\s/);
    const front = (parts[0] ?? '').trim();
    const back = (parts[1] ?? '').trim();
    return front && back ? { front, back } : null;
  }
  return null;
}

/**
 * Deterministic, zero-spend FR/EN/AR prompt parser for drafting preview-only account action proposals.
 * Never mutates the database — returns a draft suggestion for explicit student preview & confirmation.
 */
export function buildDraftActionProposalFromPrompt(
  prompt: string,
  context: DraftPromptContext,
): DraftProposalSuggestion | null {
  if (typeof prompt !== 'string' || hasNullOrBadControl(prompt, true)) {
    return null;
  }
  const clean = normalizeLinearPrompt(prompt);
  if (!clean) return null;
  const folded = foldForMatch(clean);
  const today = validateCalendarDate(context.todayDate, 'invalid_due_date');
  const timeZone = validateTimeZone(context.timeZone);
  const matchedSubject = findUniqueMatchingSubject(clean, context.subjects).subject;
  const warnings: string[] = [];

  const hasExplicitTaskNoun =
    /\b(tache|devoir|todo|to-do|task|assignment|homework|rappel)\b/.test(folded) ||
    /^(?:je\s+dois|il\s+faut\s+que\s+je|i\s+need\s+to|i\s+have\s+to|i\s+must|remind\s+me\s+to|rappelle(?:-moi)?\s+de)\b/.test(folded) ||
    /مهمة|واجب|ذكرني|ذكّرني/u.test(clean);

  // 1. Flashcard intent (check before task/session because flashcards often use front | back;
  //    never hijack explicit task/reminder prompts that merely mention "flashcard" in the task description!)
  if (
    !hasExplicitTaskNoun &&
    (/\b(flashcard|fiche\s+memo|carte\s+memo|anki)\b/.test(folded) || /بطاقة/u.test(clean))
  ) {
    const body = clean
      .replace(/^(?:cr[eé]e[rz]?|ajoute[rz]?|fais|create|add|make|أضف|اضف|أنشئ|انشئ)\s+(?:une\s+|a\s+|new\s+)?(?:flashcard|fiche\s+m[eé]mo|carte\s+m[eé]mo|بطاقة(?:\s+تعليمية)?)\s*(?::\s*)?/iu, '')
      .trim();
    const split = splitFlashcardFrontBack(body);
    if (!split) return null;

    const payload: FlashcardProposalPayload = {
      back: split.back.slice(0, 4000),
      chapterNumber: null,
      formula: null,
      front: split.front.slice(0, 2000),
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

  const cleanNoIsoDates = clean.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
  const TIME_RANGE_RE =
    /\b(\d{1,2})(?::(\d{2})|h(\d{2})?)?(?:\s*(am|pm))?\s*(?:-|à|to)\s*(\d{1,2})(?::(\d{2})|h(\d{2})?)?(?:\s*(am|pm))?\b/i;
  const rawTimeRangeMatch = TIME_RANGE_RE.exec(cleanNoIsoDates);
  const timeRangeMatch =
    rawTimeRangeMatch &&
    Boolean(
      rawTimeRangeMatch[2] ||
        rawTimeRangeMatch[3] ||
        rawTimeRangeMatch[4] ||
        rawTimeRangeMatch[6] ||
        rawTimeRangeMatch[7] ||
        rawTimeRangeMatch[8] ||
        /\d\s*h\b/i.test(rawTimeRangeMatch[0]),
    )
      ? rawTimeRangeMatch
      : null;

  const hasExplicitSessionNoun = /\b(seance|session|creneau|calendrier|schedule|planifie[rz]?|class|cours)\b/.test(folded) || /حصة|جلسة/u.test(clean);
  const hasTimeRange = Boolean(timeRangeMatch);

  // 2. Task intent takes precedence when an explicit task noun or personal obligation is used without an explicit calendar session/time slot
  //    (e.g. "Add a task to revise for my math exam" -> create_task, NOT create_session!).
  if (hasExplicitTaskNoun && !hasExplicitSessionNoun && !hasTimeRange) {
    const dueDate = resolveNaturalDate(clean, folded, today, 1, 'invalid_due_date');
    const priority: 'high' | 'medium' | 'low' = /\b(haute|urgent|urgente|high|important|importante)\b/.test(folded) || /عاجل|مهم/u.test(clean)
      ? 'high'
      : /\b(basse|faible|low)\b/.test(folded)
        ? 'low'
        : 'medium';

    const titleRaw = clean
      .replace(/^(?:please\s+|svp\s+|stp\s+)?(?:i\s+(?:need|have|want)\s+to\s+|je\s+(?:dois|veux)\s+)?(?:ajoute[rz]?|cr[eé]e[rz]?|add|create|أضف|اضف|أنشئ|انشئ)\s+(?:une\s+|un\s+|a\s+|new\s+)?(?:t[aâ]che|devoir|task|todo|to-do|assignment|homework|مهمة|واجب)\s*(?:(?:pour|to|:)\s*)?/iu, '')
      .replace(/^(?:i\s+have\s+(?:a\s+|an\s+)?(?:homework|assignment|task)\s*(?:(?:to|:)\s*)?|j['’]?ai\s+(?:un\s+|une\s+)?(?:devoir|t[aâ]che)\s*(?:(?:[àa]|de|:)\s*)?|je\s+dois\s+|il\s+faut\s+que\s+je\s+|i\s+(?:need|have)\s+to\s+|i\s+must\s+|remind\s+me\s+to\s+|rappelle(?:-moi)?\s+de\s+|(?:ذكرني|ذكّرني)\s+(?:ب)?)/iu, '')
      .replace(/(?<![\p{L}\p{N}_])(?:priorit[eé]|priority)\s*(?::\s*)?(?:haute|moyenne|basse|faible|high|medium|low)(?![\p{L}\p{N}_])/giu, '')
      .replace(/(?<![\p{L}\p{N}_])(?:(?:pour\s+le|pour|due(?:\s+(?:on|by))?|by|for|on|before|until|untill|till|avant\s+le|avant|d['’]ici|jusqu['’][àa](?:\s+le)?)\s+)?\d{4}-\d{2}-\d{2}(?![\p{L}\p{N}_])/giu, '')
      .replace(/(?<![\p{L}\p{N}_])(?:(?:pour|due(?:\s+(?:on|by))?|by|for|on|before|until|untill|till|avant|d['’]ici|jusqu['’][àa])\s+)?(?:(?:the\s+)?day\s+after\s+tomorrow|apr[eè]s-demain|demain|aujourd['’]?hui|tomorrow|today)(?![\p{L}\p{N}_])/giu, '')
      .replace(/(?<![\p{L}\p{N}_])(?:(?:pour|due(?:\s+(?:on|by))?|by|for|on|before|until|untill|till|avant|d['’]ici|jusqu['’][àa])\s+)?(?:in|dans)\s+\d{1,2}\s+(?:days?|jours?)(?![\p{L}\p{N}_])/giu, '')
      .replace(/(?<![\p{L}\p{N}_])(?:(?:pour|due(?:\s+(?:on|by))?|by|for|on|before|until|untill|till|avant|d['’]ici|jusqu['’][àa])\s+)?(?:(?:next|this)\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)(?:\s+prochain)?(?![\p{L}\p{N}_])/giu, '')
      .replace(/(?<![\p{L}\p{N}\p{M}_])(?:(?:قبل|حتى|لـ)\s+)?(?:بعد\s+\d{1,2}\s+(?:أيام|ايام|يوم|يوماً)|غد(?:اً|ا|ً)?|اليوم)(?![\p{L}\p{N}\p{M}_])/gu, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (titleRaw.length < 2) return null;
    const niceTitle =
      /^[a-zà-ÿ]/.test(titleRaw) ? titleRaw.charAt(0).toUpperCase() + titleRaw.slice(1) : titleRaw;
    const title = niceTitle.slice(0, 240);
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

  // 2.5 Chapter intent (checked before subject & session because a chapter prompt names a subject)
  const hasExplicitChapterCmd =
    /^(?:(?:ajoute[rz]?|cree[rz]?|add|create)\s+(?:(?:une|un|a|an|the|my|le|la|mon|ma)\s+)?(?:(?:nouveau|nouvelle|new)\s+)?|(?:nouveau|nouvelle|new)\s+)(?:chapter|chapitre|ch\.?)(?![\p{L}\p{N}_])/u.test(
      folded,
    ) ||
    /^(?:أضف|اضف|أنشئ|انشئ)\s+(?:ال)?فصل(?:اً|ا)?(?:\s+جديد(?:اً|ا)?)?(?![\p{L}\p{N}_])/u.test(clean);
  if (hasExplicitChapterCmd && !hasExplicitSessionNoun && !hasTimeRange) {
    const chapterDraft = parseChapterDraftFromPrompt(clean, context.subjects);
    if (chapterDraft) return chapterDraft;
  }

  // 2.6 Subject intent
  const hasExplicitSubjectCmd =
    /^(?:(?:ajoute[rz]?|cree[rz]?|add|create)\s+(?:(?:une|un|a|an|the|my|le|la|mon|ma)\s+)?(?:(?:nouvelle|nouveau|new)\s+)?|(?:nouvelle|nouveau|new)\s+)(?:subject|matiere)(?![\p{L}\p{N}_])/u.test(
      folded,
    ) ||
    /^(?:أضف|اضف|أنشئ|انشئ)\s+(?:ال)?مادة(?:\s+جديدة)?(?![\p{L}\p{N}_])/u.test(clean);
  if (hasExplicitSubjectCmd && !hasExplicitSessionNoun && !hasTimeRange) {
    const subjectDraft = parseSubjectDraftFromPrompt(clean, folded);
    if (subjectDraft) return subjectDraft;
  }

  // 3. Study session / calendar event / exam intent
  if (hasExplicitSessionNoun || hasTimeRange || /\b(revision|examen|exam|midterm|partiel|controle|ds)\b/.test(folded) || /مراجعة|امتحان/u.test(clean)) {
    const explicitMentionedSubject = !matchedSubject ? extractExplicitMentionedSubjectName(clean) : null;
    // If the student explicitly named a subject that doesn't exist yet (e.g. "of maths subject" when only "dsfsdf" exists),
    // do NOT silently attach the exam/session to an unrelated subject — let the caller offer creating the subject first!
    if (!matchedSubject && explicitMentionedSubject) {
      return null;
    }
    const subject = matchedSubject ?? context.subjects[0] ?? null;
    if (!subject) return null;
    if (!matchedSubject) {
      warnings.push(`Defaulted subject to "${subject.name}" — verify before confirming.`);
    }

    const targetDate = resolveNaturalDate(clean, folded, today, 0, 'invalid_session_times');

    const timeRange = timeRangeMatch;
    const singleStart = !timeRange
      ? cleanNoIsoDates.match(/(?<![\p{L}\p{N}_])(?:at|à|a|الساعة)\s*(\d{1,2})(?::(\d{2})|h(\d{2})?)?\s*(am|pm)?(?![\p{L}\p{N}_])/iu) ??
        cleanNoIsoDates.match(/(?<![\p{L}\p{N}_])(\d{1,2})(?::(\d{2})|h(\d{2}))?\s*(am|pm)(?![\p{L}\p{N}_])/iu)
      : null;
    const explicitDurationMin = !timeRange ? parseExplicitDurationMinutes(cleanNoIsoDates) : null;

    let startHour = 14;
    let startMin = 0;
    let endHour = 15;
    let endMin = 30;

    if (timeRange) {
      const startParsed = parseClockHourMin(timeRange[1]!, timeRange[2] ?? timeRange[3], timeRange[4] ?? timeRange[8]);
      const endParsed = parseClockHourMin(timeRange[5]!, timeRange[6] ?? timeRange[7], timeRange[8]);
      if (!startParsed || !endParsed || endParsed.h * 60 + endParsed.m <= startParsed.h * 60 + startParsed.m) {
        return null;
      }
      startHour = startParsed.h;
      startMin = startParsed.m;
      endHour = endParsed.h;
      endMin = endParsed.m;
    } else if (singleStart) {
      const startParsed = parseClockHourMin(singleStart[1]!, singleStart[2] ?? singleStart[3], singleStart[4]);
      if (!startParsed) return null;
      const startTotal = startParsed.h * 60 + startParsed.m;
      if (startTotal >= 23 * 60 + 45) return null;
      startHour = startParsed.h;
      startMin = startParsed.m;
      const durationMinutes = explicitDurationMin ?? 90;
      const endTotal = Math.min(23 * 60 + 59, startTotal + durationMinutes);
      endHour = Math.floor(endTotal / 60);
      endMin = endTotal % 60;
      if (!explicitDurationMin) {
        warnings.push(`Duration defaulted to 90 min (${String(startHour).padStart(2, '0')}:${String(startMin).padStart(2, '0')}–${String(endHour).padStart(2, '0')}:${String(endMin).padStart(2, '0')}).`);
      }
    } else {
      warnings.push(`No time range specified — defaulted to 14:00–15:30 (${timeZone}).`);
    }

    const pad = (n: number) => String(n).padStart(2, '0');
    const startsAt = localWallClockToUtcIso(targetDate, `${pad(startHour)}:${pad(startMin)}`, timeZone);
    const endsAt = localWallClockToUtcIso(targetDate, `${pad(endHour)}:${pad(endMin)}`, timeZone);
    const kind: 'revision' | 'university' | 'exam' = /\b(examen|exam|midterm|partiel|controle|ds)\b/.test(folded) || /امتحان/u.test(clean)
      ? 'exam'
      : /\b(cours|cm|td|tp|lecture|class|university)\b/.test(folded)
        ? 'university'
        : 'revision';

    // Extract optional room (e.g., "in room B12", "salle C04", "Amphi A")
    const roomMatch = clean.match(/(?<![\p{L}\p{N}_])(?:(?:in|dans|en)\s+)?(?:room|salle|amphi(?:th[eé][aâ]tre)?|labo?|bloc)\s+([A-Za-z0-9._-]{1,20})(?![\p{L}\p{N}_])/iu);
    const room = roomMatch ? roomMatch[1]!.trim().slice(0, 240) : null;

    const quotedTopic = clean.match(/(?:"([^"]{2,120})"|«([^»]{2,120})»|“([^”]{2,120})”)/);
    const unquotedTopicMatch = !quotedTopic
      ? clean.match(/(?<![\p{L}\p{N}_])(?:about|sur)\s+([^,.;]{2,80}?)(?:\s+(?:duration|dur[eé]e|for|pendant|in\s+room|salle|at|[àa]\s+\d)|[,.;]|$)/iu)
      : null;
    const extractedTopic = (quotedTopic?.[1] ?? quotedTopic?.[2] ?? quotedTopic?.[3] ?? unquotedTopicMatch?.[1] ?? '').trim();

    const subjEsc = escapeRegExpInline(subject.name.trim());
    let titleRaw = clean
      .replace(/^(?:i\s+have|i['’]?ve\s+got|we\s+have|j['’]?ai|on\s+a|عندي|لدي|planifie[rz]?|ajoute[rz]?|cr[eé]e[rz]?|schedule|add|create|جدول|أضف|اضف)\s+(?:une\s+|un\s+|a\s+|an\s+|new\s+)?/iu, '')
      .replace(/(?<![\p{L}\p{N}_])(?:s[eé]ance\s+de\s+r[eé]vision|s[eé]ance|revision\s+session|study\s+session|session|examen|exam|midterm|partiel|contr[oô]le|ds|class|cours|حصة\s+مراجعة|جلسة\s+مراجعة|امتحان)(?![\p{L}\p{N}_])/giu, ' ')
      .replace(/(?<![\p{L}\p{N}_])(?:(?:in|dans|en)\s+)?(?:room|salle|amphi(?:th[eé][aâ]tre)?|labo?|bloc)\s+[A-Za-z0-9._-]{1,20}(?![\p{L}\p{N}_])/giu, ' ')
      .replace(/(?<![\p{L}\p{N}_])(?:duration|dur[eé]e|for|pendant)\s*(?::\s*)?\d{1,3}(?:[.,]\d)?\s*(?:h\s*\d{0,2}|hours?|hrs?|heures?|min(?:ute)?s?|mn)(?![\p{L}\p{N}_])/giu, ' ')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
      .replace(/\b(?:from\s+|de\s+)?\d{1,2}(?::\d{2}|h\d{0,2})?(?:\s*(?:am|pm))?\s*(?:-|à|to)\s*\d{1,2}(?::\d{2}|h\d{0,2})?(?:\s*(?:am|pm))?\b/gi, ' ')
      .replace(/(?<![\p{L}\p{N}_])(?:at|à|a|الساعة)\s*\d{1,2}(?::\d{2}|h\d{0,2})?(?:\s*(?:am|pm))?(?![\p{L}\p{N}_])/giu, ' ')
      .replace(/(?<![\p{L}\p{N}_])(?:لمدة\s+)?(?:ساعت(?:ين|ان)|ساعة(?:\s+ونصف)?|\d{1,2}\s*ساعات|\d{1,3}\s*(?:دقيقة|دقائق))(?![\p{L}\p{N}_])/gu, ' ')
      .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, ' ')
      .replace(/\b(?:in|dans)\s+\d{1,2}\s+(?:days?|jours?)\b/gi, ' ')
      .replace(/(?<![\p{L}\p{N}_])(?:of|in|for|de|en|في)\s+(?:the\s+|la\s+|le\s+)?[A-Za-zÀ-ÿ0-9\s-]{1,24}\s+(?:subject|mati[eè]re)(?![\p{L}\p{N}_])/giu, ' ')
      .replace(new RegExp(`(?<![\\p{L}\\p{N}_])(?:of|in|de|en|في)\\s+${subjEsc}(?![\\p{L}\\p{N}_])`, 'giu'), ' ')
      .replace(new RegExp(`(?<![\\p{L}\\p{N}_])${subjEsc}(?![\\p{L}\\p{N}_])`, 'giu'), ' ')
      .replace(/(?<![\p{L}\p{N}_])(?:pour|le|la|de|du|des|en|from|to|demain|aujourd['’]?hui|tomorrow|today|on|at|about|sur|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|next|prochain)(?![\p{L}\p{N}_])/giu, ' ')
      .replace(/(?<![\p{L}\p{N}\p{M}_])(?:غد(?:اً|ا|ً)?|اليوم|في)(?![\p{L}\p{N}\p{M}_])/gu, ' ')
      .replace(/[",«»“”:;-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (titleRaw.length < 2) titleRaw = '';
    const kindLabel = kind === 'exam' ? 'Exam' : kind === 'university' ? 'Class' : 'Revision';
    const title = (
      extractedTopic
        ? `${subject.name} ${kindLabel} — ${extractedTopic}`
        : titleRaw.length >= 2
          ? `${subject.name} ${kindLabel} — ${titleRaw}`
          : `${subject.name} ${kindLabel}`
    ).slice(0, 240);

    const payload: SessionProposalPayload = {
      description: null,
      endsAt,
      kind,
      room,
      startsAt,
      subjectId: subject.id,
      timeZone,
      title,
    };
    const actionKind = kind === 'exam' ? 'create_exam' : 'create_session';
    return {
      actionKind,
      payload,
      summary: `Schedule ${kind}: ${title}`,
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
      readonly actionKind:
        | 'create_task'
        | 'create_session'
        | 'create_exam'
        | 'create_flashcard'
        | 'create_subject'
        | 'create_chapter';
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
  if (typeof rawText !== 'string' || rawText.length > MAX_PROPOSAL_PROMPT_CHARS) {
    return { status: 'needs_review', reason: 'invalid', forwardToIntentOrClarification: true };
  }
  const s = rawText.normalize('NFC').replace(/[ \t\f\v]+/g, ' ').trim();
  if (!s || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) {
    return { status: 'needs_review', reason: 'invalid', forwardToIntentOrClarification: true };
  }
  const today = validateCalendarDate(context.todayDate, 'invalid_due_date');
  const timeZone = validateTimeZone(context.timeZone);
  const f = foldForMatch(s);

  const cmd =
    /^(?:ajoute|cree|add|create|schedule|planifie)\s+(?:(?:une|un|le|la|mon|ma|a|an|the|my)\s+)?(?:(?:new|nouveau|nouvelle)\s+)?(tache|task|session|seance|examen|exam|flashcard|fiche memo|subject|matiere|chapter|chapitre)\b(?:\s*:\s*|\s*)/.exec(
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

  // 1.5 Subject (does not require a date)
  if (kindToken === 'subject' || kindToken === 'matiere') {
    const parsed = parseSubjectDraftFromPrompt(s, f);
    if (!parsed) {
      return { status: 'needs_review', reason: 'subject_fields', forwardToIntentOrClarification: true };
    }
    const p = parsed.payload as SubjectProposalPayload;
    return {
      status: 'proposal',
      actionKind: 'create_subject',
      payload: p,
      summary: parsed.summary,
      fieldProvenance: {
        name: 'explicit',
        coefficient: /\b(?:coeff|coef|weight|poids)\b/i.test(f) ? 'explicit' : 'disclosed_default',
        color: parseCuedSubjectColor(raw).explicit ? 'explicit' : 'disclosed_default',
        professor: p.professor ? 'explicit' : 'missing',
      },
      warnings: parsed.warnings,
    };
  }

  // 1.6 Chapter (requires unique subject, does not require a date)
  if (kindToken === 'chapter' || kindToken === 'chapitre') {
    if (!subject) {
      return { status: 'needs_review', reason: 'subject_required', forwardToIntentOrClarification: true };
    }
    const parsed = parseChapterDraftFromPrompt(s, [subject]);
    if (!parsed) {
      return { status: 'needs_review', reason: 'chapter_fields', forwardToIntentOrClarification: true };
    }
    const p = parsed.payload as ChapterProposalPayload;
    return {
      status: 'proposal',
      actionKind: 'create_chapter',
      payload: p,
      summary: parsed.summary,
      fieldProvenance: {
        subjectId: 'explicit',
        title: 'explicit',
        number: p.number !== null ? 'explicit' : 'disclosed_default',
        level: 'disclosed_default',
        difficulty: p.difficulty ? 'explicit' : 'missing',
      },
      warnings: parsed.warnings,
    };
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
      ...body.matchAll(/\b(?:priorite|priority)\s*(?::\s*)?(haute|moyenne|basse|high|medium|low)\b/g),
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
          .replace(/\b(?:priorit[eé]|priority)\s*(?::\s*)?(?:haute|moyenne|basse|high|medium|low)\b/gi, '')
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

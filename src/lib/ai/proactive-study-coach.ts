import { Temporal } from '@js-temporal/polyfill';
import { detectPromptLanguage, type ResolvedTutorLanguage } from './chat-intent-router.ts';

export type ProactiveSituationKind =
  | 'pause_and_resume'
  | 'casual_exam_mention'
  | 'forgetting_material'
  | 'assignment_overwhelm'
  | 'falling_behind';

export type ProactiveCoachActionKind =
  | 'create_session'
  | 'create_exam'
  | 'add_task_subtasks'
  | 'create_task_with_subtasks'
  | 'create_subject';

export interface ProactiveAttachmentPreview {
  readonly documentId: string;
  readonly fileName: string;
  readonly subjectName: string;
}

export interface ProactiveMutationOffer {
  readonly kind: 'mutation';
  readonly offerId: string;
  readonly situationKind: ProactiveSituationKind;
  readonly actionKind: ProactiveCoachActionKind;
  readonly title: string;
  readonly subtitle: string;
  readonly details: readonly string[];
  readonly steps?: readonly string[];
  readonly primaryCtaLabel: string;
  readonly expiresAt: string;
  readonly attachmentPreview?: ProactiveAttachmentPreview | null;
}

export interface ProactiveNavigationOffer {
  readonly kind: 'navigation';
  readonly navigationId: string;
  readonly situationKind: ProactiveSituationKind;
  readonly navigationAction: 'open_flashcards';
  readonly title: string;
  readonly subtitle: string;
  readonly targetHref: string;
  readonly dueCount: number;
  readonly subjectId: string | null;
  readonly primaryCtaLabel: string;
}

export type ProactiveCoachOffer = ProactiveMutationOffer | ProactiveNavigationOffer;

export type ProactiveClassificationResult =
  | {
      readonly matched: false;
      readonly reason: string;
      readonly language: ResolvedTutorLanguage;
      readonly chatOnly?: boolean;
    }
  | {
      readonly matched: true;
      readonly situation: ProactiveSituationKind;
      readonly language: ResolvedTutorLanguage;
      readonly subjectHint: string | null;
      readonly rawQuestion: string;
    };

export type ParsedExplicitExamDetails =
  | {
      readonly hasAllRequired: true;
      readonly startsAtIso: string;
      readonly endsAtIso: string;
      readonly localDate: string;
      readonly durationMinutes: number;
    }
  | {
      readonly hasAllRequired: false;
      readonly approximateDate: string | null;
      readonly missingFields: readonly ('date' | 'startTime' | 'duration')[];
    };

export interface CoachWorkspaceSubject {
  readonly id: string;
  readonly name: string;
}

export interface CoachWorkspaceCalendarEvent {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly title?: string;
  readonly kind?: string;
  readonly subjectId?: string | null;
}

export interface CoachWorkspaceTask {
  readonly id: string;
  readonly title: string;
  readonly subjectId: string | null;
  readonly dueDate: string | null;
}

export interface CoachWorkspaceActiveDocument {
  readonly id: string;
  readonly subjectId: string | null;
  readonly fileName: string;
  readonly title: string;
}

export interface PlannedMutationCandidate {
  readonly kind: 'mutation';
  readonly situationKind: ProactiveSituationKind;
  readonly actionKind: ProactiveCoachActionKind;
  readonly summary: string;
  readonly title: string;
  readonly subtitle: string;
  readonly details: readonly string[];
  readonly steps?: readonly string[];
  readonly primaryCtaLabel: string;
  readonly payload: Record<string, unknown>;
  readonly attachDocumentId: string | null;
  readonly attachmentFileName: string | null;
  readonly attachmentSubjectName: string | null;
}

export interface PlannedNavigationCandidate {
  readonly kind: 'navigation';
  readonly situationKind: ProactiveSituationKind;
  readonly navigationAction: 'open_flashcards';
  readonly title: string;
  readonly subtitle: string;
  readonly targetHref: string;
  readonly dueCount: number;
  readonly subjectId: string | null;
  readonly primaryCtaLabel: string;
}

export interface PlannedCoachTurn {
  readonly reply: string;
  readonly clarifyingQuestion: string | null;
  readonly candidate: PlannedMutationCandidate | PlannedNavigationCandidate | null;
}

export interface ConflictFreeSlot {
  readonly startsAtIso: string;
  readonly endsAtIso: string;
  readonly localDate: string;
  readonly localStartLabel: string;
  readonly localEndLabel: string;
}

function foldLatin(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Hard precision shields — NEVER hijack genuine academic questions, mixed
// intents, negations, greetings, chat-only boundaries, or explicit mutations.
// ---------------------------------------------------------------------------

const CHAT_ONLY_BOUNDARY_RE =
  /\b(?:no\s+suggestions?|don['’]?t\s+suggest|just\s+(?:venting|talking|chatting)|pas\s+de\s+suggestions?|juste\s+parler|ne\s+propose\s+rien)\b|بلاش\s+اقتراحات|نحب\s+نحكي\s+برك/iu;

const ACADEMIC_QUESTION_SHIELD_LATIN_RE =
  /\b(?:explain|explique[rz]?|fasarli|fasserli|fassarli|show\s+me|solve|resoudre|resous|calcule[rz]?|calculate|derive|prove|demontre[rz]?|how\s+to|how\s+do|what\s+is|why\s+do|comment\s+(?:faire|resoudre|calculer)|kifeh|kifech|chma3neha|chnowa|step\s+by\s+step|intuitively|de\s+ne\s+pas\s+comprendre|of\s+not\s+understanding|prepare\s+un\s+planning|programme\s+de\s+revision|aide[\s-]moi|aidez[\s-]moi|help\s+me|donne[\s-]moi|give\s+me|summary|summarize|resumer|resumez|resume(?:-moi|\s+(?:moi|ce|cet|cette|le|la|les|mon|ma|un|une))|pas\s+compris|ne\s+comprends?\s+pas)\b/i;

const ACADEMIC_QUESTION_SHIELD_AR_RE =
  /(?:فسرلي|فسّرلي|اشرح|كيفاش|كيف\s+نحسب|نعملو\s+برنامج|برهان|حل\s+التمرين|ما\s+هو|ما\s+هي)/u;

const EXPLICIT_MUTATION_OR_READ_SHIELD_RE =
  /^(?:add|create|make|schedule|plan|book|show\s+me|what\s+(?:exams?|tasks?)|ajoute[rz]?|cree[rz]?|planifie[rz]?|montre-moi|quels?\s+(?:examens?|taches?))\b|^(?:أضف|اضف|أنشئ|انشئ|جدول)/iu;

const NEGATION_FATIGUE_SHIELD_RE =
  /\b(?:manich\s+ta3eb|mouch\s+ta3eb|ma\s+t3ebtech|je\s+ne\s+suis\s+pas\s+fatigue|pas\s+fatigue|i['’]?m\s+not\s+tired|not\s+tired|not\s+exhausted)\b|مش\s+تعبان|ما\s+تعبش|لست\s+متعب/iu;

const GREETING_ONLY_RE =
  /^(?:hi|hello|hey|bonjour|bonsoir|salut|aslema|salam|marhba|مرحبا|السلام\s+عليكم)[\s!?.،؟]*$/iu;

// ---------------------------------------------------------------------------
// High-precision situation patterns (EN / FR / MSA / Tunisian Darija)
// ---------------------------------------------------------------------------

const PAUSE_FATIGUE_LATIN_RE =
  /\b(?:too\s+tired|so\s+tired|i(?:'m|\s+am)\s+(?:a\s+bit\s+|really\s+|getting\s+)?tired|exhausted|brain\s+is\s+fried|need\s+a\s+break|trop\s+fatigue[e]?|je\s+suis\s+(?:un\s+peu\s+|vraiment\s+|bien\s+|tellement\s+)?fatigue[e]?|je\s+suis\s+creve[e]?|j['’]?en\s+peux\s+plus|on\s+reprend\s+(?:demain|plus\s+tard)|(?:je\s+vais|on\s+va)\s+(?:completer|continuer|finir|terminer|reprendre)\s+(?:demain|plus\s+tard|une\s+autre\s+fois)|(?:reprendre|completer|continuer)\s+(?:demain|plus\s+tard|une\s+autre\s+fois)|(?:i['’]?ll|we['’]?ll|let['’]?s|let\s+us)\s+(?:finish|continue|resume|complete)\s+(?:this\s+|it\s+)?(?:tomorrow(?!['’]s)|later|another\s+time)|continue\s+(?:tomorrow(?!['’]s)|later|another\s+time)|maybe\s+(?:another\s+time|tomorrow(?!['’]s))|ta3eb\s+barcha|t3ebt\s+(?:yesser|barcha)|nkemlou\s+ghodwa|nkemel\s+(?:ghodwa|ba3d)|nwaqef\s+tawa)\b/i;
const PAUSE_FATIGUE_AR_RE = /(?:تعبان\s+برشا|تعبت\s+برشا|انا\s+متعب|أنا\s+متعب|نكملو\s+غدوة|لنكمل\s+الدراسة\s+غدا|معدش\s+نجم)/u;

const EXAM_MENTION_LATIN_RE =
  /\b(?:i\s+have|i['’]?ve\s+got|we\s+have|j['’]?ai|on\s+a|3andi|andi)\s+(?:a|an|un|une|mon|ma)?\s*(?:[a-z]+\s+)?(?:examen|exam|midterm|test|ds|devoir(?:\s+surveille)?|devoir\s+de\s+controle|partiel|controle)\b/i;
const EXAM_MENTION_AR_RE = /(?:عندي|لدي)\s+(?:امتحان|فرض\s+(?:مراقبة|تأليفي)|دوفوار)/u;

const FORGETTING_LATIN_RE =
  /\b(?:keep\s+forgetting|always\s+forget|can['’]?t\s+remember|oublie\s+toujours|j['’]?oublie\s+(?:tout\s+le\s+temps|toujours)|retiens\s+jamais|dima\s+nensa|nensa\s+(?:dima|barcha))\b/i;
const FORGETTING_AR_RE = /(?:ديما\s+ننسى|دائما\s+أنسى|أنسى\s+دائما|ما\s+نحفظش)/u;

const OVERWHELM_LATIN_RE =
  /\b(?:(?:homework|assignment|task|project|devoir|tache|exercice)\b.*\b(?:too\s+big|huge|overwhelming|trop\s+long|enorme|depasse|where\s+to\s+start|par\s+ou\s+commencer)|(?:too\s+big|overwhelming|trop\s+long|enorme)\b.*\b(?:homework|assignment|task|devoir|tache))\b/i;
const OVERWHELM_AR_RE = /(?:الواجب|المهمة|التمرين).*(?:طويل\s+برشا|كبير\s+برشا|ما\s+عرفتش\s+منين\s+نبدا)/u;

const FALLING_BEHIND_LATIN_RE =
  /\b(?:fell\s+behind|falling\s+behind|so\s+behind|way\s+behind|pris\s+(?:beaucoup\s+de\s+)?retard|en\s+retard\s+(?:en|dans|sur)|retard\s+barcha\s+(?:fel|fi|en))\b/i;
const FALLING_BEHIND_AR_RE = /(?:تأخرت\s+(?:برشا|كثيرا)?\s*في|فاتني\s+برشا\s+في)/u;

const DARIJA_EXTRA_CUES_RE =
  /\b(?:ta3eb|t3ebt|barcha|yesser|ghodwa|lyoum|nkemlou|nkemel|nwaqef|tawa|3andi|nhar|jem3a|dima|nensa|mta3|rani|fel|manich|mouch)\b/i;

const FRENCH_COACH_CUES_RE =
  /\b(?:j'ai|je\s+suis|j'en\s+peux|j'oublie|je\s+retiens|je\s+vais|on\s+reprend|vendredi|lundi|mardi|mercredi|jeudi|samedi|dimanche|demain|retard|pendant|formules?|trop\s+long|pas\s+de\s+suggestions|juste\s+parler)\b/i;

function resolveCoachLanguage(question: string, folded: string): ResolvedTutorLanguage {
  if (/[\u0600-\u06FF]/.test(question) || DARIJA_EXTRA_CUES_RE.test(folded)) {
    return 'ar';
  }
  const detected = detectPromptLanguage(question, 'en');
  if (detected === 'en' && FRENCH_COACH_CUES_RE.test(folded)) {
    return 'fr';
  }
  return detected;
}

export function classifyProactiveSituation(question: string): ProactiveClassificationResult {
  const trimmed = question.trim();
  const folded = foldLatin(trimmed);
  const language = resolveCoachLanguage(trimmed, folded);

  if (!trimmed || trimmed.length > 600) {
    return { matched: false, reason: 'empty_or_too_long', language };
  }
  if (GREETING_ONLY_RE.test(folded) || GREETING_ONLY_RE.test(trimmed)) {
    return { matched: false, reason: 'greeting', language };
  }
  if (CHAT_ONLY_BOUNDARY_RE.test(folded) || CHAT_ONLY_BOUNDARY_RE.test(trimmed)) {
    return { matched: false, reason: 'chat_only_boundary', language, chatOnly: true };
  }
  if (trimmed.includes('?') || trimmed.includes('؟')) {
    return { matched: false, reason: 'interrogative_punctuation', language };
  }
  if (ACADEMIC_QUESTION_SHIELD_LATIN_RE.test(folded) || ACADEMIC_QUESTION_SHIELD_AR_RE.test(trimmed)) {
    return { matched: false, reason: 'academic_question_shield', language };
  }
  if (EXPLICIT_MUTATION_OR_READ_SHIELD_RE.test(folded) || EXPLICIT_MUTATION_OR_READ_SHIELD_RE.test(trimmed)) {
    return { matched: false, reason: 'explicit_workspace_command', language };
  }
  if (NEGATION_FATIGUE_SHIELD_RE.test(folded) || NEGATION_FATIGUE_SHIELD_RE.test(trimmed)) {
    return { matched: false, reason: 'negated_fatigue', language };
  }

  let situation: ProactiveSituationKind | null = null;
  if (PAUSE_FATIGUE_LATIN_RE.test(folded) || PAUSE_FATIGUE_AR_RE.test(trimmed)) {
    situation = 'pause_and_resume';
  } else if (OVERWHELM_LATIN_RE.test(folded) || OVERWHELM_AR_RE.test(trimmed)) {
    situation = 'assignment_overwhelm';
  } else if (FORGETTING_LATIN_RE.test(folded) || FORGETTING_AR_RE.test(trimmed)) {
    situation = 'forgetting_material';
  } else if (FALLING_BEHIND_LATIN_RE.test(folded) || FALLING_BEHIND_AR_RE.test(trimmed)) {
    situation = 'falling_behind';
  } else if (EXAM_MENTION_LATIN_RE.test(folded) || EXAM_MENTION_AR_RE.test(trimmed)) {
    situation = 'casual_exam_mention';
  }

  if (!situation) {
    return { matched: false, reason: 'no_situation_match', language };
  }

  return {
    matched: true,
    situation,
    language,
    subjectHint: extractSubjectHint(trimmed, folded),
    rawQuestion: trimmed,
  };
}

// ---------------------------------------------------------------------------
// Subject resolution (strict — never silently picks subjects[0] on mismatch)
// ---------------------------------------------------------------------------

const SUBJECT_ALIAS_MAP: ReadonlyArray<{ readonly aliases: readonly string[]; readonly canonical: string }> = [
  { aliases: ['maths', 'math', 'mathematiques', 'mathematique', 'mathematics', 'الرياضيات', 'رياضيات'], canonical: 'math' },
  { aliases: ['physique', 'physics', 'الفيزياء', 'فيزياء'], canonical: 'phys' },
  { aliases: ['chimie', 'chemistry', 'الكيمياء', 'كيمياء'], canonical: 'chim' },
  { aliases: ['informatique', 'computer science', 'info', 'الاعلامية', 'إعلامية'], canonical: 'info' },
  { aliases: ['biologie', 'biology', 'svt', 'العلوم', 'علوم'], canonical: 'bio' },
  { aliases: ['analyse', 'calculus', 'analysis'], canonical: 'analy' },
  { aliases: ['algebre', 'algebra', 'الجبر'], canonical: 'algeb' },
  { aliases: ['anglais', 'english', 'الانجليزية'], canonical: 'engl' },
  { aliases: ['francais', 'french', 'الفرنسية'], canonical: 'fran' },
  { aliases: ['arabe', 'arabic', 'العربية'], canonical: 'arab' },
];

function extractSubjectHint(trimmed: string, folded: string): string | null {
  for (const entry of SUBJECT_ALIAS_MAP) {
    for (const alias of entry.aliases) {
      if (/[\u0600-\u06FF]/.test(alias)) {
        if (trimmed.includes(alias)) return alias;
      } else {
        const re = new RegExp(`\\b${alias}\\b`, 'i');
        if (re.test(folded)) return alias;
      }
    }
  }
  return null;
}

export function matchSubjectFromWorkspace(
  question: string,
  subjects: readonly CoachWorkspaceSubject[],
  activeDocSubjectId?: string | null,
  allowActiveDocFallback = false,
): CoachWorkspaceSubject | null {
  if (subjects.length === 0) return null;
  const folded = foldLatin(question);

  // 1. Direct workspace subject name match
  for (const sub of subjects) {
    const fName = foldLatin(sub.name);
    if (fName.length >= 3 && folded.includes(fName)) {
      return sub;
    }
  }

  // 2. Alias stem match across EN / FR / AR
  for (const entry of SUBJECT_ALIAS_MAP) {
    const mentioned = entry.aliases.some((alias) =>
      /[\u0600-\u06FF]/.test(alias) ? question.includes(alias) : new RegExp(`\\b${alias}\\b`, 'i').test(folded),
    );
    if (!mentioned) continue;
    for (const sub of subjects) {
      const fSub = foldLatin(sub.name);
      if (
        entry.aliases.some((alias) =>
          /[\u0600-\u06FF]/.test(alias) ? sub.name.includes(alias) : fSub.includes(alias),
        ) ||
        fSub.includes(entry.canonical)
      ) {
        return sub;
      }
    }
    // Student explicitly named a subject that doesn't exist in workspace -> do NOT fall back to activeDoc!
    return null;
  }

  // 3. Only when student did NOT name another subject (e.g. "I'm too tired to continue this chapter")
  if (allowActiveDocFallback && activeDocSubjectId) {
    const byDoc = subjects.find((s) => s.id === activeDocSubjectId);
    if (byDoc) return byDoc;
  }

  return subjects.length === 1 && allowActiveDocFallback ? subjects[0] : null;
}

// ---------------------------------------------------------------------------
// Strict 5-Condition Exam Parser (Amendment E — ZERO invented times/durations)
// ---------------------------------------------------------------------------

const WEEKDAY_MAP: Record<string, number> = {
  monday: 1, lundi: 1, الاثنين: 1, lethnin: 1,
  tuesday: 2, mardi: 2, الثلاثاء: 2, thletha: 2,
  wednesday: 3, mercredi: 3, الاربعاء: 3, الأربعاء: 3, larb3a: 3,
  thursday: 4, jeudi: 4, الخميس: 4, lkhmis: 4,
  friday: 5, vendredi: 5, الجمعة: 5, jem3a: 5,
  saturday: 6, samedi: 6, السبت: 6, sebt: 6,
  sunday: 7, dimanche: 7, الاحد: 7, الأحد: 7, lhad: 7,
};

function parseExamDate(
  question: string,
  folded: string,
  nowZdt: Temporal.ZonedDateTime,
): { readonly date: Temporal.PlainDate | null; readonly unambiguous: boolean } {
  const isoMatch = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(folded);
  if (isoMatch) {
    try {
      const d = Temporal.PlainDate.from({
        year: Number(isoMatch[1]),
        month: Number(isoMatch[2]),
        day: Number(isoMatch[3]),
      });
      return { date: d, unambiguous: true };
    } catch {
      return { date: null, unambiguous: false };
    }
  }

  if (/\b(?:today|aujourd'hui|lyoum)\b/.test(folded) || /اليوم/.test(question)) {
    return { date: nowZdt.toPlainDate(), unambiguous: true };
  }
  if (/\b(?:day\s+after\s+tomorrow|apres-demain|ba3d\s+ghodwa)\b/.test(folded) || /بعد\s+غد/.test(question)) {
    return { date: nowZdt.toPlainDate().add({ days: 2 }), unambiguous: true };
  }
  if (/\b(?:tomorrow|demain|ghodwa)\b/.test(folded) || /غدوة|غد[اً]?/.test(question)) {
    return { date: nowZdt.toPlainDate().add({ days: 1 }), unambiguous: true };
  }

  for (const [token, isoDow] of Object.entries(WEEKDAY_MAP)) {
    const hit = /[\u0600-\u06FF]/.test(token)
      ? question.includes(token)
      : new RegExp(`\\b${token}\\b`, 'i').test(folded);
    if (hit) {
      let diff = (isoDow - nowZdt.dayOfWeek + 7) % 7;
      if (diff === 0) diff = 7;
      return { date: nowZdt.toPlainDate().add({ days: diff }), unambiguous: true };
    }
  }

  return { date: null, unambiguous: false };
}

function parseClockToMinutes(hourStr: string, minStr: string | undefined, meridiem: string | undefined): number | null {
  let h = Number(hourStr);
  const m = minStr ? Number(minStr) : 0;
  if (!Number.isInteger(h) || !Number.isInteger(m) || m < 0 || m > 59) return null;
  if (meridiem) {
    const mer = meridiem.toLowerCase();
    if (h < 1 || h > 12) return null;
    if (mer === 'pm' && h < 12) h += 12;
    if (mer === 'am' && h === 12) h = 0;
  } else if (h < 0 || h > 23) {
    return null;
  }
  return h * 60 + m;
}

export function parseExplicitExamDetails(
  question: string,
  options: { readonly nowIso: string; readonly timeZone: string },
): ParsedExplicitExamDetails {
  const folded = foldLatin(question);
  const nowZdt = Temporal.Instant.from(options.nowIso).toZonedDateTimeISO(options.timeZone);
  const { date, unambiguous } = parseExamDate(question, folded, nowZdt);

  // 1. Explicit start + end range: "from 14:00 to 15:30", "de 14h à 16h", "14:00-16:00", "2pm to 4pm"
  const rangeRe =
    /(?:from|de)?\s*(\d{1,2})(?:[:h](\d{2})|\s*(am|pm)|h)?\s*(?:to|a|-|–)\s*(\d{1,2})(?:[:h](\d{2})|\s*(am|pm)|h)\b/i;
  const rangeMatch = rangeRe.exec(folded);
  let startMins: number | null = null;
  let endMins: number | null = null;
  let durationMinutes: number | null = null;

  if (rangeMatch) {
    const hasExplicitClockCue =
      rangeMatch[0].includes(':') ||
      rangeMatch[0].includes('h') ||
      Boolean(rangeMatch[3]) ||
      Boolean(rangeMatch[6]);
    if (hasExplicitClockCue) {
      const startHourNum = Number(rangeMatch[1]);
      const inferredStartMer =
        rangeMatch[3] ?? (startHourNum >= 1 && startHourNum <= 12 ? rangeMatch[6] : undefined);
      startMins = parseClockToMinutes(rangeMatch[1], rangeMatch[2], inferredStartMer);
      endMins = parseClockToMinutes(rangeMatch[4], rangeMatch[5], rangeMatch[6]);
      if (
        startMins !== null &&
        endMins !== null &&
        endMins > startMins &&
        endMins - startMins >= 15 &&
        endMins - startMins <= 480
      ) {
        durationMinutes = endMins - startMins;
      } else {
        startMins = null;
        endMins = null;
      }
    }
  }

  // 2. Single explicit start time + explicit duration ("at 09:30 for 90 min", "à 14h pendant 2h", "الساعة 9 لمدة ساعتين")
  if (startMins === null) {
    const startRe =
      /(?:\b(?:at|a)\s+|\b)(\d{1,2})(?:[:h](\d{2})|\s*(am|pm)|h\b)/i;
    const arStartRe = /الساعة\s*(\d{1,2})(?::(\d{2}))?/u;
    const m = startRe.exec(folded) ?? arStartRe.exec(question);
    if (m) {
      startMins = parseClockToMinutes(m[1], m[2], m[3]);
    }
  }

  if (durationMinutes === null) {
    const durHoursRe = /\b(?:for|pendant|pour|duree)?\s*(\d+(?:[.,]\d+)?)\s*(?:h|hr|hrs|hours?|heures?)\b/i;
    const durMinsRe = /\b(?:for|pendant|pour|duree)?\s*(\d{2,3})\s*(?:min|mins|minutes?)\b/i;
    const arDurRe = /لمدة\s*(ساعتين|ساعة|\d+\s*(?:ساعات|ساعة|دقيقة))/u;

    // Avoid matching the start-time "14h" itself as duration: require duration keyword or strip start match
    const afterStart = startMins !== null ? folded.replace(/(?:\b(?:at|a)\s+)?\d{1,2}(?:[:h]\d{2}|\s*(?:am|pm)|h\b)/i, '') : folded;
    const mMin = durMinsRe.exec(afterStart);
    const mHr = durHoursRe.exec(afterStart);
    const mAr = arDurRe.exec(question);

    if (mMin) {
      const val = Number(mMin[1]);
      if (val >= 15 && val <= 480) durationMinutes = val;
    } else if (mHr) {
      const val = Math.round(Number(mHr[1].replace(',', '.')) * 60);
      if (val >= 15 && val <= 480) durationMinutes = val;
    } else if (mAr) {
      if (mAr[1] === 'ساعتين') durationMinutes = 120;
      else if (mAr[1] === 'ساعة') durationMinutes = 60;
      else {
        const numMatch = /(\d+)/.exec(mAr[1]);
        const n = numMatch ? Number(numMatch[1]) : NaN;
        if (Number.isFinite(n)) {
          const mins = /دقيق/.test(mAr[1]) ? n : n * 60;
          if (mins >= 15 && mins <= 480) durationMinutes = mins;
        }
      }
    }
  }

  const missingFields: ('date' | 'startTime' | 'duration')[] = [];
  if (!date || !unambiguous) missingFields.push('date');
  if (startMins === null) missingFields.push('startTime');
  if (durationMinutes === null) missingFields.push('duration');

  if (missingFields.length > 0 || !date || startMins === null || durationMinutes === null) {
    return {
      hasAllRequired: false,
      approximateDate: date ? date.toString() : null,
      missingFields,
    };
  }

  const startHour = Math.floor(startMins / 60);
  const startMinute = startMins % 60;
  const startZdt = date.toZonedDateTime({
    timeZone: options.timeZone,
    plainTime: Temporal.PlainTime.from({ hour: startHour, minute: startMinute, second: 0 }),
  });
  const endZdt = startZdt.add({ minutes: durationMinutes });

  return {
    hasAllRequired: true,
    startsAtIso: startZdt.toInstant().toString().replace(/\.\d{3}Z$/, 'Z'),
    endsAtIso: endZdt.toInstant().toString().replace(/\.\d{3}Z$/, 'Z'),
    localDate: date.toString(),
    durationMinutes,
  };
}

// ---------------------------------------------------------------------------
// DST-Safe Conflict-Free Slot Finder (@js-temporal/polyfill)
// ---------------------------------------------------------------------------

const PREFERRED_LOCAL_SLOTS: ReadonlyArray<readonly [number, number]> = [
  [17, 0],
  [18, 30],
  [10, 0],
  [15, 0],
  [20, 0],
  [9, 0],
  [11, 0],
  [14, 0],
  [16, 0],
  [19, 0],
  [21, 0],
];

export function findNextConflictFreeSlot(options: {
  readonly nowIso: string;
  readonly timeZone: string;
  readonly durationMinutes: number;
  readonly existingEvents: readonly CoachWorkspaceCalendarEvent[];
  readonly bufferMinutes?: number;
  readonly preferTomorrow?: boolean;
  readonly beforeIso?: string | null;
  readonly excludeStartIso?: string | null;
}): ConflictFreeSlot | null {
  const bufferMs = (options.bufferMinutes ?? 15) * 60_000;
  const nowInst = Temporal.Instant.from(options.nowIso);
  const minStartMs = nowInst.epochMilliseconds + 30 * 60_000;
  const beforeMs = options.beforeIso ? Temporal.Instant.from(options.beforeIso).epochMilliseconds : null;
  const excludeStartMs = options.excludeStartIso
    ? Temporal.Instant.from(options.excludeStartIso).epochMilliseconds
    : null;

  const busyIntervals = options.existingEvents
    .map((ev) => ({
      startMs: Date.parse(ev.startsAt),
      endMs: Date.parse(ev.endsAt),
    }))
    .filter((iv) => Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs) && iv.endMs > iv.startMs);

  const nowZdt = nowInst.toZonedDateTimeISO(options.timeZone);
  const startDayOffset = options.preferTomorrow ? 1 : 0;
  const dayOffsets = options.preferTomorrow ? [1, 2, 3, 0] : [0, 1, 2, 3];

  for (const offset of dayOffsets) {
    const targetDate = nowZdt.toPlainDate().add({ days: offset });
    for (const [hour, minute] of PREFERRED_LOCAL_SLOTS) {
      const startZdt = targetDate.toZonedDateTime({
        timeZone: options.timeZone,
        plainTime: Temporal.PlainTime.from({ hour, minute, second: 0 }),
      });
      const endZdt = startZdt.add({ minutes: options.durationMinutes });
      const candStartMs = startZdt.epochMilliseconds;
      const candEndMs = endZdt.epochMilliseconds;

      if (candStartMs < minStartMs) continue;
      if (excludeStartMs !== null && candStartMs === excludeStartMs) continue;
      if (beforeMs !== null && candEndMs + bufferMs > beforeMs) continue;

      const overlaps = busyIntervals.some(
        (iv) => iv.startMs < candEndMs + bufferMs && iv.endMs > candStartMs - bufferMs,
      );
      if (overlaps) continue;

      return {
        startsAtIso: startZdt.toInstant().toString().replace(/\.\d{3}Z$/, 'Z'),
        endsAtIso: endZdt.toInstant().toString().replace(/\.\d{3}Z$/, 'Z'),
        localDate: targetDate.toString(),
        localStartLabel: `${String(startZdt.hour).padStart(2, '0')}:${String(startZdt.minute).padStart(2, '0')}`,
        localEndLabel: `${String(endZdt.hour).padStart(2, '0')}:${String(endZdt.minute).padStart(2, '0')}`,
      };
    }
  }

  // Fallback check if startDayOffset skipped today and all tomorrow+ slots were full
  void startDayOffset;
  return null;
}

// ---------------------------------------------------------------------------
// Localized UI Copy & Concrete Turn Planner
// ---------------------------------------------------------------------------

function formatDayAndWindow(slot: ConflictFreeSlot, lang: ResolvedTutorLanguage, timeZone: string, nowIso: string): string {
  const nowDate = Temporal.Instant.from(nowIso).toZonedDateTimeISO(timeZone).toPlainDate();
  const slotDate = Temporal.PlainDate.from(slot.localDate);
  const diffDays = nowDate.until(slotDate, { largestUnit: 'day' }).days;
  let dayLabel = slot.localDate;
  if (diffDays === 0) {
    dayLabel = lang === 'fr' ? "Aujourd'hui" : lang === 'ar' ? 'اليوم' : 'Today';
  } else if (diffDays === 1) {
    dayLabel = lang === 'fr' ? 'Demain' : lang === 'ar' ? 'غداً' : 'Tomorrow';
  }
  return `${dayLabel}, ${slot.localStartLabel}–${slot.localEndLabel}`;
}

export function formatChatOnlyEmpatheticReply(language: ResolvedTutorLanguage): string {
  if (language === 'fr') {
    return "Je t'écoute — pas de suggestions ni de planning. Prends ton temps, dis-moi ce que tu veux partager.";
  }
  if (language === 'ar') {
    return 'أنا هنا نسمعك — بلاش اقتراحات ولا تخطيط. خذ وقتك وقولي اللي تحب تحكي فيه.';
  }
  return "I'm here to listen — no suggestions or scheduling. Take your time and share whatever is on your mind.";
}

export function planProactiveCoachTurn(input: {
  readonly classified: Extract<ProactiveClassificationResult, { readonly matched: true }>;
  readonly nowIso: string;
  readonly timeZone: string;
  readonly subjects: readonly CoachWorkspaceSubject[];
  readonly calendarEvents: readonly CoachWorkspaceCalendarEvent[];
  readonly incompleteTasks: readonly CoachWorkspaceTask[];
  readonly dueFlashcardsCount: number;
  readonly activeDocument: CoachWorkspaceActiveDocument | null;
}): PlannedCoachTurn {
  const { classified, nowIso, timeZone, subjects, calendarEvents, incompleteTasks, dueFlashcardsCount, activeDocument } = input;
  const lang = classified.language;
  const allowActiveDocFallback =
    classified.situation === 'pause_and_resume' || classified.situation === 'assignment_overwhelm';

  const matchedSubject = matchSubjectFromWorkspace(
    classified.rawQuestion,
    subjects,
    activeDocument?.subjectId ?? null,
    allowActiveDocFallback,
  );

  // Strict subject compatibility for optional PDF attachment
  const compatibleDoc =
    activeDocument && matchedSubject && activeDocument.subjectId === matchedSubject.id
      ? activeDocument
      : null;

  // 1. PAUSE & RESUME
  if (classified.situation === 'pause_and_resume') {
    const reply =
      lang === 'fr'
        ? "Tu as bien fait de faire une pause — le cerveau consolide mieux après du repos. Je peux te réserver un créneau libre demain pour reprendre sereinement."
        : lang === 'ar'
          ? 'يعطيك الصحة، من الأفضل تاخذ راحة توة باش تركّز خير غدوة. نجم نحجزلك وقت فارغ غدوة نكملو فيه.'
          : 'Taking a break is the right call — rest helps lock in what you studied. I can reserve a conflict-free slot tomorrow so you can pick right back up.';

    if (!matchedSubject) {
      return { reply, clarifyingQuestion: null, candidate: null };
    }
    const slot = findNextConflictFreeSlot({
      nowIso,
      timeZone,
      durationMinutes: 45,
      existingEvents: calendarEvents,
      bufferMinutes: 15,
      preferTomorrow: true,
    });
    if (!slot) {
      return { reply, clarifyingQuestion: null, candidate: null };
    }
    const title =
      lang === 'fr'
        ? `Reprise — ${matchedSubject.name}`
        : lang === 'ar'
          ? `متابعة المراجعة — ${matchedSubject.name}`
          : `Resume — ${matchedSubject.name}`;
    const when = formatDayAndWindow(slot, lang, timeZone, nowIso);
    const noOverlapNote =
      lang === 'fr'
        ? 'Créneau libre (marge 15 min vérifiée)'
        : lang === 'ar'
          ? 'وقت فارغ في جدولك'
          : 'Open slot on your calendar (15 min buffer)';
    return {
      reply,
      clarifyingQuestion: null,
      candidate: {
        kind: 'mutation',
        situationKind: 'pause_and_resume',
        actionKind: 'create_session',
        summary: `Schedule revision: ${title}`,
        title,
        subtitle: when,
        details: [matchedSubject.name, '45 min', noOverlapNote],
        primaryCtaLabel: lang === 'fr' ? 'Planifier' : lang === 'ar' ? 'احجز الموعد' : 'Schedule',
        payload: {
          subjectId: matchedSubject.id,
          title,
          kind: 'revision',
          startsAt: slot.startsAtIso,
          endsAt: slot.endsAtIso,
          timeZone,
          room: null,
          description: null,
        },
        attachDocumentId: compatibleDoc?.id ?? null,
        attachmentFileName: compatibleDoc?.fileName ?? null,
        attachmentSubjectName: compatibleDoc ? matchedSubject.name : null,
      },
    };
  }

  // 2. CASUAL EXAM MENTION (Strict 5-condition exam rule!)
  if (classified.situation === 'casual_exam_mention') {
    const parsedExam = parseExplicitExamDetails(classified.rawQuestion, { nowIso, timeZone });
    if (parsedExam.hasAllRequired && matchedSubject) {
      const startZdt = Temporal.Instant.from(parsedExam.startsAtIso).toZonedDateTimeISO(timeZone);
      const endZdt = Temporal.Instant.from(parsedExam.endsAtIso).toZonedDateTimeISO(timeZone);
      const startLabel = `${String(startZdt.hour).padStart(2, '0')}:${String(startZdt.minute).padStart(2, '0')}`;
      const endLabel = `${String(endZdt.hour).padStart(2, '0')}:${String(endZdt.minute).padStart(2, '0')}`;
      const title =
        lang === 'fr'
          ? `Examen — ${matchedSubject.name}`
          : lang === 'ar'
            ? `امتحان — ${matchedSubject.name}`
            : `Exam — ${matchedSubject.name}`;
      const reply =
        lang === 'fr'
          ? `Bon courage pour ton examen de ${matchedSubject.name} ! Je peux l'ajouter directement à ton calendrier avec l'horaire exact que tu as indiqué.`
          : lang === 'ar'
            ? `بالتوفيق في امتحان ${matchedSubject.name}! نجم نضيفو مباشرة لجدولك بنفس التوقيت.`
            : `Good luck on your ${matchedSubject.name} exam! I can add it to your calendar with the exact time you gave.`;
      return {
        reply,
        clarifyingQuestion: null,
        candidate: {
          kind: 'mutation',
          situationKind: 'casual_exam_mention',
          actionKind: 'create_exam',
          summary: `Schedule exam: ${title}`,
          title,
          subtitle: `${parsedExam.localDate}, ${startLabel}–${endLabel}`,
          details: [matchedSubject.name, `${parsedExam.durationMinutes} min`],
          primaryCtaLabel: lang === 'fr' ? "Ajouter l'examen" : lang === 'ar' ? 'إضافة الامتحان' : 'Add exam',
          payload: {
            subjectId: matchedSubject.id,
            title,
            kind: 'exam',
            startsAt: parsedExam.startsAtIso,
            endsAt: parsedExam.endsAtIso,
            timeZone,
            room: null,
            description: null,
          },
          attachDocumentId: compatibleDoc?.id ?? null,
          attachmentFileName: compatibleDoc?.fileName ?? null,
          attachmentSubjectName: compatibleDoc ? matchedSubject.name : null,
        },
      };
    }

    // Missing start time, duration, or unambiguous date -> NEVER invent create_exam!
    // Offer 1 conflict-free revision session before the exam + 1 crisp clarifying question.
    const clarifyingQuestion =
      lang === 'fr'
        ? 'À quelle heure commence ton examen et quelle est sa durée pour que je puisse aussi l’ajouter au calendrier ?'
        : lang === 'ar'
          ? 'قدّاش يبدا الامتحان وكم مدتو باش نضيفهولك للجدول؟'
          : 'What time does your exam start and how long is it so I can add it to your calendar too?';

    const reply =
      lang === 'fr'
        ? 'Bon courage ! On peut déjà bloquer une séance de révision sur un créneau libre avant ton examen.'
        : lang === 'ar'
          ? 'بالتوفيق! نجمو نحجزو حصة مراجعة في وقت فارغ قبل الامتحان.'
          : 'Good luck! We can lock in a conflict-free revision session ahead of your exam right now.';

    if (!matchedSubject) {
      return { reply, clarifyingQuestion, candidate: null };
    }

    const approxDate = !parsedExam.hasAllRequired ? parsedExam.approximateDate : parsedExam.localDate;
    const beforeIso = approxDate
      ? Temporal.PlainDate.from(approxDate)
          .toZonedDateTime({ timeZone, plainTime: Temporal.PlainTime.from({ hour: 9, minute: 0 }) })
          .toInstant()
          .toString()
      : null;

    const slot = findNextConflictFreeSlot({
      nowIso,
      timeZone,
      durationMinutes: 45,
      existingEvents: calendarEvents,
      bufferMinutes: 15,
      preferTomorrow: false,
      beforeIso,
    });

    if (!slot) {
      return { reply, clarifyingQuestion, candidate: null };
    }

    const title =
      lang === 'fr'
        ? `Révision — ${matchedSubject.name}`
        : lang === 'ar'
          ? `مراجعة — ${matchedSubject.name}`
          : `Revision — ${matchedSubject.name}`;
    const when = formatDayAndWindow(slot, lang, timeZone, nowIso);
    return {
      reply,
      clarifyingQuestion,
      candidate: {
        kind: 'mutation',
        situationKind: 'casual_exam_mention',
        actionKind: 'create_session',
        summary: `Schedule revision: ${title}`,
        title,
        subtitle: when,
        details: [matchedSubject.name, '45 min'],
        primaryCtaLabel: lang === 'fr' ? 'Planifier la révision' : lang === 'ar' ? 'حجز المراجعة' : 'Schedule revision',
        payload: {
          subjectId: matchedSubject.id,
          title,
          kind: 'revision',
          startsAt: slot.startsAtIso,
          endsAt: slot.endsAtIso,
          timeZone,
          room: null,
          description: null,
        },
        attachDocumentId: compatibleDoc?.id ?? null,
        attachmentFileName: compatibleDoc?.fileName ?? null,
        attachmentSubjectName: compatibleDoc ? matchedSubject.name : null,
      },
    };
  }

  // 3. FORGETTING MATERIAL -> Read-only Flashcards Navigation if due > 0, else 30-min recall session
  if (classified.situation === 'forgetting_material') {
    if (dueFlashcardsCount > 0) {
      const targetHref = matchedSubject ? `/flashcards?subject=${matchedSubject.id}` : '/flashcards';
      const reply =
        lang === 'fr'
          ? `La répétition active est le moyen le plus rapide de retenir ces formules. Tu as justement ${dueFlashcardsCount} flashcard(s) prêtes à réviser.`
          : lang === 'ar'
            ? `المراجعة السريعة بالبطاقات هي أحسن طريقة باش تثبّت القواعد. عندك ${dueFlashcardsCount} بطاقة جاهزة توة.`
            : `Active recall is the fastest way to make formulas stick — you already have ${dueFlashcardsCount} flashcard(s) due right now.`;
      return {
        reply,
        clarifyingQuestion: null,
        candidate: {
          kind: 'navigation',
          situationKind: 'forgetting_material',
          navigationAction: 'open_flashcards',
          title: matchedSubject
            ? lang === 'fr'
              ? `Flashcards — ${matchedSubject.name}`
              : lang === 'ar'
                ? `بطاقات المراجعة — ${matchedSubject.name}`
                : `Flashcards — ${matchedSubject.name}`
            : 'Flashcards',
          subtitle:
            lang === 'fr'
              ? `${dueFlashcardsCount} carte(s) à réviser maintenant`
              : lang === 'ar'
                ? `${dueFlashcardsCount} بطاقة للمراجعة الآن`
                : `${dueFlashcardsCount} card(s) due now`,
          targetHref,
          dueCount: dueFlashcardsCount,
          subjectId: matchedSubject?.id ?? null,
          primaryCtaLabel: lang === 'fr' ? 'Ouvrir les flashcards' : lang === 'ar' ? 'افتح البطاقات' : 'Open flashcards',
        },
      };
    }

    const reply =
      lang === 'fr'
        ? 'Une courte séance de rappel actif de 30 minutes aide vraiment à ancrer les formules sans surcharge.'
        : lang === 'ar'
          ? 'حصة مراجعة سريعة مدتها 30 دقيقة تساعدك تثبّت القواعد من غير تعب.'
          : 'A short 30-minute active-recall block is great for locking in formulas without burning out.';
    if (!matchedSubject) return { reply, clarifyingQuestion: null, candidate: null };
    const slot = findNextConflictFreeSlot({
      nowIso,
      timeZone,
      durationMinutes: 30,
      existingEvents: calendarEvents,
      bufferMinutes: 15,
      preferTomorrow: false,
    });
    if (!slot) return { reply, clarifyingQuestion: null, candidate: null };
    const title =
      lang === 'fr'
        ? `Rappel actif — ${matchedSubject.name}`
        : lang === 'ar'
          ? `تثبيت القواعد — ${matchedSubject.name}`
          : `Active recall — ${matchedSubject.name}`;
    return {
      reply,
      clarifyingQuestion: null,
      candidate: {
        kind: 'mutation',
        situationKind: 'forgetting_material',
        actionKind: 'create_session',
        summary: `Schedule recall: ${title}`,
        title,
        subtitle: formatDayAndWindow(slot, lang, timeZone, nowIso),
        details: [matchedSubject.name, '30 min'],
        primaryCtaLabel: lang === 'fr' ? 'Planifier 30 min' : lang === 'ar' ? 'حجز 30 دقيقة' : 'Schedule 30 min',
        payload: {
          subjectId: matchedSubject.id,
          title,
          kind: 'revision',
          startsAt: slot.startsAtIso,
          endsAt: slot.endsAtIso,
          timeZone,
          room: null,
          description: null,
        },
        attachDocumentId: compatibleDoc?.id ?? null,
        attachmentFileName: compatibleDoc?.fileName ?? null,
        attachmentSubjectName: compatibleDoc ? matchedSubject.name : null,
      },
    };
  }

  // 4. ASSIGNMENT OVERWHELM -> True linked public.subtasks!
  if (classified.situation === 'assignment_overwhelm') {
    const steps =
      lang === 'fr'
        ? ['Relire les notions clés du cours (15 min)', 'Résoudre la première partie pas à pas', 'Relire et vérifier les résultats']
        : lang === 'ar'
          ? ['مراجعة أفكار الدرس الأساسية (15 دقيقة)', 'حل الجزء الأول خطوة بخطوة', 'التثبت من الإجابات والخطوات']
          : ['Review the key lesson formulas (15 min)', 'Work through the first section step by step', 'Check answers and fix tricky spots'];

    const matchingTask = matchedSubject
      ? (incompleteTasks.find((t) => t.subjectId === matchedSubject.id) ?? null)
      : classified.subjectHint
        ? null
        : (incompleteTasks[0] ?? null);

    const reply =
      lang === 'fr'
        ? 'Découper un gros devoir en petites étapes concrètes rend le démarrage beaucoup plus simple.'
        : lang === 'ar'
          ? 'تقسيم الواجب الطويل إلى 3 خطوات صغيرة يخليك تبدا بسهولة من غير ضغط.'
          : 'Breaking a big assignment into three small concrete steps makes getting started much easier.';

    if (matchingTask) {
      return {
        reply,
        clarifyingQuestion: null,
        candidate: {
          kind: 'mutation',
          situationKind: 'assignment_overwhelm',
          actionKind: 'add_task_subtasks',
          summary: `Add 3 steps to: ${matchingTask.title}`.slice(0, 200),
          title: matchingTask.title,
          subtitle:
            lang === 'fr'
              ? 'Ajouter 3 sous-tâches liées'
              : lang === 'ar'
                ? 'إضافة 3 خطوات فرعية للمهمة'
                : 'Add 3 linked checklist steps',
          details: matchedSubject ? [matchedSubject.name] : [],
          steps,
          primaryCtaLabel: lang === 'fr' ? 'Ajouter les étapes' : lang === 'ar' ? 'إضافة الخطوات' : 'Add steps',
          payload: {
            parentTaskId: matchingTask.id,
            steps,
          },
          attachDocumentId: null,
          attachmentFileName: null,
          attachmentSubjectName: null,
        },
      };
    }

    const dueDate = Temporal.Instant.from(nowIso)
      .toZonedDateTimeISO(timeZone)
      .toPlainDate()
      .add({ days: 2 })
      .toString();
    const taskTitle = matchedSubject
      ? lang === 'fr'
        ? `Devoir — ${matchedSubject.name}`
        : lang === 'ar'
          ? `واجب — ${matchedSubject.name}`
          : `Assignment — ${matchedSubject.name}`
      : lang === 'fr'
        ? 'Devoir à découper'
        : lang === 'ar'
          ? 'واجب للمراجعة'
          : 'Study assignment';

    return {
      reply,
      clarifyingQuestion: null,
      candidate: {
        kind: 'mutation',
        situationKind: 'assignment_overwhelm',
        actionKind: 'create_task_with_subtasks',
        summary: `Create task with 3 steps: ${taskTitle}`.slice(0, 200),
        title: taskTitle,
        subtitle:
          lang === 'fr'
            ? `Nouvelle tâche + 3 sous-tâches (échéance ${dueDate})`
            : lang === 'ar'
              ? `مهمة جديدة مع 3 خطوات (${dueDate})`
              : `New task + 3 checklist steps (due ${dueDate})`,
        details: matchedSubject ? [matchedSubject.name] : [],
        steps,
        primaryCtaLabel: lang === 'fr' ? 'Créer la tâche' : lang === 'ar' ? 'إنشاء المهمة' : 'Create task',
        payload: {
          title: taskTitle,
          dueDate,
          priority: 'medium',
          subjectId: matchedSubject?.id ?? null,
          description: null,
          steps,
        },
        attachDocumentId: null,
        attachmentFileName: null,
        attachmentSubjectName: null,
      },
    };
  }

  // 5. FALLING BEHIND -> 45-min catch-up session
  const reply =
    lang === 'fr'
      ? 'Pas de panique — une seule séance ciblée de 45 minutes suffit pour reprendre le rythme.'
      : lang === 'ar'
        ? 'ما تقلقش — حصة مركّزة متاع 45 دقيقة تكفي باش ترجع في النسق.'
        : 'No need to panic — one focused 45-minute catch-up block is enough to regain momentum.';
  if (!matchedSubject) {
    return { reply, clarifyingQuestion: null, candidate: null };
  }
  const slot = findNextConflictFreeSlot({
    nowIso,
    timeZone,
    durationMinutes: 45,
    existingEvents: calendarEvents,
    bufferMinutes: 15,
    preferTomorrow: false,
  });
  if (!slot) return { reply, clarifyingQuestion: null, candidate: null };
  const title =
    lang === 'fr'
      ? `Rattrapage — ${matchedSubject.name}`
      : lang === 'ar'
        ? `تدارك — ${matchedSubject.name}`
        : `Catch-up — ${matchedSubject.name}`;
  return {
    reply,
    clarifyingQuestion: null,
    candidate: {
      kind: 'mutation',
      situationKind: 'falling_behind',
      actionKind: 'create_session',
      summary: `Schedule catch-up: ${title}`,
      title,
      subtitle: formatDayAndWindow(slot, lang, timeZone, nowIso),
      details: [matchedSubject.name, '45 min'],
      primaryCtaLabel: lang === 'fr' ? 'Planifier le rattrapage' : lang === 'ar' ? 'حجز الحصة' : 'Schedule catch-up',
      payload: {
        subjectId: matchedSubject.id,
        title,
        kind: 'revision',
        startsAt: slot.startsAtIso,
        endsAt: slot.endsAtIso,
        timeZone,
        room: null,
        description: null,
      },
      attachDocumentId: compatibleDoc?.id ?? null,
      attachmentFileName: compatibleDoc?.fileName ?? null,
      attachmentSubjectName: compatibleDoc ? matchedSubject.name : null,
    },
  };
}

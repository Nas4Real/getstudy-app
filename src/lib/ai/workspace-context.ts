import { randomUUID } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@backend/database.types';
import {
  buildDraftActionProposalFromPrompt,
  extractExplicitMentionedSubjectName,
  todayDateInTimeZone,
  validateProposalInput,
} from './account-proposals.ts';
import type { ResolvedTutorLanguage, WorkspaceReadKind } from './chat-intent-router.ts';
import type { AskResult, WorkspaceSnapshotItem } from '../workspace/assistant.ts';

type Client = SupabaseClient<Database>;

const SCHEDULE_CUE_RE =
  /\b(?:schedule|timetable|calendar|exam|exams|ds|midterm|class|classes|session|sessions|agenda|emploi\s+du\s+temps|calendrier|examen|examens|cours\s+(?:aujourd'?hui|demain|cette\s+semaine)|seance|seances|7essa|hissa|جدول|امتحان|امتحانات|حصة|حصص)\b/iu;
const TASK_CUE_RE =
  /\b(?:task|tasks|todo|todos|assignment|assignments|homework|deadline|deadlines|due|overdue|tache|taches|devoir|devoirs|a\s+faire|retard|مهمة|مهام|واجب|واجبات)\b/iu;

const CLASS_KIND_LATIN_RE =
  /\b(?:class|classes|lecture|lectures|course\s+session|cours|seance|seances|td|tp|amphi|en\s+classe|7essa|hissa)\b/i;
const CLASS_KIND_AR_RE = /(?:حصة|حصتي|حصص|حصصي|محاضرة|محاضرتي|درس\s+(?:القادم|اليوم|غد))/u;
const EXAM_KIND_LATIN_RE = /\b(?:exam|exams|examen|examens|partiel|partiels|midterm|final|ds|controle|controles|devoir\s+surveille)\b/i;
const EXAM_KIND_AR_RE = /(?:امتحان|امتحانات|اختبار|اختبارات|فرض\s+مراقب|فرض\s+تأليفي)/u;
const REVISION_KIND_LATIN_RE = /\b(?:revision|revisions|study\s+session|seance\s+de\s+revision)\b/i;
const REVISION_KIND_AR_RE = /(?:مراجعة|حصة\s+مراجعة)/u;
const BROAD_TIMETABLE_LATIN_RE = /\b(?:emploi\s+du\s+temps|schedule|timetable|calendar|calendrier|agenda|planning)\b/i;

const SINGULAR_NEXT_LATIN_RE =
  /\b(?:next|prochain|prochaine|suivant|suivante|jey|jeya|el\s+jey|el\s+jeya)\b/i;
const SINGULAR_NEXT_AR_RE = /(?:القادمة|القادم|التالية|التالي|الجاية|الجاي)/u;
const PLURAL_OR_LIST_LATIN_RE =
  /\b(?:classes|exams|examens|sessions|seances|prochains|prochaines|suivants|suivantes|jeyin|el\s+jeyin|tous|toutes|all|list|liste|upcoming\s+(?:classes|exams|sessions)|cette\s+semaine|this\s+week|emploi\s+du\s+temps|timetable|schedule|agenda|planning)\b/i;
const PLURAL_OR_LIST_AR_RE = /(?:حصص|امتحانات|مواعيد|جدول|الجدول|كل|جميع|هذا\s+الأسبوع)/u;
const ANY_NEXT_LATIN_RE =
  /\b(?:next|upcoming|prochains?|prochaines?|suivants?|suivantes?|jey|jeya|jeyin|el\s+jey|el\s+jeya|el\s+jeyin)\b/i;
const ANY_NEXT_AR_RE = /(?:القادمة|القادم|التالية|التالي|الجاية|الجاي)/u;

const TODAY_LATIN_RE = /\b(?:today|aujourd'?hui|auj|elyoum|el\s+youm)\b/i;
const TODAY_AR_RE = /(?:اليوم)/u;
const TOMORROW_LATIN_RE = /\b(?:tomorrow|demain|ghodwa)\b/i;
const TOMORROW_AR_RE = /(?:غدا|غداً|غدوة)/u;
const WEEK_LATIN_RE = /\b(?:this\s+week|cette\s+semaine|semaine|7\s+(?:jours|days))\b/i;
const WEEK_AR_RE = /(?:هذا\s+الأسبوع|الأسبوع)/u;

const OVERDUE_LATIN_RE = /\b(?:overdue|late|missed|past\s+due|en\s+retard|retard)\b/i;
const OVERDUE_AR_RE = /(?:متأخرة|متأخر|متأخرين|فات\s+موعدها)/u;

export type WorkspaceEventKindFilter = 'university' | 'exam' | 'revision' | null;
export type WorkspaceTemporalWindow = 'next' | 'today' | 'tomorrow' | 'week' | 'default';

export interface WorkspaceReadQuery {
  readonly domain: 'schedule' | 'tasks' | 'mixed' | 'documents';
  readonly eventKindFilter: WorkspaceEventKindFilter;
  readonly isSingularNext: boolean;
  readonly temporalWindow: WorkspaceTemporalWindow;
  readonly eventsStartIso: string;
  readonly eventsEndIso: string;
  readonly overdueOnly: boolean;
  readonly resultLimit: number;
  readonly timeZone: string;
  readonly todayIso: string;
}

/**
 * Typed error raised when an authorized workspace read (calendar/tasks/subjects) fails at the DB layer.
 * Never exposes raw Postgres error strings; callers distinguish DB failures from genuine empty lists!
 */
export class WorkspaceReadError extends Error {
  readonly code = 'workspace_read_failed' as const;
  constructor(message = 'Workspace read failed') {
    super(message);
    this.name = 'WorkspaceReadError';
  }
}

function foldLatinForMatch(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Pure DST-safe calendar date addition on YYYY-MM-DD strings. */
function addCalendarDays(dateIso: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateIso);
  if (!m) return dateIso;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  const da = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

function safeLocalMidnightUtcIso(dateIso: string, timeZone: string): string {
  try {
    // PlainDate.toZonedDateTime(tz) resolves exact start-of-day across BOTH spring-forward
    // midnight gaps (e.g. America/Havana, Africa/Cairo) and fall-back midnight overlaps.
    return Temporal.PlainDate.from(dateIso).toZonedDateTime(timeZone).toInstant().toString();
  } catch {
    return `${dateIso}T00:00:00.000Z`;
  }
}

function minusOneMsIso(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms - 1).toISOString() : iso;
}

/**
 * Parses a student's multilingual workspace question into a typed, DST-safe `WorkspaceReadQuery`
 * with explicit DB `calendar_events.kind` filter, singular-next limit (`1`), overdue filter,
 * and exact local-timezone horizon bounds.
 */
export function parseWorkspaceReadQuery(
  question: string,
  options: { readonly readKind?: WorkspaceReadKind; readonly timeZone?: string; readonly now?: Date } = {},
): WorkspaceReadQuery {
  const folded = foldLatinForMatch(question);
  const now = options.now ?? new Date();
  let tz = options.timeZone?.trim() || 'UTC';
  let todayIso: string;
  try {
    todayIso = todayDateInTimeZone(tz, now);
  } catch {
    tz = 'UTC';
    todayIso = todayDateInTimeZone('UTC', now);
  }

  const domain: 'schedule' | 'tasks' | 'mixed' | 'documents' =
    options.readKind === 'documents'
      ? 'documents'
      : options.readKind === 'exams' || options.readKind === 'schedule'
        ? 'schedule'
        : options.readKind === 'tasks'
          ? 'tasks'
          : (() => {
              const wantsSchedule = SCHEDULE_CUE_RE.test(folded) || SCHEDULE_CUE_RE.test(question);
              const wantsTasks = TASK_CUE_RE.test(folded) || TASK_CUE_RE.test(question);
              return wantsSchedule && !wantsTasks ? 'schedule' : wantsTasks && !wantsSchedule ? 'tasks' : 'mixed';
            })();

  const mentionsExam =
    options.readKind === 'exams' || EXAM_KIND_LATIN_RE.test(folded) || EXAM_KIND_AR_RE.test(question);
  const mentionsRevision = REVISION_KIND_LATIN_RE.test(folded) || REVISION_KIND_AR_RE.test(question);
  const mentionsClass = CLASS_KIND_LATIN_RE.test(folded) || CLASS_KIND_AR_RE.test(question);
  const mentionsBroadTimetable = BROAD_TIMETABLE_LATIN_RE.test(folded);

  let eventKindFilter: WorkspaceEventKindFilter = null;
  if (options.readKind === 'exams') {
    eventKindFilter = 'exam';
  } else if (mentionsRevision && !mentionsExam && !mentionsBroadTimetable) {
    eventKindFilter = 'revision';
  } else if (mentionsExam && !mentionsClass && !mentionsBroadTimetable) {
    eventKindFilter = 'exam';
  } else if (mentionsClass && !mentionsExam && !mentionsRevision && !mentionsBroadTimetable) {
    eventKindFilter = 'university';
  }

  const asksAnyNext = ANY_NEXT_LATIN_RE.test(folded) || ANY_NEXT_AR_RE.test(question);
  const asksToday = TODAY_LATIN_RE.test(folded) || TODAY_AR_RE.test(question);
  const asksTomorrow = TOMORROW_LATIN_RE.test(folded) || TOMORROW_AR_RE.test(question);
  const asksWeek = WEEK_LATIN_RE.test(folded) || WEEK_AR_RE.test(question);
  const asksPluralOrList = PLURAL_OR_LIST_LATIN_RE.test(folded) || PLURAL_OR_LIST_AR_RE.test(question);
  const asksSingularNext =
    domain === 'schedule' &&
    (SINGULAR_NEXT_LATIN_RE.test(folded) || SINGULAR_NEXT_AR_RE.test(question)) &&
    !asksPluralOrList &&
    !(asksToday && asksTomorrow) &&
    !asksWeek;

  const startOfTodayIso = safeLocalMidnightUtcIso(todayIso, tz);
  const tomorrowIso = addCalendarDays(todayIso, 1);
  const startOfTomorrowIso = safeLocalMidnightUtcIso(tomorrowIso, tz);
  const endOfTodayIso = minusOneMsIso(startOfTomorrowIso);
  const startOfDayAfterTomorrowIso = safeLocalMidnightUtcIso(addCalendarDays(todayIso, 2), tz);
  const endOfTomorrowIso = minusOneMsIso(startOfDayAfterTomorrowIso);
  const endOfWeekIso = minusOneMsIso(safeLocalMidnightUtcIso(addCalendarDays(todayIso, 7), tz));
  const horizonDays = eventKindFilter === 'exam' || asksSingularNext ? 30 : 14;
  const defaultHorizonIso = minusOneMsIso(safeLocalMidnightUtcIso(addCalendarDays(todayIso, horizonDays), tz));

  let temporalWindow: WorkspaceTemporalWindow = 'default';
  let eventsStartIso = startOfTodayIso;
  let eventsEndIso = defaultHorizonIso;

  if (asksToday && asksTomorrow) {
    temporalWindow = 'default';
    eventsStartIso = asksAnyNext ? now.toISOString() : startOfTodayIso;
    eventsEndIso = endOfTomorrowIso;
  } else if (asksTomorrow) {
    temporalWindow = 'tomorrow';
    eventsStartIso = startOfTomorrowIso;
    eventsEndIso = endOfTomorrowIso;
  } else if (asksAnyNext) {
    temporalWindow = 'next';
    eventsStartIso = now.toISOString();
    eventsEndIso = asksToday ? endOfTodayIso : asksWeek ? endOfWeekIso : defaultHorizonIso;
  } else if (asksToday) {
    temporalWindow = 'today';
    eventsStartIso = startOfTodayIso;
    eventsEndIso = endOfTodayIso;
  } else if (asksWeek) {
    temporalWindow = 'week';
    eventsStartIso = startOfTodayIso;
    eventsEndIso = endOfWeekIso;
  }

  const overdueOnly =
    domain !== 'schedule' &&
    domain !== 'documents' &&
    (OVERDUE_LATIN_RE.test(folded) || OVERDUE_AR_RE.test(question));
  const resultLimit = domain === 'documents' ? 12 : asksSingularNext ? 1 : 8;

  return {
    domain,
    eventKindFilter,
    isSingularNext: asksSingularNext,
    temporalWindow,
    eventsStartIso,
    eventsEndIso,
    overdueOnly,
    resultLimit,
    timeZone: tz,
    todayIso,
  };
}

const SUBJECT_MATCH_STOPWORDS = new Set<string>([
  'cours',
  'temps',
  'emploi',
  'seance',
  'seances',
  'classe',
  'classes',
  'class',
  'lecture',
  'lectures',
  'exam',
  'exams',
  'examen',
  'examens',
  'partiel',
  'partiels',
  'midterm',
  'final',
  'controle',
  'controles',
  'devoir',
  'devoirs',
  'tache',
  'taches',
  'task',
  'tasks',
  'homework',
  'assignment',
  'assignments',
  'revision',
  'revisions',
  'study',
  'session',
  'sessions',
  'schedule',
  'timetable',
  'agenda',
  'planning',
  'calendrier',
  'calendar',
  'demain',
  'today',
  'tomorrow',
  'aujourd',
  'semaine',
  'week',
  'retard',
  'overdue',
  'prochain',
  'prochaine',
  'prochains',
  'prochaines',
  'suivant',
  'suivante',
  'suivants',
  'suivantes',
  'upcoming',
  'module',
  'modules',
  'matiere',
  'matieres',
  'subject',
  'subjects',
  'chapitre',
  'chapitres',
  'chapter',
  'chapters',
  'travaux',
  'etude',
  'etudes',
  'introduction',
  'general',
  'generale',
  'projet',
  'projets',
  'atelier',
  'systeme',
  'systemes',
  'systems',
  'system',
  'langue',
  'langues',
  'reel',
  'reelle',
  'reels',
]);

function matchMentionedSubjectId(
  question: string,
  subjects: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): { readonly id: string; readonly name: string } | null {
  const foldedQ = foldLatinForMatch(question);
  const qTokens = foldedQ
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (qTokens.length === 0) return null;
  const qTokenSet = new Set(qTokens);
  const paddedQ = ` ${qTokens.join(' ')} `;

  let best: { readonly id: string; readonly name: string; readonly score: number } | null = null;
  for (const subj of subjects) {
    const subjTokens = foldLatinForMatch(subj.name)
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (subjTokens.length === 0) continue;
    const foldedName = subjTokens.join(' ');

    // 1. Whole-phrase exact match (anchored on token boundaries; single generic stopwords excluded)
    if (
      foldedName.length >= 3 &&
      !(subjTokens.length === 1 && SUBJECT_MATCH_STOPWORDS.has(subjTokens[0]!)) &&
      paddedQ.includes(` ${foldedName} `)
    ) {
      const score = foldedName.length + 100;
      if (!best || score > best.score) best = { ...subj, score };
      continue;
    }

    // 2. Whole-token distinctive subject keyword match (length >= 5, excluding generic schedule/academic words)
    const distinctiveTokens = subjTokens.filter(
      (t) => t.length >= 5 && !SUBJECT_MATCH_STOPWORDS.has(t),
    );
    const matchedTokens = distinctiveTokens.filter((t) => qTokenSet.has(t));
    if (matchedTokens.length > 0) {
      const score = matchedTokens.reduce((acc, t) => acc + t.length, 0);
      if (!best || score > best.score) best = { ...subj, score };
    }
  }
  return best ? { id: best.id, name: best.name } : null;
}

function formatShortDateTime(iso: string, language: ResolvedTutorLanguage, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  const locale = language === 'fr' ? 'fr-FR' : language === 'ar' ? 'ar-TN' : 'en-US';
  try {
    return date.toLocaleString(locale, {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return date.toLocaleString(locale, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}

function localizedSnapshotHeader(
  query: WorkspaceReadQuery,
  items: readonly WorkspaceSnapshotItem[],
  language: ResolvedTutorLanguage,
  matchedSubjectName: string | null,
): { title: string; summary: string } {
  const count = items.length;
  const subjSuffixFr = matchedSubjectName ? ` (${matchedSubjectName})` : '';
  const subjSuffixEn = matchedSubjectName ? ` (${matchedSubjectName})` : '';
  const subjSuffixAr = matchedSubjectName ? ` (${matchedSubjectName})` : '';

  if (query.isSingularNext && query.domain === 'schedule') {
    const first = items[0];
    if (language === 'fr') {
      const label =
        query.eventKindFilter === 'exam'
          ? 'Prochain examen'
          : query.eventKindFilter === 'revision'
            ? 'Prochaine séance de révision'
            : query.eventKindFilter === 'university'
              ? 'Prochain cours'
              : 'Prochaine séance';
      if (!first) {
        return {
          title: `${label}${subjSuffixFr}`,
          summary: `Aucun événement correspondant prévu sur les 30 prochains jours${subjSuffixFr}.`,
        };
      }
      return {
        title: `${label}${subjSuffixFr}`,
        summary: `${label} : ${first.title}${first.meta ? ` (${first.meta})` : ''}.`,
      };
    }
    if (language === 'ar') {
      const label =
        query.eventKindFilter === 'exam'
          ? 'الامتحان القادم'
          : query.eventKindFilter === 'revision'
            ? 'حصة المراجعة القادمة'
            : 'الحصة القادمة';
      if (!first) {
        return {
          title: `${label}${subjSuffixAr}`,
          summary: `لا توجد مواعيد مطابقة خلال الأيام الـ 30 القادمة${subjSuffixAr}.`,
        };
      }
      return {
        title: `${label}${subjSuffixAr}`,
        summary: `${label}: ${first.title}${first.meta ? ` (${first.meta})` : ''}.`,
      };
    }
    const label =
      query.eventKindFilter === 'exam'
        ? 'Next exam'
        : query.eventKindFilter === 'revision'
          ? 'Next revision session'
          : query.eventKindFilter === 'university'
            ? 'Next class'
            : 'Next session';
    if (!first) {
      return {
        title: `${label}${subjSuffixEn}`,
        summary: `No matching upcoming session scheduled in the next 30 days${subjSuffixEn}.`,
      };
    }
    return {
      title: `${label}${subjSuffixEn}`,
      summary: `${label}: ${first.title}${first.meta ? ` (${first.meta})` : ''}.`,
    };
  }

  if (query.overdueOnly && query.domain === 'tasks') {
    if (language === 'fr') {
      return {
        title: `Tâches en retard${subjSuffixFr}`,
        summary:
          count === 0
            ? `Aucune tâche en retard${subjSuffixFr}.`
            : `${count} tâche${count > 1 ? 's' : ''} en retard${subjSuffixFr}.`,
      };
    }
    if (language === 'ar') {
      return {
        title: `المهام المتأخرة${subjSuffixAr}`,
        summary: count === 0 ? `لا توجد مهام متأخرة حالياً${subjSuffixAr}.` : `${count} مهام متأخرة${subjSuffixAr}.`,
      };
    }
    return {
      title: `Overdue tasks${subjSuffixEn}`,
      summary:
        count === 0
          ? `You have no overdue tasks${subjSuffixEn}.`
          : `${count} overdue task${count > 1 ? 's' : ''}${subjSuffixEn}.`,
    };
  }

  const kind = query.domain;
  if (kind === 'documents') {
    if (language === 'fr') {
      return {
        title: `Documents de ta bibliothèque${subjSuffixFr}`,
        summary:
          count === 0
            ? `Aucun document trouvé dans ta bibliothèque${subjSuffixFr}. Importe un PDF dans Documents pour poser des questions dessus.`
            : `${count} document${count > 1 ? 's' : ''} disponible${count > 1 ? 's' : ''} dans ta bibliothèque${subjSuffixFr}. Utilise « Attach » ou mentionne un titre pour que je l’explique.`,
      };
    }
    if (language === 'ar') {
      return {
        title: `ملفات مكتبتك${subjSuffixAr}`,
        summary:
          count === 0
            ? `لا توجد ملفات في مكتبتك حالياً${subjSuffixAr}. ارفع ملف PDF من صفحة Documents لأسألك وأشرحه لك.`
            : `${count} ملفات متاحة في مكتبتك${subjSuffixAr}. استخدم Attach أو اذكر اسم أي ملف لأشرحه لك.`,
      };
    }
    return {
      title: `Your library documents${subjSuffixEn}`,
      summary:
        count === 0
          ? `You don’t have any documents in your library yet${subjSuffixEn}. Upload a PDF in Documents to ask questions about it.`
          : `${count} document${count > 1 ? 's' : ''} available in your library${subjSuffixEn}. Use Attach or name a document and I’ll explain it.`,
    };
  }
  if (language === 'fr') {
    if (kind === 'schedule') {
      return {
        title: `Emploi du temps à venir${subjSuffixFr}`,
        summary:
          count === 0
            ? `Aucune séance ni examen prévu sur cette période${subjSuffixFr}.`
            : `${count} séance${count > 1 ? 's' : ''} et examen${count > 1 ? 's' : ''} à venir${subjSuffixFr}.`,
      };
    }
    if (kind === 'tasks') {
      return {
        title: `Tâches en cours${subjSuffixFr}`,
        summary:
          count === 0
            ? `Aucune tâche en attente pour le moment${subjSuffixFr}.`
            : `${count} tâche${count > 1 ? 's' : ''} en attente classée${count > 1 ? 's' : ''} par échéance${subjSuffixFr}.`,
      };
    }
    return {
      title: `Aperçu de ton planning${subjSuffixFr}`,
      summary:
        count === 0
          ? `Ton planning est libre : aucune tâche ni séance imminente${subjSuffixFr}.`
          : `${count} élément${count > 1 ? 's' : ''} à venir dans ton espace${subjSuffixFr}.`,
    };
  }
  if (language === 'ar') {
    if (kind === 'schedule') {
      return {
        title: `الجدول والامتحانات القادمة${subjSuffixAr}`,
        summary: count === 0 ? `لا توجد حصص أو امتحانات في هذه الفترة${subjSuffixAr}.` : `${count} مواعيد قادمة${subjSuffixAr}.`,
      };
    }
    if (kind === 'tasks') {
      return {
        title: `المهام القادمة${subjSuffixAr}`,
        summary: count === 0 ? `لا توجد مهام معلّقة حالياً${subjSuffixAr}.` : `${count} مهام معلّقة مرتبة حسب الموعد${subjSuffixAr}.`,
      };
    }
    return {
      title: `ملخص مساحة الدراسة${subjSuffixAr}`,
      summary: count === 0 ? `لا توجد مهام أو حصص قريبة حالياً${subjSuffixAr}.` : `${count} عناصر قادمة في مساحتك الدراسية${subjSuffixAr}.`,
    };
  }
  if (kind === 'schedule') {
    return {
      title: `Upcoming schedule${subjSuffixEn}`,
      summary:
        count === 0
          ? `No classes, revision sessions, or exams scheduled in this window${subjSuffixEn}.`
          : `${count} upcoming session${count > 1 ? 's' : ''} and exam${count > 1 ? 's' : ''}${subjSuffixEn}.`,
    };
  }
  if (kind === 'tasks') {
    return {
      title: `Pending tasks${subjSuffixEn}`,
      summary:
        count === 0
          ? `You have no pending tasks right now${subjSuffixEn}.`
          : `${count} pending task${count > 1 ? 's' : ''} ordered by due date${subjSuffixEn}.`,
    };
  }
  return {
    title: `Workspace overview${subjSuffixEn}`,
    summary:
      count === 0
        ? `Your schedule is clear with no pending tasks or upcoming sessions${subjSuffixEn}.`
        : `${count} upcoming item${count > 1 ? 's' : ''} across your tasks and calendar${subjSuffixEn}.`,
  };
}

/**
 * Owner-RLS live read of upcoming schedule and/or pending tasks for `workspace_read` chat intents.
 * Zero LLM spend, strictly scoped to the authenticated user's Supabase client.
 *
 * v6 PR 3 guarantees:
 *   - Filters DB `calendar_events.kind` (`university` | `exam` | `revision`), overdue tasks,
 *     and mentioned subject BEFORE `.limit(...)`.
 *   - Uses `limit(1)` for singular next-class/next-exam queries.
 *   - Distinguishes DB errors from genuinely empty lists by throwing `WorkspaceReadError`.
 */
export async function loadWorkspaceReadSnapshot(
  client: Client,
  question: string,
  language: ResolvedTutorLanguage,
  options: { readonly readKind?: WorkspaceReadKind; readonly timeZone?: string; readonly now?: Date } = {},
): Promise<Extract<AskResult, { status: 'workspace_snapshot' }>> {
  const query = parseWorkspaceReadQuery(question, options);

  const subjectsRes = await client.from('subjects').select('id,name');
  if (subjectsRes.error) {
    throw new WorkspaceReadError('subjects_read_failed');
  }
  const subjectsList = (subjectsRes.data ?? []).map((s) => ({
    id: String(s.id),
    name: String(s.name),
  }));
  const matchedSubject = matchMentionedSubjectId(question, subjectsList);

  if (query.domain === 'documents') {
    let docsQuery = client
      .from('library_documents')
      .select('id,title,file_name,category,subject_name,subject_id,created_at');
    if (matchedSubject) {
      docsQuery = docsQuery.eq('subject_id', matchedSubject.id);
    }
    const docsRes = await docsQuery.order('created_at', { ascending: false }).limit(query.resultLimit);
    if (docsRes.error) {
      throw new WorkspaceReadError('documents_read_failed');
    }
    const docs = (docsRes.data ?? []).filter(
      (d): d is typeof d & { id: string } => typeof d.id === 'string' && d.id.length > 0,
    );
    const docIds = docs.map((d) => d.id);
    const statusMap = new Map<string, string>();
    if (docIds.length > 0) {
      try {
        const idxRes = await client.rpc('get_documents_index_status', { p_document_ids: docIds });
        if (!idxRes.error && Array.isArray(idxRes.data)) {
          for (const row of idxRes.data) {
            if (row && typeof row === 'object') {
              const rec = row as Record<string, unknown>;
              if (typeof rec.document_id === 'string' && typeof rec.status === 'string') {
                statusMap.set(rec.document_id, rec.status);
              }
            }
          }
        }
      } catch {
        // Best-effort index badge enrichment; never fail an authorized library read.
      }
    }

    const docItems: WorkspaceSnapshotItem[] = docs.map((d) => {
      const id = String(d.id);
      const rawStatus = statusMap.get(id) ?? null;
      const badge =
        rawStatus === 'ready'
          ? 'Ready'
          : rawStatus === 'indexing'
            ? 'Indexing'
            : rawStatus === 'failed'
              ? 'Failed'
              : rawStatus === 'pending'
                ? 'Pending'
                : 'PDF';
      const categoryLabel =
        typeof d.category === 'string' && d.category.trim().length > 0
          ? d.category.trim().charAt(0).toUpperCase() + d.category.trim().slice(1)
          : null;
      return {
        id: `doc:${id}`,
        title: String(d.title || d.file_name || 'Untitled PDF'),
        subtitle: [d.subject_name ? String(d.subject_name) : null, categoryLabel].filter(Boolean).join(' · ') || null,
        meta: 'PDF',
        badge,
      };
    });

    const header = localizedSnapshotHeader(query, docItems, language, matchedSubject?.name ?? null);
    return {
      status: 'workspace_snapshot',
      kind: 'documents',
      title: header.title,
      summary: header.summary,
      items: docItems,
      detectedLanguage: language,
    };
  }

  const eventsQuery = (() => {
    let q = client
      .from('calendar_events')
      .select('id,title,kind,starts_at,room,subject_id')
      .gte('starts_at', query.eventsStartIso)
      .lte('starts_at', query.eventsEndIso);
    if (query.eventKindFilter) {
      q = q.eq('kind', query.eventKindFilter);
    }
    if (matchedSubject) {
      q = q.eq('subject_id', matchedSubject.id);
    }
    return q.order('starts_at', { ascending: true }).limit(query.resultLimit);
  })();

  const tasksQuery = (() => {
    let q = client
      .from('tasks')
      .select('id,title,due_date,priority,subject_id')
      .eq('completed', false);
    if (query.overdueOnly) {
      q = q.lt('due_date', query.todayIso);
    }
    if (matchedSubject) {
      q = q.eq('subject_id', matchedSubject.id);
    }
    return q.order('due_date', { ascending: true, nullsFirst: false }).limit(8);
  })();

  const [tasksRes, eventsRes] = await Promise.all([
    query.domain === 'schedule'
      ? Promise.resolve({
          data: [] as Array<{
            id: string;
            title: string;
            due_date: string | null;
            priority: string;
            subject_id: string | null;
          }>,
          error: null,
        })
      : tasksQuery,
    query.domain === 'tasks'
      ? Promise.resolve({
          data: [] as Array<{
            id: string;
            title: string;
            kind: string;
            starts_at: string;
            room: string | null;
            subject_id: string | null;
          }>,
          error: null,
        })
      : eventsQuery,
  ]);

  if (eventsRes.error || tasksRes.error) {
    throw new WorkspaceReadError(eventsRes.error ? 'calendar_read_failed' : 'tasks_read_failed');
  }

  const subjectMap = new Map<string, string>(subjectsList.map((s) => [s.id, s.name]));
  const items: WorkspaceSnapshotItem[] = [];

  for (const ev of eventsRes.data ?? []) {
    const subjectName = ev.subject_id ? subjectMap.get(String(ev.subject_id)) ?? null : null;
    items.push({
      id: `event:${ev.id}`,
      title: String(ev.title),
      subtitle: [subjectName, ev.room ? String(ev.room) : null].filter(Boolean).join(' · ') || null,
      meta: formatShortDateTime(String(ev.starts_at), language, query.timeZone),
      badge: ev.kind === 'exam' ? 'Exam' : ev.kind === 'revision' ? 'Revision' : 'Class',
    });
  }

  for (const t of tasksRes.data ?? []) {
    const subjectName = t.subject_id ? subjectMap.get(String(t.subject_id)) ?? null : null;
    const due = t.due_date ? String(t.due_date) : null;
    const isOverdue = Boolean(due && due < query.todayIso);
    items.push({
      id: `task:${t.id}`,
      title: String(t.title),
      subtitle: subjectName,
      meta: due ? (isOverdue ? `Overdue · ${due}` : `Due ${due}`) : 'No due date',
      badge: t.priority === 'high' ? 'High' : t.priority === 'low' ? 'Low' : 'Task',
    });
  }

  const boundedItems = items.slice(0, query.isSingularNext ? 1 : 12);
  const header = localizedSnapshotHeader(query, boundedItems, language, matchedSubject?.name ?? null);
  return {
    status: 'workspace_snapshot',
    kind: query.domain,
    title: header.title,
    summary: header.summary,
    items: boundedItems,
    detectedLanguage: language,
  };
}

/**
 * Compact (<= 550 chars) read-only snapshot of upcoming exams and urgent tasks so course tutoring
 * knows exam proximity without bloating the prompt budget.
 */
export async function buildCompactWorkspaceContextJson(client: Client): Promise<string | null> {
  try {
    const now = new Date();
    const horizon = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    const [examsRes, tasksRes] = await Promise.all([
      client
        .from('calendar_events')
        .select('title,starts_at')
        .eq('kind', 'exam')
        .gte('starts_at', now.toISOString())
        .lte('starts_at', horizon.toISOString())
        .order('starts_at', { ascending: true })
        .limit(3),
      client
        .from('tasks')
        .select('title,due_date,priority')
        .eq('completed', false)
        .order('due_date', { ascending: true, nullsFirst: false })
        .limit(3),
    ]);
    const exams = (examsRes.data ?? []).map((e) => ({
      title: String(e.title).slice(0, 60),
      date: String(e.starts_at).slice(0, 10),
    }));
    const tasks = (tasksRes.data ?? []).map((t) => ({
      title: String(t.title).slice(0, 60),
      due: t.due_date ? String(t.due_date) : null,
      priority: String(t.priority),
    }));
    if (exams.length === 0 && tasks.length === 0) return null;
    // Structured size bounding: drop least-urgent items cleanly before serialization
    // so output is ALWAYS valid JSON <= 550 chars (never sliced mid-string).
    while (exams.length > 0 || tasks.length > 0) {
      const candidate = JSON.stringify({ upcomingExams: exams, pendingTasks: tasks });
      if (candidate.length <= 550) return candidate;
      if (tasks.length > 0) {
        tasks.pop();
      } else {
        exams.pop();
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Drafts a server-validated, owner-RLS PENDING action proposal directly from a natural-language
 * chat prompt. Never mutates tasks, calendar_events, or flashcards until the user explicitly confirms.
 */
export async function tryDraftChatActionProposal(input: {
  readonly client: Client;
  readonly userId: string;
  readonly question: string;
  readonly timeZone?: string;
  readonly idempotencyKey?: string | null;
  readonly language: ResolvedTutorLanguage;
}): Promise<Extract<AskResult, { status: 'action_proposal' }> | null> {
  try {
    const [{ data: subjectsData }, { data: profileData }] = await Promise.all([
      input.client.from('subjects').select('id,name').order('name', { ascending: true }),
      input.client.from('profiles').select('time_zone').eq('id', input.userId).maybeSingle(),
    ]);
    const subjects = (subjectsData ?? []).map((s) => ({ id: String(s.id), name: String(s.name) }));
    const profileTz = typeof profileData?.time_zone === 'string' ? profileData.time_zone.trim() : '';
    const requestedTz = input.timeZone?.trim() || '';
    const timeZone = profileTz || requestedTz || 'UTC';
    const todayDate = todayDateInTimeZone(timeZone);
    const draft = buildDraftActionProposalFromPrompt(input.question, {
      subjects,
      todayDate,
      timeZone,
    });
    let effectiveDraft = draft;
    let customSummary: string | null = null;

    // If the student tried to schedule an exam/session/chapter for a named subject that doesn't exist yet (e.g. "Maths"),
    // propose creating that subject first and attach followUpPrompt so confirming it automatically drafts the original request!
    let followUpPrompt: string | undefined;
    if (!effectiveDraft) {
      const missingSubjectName = extractExplicitMentionedSubjectName(input.question);
      if (missingSubjectName) {
        effectiveDraft = {
          actionKind: 'create_subject',
          payload: {
            name: missingSubjectName.slice(0, 120),
            coefficient: 3,
            color: '#3B82F6',
            professor: null,
          },
          summary: `Create subject: ${missingSubjectName}`.slice(0, 200),
          warnings: [],
        };
        followUpPrompt = input.question;
        customSummary =
          input.language === 'fr'
            ? `Tu n’as pas encore la matière « ${missingSubjectName} » dans ton espace. Confirme ci-dessous pour la créer — je préparerai ensuite automatiquement ta demande.`
            : input.language === 'ar'
              ? `لا توجد مادة «${missingSubjectName}» في مساحتك بعد. أكّد أدناه لإنشائها وسأكمل طلبك تلقائياً بعدها.`
              : `You don’t have a "${missingSubjectName}" subject yet. Confirm below to create it — I’ll automatically draft your original request right after.`;
      }
    }
    if (!effectiveDraft) return null;

    const safeClientReqId = input.idempotencyKey
      ? `chat-${input.idempotencyKey}`.slice(0, 128)
      : `chat-${randomUUID()}`;
    const validated = validateProposalInput({
      actionKind: effectiveDraft.actionKind,
      payload: effectiveDraft.payload,
      summary: effectiveDraft.summary,
      clientRequestId: safeClientReqId,
    });

    const { data, error } = await input.client.rpc('create_ai_action_proposal', {
      p_action_kind: validated.actionKind,
      p_payload: validated.payload as unknown as Json,
      p_summary: validated.summary,
      p_client_request_id: validated.clientRequestId,
    });
    if (error || !data || typeof data !== 'object') return null;
    const record = data as Record<string, unknown>;
    if (typeof record.error === 'string' || record.payloadSha256 !== validated.payloadSha256) {
      return null;
    }

    return {
      status: 'action_proposal',
      summary: customSummary ?? validated.summary,
      proposal: {
        proposalId: String(record.proposalId),
        actionKind: String(record.actionKind),
        status: String(record.status),
        payload: (record.payload as Record<string, unknown>) ?? (validated.payload as unknown as Record<string, unknown>),
        payloadSha256: String(record.payloadSha256),
        expiresAt: String(record.expiresAt),
        createdAt: String(record.createdAt),
      },
      ...(followUpPrompt ? { followUpPrompt } : {}),
      detectedLanguage: input.language,
    };
  } catch {
    return null;
  }
}

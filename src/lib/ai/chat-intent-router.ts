import { parsePageReference } from './page-reference.ts';

export type ResolvedTutorLanguage = 'fr' | 'en' | 'ar';

export type StudentChatIntent =
  | 'greeting'
  | 'profile_self_query'
  | 'workspace_read'
  | 'workspace_workflow'
  | 'workspace_action'
  | 'passage_lookup'
  | 'course_tutor';

export type WorkspaceReadKind = 'tasks' | 'schedule' | 'exams' | 'documents';

export type ChatWorkflowKind =
  | 'exam_revision_plan'
  | 'decompose_task'
  | 'chapter_flashcards'
  | 'weak_chapter_quiz'
  | 'import_timetable_subjects';

export type PedagogicalSkillId =
  | 'course_explainer_v1'
  | 'exam_rigor_v1'
  | 'guided_hints_v1'
  | 'check_work_v1'
  | 'concept_intuition_v1'
  | 'direct_v1';

export interface StudentChatRouteDecision {
  readonly intent: StudentChatIntent;
  readonly language: ResolvedTutorLanguage;
  readonly workspaceReadKind?: WorkspaceReadKind;
  readonly workflowKind?: ChatWorkflowKind;
  readonly suggestedSkill?: PedagogicalSkillId;
  readonly reason: string;
}

const ARABIC_CHAR_RE = /[\u0600-\u06FF]/g;
const EXPLICIT_EN_RE =
  /\b(?:in\s+english|en\s+anglais|english\s+please|answer\s+in\s+en|reponds?\s+en\s+en)\b|بالانجليز|بالإنجليزية/i;
const EXPLICIT_FR_RE =
  /\b(?:in\s+french|en\s+fran[cç]ais|french\s+please|reponds?\s+en\s+fr|bel\s+fran[cç]ais)\b|بالفرنسي/i;
const EXPLICIT_AR_RE =
  /\b(?:in\s+arabic|en\s+arabe|arabic\s+please|bel\s+arbi|bil\s+arbi|b\s+el\s+arbi|b\s+darja|bel\s+darja|en\s+darija)\b|بالعربي|بالدارجة/i;

const FRENCH_DIACRITIC_RE = /[àâäéèêëîïôöùûüçœæ«»]/i;
// Unambiguous French words (explicitly excluding English-French cognates like `page`, `notes`, `code`, `signal`, `table`).
const FRENCH_WORD_RE =
  /\b(?:bonjour|bonsoir|salut|coucou|ca\s+va|merci|explique|expliquer|explique-moi|montre|montre-moi|calcule|calculer|comment|pourquoi|quels?|quelles?|qu['’]est|est-ce|c['’]est|j['’]ai|n['’]ai|pas|compris|comprends|premiere|1ere|1er|2eme|3eme|toujours|autrement|bri[eè]vement|sans|exemple|exemples|donne-moi|juste|formule|indice|solution|corrige|correction|complete|resume|prepare-moi|tableau|comparatif|pointeur|pointeurs|derivee|dans|avec|pour|mes|mon|ma|taches?|devoirs?|seances?|examens?|cours|exercice|chapitre|matiere|demain|aujourd['’]hui|semaine|stp|svp|peux-tu|pouvez-vous|fais|fais-moi|ajoute|planifie|cree|verifie|decoupe|planning|quoi|un|une|les|des|du|au|aux|sur|cette|ce|cet)\b/gi;
const ENGLISH_WORD_RE =
  /\b(?:hello|hey|hi|thanks|thank|please|explain|show|solve|calculate|derive|prove|check|what|why|how|where|when|which|the|this|that|my|your|tasks?|todos?|assignments?|deadlines?|schedule|calendar|classes?|exams?|midterm|tomorrow|today|week|help|can\s+you|could\s+you|add|create|make|flashcards?|hints?|steps?|intuitively|subject|chapter|quiz|without|briefly|formula|summary|understand|didn['’]t)\b/gi;
const DARIJA_ARABIC_CUES_RE =
  /\b(?:aslema|marhba|ahla|salam|labes|kifek|chnowa|chneya|chnouwa|kifech|fasarli|fasserli|fassarli|tfasserli|jawebni|a3tini|3andi|ghodwa|3lech|alech|houni|derja|darija|nesta3mlou|kif\s*ma|famma|behi|yesser|mazelt|mafhemtch|ma\s*fhemtch|najem|na3mel|naaml|tari9a|o5ra|okhra|ta3rafni|chkoun|ena|3liya|barcha|chwaya)\b/i;

export interface PromptLanguageDetection {
  readonly language: ResolvedTutorLanguage;
  readonly confidence: 'explicit' | 'confident' | 'fallback';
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

/**
 * Strips fenced/inline code blocks and quoted excerpts before language scoring so
 * pasted English C/Python code (`int *p = NULL; printf("hello world")`) never hijacks
 * a French or Arabic conversational question.
 */
function stripCodeAndQuotedPassages(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/[«"][^»"\n]{40,}[»"]/g, ' ')
    .trim();
}

export function detectPromptLanguageDetailed(
  question: string,
  fallback: ResolvedTutorLanguage = 'en',
): PromptLanguageDetection {
  const trimmed = question.trim();
  if (!trimmed) return { language: fallback, confidence: 'fallback' };

  const proseOnly = stripCodeAndQuotedPassages(trimmed) || trimmed;
  const folded = foldLatin(proseOnly);

  if (EXPLICIT_EN_RE.test(folded) || EXPLICIT_EN_RE.test(proseOnly)) {
    return { language: 'en', confidence: 'explicit' };
  }
  if (EXPLICIT_FR_RE.test(folded) || EXPLICIT_FR_RE.test(proseOnly)) {
    return { language: 'fr', confidence: 'explicit' };
  }
  if (EXPLICIT_AR_RE.test(folded) || EXPLICIT_AR_RE.test(proseOnly)) {
    return { language: 'ar', confidence: 'explicit' };
  }

  const arabicMatches = proseOnly.match(ARABIC_CHAR_RE);
  if (arabicMatches && arabicMatches.length >= 2) {
    return { language: 'ar', confidence: 'confident' };
  }
  if (DARIJA_ARABIC_CUES_RE.test(folded)) {
    return { language: 'ar', confidence: 'confident' };
  }

  const frHits = (folded.match(FRENCH_WORD_RE)?.length ?? 0) + (FRENCH_DIACRITIC_RE.test(proseOnly) ? 2 : 0);
  const enHits = folded.match(ENGLISH_WORD_RE)?.length ?? 0;

  if (frHits > enHits) return { language: 'fr', confidence: 'confident' };
  if (enHits > frHits) return { language: 'en', confidence: 'confident' };
  if (frHits > 0 && enHits === frHits) {
    return FRENCH_DIACRITIC_RE.test(proseOnly)
      ? { language: 'fr', confidence: 'confident' }
      : { language: fallback, confidence: 'fallback' };
  }
  return { language: fallback, confidence: 'fallback' };
}

/**
 * Deterministically resolves the response language ('fr' | 'en' | 'ar') directly
 * from the student's prompt, honoring explicit language requests first.
 */
export function detectPromptLanguage(
  question: string,
  fallback: ResolvedTutorLanguage = 'en',
): ResolvedTutorLanguage {
  return detectPromptLanguageDetailed(question, fallback).language;
}

export interface ResolveConversationLanguageInput {
  readonly question: string;
  readonly savedUiLanguage?: 'auto' | ResolvedTutorLanguage;
  readonly recentHistory?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
  readonly evidenceTextSample?: string;
  readonly defaultLanguage?: ResolvedTutorLanguage;
}

/**
 * 6-Step Language Resolution Priority Chain (v4.2 PR 1):
 * 1. Explicit language instruction in current message
 * 2. Confident detection of student's conversational text (code & quoted passages stripped; Darija supported)
 * 3. Saved UI language preference (honored even when learning memory is disabled)
 * 4. Recent authorized conversation language
 * 5. Attached document language (bounded 2 KB sample)
 * 6. Application default
 */
export function resolveConversationLanguage(
  input: ResolveConversationLanguageInput,
): ResolvedTutorLanguage {
  const defaultLang = input.defaultLanguage ?? 'fr';

  // Steps 1 & 2: Explicit instruction or confident conversational detection
  const promptDetect = detectPromptLanguageDetailed(input.question, defaultLang);
  if (promptDetect.confidence === 'explicit' || promptDetect.confidence === 'confident') {
    return promptDetect.language;
  }

  // Step 3: Saved UI language preference
  if (
    input.savedUiLanguage === 'fr' ||
    input.savedUiLanguage === 'en' ||
    input.savedUiLanguage === 'ar'
  ) {
    return input.savedUiLanguage;
  }

  // Step 4: Recent authorized conversation language (newest first)
  if (Array.isArray(input.recentHistory) && input.recentHistory.length > 0) {
    for (let i = input.recentHistory.length - 1; i >= 0; i -= 1) {
      const turn = input.recentHistory[i];
      if (!turn || typeof turn.content !== 'string' || !turn.content.trim()) continue;
      const histDetect = detectPromptLanguageDetailed(turn.content, defaultLang);
      if (histDetect.confidence === 'explicit' || histDetect.confidence === 'confident') {
        return histDetect.language;
      }
    }
  }

  // Step 5: Attached document language (bounded 2 KB sample)
  if (typeof input.evidenceTextSample === 'string' && input.evidenceTextSample.trim().length > 0) {
    const sample = input.evidenceTextSample.slice(0, 2000);
    const docDetect = detectPromptLanguageDetailed(sample, defaultLang);
    if (docDetect.confidence === 'explicit' || docDetect.confidence === 'confident') {
      return docDetect.language;
    }
  }

  // Step 6: Application default
  return defaultLang;
}

export type TurnCompositionCue =
  | 'reexplain_different_strategy'
  | 'formula_only'
  | 'hint_only'
  | 'full_solution'
  | 'comparison_table'
  | 'practice_exercises'
  | 'document_overview_page1';

export interface TurnCompositionSignals {
  readonly intentCue?: TurnCompositionCue;
  readonly depthOverride?: 'concise' | 'detailed';
  readonly examplesOverride?: 'minimal' | 'always';
}

const CUE_REEXPLAIN_LATIN_RE =
  /\b(?:toujours\s+pas\s+compris|pas\s+encore\s+compris|explique(?:-moi)?\s+(?:encore|autrement|differemment)|autre\s+(?:maniere|facon|analogie|exemple)|still\s+don['’]t\s+understand|explain\s+(?:again|differently)|another\s+(?:way|analogy)|mazelt\s+mafhemtch|ma\s*fhemtch|b\s*tari9a\s+o5ra|tari9a\s+okhra)\b/i;
const CUE_REEXPLAIN_AR_RE = /(?:لم\s+أفهم|مازلت\s+مافهمتش|بطريقة\s+أخرى|اشرح\s+مرة\s+أخرى)/u;
const CUE_FORMULA_ONLY_RE =
  /\b(?:juste\s+la\s+formule|seulement\s+la\s+formule|just\s+the\s+formula|only\s+the\s+formula|formula\s+only)\b|القانون\s+فقط|الصيغة\s+فقط/iu;
const CUE_HINT_ONLY_RE =
  /\b(?:donne(?:-moi)?\s+un\s+indice|juste\s+un\s+indice|pas\s+la\s+solution|sans\s+la\s+solution|give\s+me\s+a\s+hint|just\s+a\s+hint|no\s+spoilers?|don['’]t\s+give\s+(?:me\s+)?the\s+(?:full\s+)?(?:answer|solution))\b|تلميح\s+فقط|اعطني\s+تلميح/iu;
const CUE_FULL_SOLUTION_RE =
  /\b(?:correction\s+complete|solution\s+complete|full\s+(?:worked\s+)?solution|complete\s+solution)\b|الحل\s+الكامل/iu;
const CUE_COMPARISON_TABLE_RE =
  /\b(?:tableau\s+comparatif|fais(?:-moi)?\s+un\s+tableau|comparison\s+table|compare\s+.+\s+in\s+a\s+table)\b|جدول\s+مقارنة/iu;
const CUE_PRACTICE_EXERCISES_RE =
  /\b(?:exercices?\s+d['’]?entrainement|donne(?:s)?(?:-moi)?\s+(?:des|quelques|\d+)\s+exercices?|propose(?:-moi)?\s+(?:des|quelques|\d+)\s+exercices?|fais(?:-moi)?\s+(?:des|un)\s+(?:exercices?|quiz|qcm)|entrainement\s+sur|practice\s+(?:exercises?|problems?|questions?)|give\s+me\s+(?:some\s+|\d+\s+)?(?:exercises?|practice|quiz)|quiz\s+me|a3tini\s+exercic(?:e|es))\b|تمارين\s+(?:تطبيقية|تدريبية)|(?:اعطني|أعطني|اقترح)\s+تمارين/iu;

const OVERRIDE_CONCISE_RE =
  /\b(?:brievement|en\s+bref|court|courte|en\s+\d+\s+lignes?|concis|concise|briefly|short\s+answer|tl;?dr)\b|باختصار/iu;
const OVERRIDE_DETAILED_RE =
  /\b(?:en\s+detail|detaille|detaillee|en\s+profondeur|in\s+detail|detailed\s+explanation|deep\s+dive)\b|بالتفصيل/iu;
const OVERRIDE_NO_EXAMPLES_RE =
  /\b(?:sans\s+exemples?|without\s+examples?|no\s+examples?)\b|بدون\s+أمثلة/iu;
const OVERRIDE_MORE_EXAMPLES_RE =
  /\b(?:avec\s+(?:des\s+|plus\s+d['’])?exemples?|avec\s+une\s+analogie|with\s+(?:more\s+)?examples?|with\s+an\s+analogy)\b|مع\s+أمثلة/iu;

/**
 * Pure zero-LLM Level-1 message cue & non-sticky turn-override detector.
 * Never mutates persistent student preferences.
 */
export function detectTurnCompositionCues(question: string): TurnCompositionSignals {
  const trimmed = question.trim();
  if (!trimmed) return {};
  const folded = foldLatin(trimmed);

  let intentCue: TurnCompositionCue | undefined;
  if (CUE_REEXPLAIN_LATIN_RE.test(folded) || CUE_REEXPLAIN_AR_RE.test(trimmed)) {
    intentCue = 'reexplain_different_strategy';
  } else if (CUE_FORMULA_ONLY_RE.test(folded) || CUE_FORMULA_ONLY_RE.test(trimmed)) {
    intentCue = 'formula_only';
  } else if (CUE_HINT_ONLY_RE.test(folded) || CUE_HINT_ONLY_RE.test(trimmed)) {
    intentCue = 'hint_only';
  } else if (CUE_FULL_SOLUTION_RE.test(folded) || CUE_FULL_SOLUTION_RE.test(trimmed)) {
    intentCue = 'full_solution';
  } else if (CUE_COMPARISON_TABLE_RE.test(folded) || CUE_COMPARISON_TABLE_RE.test(trimmed)) {
    intentCue = 'comparison_table';
  } else if (CUE_PRACTICE_EXERCISES_RE.test(folded) || CUE_PRACTICE_EXERCISES_RE.test(trimmed)) {
    intentCue = 'practice_exercises';
  }

  const depthOverride =
    OVERRIDE_CONCISE_RE.test(folded) || OVERRIDE_CONCISE_RE.test(trimmed)
      ? 'concise'
      : OVERRIDE_DETAILED_RE.test(folded) || OVERRIDE_DETAILED_RE.test(trimmed)
        ? 'detailed'
        : undefined;

  const examplesOverride =
    OVERRIDE_NO_EXAMPLES_RE.test(folded) || OVERRIDE_NO_EXAMPLES_RE.test(trimmed)
      ? 'minimal'
      : OVERRIDE_MORE_EXAMPLES_RE.test(folded) || OVERRIDE_MORE_EXAMPLES_RE.test(trimmed)
        ? 'always'
        : undefined;

  return {
    ...(intentCue ? { intentCue } : {}),
    ...(depthOverride ? { depthOverride } : {}),
    ...(examplesOverride ? { examplesOverride } : {}),
  };
}

const GREETING_RE =
  /^(?:(?:(?:hi|hello|hey|yo|sup|good\s+(?:morning|afternoon|evening)|bonjour|bonsoir|salut|coucou|salam|aslema|marhaba|marhba|ahlan|ahla|مرحبا|مرحباً|السلام\s+عليكم|اهلا|أهلا|هلا)(?:[\s,،]+(?:bro|man|mate|dude|friend|buddy|mon\s+ami|ami|sahbi|sa7bi|khoya|ya\s+khoya|getstudy|ai|assistant|bot|tutor|there|tuteur))?[\s,!،]+)?(?:how\s+are\s+you(?:\s+doing)?|how['’]?s\s+it\s+going|ca\s+va|comment\s+(?:ca\s+va|vas[\s-]tu|allez[\s-]vous)|labes|kifek|كيف\s+حالك|لاباس)(?:[\s,،]+(?:bro|man|mate|dude|friend|buddy|mon\s+ami|ami|sahbi|sa7bi|khoya|ya\s+khoya|getstudy|ai|assistant|tutor|tuteur))?|(?:hi|hello|hey|yo|sup|good\s+(?:morning|afternoon|evening)|bonjour|bonsoir|salut|coucou|salam|aslema|marhaba|marhba|ahlan|ahla|مرحبا|مرحباً|السلام\s+عليكم|اهلا|أهلا|هلا)(?:[\s,،]+(?:bro|man|mate|dude|friend|buddy|mon\s+ami|ami|sahbi|sa7bi|khoya|ya\s+khoya|getstudy|ai|assistant|bot|tutor|there|tuteur))?|help|aide|what\s+can\s+you\s+do|who\s+are\s+you|que\s+peux-tu\s+faire|comment\s+(?:tu\s+marches|ca\s+marche|\u00e7a\s+marche)|ماذا\s+يمكنك\s+ان\s+تفعل|كيف\s+تساعدني)[\s!?.،؟]*$/iu;

const PROFILE_SELF_QUERY_LATIN_RE =
  /^(?:do\s+you\s+know\s+me|who\s+am\s+i|what\s+do\s+you\s+(?:know|remember)\s+about\s+me|tell\s+me\s+what\s+you\s+(?:know|remember)\s+about\s+me|tu\s+me\s+connais|est-ce\s+que\s+tu\s+me\s+connais|qui\s+suis-je|tu\s+sais\s+quoi\s+sur\s+moi|qu['’]est-ce\s+que\s+tu\s+(?:sais|connais|retiens)\s+sur\s+moi|ta3rafni|chkoun\s+ena|chnowa\s+ta3raf\s+3liya)[\s!?.،؟]*$/i;

const PROFILE_SELF_QUERY_AR_RE =
  /^(?:هل\s+تعرفني|تعرفني|من\s+أنا|من\s+انا|شكون\s+أنا|شكون\s+انا|ماذا\s+تعرف\s+عني|شنوة\s+تعرف\s+عليا|شنو\s+تعرف\s+عليا)[\s!?.،؟]*$/u;

const DOC_REFERENTIAL_WITHOUT_SCOPE_LATIN_RE =
  /\b(?:(?:this|the|my)\s+(?:pdf|document|doc|file|slide|slides|handout|poly|polycopie|notes|cours|course\s+notes|chapter|chapitre)|(?:ce|cet|cette|mon|ma|mes|le|la|les)\s+(?:pdf|document|doc|fichier|diapo|diapos?|poly|polycopie|support)|(?:exercice|exercise|exo|ex\.?|td|tp)\s*(?:n[°ºo]\.?|#)?\s*\d+|(?:chapitre|chapter|ch\.?|partie|section)\s+\d+)\b/i;

const DOC_REFERENTIAL_WITHOUT_SCOPE_AR_RE =
  /(?:هذا\s+(?:الملف|الدرس|الفصل|المستند)|في\s+(?:الملف|المستند|الدرس)|تمرين\s*\d+|الصفحة\s*\d+|صفحة\s*\d+|الفصل\s*\d+)/u;

const WORKSPACE_CONTEXT_RELEVANT_LATIN_RE =
  /\b(?:exam|exams|midterm|ds|partiel|controle|revision|revise|reviser|study\s+plan|planning|schedule|deadline|deadlines|due|tomorrow|this\s+week|next\s+week|demain|cette\s+semaine|semaine\s+prochaine|retard|behind|overwhelmed|backlog|task|tasks|tache|taches|devoir|devoirs)\b/i;

const WORKSPACE_CONTEXT_RELEVANT_AR_RE =
  /(?:امتحان|مراجعة|خطة|جدول|غدا|غداً|الأسبوع|واجب|مهمة|تأخرت)/u;

/**
 * Returns true when a prompt explicitly refers to a specific uploaded PDF, page,
 * exercise number, or chapter without an attached document — these must stay in
 * document discovery / `needs_scope` rather than fabricating a General Mode answer.
 */
export function isDocumentReferentialWithoutScope(question: string): boolean {
  const trimmed = question.trim();
  if (!trimmed) return false;
  const pageRef = parsePageReference(trimmed);
  if (pageRef.kind !== 'none') return true;
  const folded = foldLatin(trimmed);
  return (
    DOC_REFERENTIAL_WITHOUT_SCOPE_LATIN_RE.test(folded) ||
    DOC_REFERENTIAL_WITHOUT_SCOPE_AR_RE.test(trimmed)
  );
}

/**
 * Returns true ONLY when the student's question explicitly touches upcoming exams,
 * deadlines, tasks, or revision scheduling — gating `buildCompactWorkspaceContextJson`
 * so pure conceptual questions make 0 extra DB calls and disclose 0 schedule data.
 */
export function isWorkspaceContextRelevantQuestion(question: string): boolean {
  const trimmed = question.trim();
  if (!trimmed) return false;
  const folded = foldLatin(trimmed);
  return (
    WORKSPACE_CONTEXT_RELEVANT_LATIN_RE.test(folded) ||
    WORKSPACE_CONTEXT_RELEVANT_AR_RE.test(trimmed)
  );
}

export interface LocalProfileMemorySummary {
  readonly memoryEnabled?: boolean;
  readonly academicLevel?: string;
  readonly detectedTrack?: string;
  readonly language?: string;
  readonly teachingMode?: string;
  readonly hasCustomMemory?: boolean;
}

const LEVEL_LABELS: Readonly<Record<string, { fr: string; en: string; ar: string }>> = {
  lycee: { fr: 'Lycée', en: 'High school (Lycée)', ar: 'الثانوي' },
  bac: { fr: 'Baccalauréat', en: 'Baccalauréat', ar: 'البكالوريا' },
  prepa: { fr: 'Prépa / CPGE', en: 'Prépa / CPGE', ar: 'التحضيري (Prépa)' },
  licence: { fr: 'Licence', en: 'Bachelor’s (Licence)', ar: 'الإجازة' },
  master: { fr: 'Master', en: 'Master’s', ar: 'الماجستير' },
  ingenieur: { fr: 'Cycle Ingénieur', en: 'Engineering', ar: 'الهندسة' },
};

const MODE_LABELS: Readonly<Record<string, { fr: string; en: string; ar: string }>> = {
  concept_first: { fr: 'Intuition & clarté d’abord', en: 'Intuition & clarity first', ar: 'الشرح الواضح أولاً' },
  direct: { fr: 'Réponses simples et directes', en: 'Simple, direct answers', ar: 'إجابات مبسطة ومباشرة' },
  exam_rigor: { fr: 'Rigueur d’examen', en: 'Exam rigor', ar: 'صرامة الامتحان' },
  guided_hints: { fr: 'Indices progressifs', en: 'Guided hints', ar: 'تلميحات تدريجية' },
};

/**
 * Zero-LLM local deterministic response for "do you know me?" / "tu me connais?" / "تعرفني".
 * Honors Guardrail G5: accurately distinguishes memory ON, memory OFF, and unknown state
 * without making false claims about stored preferences and without calling any external AI.
 */
export function formatLocalProfileSelfReply(
  memory: LocalProfileMemorySummary,
  language: ResolvedTutorLanguage,
): string {
  if (memory.memoryEnabled === false) {
    if (language === 'fr') {
      return 'Ta Mémoire d’étude est actuellement désactivée : je n’utilise pas tes préférences personnelles pour personnaliser mes réponses. Tu peux la réactiver ou consulter tes réglages à tout moment depuis l’icône Mémoire d’étude (en haut à droite).';
    }
    if (language === 'ar') {
      return 'ذاكرة الدراسة معطّلة حالياً، لذلك لا أستخدم تفضيلاتك الشخصية عند الإجابة. يمكنك مراجعة الإعدادات أو إعادة تفعيلها في أي وقت من قائمة ذاكرة الدراسة.';
    }
    return 'Your Study Memory is currently paused, so I’m not using personal preferences when answering. You can review or re-enable it anytime from the Study Memory settings button in the top right.';
  }

  if (memory.memoryEnabled !== true) {
    if (language === 'fr') {
      return 'Je suis ton assistant d’étude GetStudy. Je n’ai pas pu charger ton statut de Mémoire d’étude pour ce tour — tu peux consulter ou modifier ce qui est enregistré depuis l’icône Mémoire d’étude (en haut à droite).';
    }
    if (language === 'ar') {
      return 'أنا مساعدك الدراسي في GetStudy. تعذّر التحقق من حالة ذاكرة الدراسة حالياً — يمكنك مراجعة تفضيلاتك المحفوظة وتعديلها من قائمة ذاكرة الدراسة.';
    }
    return 'I’m your GetStudy study assistant. I couldn’t verify your Study Memory status on this turn — you can inspect or edit your saved preferences anytime from the Study Memory settings button in the top right.';
  }

  const levelEntry = memory.academicLevel ? LEVEL_LABELS[memory.academicLevel] : undefined;
  const levelText = levelEntry ? levelEntry[language] : (memory.academicLevel || (language === 'fr' ? 'Licence' : 'University'));
  const trackSuffix = memory.detectedTrack?.trim() ? ` (${memory.detectedTrack.trim()})` : '';
  const modeEntry = memory.teachingMode ? MODE_LABELS[memory.teachingMode] : undefined;
  const modeText = modeEntry ? modeEntry[language] : (language === 'fr' ? 'Adaptatif' : 'Adaptive');

  if (language === 'fr') {
    return `Oui ! Je suis ton assistant GetStudy et j’adapte mes réponses à ton espace d’étude.\n\nVoici ce que j’utilise localement depuis ta Mémoire d’étude :\n• Niveau : ${levelText}${trackSuffix}\n• Style par défaut : ${modeText}\n\nTu peux consulter, modifier ou mettre en pause ces réglages à tout moment via le bouton Mémoire d’étude (icône curseurs en haut à droite).`;
  }
  if (language === 'ar') {
    return `نعم! أنا مساعدك الدراسي في GetStudy وأكيّف شروحاتي حسب مساحتك الدراسية.\n\nالمعلومات المستخدمة محلياً من ذاكرة الدراسة:\n• المستوى: ${levelText}${trackSuffix}\n• أسلوب الشرح الافتراضي: ${modeText}\n\nيمكنك مراجعة هذه الإعدادات أو تعديلها أو إيقافها مؤقتاً في أي وقت من قائمة ذاكرة الدراسة.`;
  }
  return `Yes! I’m your GetStudy study assistant and I tailor explanations to your workspace.\n\nHere’s what I currently use locally from your Study Memory:\n• Study level: ${levelText}${trackSuffix}\n• Default style: ${modeText}\n\nYou can inspect, edit, or pause these preferences anytime from the Study Memory settings button in the top right.`;
}

/**
 * Guardrail G1 (fail-closed history privacy):
 * Because conversation transcripts live in client memory (no server-owned transcript table),
 * client-supplied history cannot prove whether a prior assistant turn quoted a now-deleted PDF.
 * - In `general_no_evidence` mode (Option A): excludes ALL unverified client history by default,
 *   EXCEPT user-only turns when `conversationHasHadDocuments === false` is explicitly attested
 *   (so pure general follow-ups like "Pourquoi ?" retain the student's own prior question without
 *   any risk of replaying deleted PDF excerpts).
 * - In `course_grounded` mode: excludes all unverified assistant turns (keeping only bounded
 *   user turns authored by the student).
 */
export function filterTrustedProviderHistory(
  history: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[] | undefined,
  groundingMode: 'course_grounded' | 'general_no_evidence',
  options?: { readonly conversationHasHadDocuments?: boolean },
): readonly { readonly role: 'user' | 'assistant'; readonly content: string }[] {
  if (!Array.isArray(history) || history.length === 0) return [];
  if (groundingMode === 'general_no_evidence') {
    if (options?.conversationHasHadDocuments === false) {
      return history.filter((turn) => turn.role === 'user');
    }
    return [];
  }
  // Course-grounded mode: never replay unverified client-supplied assistant turns that might
  // carry excerpts from a deleted/revoked document outside the current Fence 1/2 manifest.
  return history.filter((turn) => turn.role === 'user');
}

const WORKSPACE_ACTION_VERB_RE =
  /\b(?:add|create|make|schedule|plan|book|set|remind\s+me\s+to|save|put|turn\s+(?:this|it)\s+into|ajoute[rz]?|cree[rz]?|planifie[rz]?|programme[rz]?|mets?|enregistre[rz]?|transforme[rz]?)\b|اضف|أضف|انشئ|أنشئ|جدول|ذكرني/iu;

const WORKSPACE_ACTION_OBJECT_RE =
  /\b(?:task|tasks|todo|to-do|assignment|homework|deadline|session|revision\s+(?:session|block)|study\s+(?:session|block)|calendar|class|exam|ds|midterm|flashcard|flashcards|card|tache|taches|devoir|devoirs|seance|creneau|examen|partiel|controle|carte)\b|مهمة|واجب|جلسة|مراجعة|امتحان|بطاقة/iu;

// Natural declarative scheduling statements ("I have an exam tomorrow at 8am...", "J'ai un DS demain à 9h...", "عندي امتحان غداً...")
const DECLARATIVE_SCHEDULE_LEAD_LATIN_RE =
  /\b(?:i\s+have|i['’]?ve\s+got|we\s+have|there\s+is|my\s+(?:next\s+)?(?:exam|midterm|test|class|session|assignment|homework|deadline)\s+is|j['’]?ai|on\s+a|mon\s+(?:prochain\s+)?(?:examen|ds|partiel|controle|cours|devoir)\s+est)\b/;
const DECLARATIVE_OBLIGATION_LATIN_RE =
  /^(?:je\s+dois|il\s+faut\s+que\s+je|i\s+need\s+to|i\s+have\s+to|i\s+must)\b/;
const DECLARATIVE_SCHEDULE_LEAD_AR_RE = /(?:عندي|لدي|لدينا)/u;
const DECLARATIVE_SCHEDULE_TIME_LATIN_RE =
  /\b(?:tomorrow|today|day\s+after\s+tomorrow|demain|aujourd['’]?hui|apres-demain|(?:next\s+|ce\s+|this\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)|in\s+\d{1,2}\s+days?|dans\s+\d{1,2}\s+jours?|\d{4}-\d{2}-\d{2}|(?:at|a)\s+\d{1,2}(?::\d{2}|h\d{0,2}|\s*(?:am|pm))?|\d{1,2}\s*(?:am|pm|h\d{2}|:\d{2}))\b/;
const DECLARATIVE_SCHEDULE_TIME_AR_RE = /(?:غد[اً]?|اليوم|الساعة\s*\d{1,2}|بعد\s+\d{1,2}\s+(?:يوم|ايام|أيام))/u;
const INTERROGATIVE_LEAD_LATIN_RE =
  /^(?:do\s+i|what|when|which|where|how|why|can\s+you\s+explain|quel(?:le)?s?|quand|est-ce\s+que|ou)\b/;
const INTERROGATIVE_LEAD_AR_RE = /^(?:هل|متى|ما|أين|كيف|لماذا)/u;

// Subject / Chapter creation commands (strictly guarded against math "make x the subject of ..." and "quiz on chapter 3")
const SUBJECT_CHAPTER_ACTION_LATIN_RE =
  /(?<![\p{L}\p{N}_])(?:add|create|ajoute[rz]?|cree[rz]?)\s+(?:(?:a|an|the|my|un|une|le|la|mon|ma)\s+)?(?:(?:new|nouveau|nouvelle)\s+)?(?:(?:subject|matiere|chapter|chapitre)(?![\p{L}\p{N}_])|ch(?:\.(?=\s|\d|$)|(?![\p{L}\p{N}_])))|^(?:new|nouveau|nouvelle)\s+(?:subject|matiere|chapter|chapitre)(?![\p{L}\p{N}_])/u;

const SUBJECT_CHAPTER_ACTION_AR_RE =
  /(?<![\p{L}\p{N}_])(?:أضف|اضف|أنشئ|انشئ)\s+(?:ال)?(?:مادة|فصل(?:اً|ا)?)(?:\s+جديد(?:ة|اً|ا)?)?(?![\p{L}\p{N}_])/u;

const CHAPTER_STUDY_FALSE_ACTION_RE =
  /\b(?:quiz|test|summary|resume|flashcards?|cartes?|explain|explique[rz]?)\s+(?:on|about|for|from|sur|pour|de|du)\s+(?:chapter|chapitre|ch\.?)\b/i;

// Strictly start-anchored EN/FR/AR pedagogical false-action & negated/hypothetical guards (v6 PR 2)
// NOTE: Kept strictly for blocking write actions/workflows (`workspace_action`/`workspace_workflow`);
// read-only workspace queries like "What is my next class?", "Qu'est-ce que j'ai demain ?", and
// "ما هي المهام المتأخرة؟" use `WORKSPACE_READ_TUTOR_HELP_GUARD_RE` so they are NEVER falsely blocked!
const PEDAGOGICAL_FALSE_ACTION_RE =
  /^(?:explain|explique[rz]?|how\s+(?:does|do|to)|comment\s+(?:faire|fonctionne|resoudre|ordonnancer|planifier|supprimer|creer|ajouter)|what\s+is|qu['’]est-ce\s+que|describe|define|compare|why\s+do|pourquoi|should\s+i|est-ce\s+que\s+je\s+dois|what\s+if\s+i|et\s+si\s+je|si\s+je\s+(?:supprimais|creais|ajoutais))\b|\b(?:ne\s+(?:cree[rz]?|ajoute[rz]?|supprime[rz]?|planifie[rz]?|programme[rz]?|fais|mets)\s+pas|n['’](?:ajoute[rz]?|enregistre[rz]?)\s+pas|don['’]?t\s+(?:add|create|delete|schedule|plan|make)|do\s+not\s+(?:add|create|delete|schedule|plan|make)|without\s+(?:creating|adding|scheduling)|sans\s+(?:creer|ajouter|planifier)|add\s+(?:a|an|one)\s+(?:step|term|example|line|vector|matrix)|create\s+(?:a|an)\s+(?:example|matrix|function|equation|counterexample)|make\s+(?:a|an)\s+(?:example|graph|table|proof|substitution)|make\s+[a-z]\s+the\s+subject\s+of|ajoute[rz]?\s+(?:un|une)\s+(?:exemple|etape|terme|ligne))\b/i;

const PEDAGOGICAL_FALSE_ACTION_AR_RE =
  /^(?:اشرح|فسر|فسّر|كيف|ما\s+هو|ما\s+هي|لماذا|هل\s+يجب|ماذا\s+لو)|(?<![\p{L}\p{N}_])لا\s+(?:تضف|تنشي|تنشئ|تحذف|تجدول|تسجل)(?![\p{L}\p{N}_])/u;

// Separate strict guard for read-only workspace queries (blocks "Explain how to...", "How does...",
// "Why do...", and Arabic "اشرح/كيف/لماذا" without blocking "What is my next class?",
// "Qu'est-ce que j'ai demain ?", or "ما هي المهام المتأخرة؟"!)
const WORKSPACE_READ_PEDAGOGICAL_BLOCK_LATIN_RE =
  /^(?:explain|explique[rz]?|how\s+(?:does|do|to)|comment\s+(?:faire|fonctionne|resoudre|ordonnancer|planifier|supprimer|creer|ajouter)|describe|define|compare|why\s+do|pourquoi|what\s+if\s+i|et\s+si\s+je)\b/i;

const WORKSPACE_READ_PEDAGOGICAL_BLOCK_AR_RE = /^(?:اشرح|فسر|فسّر|كيف|لماذا|ماذا\s+لو)/u;

// Workflow matchers (ALL Latin patterns use unaccented ASCII matched against `folded`; Arabic against `trimmed`)
const WF_EXAM_REVISION_PLAN_LATIN_RE =
  /\b(?:revision\s+plan|study\s+plan|plan\s+my\s+revision|planning\s+de\s+revision|programme\s+de\s+revision)\b/;
const WF_EXAM_REVISION_PLAN_AR_RE = /خطة\s+مراجعة|خطط\s+لمراجعة/u;
const SINGLE_CLOCK_TIME_RE = /\b\d{1,2}(?::\d{2}|h\d{0,2})\b/;
const SINGULAR_SESSION_NOUN_RE = /\b(?:a|one|une)\s+(?:revision\s+)?(?:session|seance|creneau)\b/;

const WF_DECOMPOSE_START_LATIN_RE = /^(?:break\s+down|split|decompose|decoupe[rz]?|decompose[rz]?)\b/;
const WF_DECOMPOSE_START_AR_RE = /^(?:قسّم|قسم|جزّئ|جزئ)/u;
const WF_DECOMPOSE_OBJECT_LATIN_RE = /\b(?:task|tasks|assignment|homework|tache|taches|devoir|devoirs)\b/;
const WF_DECOMPOSE_OBJECT_AR_RE = /مهمة|واجب/u;
const WF_DECOMPOSE_EXCLUDE_LATIN_RE =
  /^(?:add|create|make|ajoute[rz]?|cree[rz]?)\s+(?:(?:a|new|un|une)\s+)?(?:task|tache|devoir)\b/;
const WF_DECOMPOSE_EXCLUDE_AR_RE = /^(?:أضف|اضف|أنشئ|انشئ)\s+(?:مهمة|واجب)/u;

const WF_FLASHCARDS_CMD_LATIN_RE =
  /\b(?:create|make|generate|draft|build|give(?:\s+me)?|add|cree[rz]?(?:-moi)?|fais(?:-moi)?|genere[rz]?(?:-moi)?|ajoute[rz]?|donne(?:-moi)?)\s+(?:me\s+)?(?:(?:some|a\s+few|several|des|quelques|plusieurs|[2-9]|[1-9]\d+)\s+)?(?:(?:study|revision)\s+)?(?:flashcards|cartes|fiches)\b/;
const WF_FLASHCARDS_CMD_AR_RE = /(?:أنشئ|انشئ|اصنع|أضف|اضف|أعطني|اعطني)\s+(?:لي\s+)?(?:\d+\s+)?بطاقات/u;
const WF_FLASHCARDS_NON_ENTITY_LATIN_RE =
  /\b(?:(?:create|add|make|schedule|plan|ajoute[rz]?|cree[rz]?|planifie[rz]?|programme[rz]?)\s+(?:(?:a|an|new|my|the|un|une|mon|ma|le|la)\s+)?(?:task|tache|todo|to-do|devoir|assignment|homework|exam|examen|session|seance|event|subject|matiere|chapter|chapitre)|remind\s+me\s+to|rappelle(?:-moi)?\s+de)\b/;
const WF_FLASHCARDS_NON_ENTITY_AR_RE =
  /(?<![\p{L}\p{N}_])(?:(?:أضف|اضف|أنشئ|انشئ|جدول)\s+(?:ال)?(?:مهمة|واجب|امتحان|حصة|جلسة|مادة|فصل)|ذكرني|ذكّرني)(?![\p{L}\p{N}_])/u;
const WF_FLASHCARDS_TOPIC_LATIN_RE = /\b(?:on|about|for|from|sur|pour)\b/;
const WF_FLASHCARDS_TOPIC_AR_RE = /حول|عن/u;
const SINGLE_CARD_SEP_RE = /(?:\||::|\/\/|->|=>)/;

const WF_WEAK_QUIZ_LATIN_RE =
  /\b(?:quiz\s+me|test\s+me|practice\s+drill|(?:fais-moi|donne-moi|je\s+veux|lance)\s+un\s+quiz|teste-moi|interroge-moi)\b/;
const WF_WEAK_QUIZ_AR_RE = /اختبرني/u;
const WF_WEAK_SPOT_EXPLICIT_LATIN_RE = /\b(?:weak\s+(?:chapters?|spots?|topics?)|points?\s+faibles?)\b/;
const WF_WEAK_SPOT_EXPLICIT_AR_RE = /نقاط\s+ضعف/u;

const WF_TIMETABLE_IMPORT_LATIN_RE =
  /\b(?:(?:import|extract|add)\s+(?:the\s+|my\s+)?subjects\s+from\s+(?:my\s+)?(?:timetable|schedule)|(?:extrait|extrais|importe|ajoute)\s+(?:les\s+|mes\s+)?matieres\s+(?:de|depuis)\s+(?:mon\s+)?emploi\s+du\s+temps)\b/;
const WF_TIMETABLE_IMPORT_AR_RE = /استخرج\s+المواد\s+من\s+جدولي/u;

const WORKSPACE_READ_EXAMS_RE =
  /\b(?:my\s+(?:upcoming\s+|next\s+)?exams?|upcoming\s+exams?|next\s+exam|what\s+exams?\s+do\s+i\s+have|when\s+is\s+my\s+(?:next\s+)?(?:exam|midterm|ds)|mes\s+(?:prochains?\s+)?(?:examens?|ds|devoirs?\s+surveilles?)|quels?\s+(?:examens?|ds)\s+(?:ai-je|j['’]ai)|quand\s+est\s+mon\s+(?:prochain\s+)?(?:examen|ds))\b|امتحاناتي|امتحاني/iu;

const WORKSPACE_READ_TASKS_RE =
  /\b(?:my\s+(?:pending\s+|overdue\s+|today['’]?s?\s+|upcoming\s+)?(?:tasks?|todos?|to-dos?|assignments?|deadlines?|homework)|what\s+(?:tasks?|assignments?|homework)\s+(?:do\s+i\s+have|are\s+due|are\s+overdue)|which\s+(?:tasks?|assignments?|homework)\s+(?:are\s+)?(?:due|overdue)|mes\s+(?:taches?|devoirs?)|quelles?\s+sont\s+mes\s+(?:taches?|devoirs?)|quels?\s+(?:taches?|devoirs?)\s+(?:sont\s+)?en\s+retard|quelles?\s+(?:taches?|devoirs?)\s+(?:sont\s+)?en\s+retard|(?:taches?|devoirs?)\s+en\s+retard|a\s+faire\s+(?:aujourd['’]?hui|cette\s+semaine|demain))\b|مهامي|واجباتي|ما\s+(?:هي\s+)?(?:المهام|الواجبات)\s+(?:المتأخرة|القادمة)/iu;

const WORKSPACE_READ_SCHEDULE_RE =
  /\b(?:my\s+(?:schedule|calendar|timetable|classes?|sessions?)|when\s+is\s+my\s+(?:next|upcoming)\s+(?:class|session|lecture)|what\s+is\s+my\s+(?:next|upcoming)\s+(?:class|session|lecture)|what\s+(?:classes?|sessions?)\s+do\s+i\s+have|mon\s+(?:emploi\s+du\s+temps|calendrier|planning|horaire)|quel(?:le)?\s+est\s+(?:ma\s+(?:prochaine\s+(?:seance|classe)|seance\s+suivante)|mon\s+prochain\s+(?:cours|td|tp))|quand\s+(?:est\s+)?(?:ma\s+(?:prochaine\s+)?seance(?:\s+suivante)?|mon\s+prochain\s+(?:cours|td|tp)|ma\s+prochaine\s+classe)|c['’]est\s+quand\s+(?:ma\s+(?:prochaine\s+)?seance(?:\s+suivante)?|mon\s+prochain\s+(?:cours|td|tp))|j['’]ai\s+(?:cours|seance|classe)\s+quand|mes\s+(?:prochaines?\s+)?(?:seances?|cours)\s+(?:aujourd['’]?hui|demain|cette\s+semaine)|qu['’]est-ce\s+que\s+j['’]ai\s+(?:aujourd['’]?hui|demain)|waqtech\s+(?:(?:el|l)['’]?\s*)?(?:hessa|7essa|seance|cours|classe)(?:\s+(?:el\s+)?jeya)?|waqtech\s+3andi\s+(?:cours|hessa|7essa|seance))\b|جدولي|حصصي|متى\s+(?:(?:ال)?(?:حصة|جلسة|درس)|حصتي|جلستي|درسي)\s+(?:القادمة|القادم|التالية|التالي)/iu;

const WORKSPACE_READ_DOCUMENTS_LATIN_RE =
  /^(?:like\s+)?(?:from|in)\s+my\s+library[\s!?.]*$|^(?:dans|de)\s+ma\s+bibliotheque[\s!?.]*$|\b(?:(?:can|do|could)\s+you\s+(?:see|list|show|access|view)\s+(?:my\s+)?(?:available\s+|uploaded\s+|saved\s+|library\s+)?(?:documents?|docs?|pdfs?|files?|library)|(?:list|show|view)\s+(?:me\s+)?(?:my\s+)?(?:available\s+|uploaded\s+|saved\s+|library\s+)?(?:documents?|docs?|pdfs?|files?|library)|what\s+(?:(?:available\s+|uploaded\s+)?(?:documents?|docs?|pdfs?|files?)\s+(?:do\s+i\s+have|are\s+(?:in\s+my\s+library|available|uploaded))|is\s+in\s+my\s+library)|which\s+(?:documents?|docs?|pdfs?|files?)\s+(?:do\s+i\s+have|are\s+(?:in\s+my\s+library|available|uploaded))|my\s+(?:available|uploaded)\s+(?:documents?|docs?|pdfs?|files?)|(?:peux-tu|tu\s+peux|est-ce\s+que\s+tu\s+(?:peux|vois))\s+(?:voir|lister|afficher|acceder\s+a)\s+(?:mes\s+)?(?:documents?|fichiers?|pdfs?|cours\s+disponibles|ma\s+bibliotheque)|(?:liste[rz]?|montre(?:-moi)?|affiche[rz]?)\s+(?:mes\s+)?(?:documents?|fichiers?|pdfs?|ma\s+bibliotheque)|quels?\s+sont\s+mes\s+(?:documents?|fichiers?|pdfs?)\b|quels?\s+(?:documents?|fichiers?|pdfs?)\s+(?:ai-je|j['’]ai|sont\s+disponibles)\b|(?:mes\s+(?:documents?|fichiers?|pdfs?)\s+disponibles)|qu['’]est-ce\s+que\s+j['’]ai\s+dans\s+ma\s+bibliotheque|chno(?:wa|uwa)\s+3andi\s+f(?:i)?\s+(?:el\s+)?(?:bibliotheque|maktba|documents?|pdfs?))\b/i;

const WORKSPACE_READ_DOCUMENTS_AR_RE =
  /^(?:ملفاتي|مستنداتي|وثائقي|(?:في|من)\s+مكتبتي)[\s!?.،؟]*$|(?:(?:هل\s+يمكنك\s+رؤية|عرض|قائمة|ما\s+هي)\s+(?:الملفات|المستندات|الوثائق)(?:\s+المتاحة)?|شنوة\s+عندي\s+في\s+المكتبة)/u;

const WORKSPACE_READ_DOCUMENTS_CONTENT_GUARD_RE =
  /\b(?:(?:dans|in)\s+(?:ce|cet|cette|this|the)\s+(?:pdf|doc|document|fichier)|page\s*\d+|p\.?\s*\d+|chapter\s*\d+|chapitre\s*\d+|exercice\s*\d+|exercise\s*\d+|what\s+does\s+.*\bsay\b|que\s+dit\s+|where\s+(?:is|are)|find\s+|search\s+|quote|definition|formula|theorem|for\s+the\s+|about\s+|trouve[rz]?|ou\s+(?:est|se\s+trouve)|parle|contient|explain|explique[rz]?|summarize|resume[rz]?|solve|resous|resoudre|translate|traduis|traduire)\b|اشرح|لخص|صفحة\s*\d+|تمرين\s*\d+|أين|اين|ابحث|ماذا\s+تقول|ترجم|(?<![\p{L}\p{N}_])حل(?![\p{L}\p{N}_])|تعريف|قانون/iu;

// Mixed workspace_read + tutoring conjunction detector (v6 PR 2):
// Matches compound prompts like "Quand est mon prochain cours et explique-moi la loi d'Ohm ?",
// "Quels sont mes examens et résume-moi les intégrales ?", "What is my next class and explain Ohm's law?",
// or "What are my tasks today and summarize chapter 2?" without matching pure tutoring phrases.
const MIXED_CONJUNCTION_TUTOR_LATIN_RE =
  /(?:[,;]\s*|\s+(?:et|puis|and|then|also|aussi|et\s+aussi|and\s+also)\s+)((?:explique(?:[\s-]moi)?|explain|r[eé]sume(?:[\s-]moi)?|summarize|calcule(?:[\s-]moi)?|solve|donne(?:[\s-]moi)?\s+(?:un|une|la|le|des)|give\s+me\s+(?:a|an|the)|define|d[eé]finis|compare|corrige(?:[\s-]moi)?|v[eé]rifie|fasserli|fassarli)\b[\s\S]{4,})$/iu;

const MIXED_CONJUNCTION_TUTOR_AR_RE =
  /(?:[،,]\s*|\s+و\s*)((?:اشرح(?:\s+لي)?|فسر(?:\s+لي)?|لخص(?:\s+لي)?|احسب|أعطني|اعطني)\s+[\s\S]{4,})$/u;

export interface MixedWorkspaceAndTutorSplit {
  readonly workspaceReadKind: WorkspaceReadKind;
  readonly workspaceQuery: string;
  readonly tutorSubQuestion: string;
}

export function detectMixedWorkspaceAndTutorPrompt(
  question: string,
): MixedWorkspaceAndTutorSplit | null {
  const trimmed = question.trim();
  if (trimmed.length < 18) return null;

  const latinMatch = MIXED_CONJUNCTION_TUTOR_LATIN_RE.exec(trimmed);
  const arMatch = !latinMatch ? MIXED_CONJUNCTION_TUTOR_AR_RE.exec(trimmed) : null;
  const match = latinMatch ?? arMatch;
  if (!match || !match[1]) return null;

  const tutorSubQuestion = match[1].trim();
  const workspaceQuery = trimmed.slice(0, match.index).trim();
  if (workspaceQuery.length < 6 || tutorSubQuestion.length < 8) return null;

  const wsFolded = foldLatin(workspaceQuery);
  if (
    WORKSPACE_READ_DOC_GUARD_RE.test(wsFolded) ||
    WORKSPACE_READ_DOC_GUARD_RE.test(workspaceQuery) ||
    WORKSPACE_READ_TUTOR_HELP_GUARD_RE.test(wsFolded) ||
    WORKSPACE_READ_PEDAGOGICAL_BLOCK_LATIN_RE.test(wsFolded) ||
    WORKSPACE_READ_PEDAGOGICAL_BLOCK_AR_RE.test(workspaceQuery)
  ) {
    return null;
  }

  let workspaceReadKind: WorkspaceReadKind | null = null;
  if (WORKSPACE_READ_EXAMS_RE.test(wsFolded) || WORKSPACE_READ_EXAMS_RE.test(workspaceQuery)) {
    workspaceReadKind = 'exams';
  } else if (WORKSPACE_READ_TASKS_RE.test(wsFolded) || WORKSPACE_READ_TASKS_RE.test(workspaceQuery)) {
    workspaceReadKind = 'tasks';
  } else if (WORKSPACE_READ_SCHEDULE_RE.test(wsFolded) || WORKSPACE_READ_SCHEDULE_RE.test(workspaceQuery)) {
    workspaceReadKind = 'schedule';
  }

  if (!workspaceReadKind) return null;

  return {
    workspaceReadKind,
    workspaceQuery,
    tutorSubQuestion,
  };
}

const WORKSPACE_READ_DOC_GUARD_RE =
  /\b(?:pdf|document|doc|fichier|diapo|diapos?|poly|polycopie|chapitre|chapter|page)\b|الملف|المستند|صفحة|الفصل/iu;

const WORKSPACE_READ_TUTOR_HELP_GUARD_RE =
  /^(?:help\s+me|solve|explain|explique[rz]?|aide-moi|aidez-moi|resous|resoudre|prepare|revise|study|etudie[rz]?|corrige[rz]?|verifie[rz]?|resume[rz]?)\b|\b(?:for\s+my\s+(?:next\s+)?(?:exam|class|midterm|ds)|pour\s+mon\s+(?:prochain\s+)?(?:examen|cours|ds|td|tp)|solve\s+my\s+(?:homework|assignment|task)|help\s+(?:me\s+)?with\s+my\s+(?:homework|assignment))\b/i;

const PASSAGE_LOOKUP_RE =
  /\b(?:where\s+(?:in\s+(?:my|the)\s+(?:pdf|doc|document|course|notes)\s+)?(?:is|are|does|mentions?)|which\s+page|what\s+page|find\s+(?:the\s+)?(?:exact\s+)?(?:passage|page|quote|excerpt)|ou\s+(?:se\s+trouve|est\s+mentionne|est\s+l['’]exercice)|quelle\s+page|trouve\s+(?:la\s+page|le\s+passage(?:\s+exact)?|l['’]extrait))\b|في\s+اي\s+صفحة|أين\s+يوجد/iu;

const CHECK_WORK_RE =
  /\b(?:check\s+my\s+(?:work|solution|answer|proof|derivation|steps?)|is\s+my\s+(?:solution|answer|proof|derivation)\s+(?:right|correct)|find\s+(?:my|the)\s+(?:mistake|error)|where\s+did\s+i\s+go\s+wrong|verifie[rz]?\s+(?:ma|mon)\s+(?:solution|reponse|calcul|demonstration|travail)|ou\s+est\s+mon\s+erreur|corrige[rz]?\s+(?:ma|mon))\b|صحح\s+(?:حلي|إجابتي)|أين\s+خطئي/iu;

const GUIDED_HINTS_RE =
  /\b(?:give\s+me\s+(?:a\s+)?hint|just\s+(?:a\s+)?hint|don['’]?t\s+(?:spoil|give\s+(?:me\s+)?the\s+(?:full\s+)?answer)|guide\s+me|step\s+by\s+step\s+hint|donne-moi\s+un\s+indice|juste\s+un\s+indice|ne\s+me\s+donne\s+pas\s+la\s+reponse|guide-moi)\b|اعطني\s+تلميح|أعطني\s+تلميح/iu;

const INTUITION_RE =
  /\b(?:intuitiv(?:e|ely)|intuition|mental\s+model|geometric\s+meaning|physical\s+meaning|why\s+does\s+.*work|sens\s+physique|sens\s+geometrique|intuitivement|comprendre\s+le\s+sens)\b|حدسيا|الفهم\s+العميق/iu;

const DIRECT_BRIEF_RE =
  /\b(?:briefly|in\s+short|tl;?dr|quick\s+answer|just\s+(?:give\s+me\s+)?the\s+formula|concise|fais\s+court|en\s+bref|rapidement|juste\s+la\s+formule|resume\s+en\s+\d)\b|باختصار|بإيجاز/iu;

const EXAM_RIGOR_RE =
  /\b(?:rigorous|full\s+proof|exam[\s-]style|corrige|demonstration\s+complete|preuve\s+rigoureuse|redaction\s+d['’]examen|avec\s+hypotheses)\b|برهان\s+دقيق|صياغة\s+الامتحان/iu;

export function inferSuggestedSkillFromPrompt(question: string): PedagogicalSkillId | undefined {
  const folded = foldLatin(question);
  if (CHECK_WORK_RE.test(folded) || CHECK_WORK_RE.test(question)) return 'check_work_v1';
  if (GUIDED_HINTS_RE.test(folded) || GUIDED_HINTS_RE.test(question)) return 'guided_hints_v1';
  if (INTUITION_RE.test(folded) || INTUITION_RE.test(question)) return 'concept_intuition_v1';
  if (DIRECT_BRIEF_RE.test(folded) || DIRECT_BRIEF_RE.test(question)) return 'direct_v1';
  if (EXAM_RIGOR_RE.test(folded) || EXAM_RIGOR_RE.test(question)) return 'exam_rigor_v1';
  return undefined;
}

function matchWorkspaceWorkflow(
  folded: string,
  trimmed: string,
  hasExplicitScope: boolean,
): ChatWorkflowKind | null {
  if (PEDAGOGICAL_FALSE_ACTION_RE.test(folded) || PEDAGOGICAL_FALSE_ACTION_AR_RE.test(trimmed)) {
    return null;
  }

  // 1. Import timetable subjects
  if (WF_TIMETABLE_IMPORT_LATIN_RE.test(folded) || WF_TIMETABLE_IMPORT_AR_RE.test(trimmed)) {
    return 'import_timetable_subjects';
  }

  // 2. Multi-session exam revision plan (never hijacks a single dated/timed session)
  if (
    (WF_EXAM_REVISION_PLAN_LATIN_RE.test(folded) || WF_EXAM_REVISION_PLAN_AR_RE.test(trimmed)) &&
    !SINGLE_CLOCK_TIME_RE.test(folded) &&
    !SINGULAR_SESSION_NOUN_RE.test(folded)
  ) {
    return 'exam_revision_plan';
  }

  // 3. Decompose an existing task (explicitly excludes "Add/Create a task ...")
  if (
    !WF_DECOMPOSE_EXCLUDE_LATIN_RE.test(folded) &&
    !WF_DECOMPOSE_EXCLUDE_AR_RE.test(trimmed) &&
    ((WF_DECOMPOSE_START_LATIN_RE.test(folded) && WF_DECOMPOSE_OBJECT_LATIN_RE.test(folded)) ||
      (WF_DECOMPOSE_START_AR_RE.test(trimmed) && WF_DECOMPOSE_OBJECT_AR_RE.test(trimmed)))
  ) {
    return 'decompose_task';
  }

  // 4. Batch chapter flashcards (verb must directly govern plural flashcards + topic cue;
  //    NEVER hijack explicit task/reminder/exam/session/subject/chapter commands that merely mention "flashcards"!)
  if (
    !SINGLE_CARD_SEP_RE.test(trimmed) &&
    !WF_FLASHCARDS_NON_ENTITY_LATIN_RE.test(folded) &&
    !WF_FLASHCARDS_NON_ENTITY_AR_RE.test(trimmed) &&
    (WF_FLASHCARDS_CMD_LATIN_RE.test(folded) || WF_FLASHCARDS_CMD_AR_RE.test(trimmed)) &&
    (WF_FLASHCARDS_TOPIC_LATIN_RE.test(folded) || WF_FLASHCARDS_TOPIC_AR_RE.test(trimmed))
  ) {
    return 'chapter_flashcards';
  }

  // 5. Interactive weak-spot / self-test practice drill
  if (WF_WEAK_QUIZ_LATIN_RE.test(folded) || WF_WEAK_QUIZ_AR_RE.test(trimmed)) {
    if (
      !hasExplicitScope ||
      WF_WEAK_SPOT_EXPLICIT_LATIN_RE.test(folded) ||
      WF_WEAK_SPOT_EXPLICIT_AR_RE.test(trimmed)
    ) {
      return 'weak_chapter_quiz';
    }
  }

  return null;
}

/**
 * Automatic zero-mode router for Student AI Assistant chat prompts.
 * Understands every user prompt without requiring manual "Search only" / "AI Tutor" toggles.
 */
export function routeStudentChatIntent(
  question: string,
  options: { readonly hasExplicitScope?: boolean; readonly fallbackLanguage?: ResolvedTutorLanguage } = {},
): StudentChatRouteDecision {
  const trimmed = question.trim();
  const language = detectPromptLanguage(trimmed, options.fallbackLanguage ?? 'en');
  const folded = foldLatin(trimmed);
  const hasExplicitScope = options.hasExplicitScope === true;

  // GetStudy Conversational Core v6 (PR 1):
  // Obvious self-profile queries and pure anchored greetings route locally independent of
  // any retained PDF chip in the composer, while still refusing to hijack document-referential
  // prompts (e.g. "What does this PDF say about me?").
  const mentionsDocumentRef =
    isDocumentReferentialWithoutScope(trimmed) ||
    WORKSPACE_READ_DOC_GUARD_RE.test(folded) ||
    WORKSPACE_READ_DOC_GUARD_RE.test(trimmed);

  if (
    !mentionsDocumentRef &&
    trimmed.length <= 120 &&
    (PROFILE_SELF_QUERY_LATIN_RE.test(folded) || PROFILE_SELF_QUERY_AR_RE.test(trimmed))
  ) {
    return {
      intent: 'profile_self_query',
      language,
      reason: 'local_account_profile_query',
    };
  }

  if (
    !mentionsDocumentRef &&
    trimmed.length <= 80 &&
    (GREETING_RE.test(folded) || GREETING_RE.test(trimmed))
  ) {
    return {
      intent: 'greeting',
      language,
      reason: 'conversational_greeting',
    };
  }

  // Multi-step chat-driven workflows (evaluated before single workspace_action; blocked on negations/hypotheticals)
  const isPedagogicalFalseAction =
    PEDAGOGICAL_FALSE_ACTION_RE.test(folded) || PEDAGOGICAL_FALSE_ACTION_AR_RE.test(trimmed);

  const workflowKind = isPedagogicalFalseAction
    ? null
    : matchWorkspaceWorkflow(folded, trimmed, hasExplicitScope);
  if (workflowKind) {
    return {
      intent: 'workspace_workflow',
      language,
      workflowKind,
      reason: `chat_workflow_${workflowKind}`,
    };
  }

  // Subject & Chapter single-proposal commands
  if (
    !isPedagogicalFalseAction &&
    !CHAPTER_STUDY_FALSE_ACTION_RE.test(folded) &&
    (SUBJECT_CHAPTER_ACTION_LATIN_RE.test(folded) || SUBJECT_CHAPTER_ACTION_AR_RE.test(trimmed))
  ) {
    return {
      intent: 'workspace_action',
      language,
      reason: 'natural_language_curriculum_proposal',
    };
  }

  // Core workspace writes/proposals: require both an action verb AND a workspace entity,
  // OR a natural declarative scheduling statement:
  // - obligations ("I need to finish...", "Je dois finir...") and dated tasks/assignments stay workspace_action;
  // - declarative calendar/exam mentions require an explicit clock time so vague mentions
  //   like "J'ai un DS de maths vendredi" flow to Proactive Study Coach instead of failing draft!
  const hasExplicitClockCue =
    /(?:\bat\s+\d{1,2}(?::\d{2}|\s*(?:am|pm))?|\b\d{1,2}\s*(?:am|pm|h\d{0,2}|:\d{2}))/i.test(folded) ||
    /(?:à\s+\d{1,2}(?::\d{2}|h\d{0,2})?|الساعة\s*\d{1,2})/iu.test(trimmed);

  const isCalendarOrExamObject =
    /\b(?:exam|examen|ds|midterm|partiel|controle|session|seance|creneau|class|cours|devoir\s+surveille)\b|امتحان|حصة|جلسة|فرض/iu.test(
      folded,
    ) || /امتحان|حصة|جلسة|فرض/u.test(trimmed);

  const isTaskOrAssignmentObject =
    /\b(?:task|tasks|todo|to-do|assignment|homework|deadline|tache|taches|devoir|devoirs)\b|مهمة|واجب/iu.test(
      folded,
    ) || /مهمة|واجب/u.test(trimmed);

  const hasDeclarativeDateOrTime =
    DECLARATIVE_SCHEDULE_TIME_LATIN_RE.test(folded) || DECLARATIVE_SCHEDULE_TIME_AR_RE.test(trimmed);
  const hasDeclarativeLead =
    DECLARATIVE_SCHEDULE_LEAD_LATIN_RE.test(folded) || DECLARATIVE_SCHEDULE_LEAD_AR_RE.test(trimmed);

  const isDeclarativeScheduleStatement =
    !trimmed.endsWith('?') &&
    !trimmed.endsWith('؟') &&
    !INTERROGATIVE_LEAD_LATIN_RE.test(folded) &&
    !INTERROGATIVE_LEAD_AR_RE.test(trimmed) &&
    hasDeclarativeDateOrTime &&
    (DECLARATIVE_OBLIGATION_LATIN_RE.test(folded) ||
      (hasDeclarativeLead &&
        ((isCalendarOrExamObject && hasExplicitClockCue) ||
          (!isCalendarOrExamObject && isTaskOrAssignmentObject))));

  if (
    !isPedagogicalFalseAction &&
    (isDeclarativeScheduleStatement ||
      ((WORKSPACE_ACTION_VERB_RE.test(folded) || WORKSPACE_ACTION_VERB_RE.test(trimmed)) &&
        (WORKSPACE_ACTION_OBJECT_RE.test(folded) || WORKSPACE_ACTION_OBJECT_RE.test(trimmed))))
  ) {
    return {
      intent: 'workspace_action',
      language,
      reason: isDeclarativeScheduleStatement
        ? 'natural_language_declarative_schedule_proposal'
        : 'natural_language_workspace_proposal',
    };
  }

  // Live read-only library documents inventory query ("can you see my available documents?", "like from my library")
  const blockedFromDocumentsRead =
    WORKSPACE_READ_PEDAGOGICAL_BLOCK_LATIN_RE.test(folded) ||
    WORKSPACE_READ_PEDAGOGICAL_BLOCK_AR_RE.test(trimmed) ||
    WORKSPACE_READ_TUTOR_HELP_GUARD_RE.test(folded) ||
    WORKSPACE_READ_DOCUMENTS_CONTENT_GUARD_RE.test(folded) ||
    WORKSPACE_READ_DOCUMENTS_CONTENT_GUARD_RE.test(trimmed);

  if (
    !blockedFromDocumentsRead &&
    (WORKSPACE_READ_DOCUMENTS_LATIN_RE.test(folded) || WORKSPACE_READ_DOCUMENTS_AR_RE.test(trimmed))
  ) {
    return {
      intent: 'workspace_read',
      language,
      workspaceReadKind: 'documents',
      reason: 'live_workspace_documents_query',
    };
  }

  // Live read-only workspace queries (exams, tasks, schedule) — allow even when a PDF chip is
  // attached in the composer, while ALWAYS refusing to hijack document-referential or pedagogical
  // tutoring prompts (e.g. "Explain Gauss for my next exam", "Help me solve my homework",
  // "What are my tasks in this PDF?").
  const blockedFromWorkspaceRead =
    WORKSPACE_READ_PEDAGOGICAL_BLOCK_LATIN_RE.test(folded) ||
    WORKSPACE_READ_PEDAGOGICAL_BLOCK_AR_RE.test(trimmed) ||
    isDocumentReferentialWithoutScope(trimmed) ||
    WORKSPACE_READ_DOC_GUARD_RE.test(folded) ||
    WORKSPACE_READ_DOC_GUARD_RE.test(trimmed) ||
    WORKSPACE_READ_TUTOR_HELP_GUARD_RE.test(folded);

  if (!blockedFromWorkspaceRead) {
    if (WORKSPACE_READ_EXAMS_RE.test(folded) || WORKSPACE_READ_EXAMS_RE.test(trimmed)) {
      return {
        intent: 'workspace_read',
        language,
        workspaceReadKind: 'exams',
        reason: 'live_workspace_exams_query',
      };
    }
    if (WORKSPACE_READ_TASKS_RE.test(folded) || WORKSPACE_READ_TASKS_RE.test(trimmed)) {
      return {
        intent: 'workspace_read',
        language,
        workspaceReadKind: 'tasks',
        reason: 'live_workspace_tasks_query',
      };
    }
    if (WORKSPACE_READ_SCHEDULE_RE.test(folded) || WORKSPACE_READ_SCHEDULE_RE.test(trimmed)) {
      return {
        intent: 'workspace_read',
        language,
        workspaceReadKind: 'schedule',
        reason: 'live_workspace_schedule_query',
      };
    }
  }

  // Pure literal page/exercise locator queries
  if (PASSAGE_LOOKUP_RE.test(folded) || PASSAGE_LOOKUP_RE.test(trimmed)) {
    return {
      intent: 'passage_lookup',
      language,
      reason: 'explicit_passage_locator',
    };
  }

  return {
    intent: 'course_tutor',
    language,
    suggestedSkill: inferSuggestedSkillFromPrompt(trimmed),
    reason: hasExplicitScope ? 'scoped_course_tutor' : 'auto_course_tutor',
  };
}

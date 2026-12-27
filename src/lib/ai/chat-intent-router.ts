export type ResolvedTutorLanguage = 'fr' | 'en' | 'ar';

export type StudentChatIntent =
  | 'greeting'
  | 'workspace_read'
  | 'workspace_workflow'
  | 'workspace_action'
  | 'passage_lookup'
  | 'course_tutor';

export type WorkspaceReadKind = 'tasks' | 'schedule' | 'exams';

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
const EXPLICIT_EN_RE = /\b(?:in\s+english|en\s+anglais|english\s+please|answer\s+in\s+en|reponds?\s+en\s+en)\b|بالانجليز|بالإنجليزية/i;
const EXPLICIT_FR_RE = /\b(?:in\s+french|en\s+fran[cç]ais|french\s+please|reponds?\s+en\s+fr|bel\s+fran[cç]ais)\b|بالفرنسي/i;
const EXPLICIT_AR_RE = /\b(?:in\s+arabic|en\s+arabe|arabic\s+please|bel\s+arbi|bil\s+arbi|b\s+el\s+arbi)\b|بالعربي/i;

const FRENCH_DIACRITIC_RE = /[àâäéèêëîïôöùûüçœæ«»]/i;
const FRENCH_WORD_RE =
  /\b(?:bonjour|bonsoir|salut|coucou|merci|explique|expliquer|montre|calcule|calculer|comment|pourquoi|quels?|quelles?|qu['’]est|est-ce|dans|avec|pour|mes|mon|ma|taches?|devoirs?|seances?|examens?|cours|exercice|chapitre|matiere|demain|aujourd['’]hui|semaine|stp|svp|peux-tu|pouvez-vous|fais|ajoute|planifie|cree|verifie|decoupe|planning)\b/gi;
const ENGLISH_WORD_RE =
  /\b(?:hello|hey|hi|thanks|thank|please|explain|show|solve|calculate|derive|prove|check|what|why|how|where|when|which|my|tasks?|todos?|assignments?|deadlines?|schedule|calendar|classes?|exams?|midterm|tomorrow|today|week|help|can\s+you|could\s+you|add|create|make|schedule|flashcards?|hints?|steps?|intuitively|subject|chapter|quiz)\b/gi;
const DARIJA_ARABIC_CUES_RE =
  /\b(?:aslema|marhba|ahla|salam|chnowa|chneya|chnouwa|kifech|fasarli|fasserli|fassarli|jawebni|a3tini|3andi|ghodwa|3lech|alech|houni|derja|darija|nesta3mlou|kif\s*ma|famma|behi|yesser)\b/i;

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
 * Deterministically resolves the response language ('fr' | 'en' | 'ar') directly
 * from the student's prompt, honoring explicit language requests first.
 */
export function detectPromptLanguage(
  question: string,
  fallback: ResolvedTutorLanguage = 'en',
): ResolvedTutorLanguage {
  const trimmed = question.trim();
  if (!trimmed) return fallback;

  const folded = foldLatin(trimmed);
  if (EXPLICIT_EN_RE.test(folded) || EXPLICIT_EN_RE.test(trimmed)) return 'en';
  if (EXPLICIT_FR_RE.test(folded) || EXPLICIT_FR_RE.test(trimmed)) return 'fr';
  if (EXPLICIT_AR_RE.test(folded) || EXPLICIT_AR_RE.test(trimmed)) return 'ar';

  const arabicMatches = trimmed.match(ARABIC_CHAR_RE);
  if (arabicMatches && arabicMatches.length >= 2) {
    return 'ar';
  }
  if (DARIJA_ARABIC_CUES_RE.test(folded)) {
    return 'ar';
  }

  const frHits = (folded.match(FRENCH_WORD_RE)?.length ?? 0) + (FRENCH_DIACRITIC_RE.test(trimmed) ? 2 : 0);
  const enHits = folded.match(ENGLISH_WORD_RE)?.length ?? 0;

  if (frHits > enHits) return 'fr';
  if (enHits > frHits) return 'en';
  if (frHits > 0 && enHits === frHits) {
    return FRENCH_DIACRITIC_RE.test(trimmed) ? 'fr' : fallback;
  }
  return fallback;
}

const GREETING_RE =
  /^(?:hi|hello|hey|yo|sup|good\s+(?:morning|afternoon|evening)|bonjour|bonsoir|salut|coucou|salam|aslema|marhba|ahla|مرحبا|مرحباً|السلام\s+عليكم|اهلا|أهلا|هلا|help|aide|what\s+can\s+you\s+do|who\s+are\s+you|que\s+peux-tu\s+faire|comment\s+(?:tu\s+marches|ca\s+marche|\u00e7a\s+marche)|ماذا\s+يمكنك\s+ان\s+تفعل|كيف\s+تساعدني)[\s!?.،؟]*$/iu;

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

// Strictly start-anchored EN/FR/AR pedagogical false-action guards
const PEDAGOGICAL_FALSE_ACTION_RE =
  /^(?:explain|explique[rz]?|how\s+(?:does|do|to)|comment\s+(?:faire|fonctionne|resoudre|ordonnancer|planifier)|what\s+is|qu['’]est-ce\s+que|describe|define|compare|why\s+do|pourquoi|should\s+i|est-ce\s+que\s+je\s+dois)\b|\b(?:add\s+(?:a|an|one)\s+(?:step|term|example|line|vector|matrix)|create\s+(?:a|an)\s+(?:example|matrix|function|equation|counterexample)|make\s+(?:a|an)\s+(?:example|graph|table|proof|substitution)|make\s+[a-z]\s+the\s+subject\s+of|ajoute[rz]?\s+(?:un|une)\s+(?:exemple|etape|terme|ligne))\b/i;

const PEDAGOGICAL_FALSE_ACTION_AR_RE = /^(?:اشرح|فسر|فسّر|كيف|ما\s+هو|ما\s+هي|لماذا|هل\s+يجب)/u;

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

const WF_FLASHCARDS_VERB_LATIN_RE =
  /\b(?:create|make|generate|draft|build|give|add|cree[rz]?|fais|genere[rz]?|ajoute[rz]?|donne)\b/;
const WF_FLASHCARDS_VERB_AR_RE = /أنشئ|انشئ|اصنع|أضف|اضف|أعطني|اعطني/u;
const WF_FLASHCARDS_PLURAL_LATIN_RE =
  /\b(?:[2-9]\s+flashcards?|flashcards|des\s+(?:flashcards|cartes|fiches)|plusieurs\s+(?:flashcards|cartes))\b/;
const WF_FLASHCARDS_PLURAL_AR_RE = /بطاقات/u;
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
  /\b(?:my\s+(?:pending\s+|overdue\s+|today['’]?s?\s+|upcoming\s+)?(?:tasks?|todos?|to-dos?|assignments?|deadlines?|homework)|what\s+(?:tasks?|assignments?|homework)\s+(?:do\s+i\s+have|are\s+due)|mes\s+(?:taches?|devoirs?)|quelles?\s+sont\s+mes\s+(?:taches?|devoirs?)|a\s+faire\s+(?:aujourd['’]?hui|cette\s+semaine|demain))\b|مهامي|واجباتي/iu;

const WORKSPACE_READ_SCHEDULE_RE =
  /\b(?:my\s+(?:schedule|calendar|timetable|classes?|sessions?)|what\s+(?:classes?|sessions?)\s+do\s+i\s+have|mon\s+(?:emploi\s+du\s+temps|calendrier|planning|horaire)|mes\s+(?:seances?|cours)\s+(?:aujourd['’]?hui|demain|cette\s+semaine)|qu['’]est-ce\s+que\s+j['’]ai\s+(?:aujourd['’]?hui|demain))\b|جدولي|حصصي/iu;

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

  // 4. Batch chapter flashcards (explicit creation verb + plural cue + topic cue, no single-card separator)
  if (
    !SINGLE_CARD_SEP_RE.test(trimmed) &&
    (WF_FLASHCARDS_VERB_LATIN_RE.test(folded) || WF_FLASHCARDS_VERB_AR_RE.test(trimmed)) &&
    (WF_FLASHCARDS_PLURAL_LATIN_RE.test(folded) || WF_FLASHCARDS_PLURAL_AR_RE.test(trimmed)) &&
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

  if (!hasExplicitScope && trimmed.length <= 80 && (GREETING_RE.test(folded) || GREETING_RE.test(trimmed))) {
    return {
      intent: 'greeting',
      language,
      reason: 'conversational_greeting',
    };
  }

  // Multi-step chat-driven workflows (evaluated before single workspace_action)
  const workflowKind = matchWorkspaceWorkflow(folded, trimmed, hasExplicitScope);
  if (workflowKind) {
    return {
      intent: 'workspace_workflow',
      language,
      workflowKind,
      reason: `chat_workflow_${workflowKind}`,
    };
  }

  const isPedagogicalFalseAction =
    PEDAGOGICAL_FALSE_ACTION_RE.test(folded) || PEDAGOGICAL_FALSE_ACTION_AR_RE.test(trimmed);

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

  // Live read-only workspace queries (exams, tasks, schedule) — only when not explicitly
  // scoped to a specific uploaded PDF/chapter.
  if (!hasExplicitScope) {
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

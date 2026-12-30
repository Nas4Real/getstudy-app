/**
 * GetStudy Conversational Core v6 (PR 1) — Structured Multilingual Conversation Context Resolver
 * & Server-Owned Working Set + Focus Metadata Types (F04 / F05 / v6 PR 1).
 *
 * Pure zero-dependency leaf module (browser- and Node-safe).
 *
 * Separates:
 *   - Available resources (composer chip / server working set documents)
 *   - Explicit attach/detach user events (`workingSetAction = 'attach' | 'detach'`) vs retained `'inherit'`
 *   - Immediate conversational focus of the last completed exchange (`lastFocusDomain`)
 *   - Active learning topic reference (`activeTopicRef`)
 *
 * Resolves all conversational patterns cleanly across FR / EN / AR / Darija:
 *   1. `continuation`: "Explique mieux", "Et pourquoi ?", "Explain more", "اشرح أكثر" -> inherit doc/chapter + per-doc pages.
 *   2. `practice`: "Donne-moi des exercices", "Quiz sur cette page", "أعطني تمارين" -> inherit doc/chapter + per-doc pages + practice cue.
 *   3. `page_shift`: "Et la page 2 ?", "Explique les pages 2-3", "الصفحة 3" -> inherit doc/chapter + update per-doc pages.
 *   4. `cross_topic_comparison`: "Compare ça avec Python", "Différence avec Java ?" -> retain course working set + allow general comparison section.
 *   5. `explicit_detach_general`: "Hors cours, explique les réseaux", "Without my PDF", "خارج الدرس" -> detach working set -> General Tutor Mode.
 *   6. `profile_or_workspace`: "Est-ce que tu me connais ?", "Quelles sont mes tâches ?" -> deterministic local path (no PDF overwrite).
 *   7. `mixed_intent`: "Salut, explique la page 2" -> cleanly resolves primary actionable course/page intent.
 *   8. `topic_shift`: Retained chip is "Chapitre 6 Les chaines de caracteres", student asks "j'ai pas compris les pointeurs" -> release sticky lock so auto-discovery/general tutoring serves the real topic.
 *   9. `ambiguous_followup_clarify`: Last completed turn was local `calendar`/`tasks`/`exams` and student says "pas compris" with a retained PDF chip -> clarify concisely instead of silently jumping back to the PDF!
 */

import {
  isAnaphoricDocumentOrPageFollowUp,
  isAnaphoricPageReference,
  parsePageReference,
  type PageReferenceParseResult,
} from './page-reference.ts';

export type WorkingSetScopeKind = 'none' | 'document' | 'chapter' | 'multi_document';
export type WorkingSetAction = 'attach' | 'detach' | 'inherit';

export type ConversationFocusDomain =
  | 'none'
  | 'course'
  | 'general'
  | 'calendar'
  | 'tasks'
  | 'exams'
  | 'profile'
  | 'proposal'
  | 'workflow'
  | 'clarify';

export type ClarificationKind =
  | 'ambiguous_reference'
  | 'ambiguous_entity'
  | 'missing_required_argument';

export interface WorkingSetDocumentScope {
  readonly documentId: string;
  readonly title?: string | null;
  readonly version: string;
  readonly sha256: string;
  readonly pages: readonly number[] | null;
}

export interface ConversationWorkingSetSnapshot {
  readonly exists: boolean;
  readonly conversationId: string;
  readonly workingSetVersion: number;
  readonly scopeKind: WorkingSetScopeKind;
  readonly activeChapterId: string | null;
  readonly documents: readonly WorkingSetDocumentScope[];
  readonly privacyEpoch: number;
  readonly invalidated: boolean;
  readonly lastTurnId?: string | null;
  readonly lastFocusDomain?: ConversationFocusDomain;
  readonly pendingClarificationKind?: ClarificationKind | null;
  readonly activeTopicRef?: string | null;
}

export interface ClientWorkingSetSummary {
  readonly version: number;
  readonly scopeKind: WorkingSetScopeKind;
  readonly activeChapterId?: string | null;
  readonly documents: readonly {
    readonly documentId: string;
    readonly title?: string;
    readonly pages: readonly number[] | null;
  }[];
  readonly invalidated?: boolean;
  readonly lastFocusDomain?: ConversationFocusDomain;
  readonly pendingClarificationKind?: ClarificationKind | null;
  readonly activeTopicRef?: string | null;
}

export type ConversationContextPattern =
  | 'explicit_attach'
  | 'explicit_detach_general'
  | 'page_shift'
  | 'practice'
  | 'continuation'
  | 'cross_topic_comparison'
  | 'profile_or_workspace'
  | 'mixed_intent'
  | 'topic_shift'
  | 'ambiguous_followup_clarify'
  | 'fresh_turn';

export interface ResolvedConversationContext {
  readonly pattern: ConversationContextPattern;
  readonly effectiveAction: WorkingSetAction;
  readonly inheritedFromWorkingSet: boolean;
  readonly effectiveDocumentId?: string;
  readonly effectiveChapterId?: string;
  readonly effectiveMultiDocumentIds?: readonly string[];
  readonly effectivePages?: readonly number[];
  readonly perDocumentPages?: Readonly<Record<string, readonly number[] | null>>;
  readonly availableDocumentId?: string;
  readonly availableDocumentTitle?: string;
  readonly clarificationKind?: ClarificationKind;
  readonly allowGeneralComparison: boolean;
  readonly forceGeneralDetach: boolean;
  readonly preferPracticeCue: boolean;
  readonly isDocumentOrientationOverview?: boolean;
  readonly pageParse: PageReferenceParseResult;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VALID_FOCUS_DOMAINS: ReadonlySet<string> = new Set<ConversationFocusDomain>([
  'none',
  'course',
  'general',
  'calendar',
  'tasks',
  'exams',
  'profile',
  'proposal',
  'workflow',
  'clarify',
]);

const VALID_CLARIFICATION_KINDS: ReadonlySet<string> = new Set<ClarificationKind>([
  'ambiguous_reference',
  'ambiguous_entity',
  'missing_required_argument',
]);

function foldLatin(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// Pattern 5: Explicit detach / general ("Hors cours", "sans le PDF", "without my course", "changeons de sujet", "خارج الدرس")
const EXPLICIT_DETACH_LATIN_RE =
  /(?<![\p{L}\p{N}_])(?:hors\s+(?:du\s+)?cours|sans\s+(?:le\s+|mon\s+)?(?:cours|pdf|document|fichier|chapitre)|en\s+dehors\s+du\s+cours|changeons\s+de\s+sujet|autre\s+sujet|nouveau\s+sujet|without\s+(?:my\s+|the\s+)?(?:course|pdf|document|notes|chapter)|outside\s+(?:my\s+|the\s+)?(?:course|pdf|notes)|switch\s+topics?|new\s+topic|forget\s+(?:the\s+|this\s+)?(?:pdf|document|course)|ignore\s+(?:the\s+|this\s+)?(?:pdf|document|course)|generally\s+speaking\s+without|bar[ae]\s+(?:el\s+|l)?cours)(?![\p{L}\p{N}_])/iu;

const EXPLICIT_DETACH_AR_RE =
  /(?:خارج\s+(?:ال)?درس|بدون\s+(?:ال)?(?:ملف|درس|كتاب|وثيقة)|بشكل\s+عام\s+بدون|نغير\s+الموضوع|موضوع\s+آخر|موضوع\s+جديد)/u;

// Pattern 2: Practice / exercises / quiz follow-up
const PRACTICE_FOLLOWUP_LATIN_RE =
  /(?<![\p{L}\p{N}_])(?:exercices?(?:\s+d['’]?\s*entrainement|\s+pratiques?|\s+d['’]?\s*application)?|practice(?:\s+(?:problems?|questions?|exercises?))?|entrainement|quiz|qcm|drill|teste[rz]?[\s-]moi|test\s+me|interroge[\s-]moi|exos?)(?![\p{L}\p{N}_])/iu;

const PRACTICE_FOLLOWUP_AR_RE =
  /(?:تمارين(?:\s+تطبيقية|\s+للتدريب)?|تمرين\s+تطبيقي|اختبرني|كويز|أسئلة\s+تدريبية|اسئلة\s+تدريبية)/u;

// Pattern 4: Cross-topic comparison ("Compare ça avec Python", "différence avec Java")
const COMPARISON_LATIN_RE =
  /(?<![\p{L}\p{N}_])(?:compare[rz]?\s+(?:ca|cela|ceci|this|it|les?\s+\w+)\s+(?:avec|a|with|to)|quelle\s+(?:est\s+la\s+)?difference\s+(?:avec|entre)|what\s+is\s+the\s+difference\s+(?:with|between)|how\s+does\s+(?:this|it)\s+compare\s+(?:to|with)|par\s+rapport\s+a\s+(?:python|java|javascript|typescript|c\+\+|rust|go)|compared\s+to\s+(?:python|java|javascript|typescript|c\+\+|rust|go)|vs\.?\s+(?:python|java|javascript|typescript|c\+\+|rust|go))(?![\p{L}\p{N}_])/iu;

const COMPARISON_AR_RE = /(?:قارن\s+(?:هذا|ذلك)\s+مع|ما\s+(?:هو\s+)?الفرق\s+(?:بين|مع))/u;

// Pattern 1: Short / explicit continuation ("Explique mieux", "Et pourquoi ?", "Je n'ai pas compris", "Donne un exemple", "oui", "ok")
const CONTINUATION_LATIN_RE =
  /^(?:(?:et\s+)?pourquoi\b|(?:et\s+)?comment\b|explique(?:[\s-]moi)?\s+(?:mieux|plus\s+simplement|autrement|encore|ca|cela|en\s+detail)|reexplique|pas\s+compris\b|je\s+n['’]?(?:ai\s+)?(?:toujours\s+)?pas\s+compris|j['’]?ai\s+(?:toujours\s+)?pas\s+compris|donne(?:[\s-]moi)?\s+(?:un\s+(?:autre\s+)?exemple|plus\s+de\s+details|un\s+indice|la\s+suite)|continue[rz]?|la\s+suite|plus\s+simple|plus\s+court|en\s+bref|resume(?:[\s-]le|[\s-]ca)?|why\b|how\s+so\b|explain\s+(?:better|more|again|simply|that|this)|i\s+(?:still\s+)?don['’]?t\s+understand|didn['’]?t\s+understand|give\s+me\s+(?:an(?:other)?\s+example|a\s+hint|more\s+details)|go\s+on|go\s+ahead|continue\b|simpler\b|shorter\b|fasserli\s+(?:akther|belgda)|ma\s+fhemtech|mafhemtch|zid\s+(?:fasser|exemple)|3lach\b|(?:oui|ouais|ok|okay|d['’]?accord|vas[\s-]y|yes|yeah|yep|sure|ey|iyeh)[\s!.,]*$)/iu;

const CONTINUATION_AR_RE =
  /^(?:لماذا|علاش|كيف|اشرح\s+(?:أكثر|اكثر|ببساطة|مجددا|مجدداً)|ما\s+فهمتش|لم\s+أفهم|اعطني\s+(?:مثال|تلميح)|أعطني\s+(?:مثال|تلميح)|واصل|أكمل|اكمل|باختصار|(?:نعم|أوكي|حسنا|حسناً|ايه|اي)[\s!.,]*$)/u;

const BARE_AFFIRMATION_LATIN_RE =
  /^(?:oui|ouais|ok|okay|d['’]?accord|vas[\s-]y|yes|yeah|yep|sure|ey|iyeh)[\s!.,]*$/iu;

const BARE_AFFIRMATION_AR_RE = /^(?:نعم|أوكي|حسنا|حسناً|ايه|اي)[\s!.,]*$/u;

// Strict short vague follow-up (no named topic, e.g. "pas compris", "pas compris ce cours", "pourquoi ?", "what?", "ma fhemtech", "لم أفهم")
const SHORT_VAGUE_FOLLOWUP_LATIN_RE =
  /^(?:(?:(?:j['’]?ai\s+|je\s+n['’]?ai\s+)?(?:toujours\s+)?pas\s+compris|comprends?\s+pas|i\s+(?:still\s+)?don['’]?t\s+understand|didn['’]?t\s+(?:understand|get))(?:\s+(?:(?:it|that|ca|cela)|(?:ce|cet|cette|le|la|mon|ma|this|the|my)\s+(?:c?ours|chapitre|pdf|doc(?:ument)?|fichier|course|chapter)))?|(?:et\s+)?pourquoi|comment\s+ca|quoi|hein|c['’]?est[\s-]a[\s-]dire|what\s+do\s+you\s+mean|what|why|huh|ma\s*fhemt(?:e?ch|ch)|mafhemtch|kifech|3lach|chnowa)[\s?!.,]*$/iu;

const SHORT_VAGUE_FOLLOWUP_AR_RE =
  /^(?:لم\s+أفهم|ما\s+فهمتش|مفهمتش|مش\s+فاهم|لماذا|علاش|كيف|ماذا|يعني\s+إيه)[\s؟?!.,]*$/u;

// Explicit reference to an attached PDF / document / chapter / in-doc structural item (keeps course scope bound)
const EXPLICIT_DOC_SELF_REF_LATIN_RE =
  /\b(?:ce\s+(?:pdf|document|doc|fichier|cours|chapitre|poly|diapo)|le\s+(?:pdf|document|fichier)|cette\s+(?:page|partie|section|diapo)|mon\s+(?:pdf|document|fichier|cours)|this\s+(?:pdf|document|doc|file|chapter|page|slide|course)|the\s+(?:pdf|document|file|page)|attached\s+(?:pdf|document|file)|dans\s+le\s+pdf)\b|^(?:explique(?:[\s-]moi)?|reexplique|explain|aide[\s-]moi\s+(?:avec|sur)|help\s+me\s+with)\s+(?:(?:mieux|better|plus\s+simplement)\s+)?(?:la\s+demonstration\b|la\s+preuve\b|le\s+theoreme\b|la\s+question\s+\d+|l['’]exercice\s+\d+|l['’]exemple\b|la\s+formule\b|the\s+proof\b|the\s+theorem\b|question\s+\d+|exercise\s+\d+)/iu;

const EXPLICIT_DOC_SELF_REF_AR_RE =
  /(?:هذا\s+(?:الملف|المستند|الدرس|الفصل)|هذه\s+الصفحة|في\s+الملف|اشرح\s+(?:البرهان|السؤال\s+\d+|التمرين\s+\d+|المثال))/u;

// Pattern 7: Greeting / smalltalk prefix mixed with a real course/page/practice request
const GREETING_PREFIX_LATIN_RE =
  /^(?:salut|bonjour|bonsoir|coucou|hello|hi|hey|yo|salam|asslema|marhaba)\b[,!.\s]+/iu;
const GREETING_PREFIX_AR_RE = /^(?:مرحبا|مرحباً|أهلا|أهلاً|السلام\s+عليكم|سلام)[،,!.\s]+/u;

// Generic academic/structural & continuation stopwords excluded from topic-shift overlap comparisons
const TOPIC_STOPWORDS = new Set([
  'chapitre', 'chapter', 'cours', 'course', 'partie', 'part', 'section', 'module', 'td', 'tp',
  'pdf', 'doc', 'document', 'fichier', 'file', 'notes', 'support', 'poly', 'polycopie', 'diapo',
  'slides', 'page', 'pages', 'lecon', 'lesson', 'introduction', 'intro', 'resume', 'summary',
  'explique', 'expliquer', 'explain', 'reexplique', 'reexpliquer', 'compris', 'comprends', 'understand',
  'donne', 'give', 'montre', 'show', 'aide', 'help', 'comment', 'pourquoi', 'quoi', 'quel', 'quelle',
  'quels', 'quelles', 'avec', 'sans', 'dans', 'pour', 'mais', 'donc', 'alors', 'aussi', 'plus', 'moins',
  'tres', 'bien', 'tout', 'tous', 'toute', 'toutes', 'cette', 'cela', 'ceci', 'etre', 'avoir',
  'faire', 'peux', 'peut', 'veut', 'veux', 'faut', 'savoir', 'dire', 'voir', 'aller', 'venir',
  'what', 'when', 'where', 'which', 'about', 'from', 'that', 'this', 'these', 'those', 'have',
  'does', 'dont', 'didnt', 'still', 'just', 'only', 'simple', 'simply', 'simpler', 'brief', 'briefly',
  'short', 'shorter', 'court', 'bref', 'detail', 'details', 'detailed', 'mieux', 'better', 'more',
  'again', 'encore', 'autrement', 'suite', 'continue', 'continuer', 'toujours', 'indice', 'hint', 'ahead',
  'another', 'other', 'please', 'merci', 'thanks', 'bonjour', 'salut', 'hello', 'pratique',
  'annee', 'genie', 'licence', 'master', 'prepa', 'exercice', 'exercices', 'exemple', 'exemples',
  'example', 'examples', 'fasserli', 'fassarli', 'fasarli', 'fasser', 'akther', 'belgda', 'fhemtech',
  'mafhemtch', '3lach', 'alech', 'chnowa', 'kifech',
  'اشرح', 'اكثر', 'أكثر', 'ببساطة', 'مجددا', 'مجدداً', 'لماذا', 'علاش', 'كيف', 'مثال', 'تلميح',
  'واصل', 'اكمل', 'أكمل', 'باختصار', 'اعطني', 'أعطني', 'فهمتش', 'افهم', 'أفهم',
]);

function extractTopicTokens(text: string): string[] {
  const folded = foldLatin(text);
  const rawTokens = folded.match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (/^\d+$/.test(tok)) continue;
    if (TOPIC_STOPWORDS.has(tok)) continue;
    if (!tokens.includes(tok)) tokens.push(tok);
  }
  return tokens;
}

function hasTopicOverlap(queryTokens: readonly string[], titleTokens: readonly string[]): boolean {
  for (const q of queryTokens) {
    for (const t of titleTokens) {
      if (q === t) return true;
      // Prefix stem match (>= 5 chars, e.g. "pointeur" <-> "pointeurs", "chaine" <-> "chaines")
      const minLen = Math.min(q.length, t.length);
      if (minLen >= 5 && (q.startsWith(t.slice(0, minLen)) || t.startsWith(q.slice(0, minLen)))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Detects whether a prompt on a retained single-document chip introduces a clearly distinct
 * topic (e.g. sticky chip is "Chapitre 6 Les chaines de caracteres" while student asks
 * "j'ai pas compris les pointeurs").
 */
export function isDistinctTopicFromAvailableDoc(
  question: string,
  availableDocTitle: string | null | undefined,
): boolean {
  if (!availableDocTitle || availableDocTitle.trim().length === 0) return false;
  const titleTokens = extractTopicTokens(availableDocTitle);
  if (titleTokens.length === 0) return false;
  const queryTokens = extractTopicTokens(question);
  if (queryTokens.length === 0) return false;
  return !hasTopicOverlap(queryTokens, titleTokens);
}

export function isShortVagueFollowUp(question: string): boolean {
  const trimmed = question.trim();
  if (!trimmed || trimmed.length > 64) return false;
  const folded = foldLatin(trimmed);
  return SHORT_VAGUE_FOLLOWUP_LATIN_RE.test(folded) || SHORT_VAGUE_FOLLOWUP_AR_RE.test(trimmed);
}

export function parseWorkingSetRpcSnapshot(
  raw: unknown,
  fallbackConversationId: string,
): ConversationWorkingSetSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.ok !== true) return null;

  const scopeKind =
    obj.scopeKind === 'none' ||
    obj.scopeKind === 'document' ||
    obj.scopeKind === 'chapter' ||
    obj.scopeKind === 'multi_document'
      ? obj.scopeKind
      : 'none';
  const workingSetVersion =
    typeof obj.workingSetVersion === 'number' &&
    Number.isSafeInteger(obj.workingSetVersion) &&
    obj.workingSetVersion >= 0
      ? obj.workingSetVersion
      : 0;
  const privacyEpoch =
    typeof obj.privacyEpoch === 'number' &&
    Number.isSafeInteger(obj.privacyEpoch) &&
    obj.privacyEpoch >= 0
      ? obj.privacyEpoch
      : 0;
  const activeChapterId =
    typeof obj.activeChapterId === 'string' && UUID_RE.test(obj.activeChapterId)
      ? obj.activeChapterId
      : null;

  const rawDocs = Array.isArray(obj.documents) ? obj.documents : [];
  const documents: WorkingSetDocumentScope[] = [];
  for (const item of rawDocs) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const d = item as Record<string, unknown>;
    if (typeof d.documentId !== 'string' || !UUID_RE.test(d.documentId)) continue;
    const rawPages = Array.isArray(d.pages)
      ? d.pages.filter((p): p is number => typeof p === 'number' && Number.isInteger(p) && p >= 1 && p <= 500)
      : null;
    documents.push({
      documentId: d.documentId,
      ...(typeof d.title === 'string' && d.title.trim().length > 0 ? { title: d.title.trim() } : {}),
      version: typeof d.version === 'string' ? d.version : '',
      sha256: typeof d.sha256 === 'string' ? d.sha256 : '',
      pages: rawPages && rawPages.length > 0 ? rawPages : null,
    });
  }

  const lastTurnId =
    typeof obj.lastTurnId === 'string' && UUID_RE.test(obj.lastTurnId) ? obj.lastTurnId : null;
  const lastFocusDomain =
    typeof obj.lastFocusDomain === 'string' && VALID_FOCUS_DOMAINS.has(obj.lastFocusDomain)
      ? (obj.lastFocusDomain as ConversationFocusDomain)
      : 'none';
  const pendingClarificationKind =
    typeof obj.pendingClarificationKind === 'string' &&
    VALID_CLARIFICATION_KINDS.has(obj.pendingClarificationKind)
      ? (obj.pendingClarificationKind as ClarificationKind)
      : null;
  const activeTopicRef =
    typeof obj.activeTopicRef === 'string' && obj.activeTopicRef.trim().length > 0
      ? obj.activeTopicRef.trim().slice(0, 120)
      : null;

  return {
    exists: obj.exists === true,
    conversationId: typeof obj.conversationId === 'string' ? obj.conversationId : fallbackConversationId,
    workingSetVersion,
    scopeKind,
    activeChapterId,
    documents,
    privacyEpoch,
    invalidated: obj.invalidated === true,
    lastTurnId,
    lastFocusDomain,
    pendingClarificationKind,
    activeTopicRef,
  };
}

export function toClientWorkingSetSummary(
  snapshot: ConversationWorkingSetSnapshot,
): ClientWorkingSetSummary {
  return {
    version: snapshot.workingSetVersion,
    scopeKind: snapshot.scopeKind,
    ...(snapshot.activeChapterId ? { activeChapterId: snapshot.activeChapterId } : {}),
    documents: snapshot.documents.map((d) => ({
      documentId: d.documentId,
      ...(d.title ? { title: d.title } : {}),
      pages: d.pages,
    })),
    ...(snapshot.invalidated ? { invalidated: true } : {}),
    ...(snapshot.lastFocusDomain && snapshot.lastFocusDomain !== 'none'
      ? { lastFocusDomain: snapshot.lastFocusDomain }
      : {}),
    ...(snapshot.pendingClarificationKind
      ? { pendingClarificationKind: snapshot.pendingClarificationKind }
      : {}),
    ...(snapshot.activeTopicRef ? { activeTopicRef: snapshot.activeTopicRef } : {}),
  };
}

export interface ResolveConversationContextInput {
  readonly question: string;
  readonly explicitDocumentId?: string;
  readonly explicitDocumentTitle?: string | null;
  readonly explicitChapterId?: string;
  readonly explicitAction?: WorkingSetAction;
  readonly workingSet?: ConversationWorkingSetSnapshot | null;
  readonly lastFocusDomain?: ConversationFocusDomain;
  readonly isLocalProfileOrWorkspaceIntent?: boolean;
}

const LOCAL_NON_COURSE_CLARIFY_FOCUS_DOMAINS: ReadonlySet<ConversationFocusDomain> = new Set([
  'calendar',
  'tasks',
  'exams',
  'profile',
  'proposal',
  'workflow',
  'clarify',
]);

/**
 * Deterministic structured conversation context resolver (v6 PR 1).
 * Never mutates external state; produces an unambiguous scope + focus + intent decision for the turn.
 */
export function resolveStructuredConversationContext(
  input: ResolveConversationContextInput,
): ResolvedConversationContext {
  const trimmed = input.question.trim();
  const folded = foldLatin(trimmed);
  const hasGreetingPrefix =
    GREETING_PREFIX_LATIN_RE.test(folded) || GREETING_PREFIX_AR_RE.test(trimmed);
  const strippedForCheck = folded.replace(GREETING_PREFIX_LATIN_RE, '').trim();
  const strippedAr = trimmed.replace(GREETING_PREFIX_AR_RE, '').trim();

  const pageParse = parsePageReference(trimmed);
  const hasExplicitAttachment = Boolean(input.explicitDocumentId || input.explicitChapterId);
  const ws = input.workingSet && input.workingSet.scopeKind !== 'none' ? input.workingSet : null;
  const effectiveFocusDomain: ConversationFocusDomain =
    input.lastFocusDomain ?? input.workingSet?.lastFocusDomain ?? 'none';

  const isExplicitDetachText =
    EXPLICIT_DETACH_LATIN_RE.test(folded) || EXPLICIT_DETACH_AR_RE.test(trimmed);
  const isPracticeText =
    PRACTICE_FOLLOWUP_LATIN_RE.test(folded) || PRACTICE_FOLLOWUP_AR_RE.test(trimmed);
  const isComparisonText =
    COMPARISON_LATIN_RE.test(folded) || COMPARISON_AR_RE.test(trimmed);
  const isExplicitDocSelfRef =
    EXPLICIT_DOC_SELF_REF_LATIN_RE.test(folded) || EXPLICIT_DOC_SELF_REF_AR_RE.test(trimmed);
  const isShortVague = isShortVagueFollowUp(trimmed);
  const isBareAffirmation =
    BARE_AFFIRMATION_LATIN_RE.test(strippedForCheck) || BARE_AFFIRMATION_AR_RE.test(strippedAr);
  const isContinuationText =
    CONTINUATION_LATIN_RE.test(strippedForCheck) ||
    CONTINUATION_AR_RE.test(strippedAr) ||
    isAnaphoricPageReference(trimmed) ||
    isAnaphoricDocumentOrPageFollowUp(trimmed);

  // Resolve available document metadata (from retained chip or server working set) without binding it yet.
  const availableDocId = input.explicitDocumentId ?? ws?.documents[0]?.documentId;
  const availableDocTitle =
    input.explicitDocumentTitle?.trim() ||
    (availableDocId
      ? ws?.documents.find((d) => d.documentId === availableDocId)?.title ?? ws?.documents[0]?.title ?? undefined
      : undefined);

  // 1. Local profile / workspace intent without explicit course page/doc ask
  if (input.isLocalProfileOrWorkspaceIntent && pageParse.kind !== 'pages' && !isExplicitDocSelfRef) {
    return {
      pattern: 'profile_or_workspace',
      effectiveAction: 'inherit',
      inheritedFromWorkingSet: false,
      ...(availableDocId ? { availableDocumentId: availableDocId } : {}),
      ...(availableDocTitle ? { availableDocumentTitle: availableDocTitle } : {}),
      allowGeneralComparison: false,
      forceGeneralDetach: false,
      preferPracticeCue: false,
      pageParse,
    };
  }

  // 2. Explicit detach action ALWAYS takes precedence over stale client scope, and explicit
  // "hors cours / without my course" text detaches when no new explicit attach event was sent.
  if (
    input.explicitAction === 'detach' ||
    (input.explicitAction !== 'attach' && isExplicitDetachText)
  ) {
    return {
      pattern: 'explicit_detach_general',
      effectiveAction: 'detach',
      inheritedFromWorkingSet: false,
      allowGeneralComparison: false,
      forceGeneralDetach: true,
      preferPracticeCue: false,
      pageParse,
    };
  }

  // 3a. Ambiguous short follow-up ("pas compris", "pourquoi ?", "what?", "oui", "ok", "ma fhemtech") right after
  // a local workspace/calendar/tasks/exams/profile/proposal/workflow/clarify turn — DO NOT silently jump back to a retained sticky PDF!
  if (
    LOCAL_NON_COURSE_CLARIFY_FOCUS_DOMAINS.has(effectiveFocusDomain) &&
    input.explicitAction !== 'attach' &&
    (isShortVague || isBareAffirmation) &&
    pageParse.kind !== 'pages' &&
    !isExplicitDocSelfRef
  ) {
    return {
      pattern: 'ambiguous_followup_clarify',
      effectiveAction: 'inherit',
      inheritedFromWorkingSet: false,
      ...(availableDocId ? { availableDocumentId: availableDocId } : {}),
      ...(availableDocTitle ? { availableDocumentTitle: availableDocTitle } : {}),
      clarificationKind: 'ambiguous_reference',
      allowGeneralComparison: false,
      forceGeneralDetach: false,
      preferPracticeCue: false,
      pageParse,
    };
  }

  // 3b. Follow-up ("Explique mieux", "Donne-moi un exemple", "pas compris", "pourquoi ?") right after
  // a General Tutor Mode turn (`lastFocusDomain === 'general'`) with a preserved PDF chip stays in
  // General Tutor Mode instead of silently jumping back into the preserved PDF!
  if (
    effectiveFocusDomain === 'general' &&
    input.explicitAction !== 'attach' &&
    (isShortVague || isContinuationText) &&
    pageParse.kind !== 'pages' &&
    !isExplicitDocSelfRef &&
    !isAnaphoricPageReference(trimmed) &&
    !isAnaphoricDocumentOrPageFollowUp(trimmed)
  ) {
    return {
      pattern: 'continuation',
      effectiveAction: 'inherit',
      inheritedFromWorkingSet: false,
      ...(availableDocId ? { availableDocumentId: availableDocId } : {}),
      ...(availableDocTitle ? { availableDocumentTitle: availableDocTitle } : {}),
      allowGeneralComparison: false,
      forceGeneralDetach: false,
      preferPracticeCue: isPracticeText,
      pageParse,
    };
  }

  // 4. Explicit new client attachment on THIS turn (`explicitAction === 'attach'` or legacy `undefined` with explicit scope)
  if (hasExplicitAttachment && input.explicitAction !== 'inherit') {
    const pagesFromQuery = pageParse.kind === 'pages' ? pageParse.pages : undefined;
    // If the user re-attached the SAME document that's already in the working set and used an anaphoric
    // page phrase ("cette page"), preserve the server working set's per-document pages!
    let inheritedSameDocPages: readonly number[] | undefined;
    if (
      !pagesFromQuery &&
      input.explicitDocumentId &&
      ws &&
      (isAnaphoricPageReference(trimmed) || isPracticeText || isContinuationText)
    ) {
      const matchingDoc = ws.documents.find((d) => d.documentId === input.explicitDocumentId);
      if (matchingDoc?.pages && matchingDoc.pages.length > 0) {
        inheritedSameDocPages = matchingDoc.pages;
      }
    }
    // v6 PR 3: On a newly attached PDF with a vague prompt ("pas compris", "explique", "help"),
    // orient cleanly from Page 1 / introduction instead of searching arbitrary keywords across the PDF!
    const isVagueNewDocOrientation =
      Boolean(input.explicitDocumentId) &&
      !pagesFromQuery &&
      !inheritedSameDocPages &&
      pageParse.kind === 'none' &&
      !isPracticeText &&
      !isComparisonText &&
      isShortVague;
    const effectivePages =
      pagesFromQuery ?? inheritedSameDocPages ?? (isVagueNewDocOrientation ? ([1] as const) : undefined);
    const perDocumentPages: Record<string, readonly number[] | null> = {};
    if (input.explicitDocumentId) {
      perDocumentPages[input.explicitDocumentId] = effectivePages ?? null;
    }
    return {
      pattern:
        hasGreetingPrefix && (Boolean(pagesFromQuery) || isPracticeText)
          ? 'mixed_intent'
          : 'explicit_attach',
      effectiveAction: 'attach',
      inheritedFromWorkingSet: Boolean(inheritedSameDocPages),
      ...(input.explicitDocumentId ? { effectiveDocumentId: input.explicitDocumentId } : {}),
      ...(input.explicitChapterId ? { effectiveChapterId: input.explicitChapterId } : {}),
      ...(effectivePages ? { effectivePages } : {}),
      ...(Object.keys(perDocumentPages).length > 0 ? { perDocumentPages } : {}),
      ...(isVagueNewDocOrientation ? { isDocumentOrientationOverview: true } : {}),
      allowGeneralComparison: isComparisonText,
      forceGeneralDetach: false,
      preferPracticeCue: isPracticeText,
      pageParse,
    };
  }

  // 5. Retained available chip (`explicitAction === 'inherit'` with explicitDocumentId/ChapterId)
  //    OR active server-owned working set.
  //    When `explicitAction === 'inherit'` and the server has an active working set, the server's
  //    authoritative document wins over any stale retained client `explicitDocumentId`!
  const effectiveAvailableChapterId =
    ws?.activeChapterId ?? (input.explicitAction === 'inherit' && ws ? undefined : input.explicitChapterId) ?? undefined;
  const isMultiDocWs = Boolean(
    ws &&
      ws.scopeKind === 'multi_document' &&
      ws.documents.length >= 2 &&
      (input.explicitAction === 'inherit' || !input.explicitDocumentId),
  );

  if (ws || hasExplicitAttachment) {
    const primaryDoc =
      (ws && input.explicitAction === 'inherit'
        ? ws.documents[0]
        : input.explicitDocumentId
          ? ws?.documents.find((d) => d.documentId === input.explicitDocumentId) ?? ws?.documents[0]
          : ws?.documents[0]) ?? null;
    const singleDocId =
      ws && input.explicitAction === 'inherit'
        ? primaryDoc?.documentId ?? input.explicitDocumentId
        : input.explicitDocumentId ?? primaryDoc?.documentId;
    const singleDocTitle =
      (singleDocId && primaryDoc?.documentId === singleDocId ? primaryDoc.title : undefined) ||
      input.explicitDocumentTitle?.trim() ||
      primaryDoc?.title ||
      undefined;

    const perDocumentPages: Record<string, readonly number[] | null> = {};
    if (ws) {
      for (const d of ws.documents) {
        perDocumentPages[d.documentId] = d.pages;
      }
    } else if (singleDocId) {
      perDocumentPages[singleDocId] = null;
    }

    const baseScope = isMultiDocWs && ws
      ? {
          effectiveMultiDocumentIds: ws.documents.map((d) => d.documentId),
          ...(ws.documents[0] ? { effectiveDocumentId: ws.documents[0].documentId } : {}),
        }
      : effectiveAvailableChapterId
        ? {
            effectiveChapterId: effectiveAvailableChapterId,
            ...(singleDocId ? { effectiveDocumentId: singleDocId } : {}),
          }
        : singleDocId
          ? { effectiveDocumentId: singleDocId }
          : {};

    // 5a. Page shift ("Et la page 2 ?", "Explique les pages 2-3") -> inherit doc/chapter, update pages!
    if (pageParse.kind === 'pages') {
      if (singleDocId) {
        perDocumentPages[singleDocId] = pageParse.pages;
      }
      return {
        pattern: hasGreetingPrefix ? 'mixed_intent' : 'page_shift',
        effectiveAction: 'inherit',
        inheritedFromWorkingSet: true,
        ...baseScope,
        effectivePages: pageParse.pages,
        perDocumentPages,
        allowGeneralComparison: isComparisonText,
        forceGeneralDetach: false,
        preferPracticeCue: isPracticeText,
        pageParse,
      };
    }

    // 5b. Practice follow-up ("Donne-moi des exercices pour cette page") -> inherit doc + per-doc pages!
    if (isPracticeText) {
      const activePages = primaryDoc?.pages ?? undefined;
      return {
        pattern: hasGreetingPrefix ? 'mixed_intent' : 'practice',
        effectiveAction: 'inherit',
        inheritedFromWorkingSet: true,
        ...baseScope,
        ...(activePages && activePages.length > 0 ? { effectivePages: activePages } : {}),
        perDocumentPages,
        allowGeneralComparison: false,
        forceGeneralDetach: false,
        preferPracticeCue: true,
        pageParse,
      };
    }

    // 5c. Cross-topic comparison ("Compare ça avec Python") -> retain course context + allow general comparison!
    if (isComparisonText) {
      const activePages = primaryDoc?.pages ?? undefined;
      return {
        pattern: 'cross_topic_comparison',
        effectiveAction: 'inherit',
        inheritedFromWorkingSet: true,
        ...baseScope,
        ...(activePages && activePages.length > 0 ? { effectivePages: activePages } : {}),
        perDocumentPages,
        allowGeneralComparison: true,
        forceGeneralDetach: false,
        preferPracticeCue: false,
        pageParse,
      };
    }

    // 5d. Topic shift check on a retained single-document chip:
    // If the student asks about a distinct named topic (zero overlap with the retained document's title)
    // and did NOT reference the document/page/course ("ce pdf", "cette page", "ce cours") and is NOT
    // asking a short generic continuation ("explique mieux", "pourquoi ?"), release the sticky lock so
    // server auto-discovery can select the right course PDF or route to General Tutor Mode!
    if (
      !isMultiDocWs &&
      !effectiveAvailableChapterId &&
      !isExplicitDocSelfRef &&
      !isShortVague &&
      !isBareAffirmation &&
      !isAnaphoricPageReference(trimmed) &&
      !isAnaphoricDocumentOrPageFollowUp(trimmed) &&
      singleDocId &&
      isDistinctTopicFromAvailableDoc(trimmed, singleDocTitle)
    ) {
      return {
        pattern: 'topic_shift',
        effectiveAction: 'inherit',
        inheritedFromWorkingSet: false,
        availableDocumentId: singleDocId,
        ...(singleDocTitle ? { availableDocumentTitle: singleDocTitle } : {}),
        allowGeneralComparison: false,
        forceGeneralDetach: false,
        preferPracticeCue: false,
        pageParse,
      };
    }

    // 5e. Continuation ("Explique mieux", "Et pourquoi ?", "cette page", "ce cours") -> inherit doc + per-doc pages!
    if (isContinuationText) {
      const activePages = primaryDoc?.pages ?? undefined;
      return {
        pattern: hasGreetingPrefix ? 'mixed_intent' : 'continuation',
        effectiveAction: 'inherit',
        inheritedFromWorkingSet: true,
        ...baseScope,
        ...(activePages && activePages.length > 0 ? { effectivePages: activePages } : {}),
        perDocumentPages,
        allowGeneralComparison: false,
        forceGeneralDetach: false,
        preferPracticeCue: false,
        pageParse,
      };
    }

    // 5f. Default inherit when a working set / retained chip is active and matches the topic (or multi-doc):
    // Inherit scope WITHOUT forcing stale page locks (omit perDocumentPages on fresh_turn).
    return {
      pattern: hasGreetingPrefix ? 'mixed_intent' : 'fresh_turn',
      effectiveAction: 'inherit',
      inheritedFromWorkingSet: true,
      ...baseScope,
      allowGeneralComparison: false,
      forceGeneralDetach: false,
      preferPracticeCue: false,
      pageParse,
    };
  }

  // 6. No explicit attachment and no active server working set
  return {
    pattern:
      hasGreetingPrefix && (pageParse.kind === 'pages' || isPracticeText)
        ? 'mixed_intent'
        : isPracticeText
          ? 'practice'
          : isComparisonText
            ? 'cross_topic_comparison'
            : 'fresh_turn',
    effectiveAction: input.explicitAction ?? 'inherit',
    inheritedFromWorkingSet: false,
    ...(pageParse.kind === 'pages' ? { effectivePages: pageParse.pages } : {}),
    allowGeneralComparison: isComparisonText,
    forceGeneralDetach: false,
    preferPracticeCue: isPracticeText,
    pageParse,
  };
}

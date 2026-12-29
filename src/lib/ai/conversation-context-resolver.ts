/**
 * GetStudy AI Core v5.1 (PR 2A) — Structured Multilingual Conversation Context Resolver
 * & Server-Owned Working Set Types (F04 / F05).
 *
 * Pure zero-dependency leaf module (browser- and Node-safe).
 *
 * Resolves all 7 conversational patterns cleanly across FR / EN / AR / Darija:
 *   1. `continuation`: "Explique mieux", "Et pourquoi ?", "Explain more", "اشرح أكثر" -> inherit doc/chapter + per-doc pages.
 *   2. `practice`: "Donne-moi des exercices", "Quiz sur cette page", "أعطني تمارين" -> inherit doc/chapter + per-doc pages + practice cue.
 *   3. `page_shift`: "Et la page 2 ?", "Explique les pages 2-3", "الصفحة 3" -> inherit doc/chapter + update per-doc pages.
 *   4. `cross_topic_comparison`: "Compare ça avec Python", "Différence avec Java ?" -> retain course working set + allow general comparison section.
 *   5. `explicit_detach_general`: "Hors cours, explique les réseaux", "Without my PDF", "خارج الدرس" -> detach working set for this turn -> General Tutor Mode.
 *   6. `profile_or_workspace`: "Est-ce que tu me connais ?", "Quelles sont mes tâches ?" -> deterministic local path (no PDF retrieval, no working-set overwrite).
 *   7. `mixed_intent`: "Salut, explique la page 2" / "Hi, check my tasks and explain page 2" -> cleanly resolves primary actionable course/page intent without spurious extra LLM calls.
 */

import {
  isAnaphoricDocumentOrPageFollowUp,
  isAnaphoricPageReference,
  parsePageReference,
  type PageReferenceParseResult,
} from './page-reference.ts';

export type WorkingSetScopeKind = 'none' | 'document' | 'chapter' | 'multi_document';
export type WorkingSetAction = 'attach' | 'detach' | 'inherit';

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
  readonly allowGeneralComparison: boolean;
  readonly forceGeneralDetach: boolean;
  readonly preferPracticeCue: boolean;
  readonly pageParse: PageReferenceParseResult;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function foldLatin(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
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

// Pattern 1: Short / explicit continuation ("Explique mieux", "Et pourquoi ?", "Je n'ai pas compris", "Donne un exemple")
const CONTINUATION_LATIN_RE =
  /^(?:(?:et\s+)?pourquoi\b|(?:et\s+)?comment\b|explique(?:[\s-]moi)?\s+(?:mieux|plus\s+simplement|autrement|encore|ca|cela|en\s+detail)|reexplique|je\s+n['’]?(?:ai\s+)?(?:toujours\s+)?pas\s+compris|j['’]?ai\s+(?:toujours\s+)?pas\s+compris|donne(?:[\s-]moi)?\s+(?:un\s+(?:autre\s+)?exemple|plus\s+de\s+details|un\s+indice|la\s+suite)|continue[rz]?|la\s+suite|plus\s+simple|plus\s+court|en\s+bref|resume(?:[\s-]le|[\s-]ca)?|why\b|how\s+so\b|explain\s+(?:better|more|again|simply|that|this)|i\s+(?:still\s+)?don['’]?t\s+understand|give\s+me\s+(?:an(?:other)?\s+example|a\s+hint|more\s+details)|go\s+on|continue\b|simpler\b|shorter\b|fasserli\s+(?:akther|belgda)|ma\s+fhemtech|zid\s+(?:fasser|exemple)|3lach\b)/iu;

const CONTINUATION_AR_RE =
  /^(?:لماذا|علاش|كيف|اشرح\s+(?:أكثر|اكثر|ببساطة|مجددا|مجدداً)|ما\s+فهمتش|لم\s+أفهم|اعطني\s+(?:مثال|تلميح)|أعطني\s+(?:مثال|تلميح)|واصل|أكمل|اكمل|باختصار)/u;

// Pattern 7: Greeting / smalltalk prefix mixed with a real course/page/practice request
const GREETING_PREFIX_LATIN_RE =
  /^(?:salut|bonjour|bonsoir|coucou|hello|hi|hey|yo|salam|asslema|marhaba)\b[,!.\s]+/iu;
const GREETING_PREFIX_AR_RE = /^(?:مرحبا|مرحباً|أهلا|أهلاً|السلام\s+عليكم|سلام)[،,!.\s]+/u;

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
    typeof obj.workingSetVersion === 'number' && Number.isSafeInteger(obj.workingSetVersion) && obj.workingSetVersion >= 0
      ? obj.workingSetVersion
      : 0;
  const privacyEpoch =
    typeof obj.privacyEpoch === 'number' && Number.isSafeInteger(obj.privacyEpoch) && obj.privacyEpoch >= 0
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

  return {
    exists: obj.exists === true,
    conversationId: typeof obj.conversationId === 'string' ? obj.conversationId : fallbackConversationId,
    workingSetVersion,
    scopeKind,
    activeChapterId,
    documents,
    privacyEpoch,
    invalidated: obj.invalidated === true,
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
  };
}

export interface ResolveConversationContextInput {
  readonly question: string;
  readonly explicitDocumentId?: string;
  readonly explicitChapterId?: string;
  readonly explicitAction?: WorkingSetAction;
  readonly workingSet?: ConversationWorkingSetSnapshot | null;
  readonly isLocalProfileOrWorkspaceIntent?: boolean;
}

/**
 * Deterministic structured conversation context resolver (PR 2A §2A.3).
 * Never mutates external state; produces an unambiguous scope + intent decision for the turn.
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

  const isExplicitDetachText =
    EXPLICIT_DETACH_LATIN_RE.test(folded) || EXPLICIT_DETACH_AR_RE.test(trimmed);
  const isPracticeText =
    PRACTICE_FOLLOWUP_LATIN_RE.test(folded) || PRACTICE_FOLLOWUP_AR_RE.test(trimmed);
  const isComparisonText =
    COMPARISON_LATIN_RE.test(folded) || COMPARISON_AR_RE.test(trimmed);
  const isContinuationText =
    CONTINUATION_LATIN_RE.test(strippedForCheck) ||
    CONTINUATION_AR_RE.test(strippedAr) ||
    isAnaphoricPageReference(trimmed) ||
    isAnaphoricDocumentOrPageFollowUp(trimmed);

  // 1. Local profile / workspace intent without explicit course page/doc ask
  if (input.isLocalProfileOrWorkspaceIntent && !hasExplicitAttachment && pageParse.kind !== 'pages') {
    return {
      pattern: 'profile_or_workspace',
      effectiveAction: 'inherit',
      inheritedFromWorkingSet: false,
      allowGeneralComparison: false,
      forceGeneralDetach: false,
      preferPracticeCue: false,
      pageParse,
    };
  }

  // 2. Explicit detach action ALWAYS takes precedence over stale client scope, and explicit
  // "hors cours / without my course" text detaches when no new attachment was explicitly provided.
  if (input.explicitAction === 'detach' || (!hasExplicitAttachment && isExplicitDetachText)) {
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

  // 3. Explicit client attachment on this turn (overrides working set; still supports page/practice/comparison flags)
  if (hasExplicitAttachment) {
    const pagesFromQuery = pageParse.kind === 'pages' ? pageParse.pages : undefined;
    // If the user re-attached the SAME document that's already in the working set and used an anaphoric
    // page phrase ("cette page"), preserve the server working set's per-document pages!
    let inheritedSameDocPages: readonly number[] | undefined;
    if (!pagesFromQuery && input.explicitDocumentId && ws && (isAnaphoricPageReference(trimmed) || isPracticeText || isContinuationText)) {
      const matchingDoc = ws.documents.find((d) => d.documentId === input.explicitDocumentId);
      if (matchingDoc?.pages && matchingDoc.pages.length > 0) {
        inheritedSameDocPages = matchingDoc.pages;
      }
    }
    const effectivePages = pagesFromQuery ?? inheritedSameDocPages;
    const perDocumentPages: Record<string, readonly number[] | null> = {};
    if (input.explicitDocumentId) {
      perDocumentPages[input.explicitDocumentId] = effectivePages ?? null;
    }
    return {
      pattern: hasGreetingPrefix && (Boolean(pagesFromQuery) || isPracticeText)
        ? 'mixed_intent'
        : 'explicit_attach',
      effectiveAction: 'attach',
      inheritedFromWorkingSet: Boolean(inheritedSameDocPages),
      ...(input.explicitDocumentId ? { effectiveDocumentId: input.explicitDocumentId } : {}),
      ...(input.explicitChapterId ? { effectiveChapterId: input.explicitChapterId } : {}),
      ...(effectivePages ? { effectivePages } : {}),
      ...(Object.keys(perDocumentPages).length > 0 ? { perDocumentPages } : {}),
      allowGeneralComparison: isComparisonText,
      forceGeneralDetach: false,
      preferPracticeCue: isPracticeText,
      pageParse,
    };
  }

  // 4. Server-owned working set inheritance (no explicit client attachment on this turn)
  if (ws) {
    const primaryDoc = ws.documents[0];
    const perDocumentPages: Record<string, readonly number[] | null> = {};
    for (const d of ws.documents) {
      perDocumentPages[d.documentId] = d.pages;
    }

    const baseScope = {
      ...(ws.scopeKind === 'document' && primaryDoc ? { effectiveDocumentId: primaryDoc.documentId } : {}),
      ...(ws.scopeKind === 'chapter' && ws.activeChapterId
        ? {
            effectiveChapterId: ws.activeChapterId,
            ...(ws.documents.length === 1 && primaryDoc ? { effectiveDocumentId: primaryDoc.documentId } : {}),
          }
        : {}),
      ...(ws.scopeKind === 'multi_document' && ws.documents.length >= 2
        ? {
            effectiveMultiDocumentIds: ws.documents.map((d) => d.documentId),
            ...(primaryDoc ? { effectiveDocumentId: primaryDoc.documentId } : {}),
          }
        : {}),
    };

    // 4a. Page shift ("Et la page 2 ?", "Explique les pages 2-3") -> inherit doc/chapter, update pages!
    if (pageParse.kind === 'pages') {
      if (primaryDoc) {
        perDocumentPages[primaryDoc.documentId] = pageParse.pages;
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

    // 4b. Practice follow-up ("Donne-moi des exercices pour cette page") -> inherit doc + per-doc pages!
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

    // 4c. Cross-topic comparison ("Compare ça avec Python") -> retain course context + allow general comparison!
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

    // 4d. Continuation ("Explique mieux", "Et pourquoi ?", "cette page", "ce cours") -> inherit doc + per-doc pages!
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

    // 4e. Default inherit when a working set is active and the student didn't explicitly detach:
    // Inherit the active document/chapter/multi-doc scope WITHOUT forcing stale page locks
    // (omit perDocumentPages on fresh_turn so multi-doc conceptual queries search the full PDFs!).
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

  // 5. No explicit attachment and no active server working set
  return {
    pattern: hasGreetingPrefix && (pageParse.kind === 'pages' || isPracticeText)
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

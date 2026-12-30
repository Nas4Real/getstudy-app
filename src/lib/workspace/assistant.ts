import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@backend/database.types';
import {
  decideDiscoveryOutcome,
  narrowExercisePassages,
  toDocumentChoice,
  type DiscoveryCandidate,
  type DocumentChoice,
} from '../ai/document-discovery.ts';
import {
  rankAndFilterHybridPassages,
  type ScoredPassageRow,
} from '../ai/hybrid-retrieval.ts';
import {
  attachPassageContinuations,
  buildCorrectiveFoldedTerms,
  filterCorrectivePassages,
  selectExpansionAnchors,
  type PassageContinuation,
} from '../ai/corrective-retrieval.ts';
import type { AskGenerationResult } from '../ai/tutor-types.ts';
import type { ProactiveCoachOffer } from '../ai/proactive-study-coach.ts';
import { ASK_WIRE_LIMITS } from '../ai/ask-client-contract.ts';
import type {
  ClientWorkingSetSummary,
  WorkingSetAction,
} from '../ai/conversation-context-resolver.ts';
import {
  endsMidSentence,
  MAX_PAGES_PER_QUERY,
  parsePageReference,
  resolveAnaphoricPageReference,
} from '../ai/page-reference.ts';
export type { ProactiveCoachOffer };

type Client = SupabaseClient<Database>;
type Passage = Database['public']['Functions']['search_chapter_document_passages']['Returns'][number];

export type AskHistoryTurn = {
  role: 'user' | 'assistant';
  content: string;
};

export type AskSkillOverride =
  | 'auto'
  | 'exam_rigor_v1'
  | 'guided_hints_v1'
  | 'check_work_v1'
  | 'concept_intuition_v1'
  | 'direct_v1';

export type AskInput = {
  question: string;
  conversationId?: string;
  workingSetAction?: WorkingSetAction;
  expectedWorkingSetVersion?: number;
  /** Server-internal only (never parsed from untrusted request JSON): per-document pages inherited from verified server working set. */
  workingSetPages?: readonly number[];
  /** Server-internal only: true when Page 1 was chosen synthetically for a vague new-attachment overview (suppresses contradictory pageOutOfRange). */
  workingSetOrientationOverview?: boolean;
  /** Server-internal only (never parsed from untrusted request JSON): multi-document IDs inherited from verified server working set. */
  workingSetMultiDocumentIds?: readonly string[];
  /** Server-internal only (never parsed from untrusted request JSON): per-document page scopes for multi_document working sets (F04). */
  workingSetPerDocumentPages?: Readonly<Record<string, readonly number[] | null>>;
  chapterId?: string;
  documentId?: string;
  documentName?: string;
  generate?: boolean;
  allowGeneralFallback?: boolean;
  conversationHasHadDocuments?: boolean;
  mode?: 'auto';
  skillOverride?: AskSkillOverride;
  history?: AskHistoryTurn[];
  timeZone?: string;
  clientRequestId?: string;
};

type Scope = { documentId: string } | { chapterId: string };
export type Citation = {
  documentId: string;
  title: string;
  page: number;
  passageNumber: number;
  excerpt: string;
  mimeType: string;
  extractionMethod: string;
  sourceVersion?: string;
  sourceSha256?: string;
  parserRevision?: string;
  charStart?: number;
  charEnd?: number;
  continuations?: PassageContinuation[];
};

export type WorkspaceSnapshotKind = 'schedule' | 'tasks' | 'mixed' | 'documents';

export type WorkspaceSnapshotItem = {
  id: string;
  title: string;
  subtitle?: string | null;
  meta?: string | null;
  badge?: string | null;
};

export type SuggestedMemoryChip = {
  scopeKey: string;
  scopeLabel: string;
  preferenceKey: string;
  value: string;
  summary: string;
};

export type InlineActionProposal = {
  proposalId: string;
  actionKind: string;
  status: string;
  summary?: string;
  payload: Record<string, unknown>;
  payloadSha256: string;
  expiresAt: string;
  createdAt: string;
};

export type PracticeDrillQuestion = {
  id: string;
  prompt: string;
  answerGuide: string;
  difficulty: 'core' | 'exam' | 'challenge';
};

export type AskResult =
  | {
      status: 'needs_scope' | 'not_found' | 'not_indexed' | 'indexing' | 'index_failed' | 'no_evidence';
      detectedLanguage?: 'fr' | 'en' | 'ar';
      suggestedMemory?: SuggestedMemoryChip | null;
      autoSavedMemory?: SuggestedMemoryChip | null;
      pageOutOfRange?: { readonly requestedPages: readonly number[]; readonly maxPhysicalPage: number };
      pageRangeTooWide?: { readonly requestedCount: number; readonly maxAllowed: number };
      invalidPageReference?: boolean;
      workingSet?: ClientWorkingSetSummary;
      workspaceSnapshot?: {
        readonly kind: WorkspaceSnapshotKind;
        readonly title: string;
        readonly summary: string;
        readonly items: WorkspaceSnapshotItem[];
      };
    }
  | {
      status: 'chat';
      reply: string;
      answeredLocally?: boolean;
      detectedLanguage?: 'fr' | 'en' | 'ar';
      proactiveOffer?: ProactiveCoachOffer | null;
      suggestedMemory?: SuggestedMemoryChip | null;
      autoSavedMemory?: SuggestedMemoryChip | null;
      workingSet?: ClientWorkingSetSummary;
    }
  | {
      status: 'general_answer';
      generation: AskGenerationResult;
      activeSkill?: string;
      detectedLanguage?: 'fr' | 'en' | 'ar';
      suggestedMemory?: SuggestedMemoryChip | null;
      autoSavedMemory?: SuggestedMemoryChip | null;
      workingSet?: ClientWorkingSetSummary;
      workspaceSnapshot?: {
        readonly kind: WorkspaceSnapshotKind;
        readonly title: string;
        readonly summary: string;
        readonly items: WorkspaceSnapshotItem[];
      };
    }
  | {
      status: 'choose_document';
      documents: DocumentChoice[];
      detectedLanguage?: 'fr' | 'en' | 'ar';
      workingSet?: ClientWorkingSetSummary;
      workspaceSnapshot?: {
        readonly kind: WorkspaceSnapshotKind;
        readonly title: string;
        readonly summary: string;
        readonly items: WorkspaceSnapshotItem[];
      };
    }
  | {
      status: 'workspace_snapshot';
      kind: WorkspaceSnapshotKind;
      title: string;
      summary: string;
      items: WorkspaceSnapshotItem[];
      detectedLanguage?: 'fr' | 'en' | 'ar';
      suggestedMemory?: SuggestedMemoryChip | null;
      autoSavedMemory?: SuggestedMemoryChip | null;
      workingSet?: ClientWorkingSetSummary;
    }
  | {
      status: 'action_proposal';
      summary: string;
      proposal: InlineActionProposal;
      followUpPrompt?: string;
      detectedLanguage?: 'fr' | 'en' | 'ar';
      suggestedMemory?: SuggestedMemoryChip | null;
      autoSavedMemory?: SuggestedMemoryChip | null;
      workingSet?: ClientWorkingSetSummary;
    }
  | {
      status: 'action_proposals_batch';
      summary: string;
      workflow: string;
      proposals: InlineActionProposal[];
      warnings?: string[];
      detectedLanguage?: 'fr' | 'en' | 'ar';
      suggestedMemory?: SuggestedMemoryChip | null;
      autoSavedMemory?: SuggestedMemoryChip | null;
      workingSet?: ClientWorkingSetSummary;
    }
  | {
      status: 'practice_drill';
      focusTopic: string;
      questions: PracticeDrillQuestion[];
      detectedLanguage?: 'fr' | 'en' | 'ar';
      suggestedMemory?: SuggestedMemoryChip | null;
      autoSavedMemory?: SuggestedMemoryChip | null;
      workingSet?: ClientWorkingSetSummary;
    }
  | {
      status: 'evidence';
      citations: Citation[];
      autoDiscovered?: boolean;
      discoveredDocuments?: DocumentChoice[];
      retrievalMode?: 'hybrid' | 'lexical';
      correctiveApplied?: boolean;
      pageDirect?: boolean;
      requestedPages?: readonly number[];
      pageCoverageIncomplete?: boolean;
      orientationOverview?: boolean;
      generation?: AskGenerationResult;
      detectedLanguage?: 'fr' | 'en' | 'ar';
      activeSkill?: string;
      suggestedMemory?: SuggestedMemoryChip | null;
      autoSavedMemory?: SuggestedMemoryChip | null;
      workingSet?: ClientWorkingSetSummary;
      workspaceSnapshot?: {
        readonly kind: WorkspaceSnapshotKind;
        readonly title: string;
        readonly summary: string;
        readonly items: WorkspaceSnapshotItem[];
      };
    };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const clientRequestIdRe = /^[A-Za-z0-9._:-]{8,128}$/;
const ALLOWED_SKILL_OVERRIDES = new Set<string>([
  'auto',
  'exam_rigor_v1',
  'guided_hints_v1',
  'check_work_v1',
  'concept_intuition_v1',
  'direct_v1',
]);
const MAX_QUESTION_CHARS = ASK_WIRE_LIMITS.maxQuestionChars;
const MAX_HISTORY_TURNS = ASK_WIRE_LIMITS.maxHistoryTurns;
const MAX_HISTORY_TOTAL_CHARS = ASK_WIRE_LIMITS.maxHistoryTotalChars;
const namedReference = /\b(?:document|fichier|pdf|file|dans|in)\s+(?:(?:intitulée?|nommée?|called|named)\s+)?(?:«([^«»]+)»|“([^“”]+)”|"([^"]+)")/iu;
const exerciseReference = /(?:^|[^\p{L}\p{N}])(exercice|exercise|exo|ex\.?|تمرين)\s+(?:(?:n[°ºo]\.?|numéro|number)\s*|#\s*)?(\d{1,8}(?:\.\d{1,8}){0,2}\p{L}{0,3})(?![\p{L}\p{M}\p{N}]|\.\d)/iu;
const stopWords = new Set((
  'a à ai au aux avec ce ces cet cette comment dans de des du d elle est et il ils je l la le les leur lui ' +
  'me nous on où ou par pour qu que quel quelle quelles quels qui quoi s sa se ses son sur tu un une vos votre y ' +
  'explique expliquer expliquez moi stp svp sil plait donne donner fais faire resume resumer cours chapitre partie page ' +
  'maintenant demain aujourd hier soir matin tard suis vais vas vont allons allez etre avoir fatigué fatiguée ' +
  'fatiguee fatigues completer compléter continuer terminer finir arreter arrêter pause merci oui ouais non ok okay ' +
  'daccord salut bonjour bonsoir bien mal tres très trop peu juste vraiment toujours jamais encore deja déjà alors ' +
  'donc mais car parce puis ensuite ici ' +
  'about an and are as by can do does for from how in is it of on or that the this to was what when where which who with you ' +
  'please explain tell give show help understand summary summarize ' +
  'now tomorrow today yesterday later soon tired exhausted sleepy done finish going gonna ' +
  'want need feel feeling yes yeah yep nope sure thanks thank good great fine well really just very too much more again ' +
  'ما هو هي في من على إلى الى عن مع هذا هذه التي الذي كيف لماذا هل أشرح اشرح لي شرح درس ' +
  'نعم لا أوكي حسنا حسناً شكرا شكراً غدا غداً الآن اليوم'
).split(' '));

export function parseAskInput(value: unknown): AskInput | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (typeof body.question !== 'string') return null;
  const question = body.question.trim().normalize('NFC');
  if (!question || [...question].length > MAX_QUESTION_CHARS || question.includes('\0')) return null;
  const {
    conversationId,
    workingSetAction,
    expectedWorkingSetVersion,
    chapterId,
    documentId,
    documentName,
    generate,
    allowGeneralFallback,
    conversationHasHadDocuments,
    mode,
    skillOverride,
    history,
    timeZone,
    clientRequestId,
  } = body;
  if (conversationId !== undefined && (typeof conversationId !== 'string' || !uuid.test(conversationId))) return null;
  if (
    workingSetAction !== undefined &&
    workingSetAction !== 'attach' &&
    workingSetAction !== 'detach' &&
    workingSetAction !== 'inherit'
  ) {
    return null;
  }
  if (
    expectedWorkingSetVersion !== undefined &&
    (typeof expectedWorkingSetVersion !== 'number' ||
      !Number.isSafeInteger(expectedWorkingSetVersion) ||
      expectedWorkingSetVersion < 0 ||
      expectedWorkingSetVersion > 9_000_000_000)
  ) {
    return null;
  }
  if (chapterId !== undefined && (typeof chapterId !== 'string' || !uuid.test(chapterId))) return null;
  if (documentId !== undefined && (typeof documentId !== 'string' || !uuid.test(documentId))) return null;
  if (documentName !== undefined && typeof documentName !== 'string') return null;
  if (generate !== undefined && typeof generate !== 'boolean') return null;
  if (allowGeneralFallback !== undefined && typeof allowGeneralFallback !== 'boolean') return null;
  if (conversationHasHadDocuments !== undefined && typeof conversationHasHadDocuments !== 'boolean') return null;
  if (mode !== undefined && mode !== 'auto') return null;
  if (skillOverride !== undefined && (typeof skillOverride !== 'string' || !ALLOWED_SKILL_OVERRIDES.has(skillOverride))) {
    return null;
  }
  if (
    timeZone !== undefined &&
    (typeof timeZone !== 'string' || timeZone.trim().length === 0 || timeZone.length > 64 || timeZone.includes('\0'))
  ) {
    return null;
  }
  if (
    clientRequestId !== undefined &&
    (typeof clientRequestId !== 'string' || !clientRequestIdRe.test(clientRequestId.trim()))
  ) {
    return null;
  }

  let parsedHistory: AskHistoryTurn[] | undefined;
  if (history !== undefined) {
    if (!Array.isArray(history) || history.length > MAX_HISTORY_TURNS) return null;
    let totalChars = 0;
    parsedHistory = [];
    for (const item of history) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const role = (item as { role?: unknown }).role;
      const content = (item as { content?: unknown }).content;
      if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || content.includes('\0')) {
        return null;
      }
      const trimmed = content.trim().normalize('NFC');
      if (!trimmed) continue;
      totalChars += [...trimmed].length;
      if (totalChars > MAX_HISTORY_TOTAL_CHARS) return null;
      parsedHistory.push({ role, content: trimmed });
    }
  }

  const name = documentName?.trim().normalize('NFC');
  if (name !== undefined && (!name || [...name].length > 255 || name.includes('\0'))) return null;
  const trimmedReqId = clientRequestId?.trim();
  const trimmedTz = timeZone?.trim();
  return {
    question,
    ...(conversationId ? { conversationId } : {}),
    ...(workingSetAction ? { workingSetAction } : {}),
    ...(expectedWorkingSetVersion !== undefined ? { expectedWorkingSetVersion } : {}),
    chapterId,
    documentId,
    documentName: name,
    generate,
    ...(allowGeneralFallback === true ? { allowGeneralFallback: true } : {}),
    ...(conversationHasHadDocuments !== undefined ? { conversationHasHadDocuments } : {}),
    ...(mode ? { mode } : {}),
    ...(skillOverride ? { skillOverride: skillOverride as AskSkillOverride } : {}),
    ...(parsedHistory && parsedHistory.length > 0 ? { history: parsedHistory } : {}),
    ...(trimmedTz ? { timeZone: trimmedTz } : {}),
    ...(trimmedReqId ? { clientRequestId: trimmedReqId } : {}),
  };
}

function extractWords(text: string): string[] {
  const words = new Set(text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []);
  return [...words].filter((word) => !stopWords.has(word) && word.length <= 24).slice(0, 10);
}

function searchTerms(question: string, exercise: RegExpExecArray | null) {
  if (exercise) {
    const [, rawWord, label] = exercise;
    const normalizedWord = rawWord.replace(/\.$/, '').toLowerCase();
    const prefixes =
      normalizedWord === 'exo' || normalizedWord === 'ex'
        ? ['exercice', 'exercise', 'exo', 'ex']
        : [normalizedWord];
    const markers = ['', ' n', ' no', ' numéro', ' number'];
    const clauses: string[] = [];
    for (const prefix of prefixes) {
      for (const marker of markers) {
        clauses.push(`"${prefix}${marker} ${label}"`);
      }
    }
    return clauses.slice(0, 10).join(' OR ');
  }
  return extractWords(question).map((term) => `"${term}"`).join(' OR ');
}

function buildExerciseTopicTerms(question: string, exercise: RegExpExecArray | null): string | null {
  if (!exercise) return null;
  const remainder = question.replace(exercise[0], ' ');
  const contextWords = extractWords(remainder);
  if (!contextWords.length) return null;
  let combined = '';
  for (const word of contextWords) {
    const piece = `"${word}"`;
    const next = combined ? `${combined} OR ${piece}` : piece;
    if (next.length > 300) break;
    combined = next;
  }
  return combined || null;
}

async function resolveScope(client: Client, { documentId, chapterId }: AskInput, name?: string): Promise<Scope | AskResult> {
  if (documentId) {
    if (chapterId) {
      const { data: link } = await client.from('chapter_documents').select('document_id')
        .eq('chapter_id', chapterId).eq('document_id', documentId).maybeSingle().throwOnError();
      if (!link) return { status: 'not_found' };
    }
    if (name) {
      const { data: matches } = await client.rpc('find_assistant_documents', { p_name: name, p_chapter_id: chapterId }).throwOnError();
      if (!matches.some(row => row.document_id === documentId.toLowerCase())) return { status: 'not_found' };
    }
    const { data } = await client.from('library_documents').select('id').eq('id', documentId).maybeSingle().throwOnError();
    return data ? { documentId } : { status: 'not_found' };
  }
  if (name) {
    const { data: matches } = await client.rpc('find_assistant_documents', { p_name: name, p_chapter_id: chapterId }).throwOnError();
    const choices = chapterId ? matches.filter((match) => match.in_chapter) : matches;
    if (!choices.length) return { status: 'not_found' };
    if (choices.length === 1) return { documentId: choices[0].document_id };
    return {
      status: 'choose_document',
      documents: choices.map(({ document_id, title, file_name }) => ({ documentId: document_id, title, fileName: file_name })),
    };
  }
  if (!chapterId) return { status: 'needs_scope' };
  const { data } = await client.from('chapters').select('id').eq('id', chapterId).maybeSingle().throwOnError();
  return data ? { chapterId } : { status: 'not_found' };
}

function filterExactExercise<T extends Pick<Passage, 'passage'>>(
  passages: T[],
  exercise: RegExpExecArray | null,
  maxResults: number | null = 10,
): T[] {
  if (!exercise) return passages;
  const label = exercise[2].toLowerCase();
  // Postgres can tokenize a compound label as its numeric prefix plus a suffix.
  const references = new RegExp(exerciseReference, 'giu');
  const matched = passages.filter(({ passage }) => {
    for (const match of passage.matchAll(references)) {
      if (match[2].toLowerCase() === label) return true;
    }
    return false;
  });
  return maxResults === null ? matched : matched.slice(0, maxResults);
}

function mapCitations(passages: readonly Pick<Passage, 'document_id' | 'title' | 'page_number' | 'passage_number' | 'passage' | 'mime_type' | 'extraction_method'>[]): Citation[] {
  return passages.map((row) => ({
    documentId: row.document_id, title: row.title, page: row.page_number, passageNumber: row.passage_number,
    excerpt: row.passage, mimeType: row.mime_type, extractionMethod: row.extraction_method,
  }));
}

export async function hydrateCitationProvenance(
  client: Client,
  citations: Citation[],
): Promise<Citation[]> {
  if (citations.length === 0) return citations;
  const docIds = [...new Set(citations.map((c) => c.documentId))];
  try {
    const rpcClient = client as unknown as {
      rpc: (
        fn: string,
        args: Record<string, unknown>,
      ) => Promise<{
        data: ReadonlyArray<{
          document_id: string;
          storage_version: string;
          source_sha256: string;
        }> | null;
        error: unknown;
      }>;
    };
    const res = await rpcClient.rpc('get_assistant_document_provenance', {
      p_document_ids: docIds,
    });
    if (!res || res.error || !Array.isArray(res.data) || res.data.length === 0) {
      return citations;
    }
    const byDoc = new Map(res.data.map((r) => [r.document_id, r]));
    return citations.map((c) => {
      const prov = byDoc.get(c.documentId);
      if (!prov) return c;
      // Fail closed on version mismatch: never pair stale passages with a newer document hash.
      if (c.sourceVersion && c.sourceVersion !== prov.storage_version) {
        return {
          ...c,
          sourceSha256: undefined,
        };
      }
      return {
        ...c,
        sourceVersion: prov.storage_version,
        sourceSha256: prov.source_sha256,
      };
    });
  } catch {
    return citations;
  }
}

async function expandCitationsWithNeighbors(
  client: Client,
  citations: Citation[],
  options: { readonly isExerciseQuery: boolean; readonly chapterId?: string; readonly includeProvenance?: boolean },
): Promise<Citation[]> {
  const anchors = selectExpansionAnchors(citations, { isExerciseQuery: options.isExerciseQuery });
  let enriched = citations;
  if (anchors.length > 0) {
    const { data: neighbors } = await client.rpc('get_assistant_passage_neighbors', {
      p_anchors: anchors,
      ...(options.chapterId ? { p_chapter_id: options.chapterId } : {}),
    }).throwOnError();
    enriched = attachPassageContinuations(citations, neighbors, { isExerciseQuery: options.isExerciseQuery });
  }
  return options.includeProvenance ? hydrateCitationProvenance(client, enriched) : enriched;
}

async function searchScoredPassages(
  client: Client,
  params: {
    question: string;
    terms: string;
    exercise: RegExpExecArray | null;
    documentId?: string;
    chapterId?: string;
    embedding?: string;
  },
): Promise<{ passages: ScoredPassageRow[]; retrievalMode: 'hybrid' | 'lexical'; correctiveApplied: boolean }> {
  const { data } = await client.rpc('search_assistant_passages_scored', {
    p_query: params.terms,
    ...(params.documentId ? { p_document_id: params.documentId } : {}),
    ...(params.chapterId ? { p_chapter_id: params.chapterId } : {}),
    ...(params.embedding ? { p_embedding: params.embedding } : {}),
    p_limit: 20,
  }).throwOnError();

  const ranked = rankAndFilterHybridPassages(params.question, data, {
    isExerciseQuery: Boolean(params.exercise),
    policy: { limit: params.exercise ? 20 : 10 },
  });
  const passages = filterExactExercise(ranked.passages, params.exercise, 10);
  const maxLexicalScore = passages.reduce((best, p) => Math.max(best, p.lexical_score ?? 0), 0);
  const needsLowConfidenceCorrective =
    !params.exercise &&
    ranked.retrievalMode === 'lexical' &&
    passages.length > 0 &&
    passages.length < 3 &&
    maxLexicalScore < 0.08;

  if ((passages.length > 0 && !needsLowConfidenceCorrective) || params.exercise) {
    return { passages, retrievalMode: ranked.retrievalMode, correctiveApplied: false };
  }

  // Bounded corrective lexical pass (accent-folded French stems) on 0 hits or low-confidence lexical hits.
  const foldedTerms = buildCorrectiveFoldedTerms(params.question);
  if (foldedTerms.length === 0) {
    return { passages, retrievalMode: ranked.retrievalMode, correctiveApplied: false };
  }
  const { data: correctiveRows } = await client.rpc('search_assistant_passages_corrective', {
    p_folded_terms: foldedTerms,
    ...(params.documentId ? { p_document_id: params.documentId } : {}),
    ...(params.chapterId ? { p_chapter_id: params.chapterId } : {}),
    p_limit: 20,
  }).throwOnError();
  const correctivePassages = filterCorrectivePassages(params.question, correctiveRows, { limit: 10 });
  if (passages.length === 0) {
    return {
      passages: correctivePassages,
      retrievalMode: 'lexical',
      correctiveApplied: correctivePassages.length > 0,
    };
  }
  // Merge unique corrective hits behind primary passages when primary confidence was low.
  const seen = new Set(passages.map((p) => `${p.document_id}:${p.page_number}:${p.passage_number}`));
  const merged = [...passages];
  let added = 0;
  for (const row of correctivePassages) {
    const key = `${row.document_id}:${row.page_number}:${row.passage_number}`;
    if (!seen.has(key) && merged.length < 10) {
      seen.add(key);
      merged.push(row);
      added += 1;
    }
  }
  return {
    passages: merged,
    retrievalMode: ranked.retrievalMode,
    correctiveApplied: added > 0,
  };
}

async function retrieveDocumentPagesDirect(
  client: Client,
  params: {
    readonly documentId: string;
    readonly chapterId?: string;
    readonly pageRef: Exclude<ReturnType<typeof parsePageReference>, { readonly kind: 'none' }>;
    readonly includeProvenance: boolean;
    readonly autoDiscovered?: boolean;
    readonly discoveredDocuments?: DocumentChoice[];
    readonly syntheticOrientation?: boolean;
  },
): Promise<AskResult> {
  if (params.pageRef.kind === 'invalid_page') {
    return { status: 'no_evidence', invalidPageReference: true };
  }
  if (params.pageRef.kind === 'range_too_wide') {
    return {
      status: 'no_evidence',
      pageRangeTooWide: {
        requestedCount: params.pageRef.requestedCount,
        maxAllowed: MAX_PAGES_PER_QUERY,
      },
    };
  }

  const { data: pageRows } = await client
    .rpc('get_assistant_document_pages', {
      p_document_id: params.documentId,
      p_pages: [...params.pageRef.pages],
      ...(params.chapterId ? { p_chapter_id: params.chapterId } : {}),
      p_limit: 12,
    })
    .throwOnError();

  if (pageRows && pageRows.length > 0) {
    const returnedByPage = new Map<number, number>();
    let pageCoverageIncomplete = false;
    const rawCitations: Citation[] = pageRows.map((row) => {
      returnedByPage.set(row.page_number, (returnedByPage.get(row.page_number) ?? 0) + 1);
      return {
        documentId: row.document_id,
        title: row.title,
        page: row.page_number,
        passageNumber: row.passage_number,
        excerpt: row.passage,
        mimeType: row.mime_type,
        extractionMethod: row.extraction_method,
        ...(row.storage_version ? { sourceVersion: row.storage_version } : {}),
      };
    });
    for (const row of pageRows) {
      if ((returnedByPage.get(row.page_number) ?? 0) < row.page_total_passages) {
        pageCoverageIncomplete = true;
        break;
      }
    }

    // Optional bounded single-page continuation (<= 400 chars from page N+1 passage 1)
    // ONLY when a single page was requested and its last passage ends mid-sentence.
    let finalCitations = rawCitations;
    if (params.pageRef.pages.length === 1 && rawCitations.length > 0 && rawCitations.length < 6) {
      const last = rawCitations[rawCitations.length - 1]!;
      if (endsMidSentence(last.excerpt)) {
        const { data: neighbors } = await client
          .rpc('get_assistant_passage_neighbors', {
            p_anchors: [
              {
                document_id: last.documentId,
                page_number: last.page,
                passage_number: last.passageNumber,
              },
            ],
            ...(params.chapterId ? { p_chapter_id: params.chapterId } : {}),
          })
          .throwOnError();
        const nextStart = neighbors?.find(
          (n) =>
            n.relation === 'next_page_start' &&
            n.document_id === last.documentId &&
            n.page_number === last.page + 1 &&
            n.passage_number === 1 &&
            typeof n.passage === 'string' &&
            n.passage.trim().length > 0 &&
            n.passage.trim().length <= 400,
        );
        if (nextStart) {
          finalCitations = rawCitations.map((c, idx) =>
            idx === rawCitations.length - 1
              ? {
                  ...c,
                  continuations: [
                    {
                      position: 'after' as const,
                      page: nextStart.page_number,
                      passageNumber: nextStart.passage_number,
                      excerpt: nextStart.passage,
                      extractionMethod: nextStart.extraction_method,
                    },
                  ],
                }
              : c,
          );
        }
      }
    }

    const citations = params.includeProvenance
      ? await hydrateCitationProvenance(client, finalCitations)
      : finalCitations;
    return {
      status: 'evidence',
      citations,
      ...(params.autoDiscovered ? { autoDiscovered: true } : {}),
      ...(params.discoveredDocuments ? { discoveredDocuments: params.discoveredDocuments } : {}),
      retrievalMode: 'lexical',
      pageDirect: true,
      requestedPages: params.pageRef.pages,
      ...(params.syntheticOrientation ? { orientationOverview: true } : {}),
      ...(pageCoverageIncomplete ? { pageCoverageIncomplete: true } : {}),
    };
  }

  const { data: indexStatus } = await client
    .rpc('get_assistant_index_status', { p_document_id: params.documentId })
    .throwOnError();
  if (indexStatus !== 'ready') return { status: indexStatus };

  // P2-7: Never emit a contradictory "Page 1 was not found (has N pages)" diagnostic when
  // the user never asked for Page 1 (e.g., cover-only PDF whose first indexed passage is on Page 2).
  if (params.syntheticOrientation) {
    return { status: 'no_evidence' };
  }

  const { data: summaryRows } = await client
    .rpc('get_assistant_document_page_summary', {
      p_document_id: params.documentId,
      ...(params.chapterId ? { p_chapter_id: params.chapterId } : {}),
    })
    .throwOnError();
  const summary = summaryRows?.[0];
  if (summary && summary.max_page > 0) {
    return {
      status: 'no_evidence',
      pageOutOfRange: {
        requestedPages: params.pageRef.pages,
        maxPhysicalPage: summary.max_page,
      },
    };
  }
  return { status: 'no_evidence' };
}

async function discoverAndRetrieve(
  client: Client,
  question: string,
  embed?: (question: string) => Promise<string | undefined>,
  includeProvenance = false,
  history?: readonly AskHistoryTurn[],
): Promise<AskResult> {
  const exercise = exerciseReference.exec(question);
  const terms = searchTerms(question, exercise);
  if (!terms) return { status: 'needs_scope' };

  const topicTerms = buildExerciseTopicTerms(question, exercise);
  const embedding = !exercise && embed ? await embed(question.trim()) : undefined;
  let { data: rows } = await client.rpc('discover_assistant_documents', {
    p_query: terms,
    ...(embedding ? { p_embedding: embedding } : {}),
    p_limit: 6,
    p_boost_all_terms: !exercise,
  }).throwOnError();

  let discoveryCorrective = false;
  if (rows.length === 0 && !exercise) {
    const foldedTerms = buildCorrectiveFoldedTerms(question);
    if (foldedTerms.length > 0) {
      const correctiveDiscovery = await client.rpc('discover_assistant_documents_corrective', {
        p_folded_terms: foldedTerms,
        p_limit: 6,
      }).throwOnError();
      rows = correctiveDiscovery.data;
      discoveryCorrective = rows.length > 0;
    }
  }

  const candidates: DiscoveryCandidate[] = rows.map((row) => ({
    documentId: row.document_id,
    title: row.title,
    fileName: row.file_name,
    subjectName: row.subject_name,
    matchScore: row.match_score,
    passageHits: row.passage_hits,
    metadataMatch: row.metadata_match,
    hasPassages: row.has_passages,
  }));

  const decision = decideDiscoveryOutcome(candidates, { isExerciseQuery: Boolean(exercise) });

  if (decision.kind === 'needs_scope') return { status: 'needs_scope' };
  if (decision.kind === 'choose_document') {
    return { status: 'choose_document', documents: decision.documents };
  }
  if (decision.kind === 'check_unindexed') {
    const { data: status } = await client.rpc('get_assistant_index_status', {
      p_document_id: decision.documentId,
    }).throwOnError();
    if (status !== 'ready') return { status };
    return { status: 'no_evidence' };
  }

  if (decision.kind === 'narrow_exercise') {
    const { data: rawPassages } = await client.rpc('search_assistant_library', {
      p_query: terms,
      p_document_ids: decision.documentIds,
      p_limit: 20,
    }).throwOnError();
    const filtered = filterExactExercise(rawPassages, exercise, null);
    const survivingDocIds = new Set(filtered.map((p) => p.document_id));
    let topicScores: Map<string, number> | undefined;
    if (survivingDocIds.size >= 2 && topicTerms) {
      const { data: topicRows } = await client.rpc('discover_assistant_documents', {
        p_query: topicTerms,
        p_document_ids: [...survivingDocIds],
        p_limit: survivingDocIds.size,
        p_boost_all_terms: true,
      }).throwOnError();
      topicScores = new Map(
        topicRows
          .filter((row) => survivingDocIds.has(row.document_id))
          .map((row) => [row.document_id, row.match_score]),
      );
    }
    const narrowed = narrowExercisePassages(filtered, decision.candidates, { topicScores });
    if (narrowed.kind === 'no_evidence') return { status: 'no_evidence' };
    if (narrowed.kind === 'choose_document') {
      return { status: 'choose_document', documents: narrowed.documents };
    }
    const citations = await expandCitationsWithNeighbors(
      client,
      mapCitations(narrowed.passages.slice(0, 10)),
      { isExerciseQuery: true, includeProvenance },
    );
    return {
      status: 'evidence',
      citations,
      autoDiscovered: true,
      discoveredDocuments: narrowed.candidate ? [toDocumentChoice(narrowed.candidate)] : undefined,
      retrievalMode: 'lexical',
    };
  }

  const explicitDiscoveredPageRef = parsePageReference(question);
  const discoveredPageRef =
    explicitDiscoveredPageRef.kind !== 'none'
      ? explicitDiscoveredPageRef
      : resolveAnaphoricPageReference(question, history);
  if (discoveredPageRef.kind !== 'none') {
    return retrieveDocumentPagesDirect(client, {
      documentId: decision.documentId,
      pageRef: discoveredPageRef,
      includeProvenance,
      autoDiscovered: true,
      discoveredDocuments: [toDocumentChoice(decision.candidate)],
    });
  }

  const { passages, retrievalMode, correctiveApplied } = await searchScoredPassages(client, {
    question,
    terms,
    exercise,
    documentId: decision.documentId,
    embedding,
  });

  if (passages.length) {
    const citations = await expandCitationsWithNeighbors(
      client,
      mapCitations(passages),
      { isExerciseQuery: Boolean(exercise), includeProvenance },
    );
    return {
      status: 'evidence',
      citations,
      autoDiscovered: true,
      discoveredDocuments: [toDocumentChoice(decision.candidate)],
      retrievalMode,
      ...(discoveryCorrective || correctiveApplied ? { correctiveApplied: true } : {}),
    };
  }

  const { data: status } = await client.rpc('get_assistant_index_status', {
    p_document_id: decision.documentId,
  }).throwOnError();
  if (status !== 'ready') return { status };
  return { status: 'no_evidence' };
}

export async function retrieveAssistantEvidence(
  client: Client, input: AskInput, embed?: (question: string) => Promise<string | undefined>,
): Promise<AskResult> {
  const reference = namedReference.exec(input.question);
  const namedInQuestion = (reference?.[1] ?? reference?.[2] ?? reference?.[3])?.trim();
  const explicitName = input.documentName ?? namedInQuestion;

  const wantsProvenance = input.generate === true || input.mode === 'auto';

  // PR 2A F04: Bounded multi-document working-set retrieval (up to 4 server-verified documents,
  // honoring each document's own per-document page scope rather than one global page list).
  if (
    !input.chapterId &&
    !explicitName &&
    input.workingSetMultiDocumentIds &&
    input.workingSetMultiDocumentIds.length >= 2
  ) {
    const question = reference ? input.question.replace(reference[0], ' ') : input.question;
    const exercise = exerciseReference.exec(question);
    const terms = searchTerms(question, exercise);
    const explicitPageRef = parsePageReference(question);
    // Preserve explicit page diagnostics cleanly before iterating documents.
    if (explicitPageRef.kind === 'invalid_page') {
      return { status: 'no_evidence', invalidPageReference: true };
    }
    if (explicitPageRef.kind === 'range_too_wide') {
      return {
        status: 'no_evidence',
        pageRangeTooWide: {
          requestedCount: explicitPageRef.requestedCount,
          maxAllowed: MAX_PAGES_PER_QUERY,
        },
      };
    }

    const docIds = input.workingSetMultiDocumentIds.slice(0, 4);
    let embedding: string | undefined;
    let embeddingComputed = false;
    const mergedCitations: Citation[] = [];
    let anyPageDirect = false;
    let retrievalMode: 'hybrid' | 'lexical' = 'lexical';

    for (const docId of docIds) {
      const perDocPages = input.workingSetPerDocumentPages?.[docId];
      const docPageRef =
        explicitPageRef.kind !== 'none'
          ? explicitPageRef
          : perDocPages && perDocPages.length > 0
            ? ({ kind: 'pages', pages: perDocPages, rawMatch: 'working_set_multi' } as const)
            : ({ kind: 'none' } as const);

      if (docPageRef.kind !== 'none') {
        const directRes = await retrieveDocumentPagesDirect(client, {
          documentId: docId,
          pageRef: docPageRef,
          includeProvenance: wantsProvenance,
        });
        if (directRes.status === 'evidence' && directRes.citations.length > 0) {
          anyPageDirect = true;
          mergedCitations.push(...directRes.citations.slice(0, 4));
        }
      } else if (terms) {
        if (!embeddingComputed && !exercise && embed) {
          embeddingComputed = true;
          embedding = await embed(question.trim());
        }
        const { passages, retrievalMode: docMode } = await searchScoredPassages(client, {
          question,
          terms,
          exercise,
          documentId: docId,
          embedding,
        });
        if (docMode === 'hybrid') retrievalMode = 'hybrid';
        if (passages.length > 0) {
          const docCits = await expandCitationsWithNeighbors(
            client,
            mapCitations(passages.slice(0, 3)),
            { isExerciseQuery: Boolean(exercise), includeProvenance: wantsProvenance },
          );
          mergedCitations.push(...docCits.slice(0, 4));
        }
      }
      if (mergedCitations.length >= 12) break;
    }

    if (mergedCitations.length > 0) {
      return {
        status: 'evidence',
        citations: mergedCitations.slice(0, 12),
        retrievalMode,
        ...(anyPageDirect ? { pageDirect: true } : {}),
      };
    }
    return { status: 'no_evidence' };
  }

  if (!input.documentId && !input.chapterId && !explicitName) {
    return discoverAndRetrieve(client, input.question, embed, wantsProvenance, input.history);
  }

  const scope = await resolveScope(client, input, explicitName);
  if ('status' in scope) return scope;

  const question = reference ? input.question.replace(reference[0], ' ') : input.question;
  const exercise = exerciseReference.exec(question);

  // Slice 1 + PR 2A working-set/anaphoric follow-up: physical PDF page retrieval (0 embedding calls).
  if ('documentId' in scope) {
    const explicitPageRef = parsePageReference(question);
    const workingSetPageRef =
      input.workingSetPages && input.workingSetPages.length > 0
        ? ({ kind: 'pages', pages: input.workingSetPages, rawMatch: 'working_set' } as const)
        : ({ kind: 'none' } as const);
    const pageRef =
      explicitPageRef.kind !== 'none'
        ? explicitPageRef
        : workingSetPageRef.kind !== 'none'
          ? workingSetPageRef
          : resolveAnaphoricPageReference(question, input.history);
    if (pageRef.kind !== 'none') {
      const isSyntheticOrientation =
        explicitPageRef.kind === 'none' &&
        workingSetPageRef.kind !== 'none' &&
        input.workingSetOrientationOverview === true;
      return retrieveDocumentPagesDirect(client, {
        documentId: scope.documentId,
        chapterId: input.chapterId,
        pageRef,
        includeProvenance: wantsProvenance,
        ...(isSyntheticOrientation ? { syntheticOrientation: true } : {}),
      });
    }
  }

  const terms = searchTerms(question, exercise);

  // v6 PR 3: Explicit document with empty search terms (vague/stopword-only prompt like "explique" or "?")
  // orients from Page 1 cleanly (honoring index status checks via retrieveDocumentPagesDirect).
  if ('documentId' in scope && !terms && !exercise) {
    return retrieveDocumentPagesDirect(client, {
      documentId: scope.documentId,
      chapterId: input.chapterId,
      pageRef: { kind: 'pages', pages: [1], rawMatch: 'orientation_page_1' },
      includeProvenance: wantsProvenance,
      syntheticOrientation: true,
    });
  }

  const embedding = !exercise && terms && embed ? await embed(question.trim()) : undefined;
  const { passages, retrievalMode, correctiveApplied } = terms
    ? await searchScoredPassages(client, {
        question,
        terms,
        exercise,
        ...('documentId' in scope ? { documentId: scope.documentId } : { chapterId: scope.chapterId }),
        embedding,
      })
    : { passages: [] as ScoredPassageRow[], retrievalMode: 'lexical' as const, correctiveApplied: false };

  if (passages.length) {
    const citations = await expandCitationsWithNeighbors(
      client,
      mapCitations(passages),
      {
        isExerciseQuery: Boolean(exercise),
        chapterId: 'chapterId' in scope ? scope.chapterId : undefined,
        includeProvenance: wantsProvenance,
      },
    );
    return {
      status: 'evidence',
      citations,
      retrievalMode,
      ...(correctiveApplied ? { correctiveApplied: true } : {}),
    };
  }
  if ('documentId' in scope) {
    const { data: status } = await client.rpc('get_assistant_index_status', { p_document_id: scope.documentId }).throwOnError();
    if (status !== 'ready') return { status };
  }
  return { status: 'no_evidence' };
}

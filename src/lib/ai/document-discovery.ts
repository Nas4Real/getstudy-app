export interface DiscoveryCandidate {
  readonly documentId: string;
  readonly title: string;
  readonly fileName: string;
  readonly subjectName: string;
  readonly matchScore: number;
  readonly passageHits: number;
  readonly metadataMatch: boolean;
  readonly hasPassages: boolean;
}

export interface DocumentChoice {
  readonly documentId: string;
  readonly title: string;
  readonly fileName: string;
  readonly subjectName?: string;
}

export type DiscoveryDecision =
  | { readonly kind: 'needs_scope' }
  | { readonly kind: 'select_document'; readonly documentId: string; readonly candidate: DiscoveryCandidate }
  | { readonly kind: 'check_unindexed'; readonly documentId: string; readonly candidate: DiscoveryCandidate }
  | {
      readonly kind: 'narrow_exercise';
      readonly documentIds: string[];
      readonly candidates: DiscoveryCandidate[];
    }
  | { readonly kind: 'choose_document'; readonly documents: DocumentChoice[] };

export type ExerciseNarrowResult<T> =
  | { readonly kind: 'no_evidence' }
  | { readonly kind: 'evidence'; readonly documentId: string; readonly candidate?: DiscoveryCandidate; readonly passages: T[] }
  | { readonly kind: 'choose_document'; readonly documents: DocumentChoice[] };

export const DECISIVE_SCORE_RATIO = 1.6;
const DEFAULT_MAX_CHOICES = 5;

function clampChoices(maxChoices?: number): number {
  if (typeof maxChoices !== 'number' || !Number.isSafeInteger(maxChoices)) return DEFAULT_MAX_CHOICES;
  return Math.max(2, Math.min(maxChoices, 6));
}

export function toDocumentChoice(candidate: DiscoveryCandidate): DocumentChoice {
  return {
    documentId: candidate.documentId,
    title: candidate.title,
    fileName: candidate.fileName,
    ...(candidate.subjectName && candidate.subjectName !== 'No subject'
      ? { subjectName: candidate.subjectName }
      : {}),
  };
}

function sanitizeCandidates(candidates: readonly DiscoveryCandidate[]): DiscoveryCandidate[] {
  const seen = new Set<string>();
  const valid: DiscoveryCandidate[] = [];
  for (const row of candidates) {
    if (
      !row ||
      typeof row.documentId !== 'string' ||
      row.documentId.trim().length === 0 ||
      typeof row.matchScore !== 'number' ||
      !Number.isFinite(row.matchScore) ||
      row.matchScore <= 0
    ) {
      continue;
    }
    if (seen.has(row.documentId)) continue;
    seen.add(row.documentId);
    valid.push(row);
  }
  return valid;
}

export function decideDiscoveryOutcome(
  rawCandidates: readonly DiscoveryCandidate[],
  options: { readonly isExerciseQuery: boolean; readonly maxChoices?: number },
): DiscoveryDecision {
  const candidates = sanitizeCandidates(rawCandidates);
  if (candidates.length === 0) {
    return { kind: 'needs_scope' };
  }

  const maxChoices = clampChoices(options.maxChoices);
  const indexed = candidates.filter(c => c.hasPassages);
  const unindexed = candidates.filter(c => !c.hasPassages);

  if (indexed.length === 0) {
    if (unindexed.length === 1) {
      return {
        kind: 'check_unindexed',
        documentId: unindexed[0].documentId,
        candidate: unindexed[0],
      };
    }
    return {
      kind: 'choose_document',
      documents: unindexed.slice(0, maxChoices).map(toDocumentChoice),
    };
  }

  const topIndexed = indexed[0];
  const strongerUnindexed = unindexed.filter(
    u => u.metadataMatch && u.matchScore > topIndexed.matchScore,
  );
  if (strongerUnindexed.length > 0) {
    return {
      kind: 'choose_document',
      documents: [...strongerUnindexed, ...indexed].slice(0, maxChoices).map(toDocumentChoice),
    };
  }

  if (indexed.length === 1) {
    return {
      kind: 'select_document',
      documentId: topIndexed.documentId,
      candidate: topIndexed,
    };
  }

  if (options.isExerciseQuery) {
    const shortlist = indexed.slice(0, 5);
    return {
      kind: 'narrow_exercise',
      documentIds: shortlist.map(c => c.documentId),
      candidates: shortlist,
    };
  }

  const [top, second] = indexed;
  const onlyTopHasPassageHits = top.passageHits >= 1 && second.passageHits === 0;
  const decisiveLead =
    top.passageHits >= 1 &&
    second.matchScore > 0 &&
    top.matchScore >= second.matchScore * DECISIVE_SCORE_RATIO;

  if (onlyTopHasPassageHits || decisiveLead) {
    return {
      kind: 'select_document',
      documentId: top.documentId,
      candidate: top,
    };
  }

  return {
    kind: 'choose_document',
    documents: indexed.slice(0, maxChoices).map(toDocumentChoice),
  };
}

export function narrowExercisePassages<T extends { readonly document_id: string }>(
  passages: readonly T[],
  candidates: readonly DiscoveryCandidate[],
  options: number | { readonly maxChoices?: number; readonly topicScores?: ReadonlyMap<string, number> } = DEFAULT_MAX_CHOICES,
): ExerciseNarrowResult<T> {
  if (passages.length === 0) {
    return { kind: 'no_evidence' };
  }

  const maxChoices = typeof options === 'number' ? options : options.maxChoices;
  const topicScores = typeof options === 'number' ? undefined : options.topicScores;

  const byDoc = new Map<string, T[]>();
  for (const passage of passages) {
    let list = byDoc.get(passage.document_id);
    if (!list) {
      list = [];
      byDoc.set(passage.document_id, list);
    }
    list.push(passage);
  }

  const candidateById = new Map(candidates.map(c => [c.documentId, c]));
  const matchedDocIds = [...byDoc.keys()];

  if (matchedDocIds.length === 1) {
    const documentId = matchedDocIds[0];
    return {
      kind: 'evidence',
      documentId,
      candidate: candidateById.get(documentId),
      passages: byDoc.get(documentId) ?? [],
    };
  }

  const survivingCandidates = candidates.filter(c => byDoc.has(c.documentId));
  if (topicScores && topicScores.size > 0 && survivingCandidates.length >= 2) {
    const topicMatched = survivingCandidates
      .map(candidate => ({
        candidate,
        topicScore: topicScores.get(candidate.documentId) ?? 0,
      }))
      .filter(entry => Number.isFinite(entry.topicScore) && entry.topicScore > 0)
      .sort((a, b) => b.topicScore - a.topicScore);

    if (
      topicMatched.length === 1 ||
      (topicMatched.length >= 2 &&
        topicMatched[0].topicScore >= topicMatched[1].topicScore * DECISIVE_SCORE_RATIO)
    ) {
      const winner = topicMatched[0].candidate;
      return {
        kind: 'evidence',
        documentId: winner.documentId,
        candidate: winner,
        passages: byDoc.get(winner.documentId) ?? [],
      };
    }
  }

  const limit = clampChoices(maxChoices);
  const orderedChoices: DocumentChoice[] = [];
  for (const candidate of survivingCandidates) {
    orderedChoices.push(toDocumentChoice(candidate));
    if (orderedChoices.length >= limit) break;
  }
  for (const docId of matchedDocIds) {
    if (orderedChoices.length >= limit) break;
    if (!candidateById.has(docId)) {
      orderedChoices.push({ documentId: docId, title: docId, fileName: '' });
    }
  }

  return {
    kind: 'choose_document',
    documents: orderedChoices,
  };
}

function normalizeLabel(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Sprint 3 (T3.5 / F17): Exact deterministic parent-document / part disambiguation.
 * Matches exact normalized title/file stem ONLY; never silently guesses via longest substring
 * when duplicate labels or multiple partial matches exist, and requires 0 embedding calls.
 */
export function disambiguateExactParentLabel(
  rawCandidates: readonly DiscoveryCandidate[],
  requestedLabel: string,
  maxChoices?: number,
):
  | { readonly kind: 'exact_match'; readonly documentId: string; readonly candidate: DiscoveryCandidate; readonly embeddingCalls: 0 }
  | { readonly kind: 'choose_document'; readonly documents: DocumentChoice[]; readonly embeddingCalls: 0 }
  | { readonly kind: 'no_exact_match'; readonly embeddingCalls: 0 } {
  const target = normalizeLabel(requestedLabel);
  if (!target) {
    return { kind: 'no_exact_match', embeddingCalls: 0 };
  }
  const candidates = sanitizeCandidates(rawCandidates);
  const exactMatches = candidates.filter(
    (c) => normalizeLabel(c.title) === target || normalizeLabel(c.fileName) === target,
  );
  if (exactMatches.length === 1) {
    return {
      kind: 'exact_match',
      documentId: exactMatches[0].documentId,
      candidate: exactMatches[0],
      embeddingCalls: 0,
    };
  }
  if (exactMatches.length > 1) {
    return {
      kind: 'choose_document',
      documents: exactMatches.slice(0, clampChoices(maxChoices)).map(toDocumentChoice),
      embeddingCalls: 0,
    };
  }
  return { kind: 'no_exact_match', embeddingCalls: 0 };
}

import type { ScoredPassageRow } from './hybrid-retrieval.ts';

export type PassageAnchor = {
  readonly document_id: string;
  readonly page_number: number;
  readonly passage_number: number;
};

export interface PassageNeighborRow {
  readonly anchor_document_id: string;
  readonly anchor_page_number: number;
  readonly anchor_passage_number: number;
  readonly relation: string;
  readonly document_id: string;
  readonly page_number: number;
  readonly passage_number: number;
  readonly passage: string;
  readonly extraction_method: string;
}

export interface PassageContinuation {
  readonly page: number;
  readonly passageNumber: number;
  readonly excerpt: string;
  readonly position: 'before' | 'after';
}

export interface ExpandableCitation {
  readonly documentId: string;
  readonly title: string;
  readonly page: number;
  readonly passageNumber: number;
  readonly excerpt: string;
  readonly mimeType: string;
  readonly extractionMethod: string;
  readonly continuations?: PassageContinuation[];
}

const CORRECTIVE_STOPWORDS = new Set([
  'les', 'des', 'une', 'aux', 'dans', 'pour', 'par', 'sur', 'avec', 'sans', 'sous',
  'entre', 'vers', 'chez', 'est', 'sont', 'etre', 'avoir', 'fait', 'faire', 'comme',
  'plus', 'moins', 'tres', 'tout', 'tous', 'toute', 'toutes', 'cette', 'cet', 'ces',
  'qui', 'que', 'quoi', 'dont', 'quel', 'quelle', 'quels', 'quelles', 'comment',
  'pourquoi', 'quand', 'combien', 'mais', 'donc', 'alors', 'ainsi', 'aussi', 'elle',
  'elles', 'nous', 'vous', 'leur', 'leurs', 'son', 'ses', 'mon', 'mes', 'ton', 'tes',
  'notre', 'votre', 'the', 'and', 'for', 'from', 'with', 'that', 'this', 'what',
  'when', 'where', 'which', 'how', 'why', 'are', 'was', 'were', 'can', 'does', 'about',
  'explique', 'expliquer', 'explain', 'trouve', 'trouver', 'find', 'donne', 'donner',
  'montre', 'montrer', 'calcule', 'calculer', 'resous', 'resoudre', 'corrige', 'corriger',
  'aide', 'aider', 'help', 'solve', 'show', 'give', 'cours', 'document', 'fichier', 'pdf',
  'fonctionne', 'fonctionner', 'definition', 'definir', 'signifie', 'signifier',
  'marche', 'marcher', 'role', 'exemple', 'exemples', 'resume', 'resumer',
  'etape', 'etapes', 'methode', 'methodes', 'principe', 'principes',
]);

const NEW_EXERCISE_HEADING_RE =
  /^\s*(?:exercice|exercise|probl[eè]me|problem|chapitre|chapter|partie|part)\s+(?:(?:n[°ºo]\.?|num[eé]ro|number)\s*|#\s*)?(\d{1,8}(?:\.\d{1,8}){0,2}\p{L}{0,3})/iu;

const EXERCISE_LABEL_RE =
  /\b(?:exercice|exercise)\s+(?:(?:n[°ºo]\.?|num[eé]ro|number)\s*|#\s*)?(\d{1,8}(?:\.\d{1,8}){0,2}\p{L}{0,3})(?![\p{L}\p{M}\p{N}]|\.\d)/iu;

const CONTINUATION_KEYWORD_START_RE =
  /^\s*(?:(?:\d{1,2}[.)]|[a-z][.)]|[ivx]{1,4}[.)])\s+|(?:preuve|d[eé]monstration|proof|solution|corollaire|remarque|suite|ainsi|donc|d['’]o[uù]|on\s+en\s+d[eé]duit)\b)/iu;

const LEADING_KEYWORD_START_RE =
  /^\s*(?:(?:[2-9][.)]|[b-z][.)]|ii+[.)])\s+|(?:preuve|d[eé]monstration|proof|solution|corollaire|suite)\b)/iu;

const LOWERCASE_START_RE = /^\s*[a-zàâäéèêëîïôöùûüç]/u;

function startsMidItem(excerpt: string): boolean {
  return LEADING_KEYWORD_START_RE.test(excerpt) || LOWERCASE_START_RE.test(excerpt);
}

function startsContinuation(excerpt: string): boolean {
  return CONTINUATION_KEYWORD_START_RE.test(excerpt) || LOWERCASE_START_RE.test(excerpt);
}

const INCOMPLETE_END_RE = /(?:[:,;=(\[]|\.{3}|…)\s*$/;
const TERMINAL_END_RE = /[.!?»"”)\]]\s*$/;

function foldPrefixStem(raw: string): string {
  let s = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (s.length > 4 && s.endsWith('s')) {
    s = s.slice(0, -1);
  }
  if (s.length > 6 && s.endsWith('elle')) {
    s = s.slice(0, -2); // differentielle -> differentiel
  } else if (s.length > 5 && s.endsWith('ee')) {
    s = s.slice(0, -1); // derivee -> derive
  } else if (s.length > 6 && s.endsWith('ale')) {
    s = s.slice(0, -1); // integrale -> integral
  }
  return s;
}

export function buildCorrectiveFoldedTerms(question: string): string[] {
  if (typeof question !== 'string' || !question.trim()) return [];
  const words =
    question
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? [];

  const seen = new Set<string>();
  const terms: string[] = [];
  for (const word of words) {
    if (word.length < 3 || word.length > 24 || CORRECTIVE_STOPWORDS.has(word)) continue;
    const stem = foldPrefixStem(word);
    if (!/^[a-z0-9]{3,24}$/.test(stem) || seen.has(stem)) continue;
    seen.add(stem);
    terms.push(stem);
    if (terms.length >= 8) break;
  }
  return terms;
}

function foldPassageWords(text: string): string[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  const words =
    text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? [];
  return words.filter((w) => w.length >= 3 && w.length <= 48);
}

function passageMatchesFoldedTerm(passageWords: readonly string[], term: string): boolean {
  if (term.length >= 4) {
    return passageWords.some((w) => w.startsWith(term));
  }
  return passageWords.includes(term);
}

export function filterCorrectivePassages<T extends ScoredPassageRow>(
  question: string,
  rows: readonly T[],
  options: { readonly limit?: number; readonly minIdfCoverage?: number } = {},
): T[] {
  const limit = Math.max(1, Math.min(options.limit ?? 10, 20));
  const minIdfCoverage = options.minIdfCoverage ?? 0.3;
  if (rows.length === 0) return [];

  const uniqueRows: T[] = [];
  const seenKeys = new Set<string>();
  for (const row of rows) {
    const key = `${row.document_id}:${row.page_number}:${row.passage_number}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    uniqueRows.push(row);
  }

  const queryTerms = buildCorrectiveFoldedTerms(question);
  if (queryTerms.length === 0) return [];

  // Score passages using the exact same folded-prefix semantics as the corrective SQL RPC,
  // isolating per-(document_id, page_number) IDF buckets across multi-document chapters.
  const pageMatches = new Map<string, Set<string>>();
  const rowMatches = new Map<string, Set<string>>();
  for (const row of uniqueRows) {
    const key = `${row.document_id}:${row.page_number}:${row.passage_number}`;
    const docPage = `${row.document_id}:${row.page_number}`;
    const words = foldPassageWords(row.passage);
    const matched = new Set<string>();
    for (const term of queryTerms) {
      if (passageMatchesFoldedTerm(words, term)) {
        matched.add(term);
      }
    }
    rowMatches.set(key, matched);
    let pageSet = pageMatches.get(docPage);
    if (!pageSet) {
      pageSet = new Set<string>();
      pageMatches.set(docPage, pageSet);
    }
    for (const term of matched) pageSet.add(term);
  }

  // Compute IDF strictly over active query terms (df > 0 in candidate batch) so an
  // unmatched conversational word never gets maximal df=0 weight and drops valid 3+ page hits.
  const pageCount = pageMatches.size;
  const df = new Map<string, number>();
  for (const pageSet of pageMatches.values()) {
    for (const term of pageSet) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  const activeTerms = queryTerms.filter((t) => (df.get(t) ?? 0) > 0);
  if (activeTerms.length === 0) return [];

  const termWeight = new Map<string, number>();
  let totalActiveIdf = 0;
  for (const term of activeTerms) {
    const w = Math.log((pageCount + 1) / ((df.get(term) ?? 0) + 0.5));
    termWeight.set(term, w);
    totalActiveIdf += w;
  }

  const metricsByKey = new Map<string, { matchedCount: number; activeIdfCoverage: number }>();
  for (const row of uniqueRows) {
    const key = `${row.document_id}:${row.page_number}:${row.passage_number}`;
    const matched = rowMatches.get(key) ?? new Set<string>();
    let matchedIdf = 0;
    for (const term of matched) {
      matchedIdf += termWeight.get(term) ?? 0;
    }
    metricsByKey.set(key, {
      matchedCount: matched.size,
      activeIdfCoverage: totalActiveIdf > 0 ? matchedIdf / totalActiveIdf : 0,
    });
  }

  const admitted = uniqueRows.filter((row) => {
    const key = `${row.document_id}:${row.page_number}:${row.passage_number}`;
    const m = metricsByKey.get(key);
    if (!m || m.matchedCount < 1) return false;
    if (activeTerms.length === 1 || m.matchedCount >= 2) return true;
    return m.activeIdfCoverage >= minIdfCoverage;
  });

  admitted.sort((a, b) => {
    const keyA = `${a.document_id}:${a.page_number}:${a.passage_number}`;
    const keyB = `${b.document_id}:${b.page_number}:${b.passage_number}`;
    const mA = metricsByKey.get(keyA);
    const mB = metricsByKey.get(keyB);
    const stemDiff = (mB?.matchedCount ?? 0) - (mA?.matchedCount ?? 0);
    if (stemDiff !== 0) return stemDiff;
    const idfDiff = (mB?.activeIdfCoverage ?? 0) - (mA?.activeIdfCoverage ?? 0);
    if (Math.abs(idfDiff) > 1e-12) return idfDiff > 0 ? 1 : -1;
    if (b.lexical_score !== a.lexical_score) return b.lexical_score - a.lexical_score;
    if (a.document_id !== b.document_id) return a.document_id < b.document_id ? -1 : 1;
    if (a.page_number !== b.page_number) return a.page_number - b.page_number;
    return a.passage_number - b.passage_number;
  });

  return admitted.slice(0, limit);
}

export function looksIncompletePassage(excerpt: string): boolean {
  const trimmed = excerpt.trim();
  if (!trimmed) return false;
  if (INCOMPLETE_END_RE.test(trimmed)) return true;
  if (!TERMINAL_END_RE.test(trimmed)) return true;
  return trimmed.length >= 450;
}

export function selectExpansionAnchors(
  citations: readonly ExpandableCitation[],
  options: { readonly isExerciseQuery?: boolean; readonly maxAnchors?: number } = {},
): PassageAnchor[] {
  const maxAnchors = Math.max(1, Math.min(options.maxAnchors ?? 3, 6));
  const anchors: PassageAnchor[] = [];
  const seen = new Set<string>();

  for (const citation of citations) {
    if (anchors.length >= maxAnchors) break;
    const needsCheck =
      Boolean(options.isExerciseQuery) ||
      looksIncompletePassage(citation.excerpt) ||
      startsMidItem(citation.excerpt);
    if (!needsCheck) continue;
    const key = `${citation.documentId}:${citation.page}:${citation.passageNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push({
      document_id: citation.documentId,
      page_number: citation.page,
      passage_number: citation.passageNumber,
    });
  }

  return anchors;
}

function startsDifferentHeading(primaryExcerpt: string, neighborExcerpt: string): boolean {
  const headingMatch = NEW_EXERCISE_HEADING_RE.exec(neighborExcerpt);
  if (!headingMatch) return false;
  const headingLower = headingMatch[0].trim().toLowerCase();
  // Always stop at a new Chapter / Part boundary.
  if (/^(?:chapitre|chapter|partie|part)\b/.test(headingLower)) return true;
  const primaryEx = EXERCISE_LABEL_RE.exec(primaryExcerpt);
  const neighborLabel = headingMatch[1].toLowerCase();
  if (!primaryEx) return true;
  return primaryEx[1].toLowerCase() !== neighborLabel;
}

export function attachPassageContinuations<T extends ExpandableCitation>(
  citations: readonly T[],
  neighbors: readonly PassageNeighborRow[],
  options: { readonly isExerciseQuery?: boolean } = {},
): T[] {
  if (citations.length === 0 || neighbors.length === 0) {
    return [...citations];
  }

  const primaryKeys = new Set(
    citations.map((c) => `${c.documentId}:${c.page}:${c.passageNumber}`),
  );
  const byAnchor = new Map<string, PassageNeighborRow[]>();
  for (const neighbor of neighbors) {
    const anchorKey = `${neighbor.anchor_document_id}:${neighbor.anchor_page_number}:${neighbor.anchor_passage_number}`;
    let list = byAnchor.get(anchorKey);
    if (!list) {
      list = [];
      byAnchor.set(anchorKey, list);
    }
    list.push(neighbor);
  }

  const usedNeighbors = new Set<string>();

  return citations.map((citation) => {
    const anchorKey = `${citation.documentId}:${citation.page}:${citation.passageNumber}`;
    const candidates = byAnchor.get(anchorKey);
    if (!candidates || candidates.length === 0) return citation;

    const prev = candidates.find((n) => n.relation === 'prev_same_page');
    const nextSamePage = candidates.find((n) => n.relation === 'next_same_page');
    const nextPageStart = candidates.find((n) => n.relation === 'next_page_start');

    const attached: PassageContinuation[] = [];

    if (prev && startsMidItem(citation.excerpt)) {
      const prevKey = `${prev.document_id}:${prev.page_number}:${prev.passage_number}`;
      if (
        !primaryKeys.has(prevKey) &&
        !usedNeighbors.has(prevKey) &&
        (INCOMPLETE_END_RE.test(prev.passage) || !TERMINAL_END_RE.test(prev.passage))
      ) {
        usedNeighbors.add(prevKey);
        attached.push({
          page: prev.page_number,
          passageNumber: prev.passage_number,
          excerpt: prev.passage,
          position: 'before',
        });
      }
    }

    // Prefer immediate same-page successor; only spill to next page when anchor is last on its page.
    const nextCandidate = nextSamePage ?? nextPageStart;
    if (nextCandidate) {
      const nextKey = `${nextCandidate.document_id}:${nextCandidate.page_number}:${nextCandidate.passage_number}`;
      const allowedContinuation =
        !primaryKeys.has(nextKey) &&
        !usedNeighbors.has(nextKey) &&
        !startsDifferentHeading(citation.excerpt, nextCandidate.passage) &&
        (Boolean(options.isExerciseQuery) ||
          looksIncompletePassage(citation.excerpt) ||
          startsContinuation(nextCandidate.passage));

      if (allowedContinuation) {
        usedNeighbors.add(nextKey);
        attached.push({
          page: nextCandidate.page_number,
          passageNumber: nextCandidate.passage_number,
          excerpt: nextCandidate.passage,
          position: 'after',
        });
      }
    }

    if (attached.length === 0) return citation;
    return {
      ...citation,
      continuations: attached,
    };
  });
}

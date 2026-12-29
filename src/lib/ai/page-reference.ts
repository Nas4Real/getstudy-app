/**
 * GetStudy AI Assistant v2 (Slice 1) — Deterministic Multilingual Page-Reference Parser,
 * Page-Balanced Citation Selector, and Bounded Mid-Sentence Continuation Guard.
 *
 * Pure zero-dependency leaf module (browser- and Node-safe).
 *
 * Guardrails enforced:
 * - Supports FR, EN, AR, Darija, and Arabic-Indic numerals (٠١٢٣٤٥٦٧٨٩ / ۰۱۲۳۴۵۶۷۸۹).
 * - Distinguishes invalid page numbers (`page 0`, `page -1`, `page 999`, reversed ranges)
 *   and overly wide ranges (>3 pages) from ordinary topic queries (`kind: 'none'`).
 * - Strictly avoids false positives on `"1re année"`, `"1ère partie"`, `"exercice 1"`,
 *   `"chapitre 2"`, C pointers (`int *p = &x`, `p = 3`), and `"page web"`.
 * - Default interpretation is physical PDF viewer page number (`1..500`).
 */

export const MAX_PHYSICAL_PAGE = 500;
export const MAX_PAGES_PER_QUERY = 3;

export type PageReferenceParseResult =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'pages';
      readonly pages: readonly number[];
      readonly rawMatch: string;
    }
  | {
      readonly kind: 'range_too_wide';
      readonly startPage: number;
      readonly endPage: number;
      readonly requestedCount: number;
      readonly rawMatch: string;
    }
  | {
      readonly kind: 'invalid_page';
      readonly reason: 'non_positive' | 'exceeds_max' | 'reversed_range';
      readonly rawMatch: string;
    };

const ARABIC_INDIC_DIGIT_MAP: Readonly<Record<string, string>> = Object.freeze({
  '\u0660': '0', '\u0661': '1', '\u0662': '2', '\u0663': '3', '\u0664': '4',
  '\u0665': '5', '\u0666': '6', '\u0667': '7', '\u0668': '8', '\u0669': '9',
  '\u06F0': '0', '\u06F1': '1', '\u06F2': '2', '\u06F3': '3', '\u06F4': '4',
  '\u06F5': '5', '\u06F6': '6', '\u06F7': '7', '\u06F8': '8', '\u06F9': '9',
});

function normalizeIndicDigits(text: string): string {
  return text.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (ch) => ARABIC_INDIC_DIGIT_MAP[ch] ?? ch);
}

function foldLatinForPageMatch(text: string): string {
  return normalizeIndicDigits(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

const FR_EN_ORDINAL_MAP: Readonly<Record<string, number>> = Object.freeze({
  '1ere': 1, '1re': 1, '1er': 1, '1st': 1, premiere: 1, premier: 1, first: 1,
  '2eme': 2, '2e': 2, '2nd': 2, deuxieme: 2, seconde: 2, second: 2,
  '3eme': 3, '3e': 3, '3rd': 3, troisieme: 3, third: 3,
  '4eme': 4, '4e': 4, '4th': 4, quatrieme: 4, fourth: 4,
  '5eme': 5, '5e': 5, '5th': 5, cinquieme: 5, fifth: 5,
  '6eme': 6, '6e': 6, '6th': 6, sixieme: 6, sixth: 6,
  '7eme': 7, '7e': 7, '7th': 7, septieme: 7, seventh: 7,
  '8eme': 8, '8e': 8, '8th': 8, huitieme: 8, eighth: 8,
  '9eme': 9, '9e': 9, '9th': 9, neuvieme: 9, ninth: 9,
  '10eme': 10, '10e': 10, '10th': 10, dixieme: 10, tenth: 10,
});

const AR_ORDINAL_MAP: Readonly<Record<string, number>> = Object.freeze({
  'الأولى': 1,
  'الاولى': 1,
  'اولى': 1,
  'أولى': 1,
  'الثانية': 2,
  'الثانيه': 2,
  'ثانية': 2,
  'الثالثة': 3,
  'الثالثه': 3,
  'ثالثة': 3,
  'الرابعة': 4,
  'الرابعه': 4,
  'رابعة': 4,
  'الخامسة': 5,
  'الخامسه': 5,
  'خامسة': 5,
});

// Explicit ranges: "pages 2-4", "pages 2 à 4", "pages 2 to 4", "pp. 2-3", "p. 2-3", "صفحات 2-4", "الصفحات 2 إلى 4"
// Lookbehind excludes '.' so dotted abbreviations like "T.P. 2" or "C.P. 2" never match "p. 2".
const LATIN_RANGE_RE =
  /(?<![\p{L}\p{N}_*&.])(?:pages?|pp\.|pgs?\.?|p\.)\s*(?:n[°ºo]\.?\s*|#\s*)?(-?\d{1,6})\s*(?:-|–|—|\ba\b|\bto\b|\band\b|\bet\b)\s*(-?\d{1,6})(?![\p{L}\p{N}_])/iu;

const AR_RANGE_RE =
  /(?:الصفحات|صفحات|الصفحة|صفحة)\s*(?:رقم\s*)?(-?\d{1,6})\s*(?:-|–|—|إلى|الى|حتى|و)\s*(-?\d{1,6})(?![\p{L}\p{N}_])/u;

// Explicit single numeric page: "page 1", "p. 3", "p.3", "pg 5", "page -1", "page 0", "page 999"
// Notice: bare `p` WITHOUT `.` is intentionally excluded (C pointers `*p`, `p = 3`), and `.` is excluded
// before `p.` so dotted abbreviations like "T.P. 2" or "C.P. 2" never match!
const LATIN_SINGLE_RE =
  /(?<![\p{L}\p{N}_*&.])(?:pages?|pg\.?|p\.)\s*(?:n[°ºo]\.?\s*|#\s*)?(-?\d{1,6})(?![\p{L}\p{N}_]|\.\d)/iu;

const AR_SINGLE_RE =
  /(?:الصفحة|صفحة)\s*(?:رقم\s*)?(-?\d{1,6})(?![\p{L}\p{N}_])/u;

// FR/EN ordinal BEFORE "page": "la 1ere page", "premiere page", "the 2nd page", "third page"
const LATIN_ORDINAL_BEFORE_RE =
  /(?<![\p{L}\p{N}_])(1ere|1re|1er|1st|premiere|premier|first|2eme|2e|2nd|deuxieme|seconde|second|3eme|3e|3rd|troisieme|third|4eme|4e|4th|quatrieme|fourth|5eme|5e|5th|cinquieme|fifth|6eme|6e|6th|sixieme|sixth|7eme|7e|7th|septieme|seventh|8eme|8e|8th|huitieme|eighth|9eme|9e|9th|neuvieme|ninth|10eme|10e|10th|dixieme|tenth)\s+page(?![\p{L}\p{N}_])/iu;

// FR/EN ordinal AFTER "page": "page 1ere", "page 1re", "page 2e"
const LATIN_ORDINAL_AFTER_RE =
  /(?<![\p{L}\p{N}_])page\s+(1ere|1re|1er|1st|premiere|2eme|2e|2nd|3eme|3e|3rd|4eme|4e|4th|5eme|5e|5th|6eme|6e|6th|7eme|7e|7th|8eme|8e|8th|9eme|9e|9th|10eme|10e|10th)(?![\p{L}\p{N}_])/iu;

// AR ordinal AFTER "الصفحة / صفحة": "الصفحة الأولى", "صفحة ثانية"
const AR_ORDINAL_RE =
  /(?:الصفحة|صفحة)\s+(الأولى|الاولى|اولى|أولى|الثانية|الثانيه|ثانية|الثالثة|الثالثه|ثالثة|الرابعة|الرابعه|رابعة|الخامسة|الخامسه|خامسة)(?![\p{L}\p{N}_])/u;

function buildRangeResult(
  rawStart: string,
  rawEnd: string,
  rawMatch: string,
  isConnectorAnd: boolean,
): PageReferenceParseResult {
  const start = Number.parseInt(rawStart, 10);
  const end = Number.parseInt(rawEnd, 10);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    return { kind: 'invalid_page', reason: 'exceeds_max', rawMatch };
  }
  if (start < 1 || end < 1) {
    return { kind: 'invalid_page', reason: 'non_positive', rawMatch };
  }
  if (start > MAX_PHYSICAL_PAGE || end > MAX_PHYSICAL_PAGE) {
    return { kind: 'invalid_page', reason: 'exceeds_max', rawMatch };
  }
  if (isConnectorAnd) {
    const unique = [...new Set([start, end])].sort((a, b) => a - b);
    return { kind: 'pages', pages: unique, rawMatch };
  }
  if (end < start) {
    return { kind: 'invalid_page', reason: 'reversed_range', rawMatch };
  }
  const count = end - start + 1;
  if (count > MAX_PAGES_PER_QUERY) {
    return {
      kind: 'range_too_wide',
      startPage: start,
      endPage: end,
      requestedCount: count,
      rawMatch,
    };
  }
  const pages: number[] = [];
  for (let p = start; p <= end; p += 1) {
    pages.push(p);
  }
  return { kind: 'pages', pages, rawMatch };
}

function buildSingleResult(rawNum: string, rawMatch: string): PageReferenceParseResult {
  const page = Number.parseInt(rawNum, 10);
  if (!Number.isSafeInteger(page)) {
    return { kind: 'invalid_page', reason: 'exceeds_max', rawMatch };
  }
  if (page < 1) {
    return { kind: 'invalid_page', reason: 'non_positive', rawMatch };
  }
  if (page > MAX_PHYSICAL_PAGE) {
    return { kind: 'invalid_page', reason: 'exceeds_max', rawMatch };
  }
  return { kind: 'pages', pages: [page], rawMatch };
}

/**
 * Parses an explicit physical PDF page reference (or bounded 1..3 page range) from
 * a student's FR/EN/AR/Darija question.
 */
export function parsePageReference(question: string): PageReferenceParseResult {
  if (typeof question !== 'string' || question.trim().length === 0) {
    return { kind: 'none' };
  }

  const normalizedAr = normalizeIndicDigits(question);
  const folded = foldLatinForPageMatch(question);

  // 1. Check explicit ranges first so "pages 2-4" isn't partially captured as "page 2".
  const latinRange = LATIN_RANGE_RE.exec(folded);
  if (latinRange) {
    const isAnd = /\b(?:and|et)\b/i.test(latinRange[0]);
    return buildRangeResult(latinRange[1]!, latinRange[2]!, latinRange[0].trim(), isAnd);
  }

  const arRange = AR_RANGE_RE.exec(normalizedAr);
  if (arRange) {
    const isAnd = /و/.test(arRange[0]);
    return buildRangeResult(arRange[1]!, arRange[2]!, arRange[0].trim(), isAnd);
  }

  // 2. Check FR/EN/AR ordinals before falling through to single numeric patterns.
  const latinOrdBefore = LATIN_ORDINAL_BEFORE_RE.exec(folded);
  if (latinOrdBefore) {
    const page = FR_EN_ORDINAL_MAP[latinOrdBefore[1]!.toLowerCase()];
    if (page !== undefined) {
      return { kind: 'pages', pages: [page], rawMatch: latinOrdBefore[0].trim() };
    }
  }

  const latinOrdAfter = LATIN_ORDINAL_AFTER_RE.exec(folded);
  if (latinOrdAfter) {
    const page = FR_EN_ORDINAL_MAP[latinOrdAfter[1]!.toLowerCase()];
    if (page !== undefined) {
      return { kind: 'pages', pages: [page], rawMatch: latinOrdAfter[0].trim() };
    }
  }

  const arOrd = AR_ORDINAL_RE.exec(normalizedAr);
  if (arOrd) {
    const page = AR_ORDINAL_MAP[arOrd[1]!];
    if (page !== undefined) {
      return { kind: 'pages', pages: [page], rawMatch: arOrd[0].trim() };
    }
  }

  // 3. Check explicit single numeric page references (including invalid <=0 / >500 bounds).
  const latinSingle = LATIN_SINGLE_RE.exec(folded);
  if (latinSingle) {
    return buildSingleResult(latinSingle[1]!, latinSingle[0].trim());
  }

  const arSingle = AR_SINGLE_RE.exec(normalizedAr);
  if (arSingle) {
    return buildSingleResult(arSingle[1]!, arSingle[0].trim());
  }

  return { kind: 'none' };
}

const ANAPHORIC_PAGE_LATIN_RE =
  /\b(?:cette\s+(?:meme\s+)?page|la\s+meme\s+page|sur\s+cette\s+page|pour\s+cette\s+page|de\s+cette\s+page|this\s+(?:same\s+)?page|that\s+page|the\s+same\s+page|hadhi\s+(?:el\s+|l)?safha|nafs\s+(?:el\s+|l)?safha)\b/i;

const ANAPHORIC_PAGE_AR_RE = /(?:هذه\s+الصفحة|هذي\s+الصفحة|نفس\s+الصفحة|تلك\s+الصفحة)/u;

const ANAPHORIC_DOC_OR_PAGE_LATIN_RE =
  /\b(?:cette\s+(?:meme\s+)?page|la\s+meme\s+page|ce\s+(?:cours|chapitre|document|pdf|fichier|support)|this\s+(?:same\s+)?page|that\s+page|the\s+same\s+page|this\s+(?:document|chapter|course|pdf|file)|hadhi\s+(?:el\s+|l)?safha|nafs\s+(?:el\s+|l)?safha)\b/i;

const ANAPHORIC_DOC_OR_PAGE_AR_RE =
  /(?:هذه\s+الصفحة|هذي\s+الصفحة|نفس\s+الصفحة|تلك\s+الصفحة|هذا\s+(?:الدرس|الفصل|الملف|المستند))/u;

export function isAnaphoricPageReference(question: string): boolean {
  if (typeof question !== 'string' || question.trim().length === 0) return false;
  return (
    ANAPHORIC_PAGE_LATIN_RE.test(foldLatinForPageMatch(question)) ||
    ANAPHORIC_PAGE_AR_RE.test(question)
  );
}

export function isAnaphoricDocumentOrPageFollowUp(question: string): boolean {
  if (typeof question !== 'string' || question.trim().length === 0) return false;
  return (
    ANAPHORIC_DOC_OR_PAGE_LATIN_RE.test(foldLatinForPageMatch(question)) ||
    ANAPHORIC_DOC_OR_PAGE_AR_RE.test(question)
  );
}

const EXPLICIT_OTHER_DOC_MENTION_RE =
  /[«»"“”]|(?<!\b(?:ce|cet|cette|this)\s+)\b(?:(?:chapitre|chapter|document|pdf|fichier|module|matiere|td|tp)\s+[a-z0-9]|cours\s+(?:de\s+|d['’])[a-z0-9])/i;

const EXPLICIT_OTHER_DOC_AR_RE =
  /(?<![\p{L}\p{N}])(?<!(?:هذا|هذه)\s+)(?:(?:الفصل|الملف|المستند|المادة|ملف|مستند|مادة)\s+[\p{L}\p{N}]|(?:في|من)\s+(?:الدرس|درس)\s+[\p{L}\p{N}])/u;

/**
 * Returns true when an unattached follow-up in an existing document conversation should
 * inherit the most recent document scope (e.g. "pour cette page", "ce cours", or a
 * standalone page shift like "explique la page 2" that does not name another document).
 */
export function shouldInheritConversationDocument(question: string): boolean {
  if (typeof question !== 'string' || question.trim().length === 0) return false;
  const folded = foldLatinForPageMatch(question);
  if (EXPLICIT_OTHER_DOC_MENTION_RE.test(folded) || EXPLICIT_OTHER_DOC_AR_RE.test(question)) {
    return false;
  }
  if (isAnaphoricDocumentOrPageFollowUp(question)) return true;
  return parsePageReference(question).kind !== 'none';
}

/**
 * Resolves an anaphoric page follow-up ("pour cette page", "this page", "هذه الصفحة")
 * by scanning the most recent user turns in conversation history for an explicit page reference.
 * Never invents a page when no prior user turn referenced one.
 */
export function resolveAnaphoricPageReference(
  question: string,
  history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[],
): PageReferenceParseResult {
  if (!isAnaphoricPageReference(question) || !Array.isArray(history) || history.length === 0) {
    return { kind: 'none' };
  }
  let checkedUserTurns = 0;
  for (let i = history.length - 1; i >= 0 && checkedUserTurns < 6; i -= 1) {
    const turn = history[i];
    if (!turn || turn.role !== 'user' || typeof turn.content !== 'string') continue;
    checkedUserTurns += 1;
    const parsed = parsePageReference(turn.content);
    if (parsed.kind === 'pages') {
      return parsed;
    }
  }
  return { kind: 'none' };
}

export interface PageBalancedSelectionResult<T> {
  readonly selected: T[];
  readonly omittedCount: number;
  readonly coveredPages: number[];
}

/**
 * Selects up to `maxCitations` citations fairly across all `requestedPages` using
 * round-robin order (`p1#1, p2#1, p3#1, p1#2, ...`), then returns them sorted by
 * `(page ASC, passageNumber ASC)` so multi-page prompts never drop later pages.
 */
export function selectPageBalancedCitations<
  T extends { readonly page: number; readonly passageNumber: number },
>(
  citations: readonly T[],
  requestedPages: readonly number[] | undefined,
  maxCitations = 6,
): PageBalancedSelectionResult<T> {
  const cap = Math.max(1, Math.trunc(maxCitations));
  if (!requestedPages || requestedPages.length <= 1 || citations.length <= cap) {
    const sliced = citations.slice(0, cap);
    const covered = [...new Set(sliced.map((c) => c.page))].sort((a, b) => a - b);
    return {
      selected: [...sliced],
      omittedCount: Math.max(0, citations.length - sliced.length),
      coveredPages: covered,
    };
  }

  const orderedPages = [...new Set(requestedPages)].sort((a, b) => a - b);
  const buckets = new Map<number, T[]>();
  const other: T[] = [];
  for (const page of orderedPages) {
    buckets.set(page, []);
  }
  const sortedInput = [...citations].sort((a, b) =>
    a.page !== b.page ? a.page - b.page : a.passageNumber - b.passageNumber,
  );
  for (const item of sortedInput) {
    const bucket = buckets.get(item.page);
    if (bucket) bucket.push(item);
    else other.push(item);
  }

  const picked: T[] = [];
  let madeProgress = true;
  while (picked.length < cap && madeProgress) {
    madeProgress = false;
    for (const page of orderedPages) {
      if (picked.length >= cap) break;
      const bucket = buckets.get(page);
      if (bucket && bucket.length > 0) {
        picked.push(bucket.shift()!);
        madeProgress = true;
      }
    }
  }
  for (const extra of other) {
    if (picked.length >= cap) break;
    picked.push(extra);
  }

  picked.sort((a, b) => (a.page !== b.page ? a.page - b.page : a.passageNumber - b.passageNumber));
  const covered = [...new Set(picked.map((c) => c.page))].sort((a, b) => a - b);
  return {
    selected: picked,
    omittedCount: Math.max(0, citations.length - picked.length),
    coveredPages: covered,
  };
}

const TERMINAL_SENTENCE_END_RE = /[.!?:;…؟。)\]"»'’]$/u;

/**
 * Returns true only when a passage looks truncated mid-sentence at the end of a page,
 * allowing a bounded single-page adjacent continuation (<= 400 chars from page N+1 passage 1).
 */
export function endsMidSentence(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 40) return false;
  return !TERMINAL_SENTENCE_END_RE.test(trimmed);
}

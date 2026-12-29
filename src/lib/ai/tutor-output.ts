import { createHash } from 'node:crypto';
import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';
import type {
  CalloutVariant,
  ClaimProvenance,
  PlotAnnotation,
  PlotAnnotationKind,
  PlotCoordinateTuple,
  PlotSeries,
  PlotSeriesStyle,
  PlotSeriesTone,
  TableColumnAlign,
  ValidatedCalloutBlock,
  ValidatedFormulaBlock,
  ValidatedPlotBlock,
  ValidatedStepsBlock,
  ValidatedTableBlock,
  ValidatedTextBlock,
  ValidatedTutorBlock,
  ValidatedVariationTableBlock,
  VariationDerivativeMark,
  VariationDerivativeSign,
  VariationTableInterval,
  VariationTablePoint,
  VariationTrend,
  VariationVerticalAlign,
  VerifiedCitation,
} from './tutor-types.ts';

export type {
  CalloutVariant,
  ClaimProvenance,
  PlotAnnotation,
  PlotAnnotationKind,
  PlotCoordinateTuple,
  PlotSeries,
  PlotSeriesStyle,
  PlotSeriesTone,
  TableColumnAlign,
  ValidatedCalloutBlock,
  ValidatedFormulaBlock,
  ValidatedPlotBlock,
  ValidatedStepsBlock,
  ValidatedTableBlock,
  ValidatedTextBlock,
  ValidatedTutorBlock,
  ValidatedVariationTableBlock,
  VariationDerivativeMark,
  VariationDerivativeSign,
  VariationTableInterval,
  VariationTablePoint,
  VariationTrend,
  VariationVerticalAlign,
  VerifiedCitation,
};

export interface ValidateTutorDraftContext {
  readonly canonicalSpans: readonly CanonicalEvidenceSpan[];
  readonly groundingMode?: 'course_grounded' | 'general_no_evidence';
}

export interface ValidatedTutorProjection {
  readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence' | 'validation_failed';
  readonly blocks: readonly ValidatedTutorBlock[];
  readonly rejectedBlockCount: number;
  readonly reason?: string;
  readonly truncated?: boolean;
}

export class TutorOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TutorOutputError';
  }
}

const ALLOWED_PROVENANCE = new Set<string>(['source', 'general', 'derived', 'account_receipt']);
const ALLOWED_CALLOUT_VARIANTS = new Set<string>(['tip', 'warning', 'note']);
const ALLOWED_TABLE_ALIGN = new Set<string>(['left', 'center', 'right']);
const ALLOWED_VARIATION_DERIVATIVE_MARKS = new Set<string>(['0', '||', 'undef', '']);
const ALLOWED_VARIATION_DERIVATIVE_SIGNS = new Set<string>(['+', '-', '0', 'undef']);
const ALLOWED_VARIATION_TRENDS = new Set<string>(['up', 'down', 'const', 'undef']);
const ALLOWED_VARIATION_VALIGN = new Set<string>(['top', 'middle', 'bottom']);
const ALLOWED_PLOT_TONES = new Set<string>(['primary', 'secondary', 'accent', 'muted']);
const ALLOWED_PLOT_STYLES = new Set<string>(['solid', 'dashed']);
const ALLOWED_PLOT_ANNOTATION_KINDS = new Set<string>([
  'point',
  'vertical_asymptote',
  'horizontal_asymptote',
]);

export const TUTOR_OUTPUT_LIMITS = Object.freeze({
  maxBlocks: 24,
  maxTextChars: 4000,
  maxLatexChars: 1000,
  maxTitleChars: 160,
  maxSteps: 12,
  maxStepChars: 1000,
  maxCitationsPerBlock: 12,
  minCitationQuoteChars: 4,
  preferredCitationQuoteChars: 8,
  maxAbstainReasonChars: 400,
  maxBlockIdChars: 64,
  maxDerivedFromIds: 8,
  maxTableColumns: 8,
  maxTableRows: 24,
  maxTableCellChars: 240,
  minVariationPoints: 2,
  maxVariationPoints: 9,
  maxVariationVariableChars: 24,
  maxVariationLabelChars: 48,
  maxPlotSeries: 4,
  maxPlotPointsPerSeries: 200,
  maxPlotAnnotations: 8,
  maxPlotLabelChars: 64,
  maxPlotCoordAbs: 1_000_000_000,
});

const MAX_BLOCKS = TUTOR_OUTPUT_LIMITS.maxBlocks;
const MAX_TEXT_CHARS = TUTOR_OUTPUT_LIMITS.maxTextChars;
const MAX_LATEX_CHARS = TUTOR_OUTPUT_LIMITS.maxLatexChars;
const MAX_TITLE_CHARS = TUTOR_OUTPUT_LIMITS.maxTitleChars;
const MAX_STEPS = TUTOR_OUTPUT_LIMITS.maxSteps;
const MAX_STEP_CHARS = TUTOR_OUTPUT_LIMITS.maxStepChars;
const MAX_CITATIONS_PER_BLOCK = TUTOR_OUTPUT_LIMITS.maxCitationsPerBlock;
const MIN_CITATION_QUOTE_CHARS = TUTOR_OUTPUT_LIMITS.minCitationQuoteChars;
const PREFERRED_CITATION_QUOTE_CHARS = TUTOR_OUTPUT_LIMITS.preferredCitationQuoteChars;
const MAX_ABSTAIN_REASON_CHARS = TUTOR_OUTPUT_LIMITS.maxAbstainReasonChars;
const MAX_BLOCK_ID_CHARS = TUTOR_OUTPUT_LIMITS.maxBlockIdChars;
const MAX_DERIVED_FROM_IDS = TUTOR_OUTPUT_LIMITS.maxDerivedFromIds;
const SAFE_BLOCK_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const PURE_DIGITS_RE = /^\d+$/;
const MATH_SIGNAL_RE = /[=<>±×÷^√∫∑\\]/;

// Reject raw HTML/XML/SVG tags (including slash-separated attributes and `<` inside attributes)
// while allowing mathematical inequalities ("0 < x et y > 1"), inner products ("<u, v>"), and bra-ket notation ("<x|H|y>").
const UNSAFE_HTML_TAG_RE =
  /<!--|<!doctype|<\?|<\/[a-z][a-z0-9:-]*(?:\s|>|$)|<(?:abbr|animate|animatemotion|animatetransform|applet|area|article|aside|audio|base|bdi|bdo|blockquote|body|br|button|canvas|caption|center|cite|code|col|colgroup|data|datalist|dd|del|details|dfn|dialog|div|dl|dt|em|embed|feimage|fieldset|figcaption|figure|font|footer|foreignobject|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|marquee|math|menu|meta|meter|nav|noscript|object|ol|optgroup|option|output|param|picture|portal|pre|progress|rp|rt|ruby|samp|script|section|select|set|slot|small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|track|ul|use|var|video|wbr|xml|xmp|untrusted_[a-z_]+)(?=[\s/>]|$)|<[abipqsu](?:\s*\/?>|[\s/]+[a-z_:][a-z0-9_.:-]*\s*=)|<[a-z][a-z0-9:-]*(?:[\s/]+[a-z_:][a-z0-9_.:-]*\s*=|\s*\/>)|\bon[a-z]+\s*=/i;

const UNSAFE_URI_RE =
  /\b(?:javascript|vbscript)\s*:|\bdata\s*:\s*(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/javascript|application\/javascript)/i;

// Reject KaTeX HTML/link/file/macro-definition/expansion primitives across both formula blocks and math-bearing prose.
const UNSAFE_KATEX_RE =
  /\\(?:href|url|htmlClass|htmlStyle|htmlId|htmlData|htmlExtension|includegraphics|write|input|include|openout|def|gdef|edef|xdef|let|catcode|newcommand|renewcommand|providecommand|global|expandafter|csname)\b/i;

function decodeHtmlEntitiesForSecurityCheck(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/[\x00-\x1F\x7F]/g, '');
}

function hasUnsafeHtmlOrUri(value: string): boolean {
  if (UNSAFE_HTML_TAG_RE.test(value) || UNSAFE_URI_RE.test(value)) return true;
  if (value.includes('&#')) {
    const decoded = decodeHtmlEntitiesForSecurityCheck(value);
    if (UNSAFE_HTML_TAG_RE.test(decoded) || UNSAFE_URI_RE.test(decoded)) return true;
  }
  return false;
}

function isSafeBoundedText(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string') return false;
  if (value.includes('\0')) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || value.length > maxLen) return false;
  if (hasUnsafeHtmlOrUri(value) || UNSAFE_KATEX_RE.test(value)) return false;
  return true;
}

export function isSafeBoundedTutorText(value: unknown, maxLen: number): value is string {
  return isSafeBoundedText(value, maxLen);
}

function isSafeTableCell(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string') return false;
  if (value.includes('\0') || value.length > maxLen) return false;
  if (value.trim().length === 0) return true;
  if (hasUnsafeHtmlOrUri(value) || UNSAFE_KATEX_RE.test(value)) return false;
  return true;
}

export function isSafeTutorTableCell(value: unknown, maxLen: number): value is string {
  return isSafeTableCell(value, maxLen);
}

function isFiniteBoundedCoord(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Math.abs(value) <= TUTOR_OUTPUT_LIMITS.maxPlotCoordAbs
  );
}

function parsePlotDomain(raw: unknown): readonly [number, number] | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const [min, max] = raw;
  if (!isFiniteBoundedCoord(min) || !isFiniteBoundedCoord(max)) return null;
  if (!(min < max)) return null;
  return [min, max];
}

function validateTableBlock(
  obj: Record<string, unknown>,
  meta: { readonly id?: string; readonly derivedFrom?: readonly string[] },
  provenance: Exclude<ClaimProvenance, 'account_receipt'>,
  citations: readonly VerifiedCitation[],
): ValidatedTableBlock | null {
  if (obj.caption !== undefined && obj.caption !== null && !isSafeBoundedText(obj.caption, MAX_TITLE_CHARS)) {
    return null;
  }
  if (
    !Array.isArray(obj.headers) ||
    obj.headers.length < 1 ||
    obj.headers.length > TUTOR_OUTPUT_LIMITS.maxTableColumns
  ) {
    return null;
  }
  const headers: string[] = [];
  for (const h of obj.headers) {
    if (!isSafeBoundedText(h, TUTOR_OUTPUT_LIMITS.maxTableCellChars)) return null;
    headers.push(h);
  }
  if (
    !Array.isArray(obj.rows) ||
    obj.rows.length < 1 ||
    obj.rows.length > TUTOR_OUTPUT_LIMITS.maxTableRows
  ) {
    return null;
  }
  const rows: string[][] = [];
  for (const rawRow of obj.rows) {
    if (!Array.isArray(rawRow) || rawRow.length !== headers.length) return null;
    const cleanRow: string[] = [];
    for (const cell of rawRow) {
      if (!isSafeTableCell(cell, TUTOR_OUTPUT_LIMITS.maxTableCellChars)) return null;
      cleanRow.push(cell);
    }
    rows.push(cleanRow);
  }
  let align: TableColumnAlign[] | undefined;
  if (obj.align !== undefined) {
    if (!Array.isArray(obj.align) || obj.align.length !== headers.length) return null;
    align = [];
    for (const entry of obj.align) {
      if (typeof entry !== 'string' || !ALLOWED_TABLE_ALIGN.has(entry)) return null;
      align.push(entry as TableColumnAlign);
    }
  }
  return {
    ...meta,
    type: 'table_block',
    provenance,
    ...(typeof obj.caption === 'string' ? { caption: obj.caption } : {}),
    headers,
    rows,
    ...(align ? { align } : {}),
    citations,
  };
}

function validateVariationTableBlock(
  obj: Record<string, unknown>,
  meta: { readonly id?: string; readonly derivedFrom?: readonly string[] },
  provenance: Exclude<ClaimProvenance, 'account_receipt'>,
  citations: readonly VerifiedCitation[],
): ValidatedVariationTableBlock | null {
  if (obj.title !== undefined && obj.title !== null && !isSafeBoundedText(obj.title, MAX_TITLE_CHARS)) {
    return null;
  }
  if (!isSafeBoundedText(obj.variable, TUTOR_OUTPUT_LIMITS.maxVariationVariableChars)) return null;
  if (!isSafeBoundedText(obj.functionLabel, TUTOR_OUTPUT_LIMITS.maxVariationLabelChars)) return null;
  if (
    obj.derivativeLabel !== undefined &&
    obj.derivativeLabel !== null &&
    !isSafeBoundedText(obj.derivativeLabel, TUTOR_OUTPUT_LIMITS.maxVariationLabelChars)
  ) {
    return null;
  }
  if (
    !Array.isArray(obj.points) ||
    obj.points.length < TUTOR_OUTPUT_LIMITS.minVariationPoints ||
    obj.points.length > TUTOR_OUTPUT_LIMITS.maxVariationPoints
  ) {
    return null;
  }
  if (!Array.isArray(obj.intervals) || obj.intervals.length !== obj.points.length - 1) {
    return null;
  }

  const points: VariationTablePoint[] = [];
  for (const rawPt of obj.points) {
    if (!rawPt || typeof rawPt !== 'object' || Array.isArray(rawPt)) return null;
    const pt = rawPt as Record<string, unknown>;
    if (!isSafeBoundedText(pt.x, TUTOR_OUTPUT_LIMITS.maxVariationLabelChars)) return null;
    if (
      pt.derivativeMark !== undefined &&
      (typeof pt.derivativeMark !== 'string' || !ALLOWED_VARIATION_DERIVATIVE_MARKS.has(pt.derivativeMark))
    ) {
      return null;
    }
    if (pt.discontinuous !== undefined && typeof pt.discontinuous !== 'boolean') return null;
    const discontinuous = pt.discontinuous === true;
    if (
      pt.value !== undefined &&
      !isSafeBoundedText(pt.value, TUTOR_OUTPUT_LIMITS.maxVariationLabelChars)
    ) {
      return null;
    }
    if (
      pt.leftValue !== undefined &&
      !isSafeBoundedText(pt.leftValue, TUTOR_OUTPUT_LIMITS.maxVariationLabelChars)
    ) {
      return null;
    }
    if (
      pt.rightValue !== undefined &&
      !isSafeBoundedText(pt.rightValue, TUTOR_OUTPUT_LIMITS.maxVariationLabelChars)
    ) {
      return null;
    }
    if (!discontinuous && (pt.leftValue !== undefined || pt.rightValue !== undefined)) {
      return null;
    }
    if (discontinuous && pt.value !== undefined) {
      return null;
    }
    if (
      pt.verticalAlign !== undefined &&
      (typeof pt.verticalAlign !== 'string' || !ALLOWED_VARIATION_VALIGN.has(pt.verticalAlign))
    ) {
      return null;
    }
    points.push({
      x: pt.x,
      ...(typeof pt.derivativeMark === 'string'
        ? { derivativeMark: pt.derivativeMark as VariationDerivativeMark }
        : {}),
      ...(discontinuous ? { discontinuous: true } : {}),
      ...(typeof pt.value === 'string' ? { value: pt.value } : {}),
      ...(typeof pt.leftValue === 'string' ? { leftValue: pt.leftValue } : {}),
      ...(typeof pt.rightValue === 'string' ? { rightValue: pt.rightValue } : {}),
      ...(typeof pt.verticalAlign === 'string'
        ? { verticalAlign: pt.verticalAlign as VariationVerticalAlign }
        : {}),
    });
  }

  const intervals: VariationTableInterval[] = [];
  for (const rawIv of obj.intervals) {
    if (!rawIv || typeof rawIv !== 'object' || Array.isArray(rawIv)) return null;
    const iv = rawIv as Record<string, unknown>;
    if (typeof iv.trend !== 'string' || !ALLOWED_VARIATION_TRENDS.has(iv.trend)) return null;
    if (
      iv.derivativeSign !== undefined &&
      (typeof iv.derivativeSign !== 'string' || !ALLOWED_VARIATION_DERIVATIVE_SIGNS.has(iv.derivativeSign))
    ) {
      return null;
    }
    intervals.push({
      ...(typeof iv.derivativeSign === 'string'
        ? { derivativeSign: iv.derivativeSign as VariationDerivativeSign }
        : {}),
      trend: iv.trend as VariationTrend,
    });
  }

  return {
    ...meta,
    type: 'variation_table_block',
    provenance,
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    variable: obj.variable,
    functionLabel: obj.functionLabel,
    ...(typeof obj.derivativeLabel === 'string' ? { derivativeLabel: obj.derivativeLabel } : {}),
    points,
    intervals,
    citations,
  };
}

function validatePlotBlock(
  obj: Record<string, unknown>,
  meta: { readonly id?: string; readonly derivedFrom?: readonly string[] },
  provenance: Exclude<ClaimProvenance, 'account_receipt'>,
  citations: readonly VerifiedCitation[],
): ValidatedPlotBlock | null {
  if (obj.title !== undefined && obj.title !== null && !isSafeBoundedText(obj.title, MAX_TITLE_CHARS)) {
    return null;
  }
  if (!isSafeBoundedText(obj.xLabel, TUTOR_OUTPUT_LIMITS.maxPlotLabelChars)) return null;
  if (!isSafeBoundedText(obj.yLabel, TUTOR_OUTPUT_LIMITS.maxPlotLabelChars)) return null;

  const xDomain = parsePlotDomain(obj.xDomain);
  const yDomain = parsePlotDomain(obj.yDomain);
  if (!xDomain || !yDomain) return null;

  if (
    !Array.isArray(obj.series) ||
    obj.series.length < 1 ||
    obj.series.length > TUTOR_OUTPUT_LIMITS.maxPlotSeries
  ) {
    return null;
  }

  const series: PlotSeries[] = [];
  for (const rawSeries of obj.series) {
    if (!rawSeries || typeof rawSeries !== 'object' || Array.isArray(rawSeries)) return null;
    const s = rawSeries as Record<string, unknown>;
    if (!isSafeBoundedText(s.label, TUTOR_OUTPUT_LIMITS.maxPlotLabelChars)) return null;
    if (s.tone !== undefined && (typeof s.tone !== 'string' || !ALLOWED_PLOT_TONES.has(s.tone))) {
      return null;
    }
    if (s.style !== undefined && (typeof s.style !== 'string' || !ALLOWED_PLOT_STYLES.has(s.style))) {
      return null;
    }
    if (
      !Array.isArray(s.points) ||
      s.points.length < 2 ||
      s.points.length > TUTOR_OUTPUT_LIMITS.maxPlotPointsPerSeries
    ) {
      return null;
    }
    const cleanPoints: (PlotCoordinateTuple | null)[] = [];
    let finitePointCount = 0;
    let currentRun = 0;
    let maxRun = 0;
    for (const rawPt of s.points) {
      if (rawPt === null) {
        cleanPoints.push(null);
        currentRun = 0;
        continue;
      }
      if (!Array.isArray(rawPt) || rawPt.length !== 2) return null;
      const [px, py] = rawPt;
      if (!isFiniteBoundedCoord(px) || !isFiniteBoundedCoord(py)) return null;
      cleanPoints.push([px, py]);
      finitePointCount += 1;
      currentRun += 1;
      if (currentRun > maxRun) maxRun = currentRun;
    }
    if (finitePointCount < 2 || maxRun < 2) return null;
    series.push({
      label: s.label,
      ...(typeof s.tone === 'string' ? { tone: s.tone as PlotSeriesTone } : {}),
      ...(typeof s.style === 'string' ? { style: s.style as PlotSeriesStyle } : {}),
      points: cleanPoints,
    });
  }

  let annotations: PlotAnnotation[] | undefined;
  if (obj.annotations !== undefined) {
    if (
      !Array.isArray(obj.annotations) ||
      obj.annotations.length > TUTOR_OUTPUT_LIMITS.maxPlotAnnotations
    ) {
      return null;
    }
    annotations = [];
    for (const rawAnn of obj.annotations) {
      if (!rawAnn || typeof rawAnn !== 'object' || Array.isArray(rawAnn)) return null;
      const ann = rawAnn as Record<string, unknown>;
      if (typeof ann.kind !== 'string' || !ALLOWED_PLOT_ANNOTATION_KINDS.has(ann.kind)) return null;
      if (!isSafeBoundedText(ann.label, TUTOR_OUTPUT_LIMITS.maxPlotLabelChars)) return null;
      if (ann.kind === 'point') {
        if (!isFiniteBoundedCoord(ann.x) || !isFiniteBoundedCoord(ann.y)) return null;
        annotations.push({ kind: 'point', x: ann.x, y: ann.y, label: ann.label });
      } else if (ann.kind === 'vertical_asymptote') {
        if (!isFiniteBoundedCoord(ann.x) || ann.y !== undefined) return null;
        annotations.push({ kind: 'vertical_asymptote', x: ann.x, label: ann.label });
      } else {
        if (!isFiniteBoundedCoord(ann.y) || ann.x !== undefined) return null;
        annotations.push({ kind: 'horizontal_asymptote', y: ann.y, label: ann.label });
      }
    }
  }

  return {
    ...meta,
    type: 'plot_block',
    provenance,
    ...(typeof obj.title === 'string' ? { title: obj.title } : {}),
    xLabel: obj.xLabel,
    yLabel: obj.yLabel,
    xDomain,
    yDomain,
    series,
    ...(annotations && annotations.length > 0 ? { annotations } : {}),
    citations,
  };
}

function isSafeLatex(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.includes('\0')) return false;
  if (value.trim().length === 0 || value.length > MAX_LATEX_CHARS) return false;
  if (hasUnsafeHtmlOrUri(value) || UNSAFE_KATEX_RE.test(value)) return false;
  return true;
}

function isSubstantiveQuote(quote: string, canonicalQuote: string): boolean {
  const trimmed = quote.trim();
  if (trimmed.length === 0) return false;
  if (quote === canonicalQuote) return /[\p{L}\p{N}]/u.test(trimmed);
  if (trimmed.length < MIN_CITATION_QUOTE_CHARS) return false;
  // Require at least one alphanumeric character so punctuation-only substrings cannot qualify.
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return false;
  // Short 4-7 char substrings (P2-01) must carry mathematical signal or occur uniquely without being bare numbers like "2026".
  if (trimmed.length < PREFERRED_CITATION_QUOTE_CHARS) {
    if (PURE_DIGITS_RE.test(trimmed)) return false;
    const firstIdx = canonicalQuote.indexOf(trimmed);
    const isUniqueInSpan = firstIdx >= 0 && canonicalQuote.indexOf(trimmed, firstIdx + 1) === -1;
    if (!MATH_SIGNAL_RE.test(trimmed) && !isUniqueInSpan) return false;
  }
  return true;
}

const COMBINING_MARK_RE = /^\p{M}$/u;

function normalizeProseChar(ch: string, isLineStartListBullet: boolean): string {
  // Strictly prose-safe typography normalization ONLY (Audit v2 Q4):
  // - Curly/typographic apostrophes -> straight ASCII apostrophe
  // - Typographic quotes / guillemets -> straight ASCII double quote
  // - Line-start list-marker bullet (`•` followed by whitespace at start of string/line) -> `-`
  // NEVER maps middle-dot `·` (U+00B7), math minus `−` (U+2212), operators, or Arabic diacritics!
  if (ch === '\u2019' || ch === '\u2018' || ch === '\u02BC') return "'";
  if (ch === '\u201C' || ch === '\u201D' || ch === '\u00AB' || ch === '\u00BB') return '"';
  if (isLineStartListBullet && ch === '\u2022') return '-';
  return ch;
}

function buildProseNormalizedWithOffsets(text: string): {
  readonly normalized: string;
  readonly normToOrigStart: readonly number[];
  readonly normToOrigEndExclusive: readonly number[];
} {
  const normChars: string[] = [];
  const normToOrigStart: number[] = [];
  const normToOrigEndExclusive: number[] = [];
  let inSpace = false;
  let atLineStart = true;

  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const baseLen = cp > 0xffff ? 2 : 1;
    let clusterEnd = i + baseLen;
    // Group base codepoint with any trailing combining marks so NFC maps cleanly to exact UTF-16 bounds.
    while (clusterEnd < text.length) {
      const nextCp = text.codePointAt(clusterEnd)!;
      const nextLen = nextCp > 0xffff ? 2 : 1;
      const nextStr = text.slice(clusterEnd, clusterEnd + nextLen);
      if (!COMBINING_MARK_RE.test(nextStr)) break;
      clusterEnd += nextLen;
    }

    const rawCluster = text.slice(i, clusterEnd);
    if (/^[\s\u00A0]+$/.test(rawCluster)) {
      if (rawCluster.includes('\n') || rawCluster.includes('\r')) {
        atLineStart = true;
      }
      if (normChars.length > 0 && !inSpace) {
        normChars.push(' ');
        normToOrigStart.push(i);
        normToOrigEndExclusive.push(clusterEnd);
        inSpace = true;
      }
      i = clusterEnd;
      continue;
    }

    const nextAfterCluster = clusterEnd < text.length ? text[clusterEnd]! : '';
    const isLineStartListBullet =
      atLineStart && rawCluster === '\u2022' && /[\s\u00A0]/.test(nextAfterCluster);
    atLineStart = false;

    const nfcCluster = rawCluster.normalize('NFC');
    let j = 0;
    while (j < nfcCluster.length) {
      const nCp = nfcCluster.codePointAt(j)!;
      const nLen = nCp > 0xffff ? 2 : 1;
      const nChar = normalizeProseChar(nfcCluster.slice(j, j + nLen), isLineStartListBullet);
      for (let k = 0; k < nChar.length; k += 1) {
        normChars.push(nChar[k]!);
        normToOrigStart.push(i);
        normToOrigEndExclusive.push(clusterEnd);
      }
      j += nLen;
    }
    inSpace = false;
    i = clusterEnd;
  }

  while (normChars.length > 0 && normChars[normChars.length - 1] === ' ') {
    normChars.pop();
    normToOrigStart.pop();
    normToOrigEndExclusive.pop();
  }

  return {
    normalized: normChars.join(''),
    normToOrigStart,
    normToOrigEndExclusive,
  };
}

function findCanonicalQuoteSlice(
  canonicalQuote: string,
  candidateQuote: string,
): { readonly offset: number; readonly matchedQuote: string } | null {
  const exactOffset = canonicalQuote.indexOf(candidateQuote);
  if (exactOffset >= 0) {
    return { offset: exactOffset, matchedQuote: candidateQuote };
  }

  // Context-sensitive prose typography + whitespace/NFC fallback mapping back to exact canonical UTF-16 offsets.
  const canonicalNorm = buildProseNormalizedWithOffsets(canonicalQuote);
  const candidateNorm = buildProseNormalizedWithOffsets(candidateQuote).normalized;
  if (!candidateNorm) return null;

  const isClusterBoundaryMatch = (idx: number): boolean => {
    const lastIdx = idx + candidateNorm.length - 1;
    const startOk =
      idx === 0 ||
      canonicalNorm.normToOrigStart[idx - 1] !== canonicalNorm.normToOrigStart[idx];
    const endOk =
      lastIdx + 1 === canonicalNorm.normalized.length ||
      canonicalNorm.normToOrigStart[lastIdx + 1] !== canonicalNorm.normToOrigStart[lastIdx];
    return startOk && endOk;
  };

  let firstIdx = -1;
  let scanFrom = 0;
  while (scanFrom < canonicalNorm.normalized.length) {
    const idx = canonicalNorm.normalized.indexOf(candidateNorm, scanFrom);
    if (idx < 0) break;
    if (isClusterBoundaryMatch(idx)) {
      firstIdx = idx;
      break;
    }
    scanFrom = idx + 1;
  }
  if (firstIdx < 0) return null;

  const origStart = canonicalNorm.normToOrigStart[firstIdx]!;
  const lastNormIdx = firstIdx + candidateNorm.length - 1;
  const origEndExclusive = canonicalNorm.normToOrigEndExclusive[lastNormIdx];
  if (origEndExclusive === undefined || origEndExclusive <= origStart) return null;

  const matchedQuote = canonicalQuote.slice(origStart, origEndExclusive);
  if (!matchedQuote) return null;

  // Ambiguity guard: if another cluster-aligned normalized match exists in the span with a
  // DIFFERENT raw canonical string, fail closed rather than silently picking an ambiguous slice.
  let searchFrom = firstIdx + 1;
  while (searchFrom < canonicalNorm.normalized.length) {
    const nextIdx = canonicalNorm.normalized.indexOf(candidateNorm, searchFrom);
    if (nextIdx < 0) break;
    if (isClusterBoundaryMatch(nextIdx)) {
      const altStart = canonicalNorm.normToOrigStart[nextIdx]!;
      const altEnd = canonicalNorm.normToOrigEndExclusive[nextIdx + candidateNorm.length - 1];
      if (altEnd !== undefined && altEnd > altStart) {
        const altSlice = canonicalQuote.slice(altStart, altEnd);
        if (altSlice !== matchedQuote) {
          return null;
        }
      }
    }
    searchFrom = nextIdx + 1;
  }

  return { offset: origStart, matchedQuote };
}

type BlockRejectReason =
  | 'invalid_provenance'
  | 'invalid_block_meta'
  | 'citation_span_unknown'
  | 'citation_quote_miss'
  | 'general_mode_forbidden'
  | 'missing_source_cite'
  | 'derived_unsupported'
  | 'unsafe_content'
  | 'invalid_block_fields';

type VerifyCitationsResult =
  | { readonly ok: true; readonly citations: VerifiedCitation[] }
  | { readonly ok: false; readonly reason: 'citation_span_unknown' | 'citation_quote_miss' };

function verifyCitationsDetailed(
  rawCitations: unknown,
  spanMap: Map<string, CanonicalEvidenceSpan>,
  options?: { readonly dropUnverifiedForGeneral?: boolean },
): VerifyCitationsResult {
  if (!Array.isArray(rawCitations) || rawCitations.length > MAX_CITATIONS_PER_BLOCK) {
    return { ok: false, reason: 'citation_quote_miss' };
  }
  const verified: VerifiedCitation[] = [];
  for (const entry of rawCitations) {
    if (!entry || typeof entry !== 'object') {
      if (options?.dropUnverifiedForGeneral) continue;
      return { ok: false, reason: 'citation_quote_miss' };
    }
    const spanId = (entry as { spanId?: unknown }).spanId;
    const quote = (entry as { quote?: unknown }).quote;
    if (typeof spanId !== 'string' || typeof quote !== 'string') {
      if (options?.dropUnverifiedForGeneral) continue;
      return { ok: false, reason: 'citation_quote_miss' };
    }
    if (!isSafeBoundedText(quote, MAX_TEXT_CHARS)) {
      if (options?.dropUnverifiedForGeneral) continue;
      return { ok: false, reason: 'citation_quote_miss' };
    }

    const canonical = spanMap.get(spanId);
    if (!canonical) {
      if (options?.dropUnverifiedForGeneral) continue;
      return { ok: false, reason: 'citation_span_unknown' };
    }
    if (!isSubstantiveQuote(quote, canonical.quote)) {
      if (options?.dropUnverifiedForGeneral) continue;
      return { ok: false, reason: 'citation_quote_miss' };
    }
    const matched = findCanonicalQuoteSlice(canonical.quote, quote);
    if (!matched) {
      if (options?.dropUnverifiedForGeneral) continue;
      return { ok: false, reason: 'citation_quote_miss' };
    }
    const start = canonical.start + [...canonical.quote.slice(0, matched.offset)].length;

    verified.push({
      spanId: canonical.id,
      documentId: canonical.documentId,
      sourceVersion: canonical.sourceVersion,
      ...(canonical.representationId ? { representationId: canonical.representationId } : {}),
      ...(canonical.representationDigest ? { representationDigest: canonical.representationDigest } : {}),
      page: canonical.page,
      start,
      end: start + [...matched.matchedQuote].length,
      quoteSha256: createHash('sha256').update(matched.matchedQuote).digest('hex'),
      sourceSha256: canonical.sourceSha256,
      parser: canonical.parser,
      quote: matched.matchedQuote,
    });
  }
  return { ok: true, citations: verified };
}

function parseOptionalBlockId(rawId: unknown, seenIds: Set<string>): string | undefined | null {
  if (rawId === undefined) return undefined;
  if (typeof rawId !== 'string' || rawId.length > MAX_BLOCK_ID_CHARS || !SAFE_BLOCK_ID_RE.test(rawId)) {
    return null;
  }
  if (seenIds.has(rawId)) return null;
  return rawId;
}

function parseOptionalDerivedFrom(rawDerivedFrom: unknown): string[] | undefined | null {
  if (rawDerivedFrom === undefined) return undefined;
  if (!Array.isArray(rawDerivedFrom) || rawDerivedFrom.length > MAX_DERIVED_FROM_IDS) {
    return null;
  }
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawDerivedFrom) {
    if (typeof entry !== 'string' || entry.length > MAX_BLOCK_ID_CHARS || !SAFE_BLOCK_ID_RE.test(entry)) {
      return null;
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      refs.push(entry);
    }
  }
  return refs;
}

function validateBlock(
  raw: unknown,
  spanMap: Map<string, CanonicalEvidenceSpan>,
  seenBlockIds: Set<string>,
  groundedPriorBlockIds: ReadonlySet<string>,
  groundingMode: 'course_grounded' | 'general_no_evidence' = 'course_grounded',
  onReject?: (reason: BlockRejectReason) => void,
): ValidatedTutorBlock | null {
  const reject = (reason: BlockRejectReason): null => {
    onReject?.(reason);
    return null;
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reject('invalid_block_fields');
  const obj = raw as Record<string, unknown>;
  const provenance = obj.provenance;
  if (typeof provenance !== 'string' || !ALLOWED_PROVENANCE.has(provenance)) {
    return reject('invalid_provenance');
  }

  const blockId = parseOptionalBlockId(obj.id, seenBlockIds);
  if (blockId === null) return reject('invalid_block_meta');

  const derivedFrom = parseOptionalDerivedFrom(obj.derivedFrom);
  if (derivedFrom === null) return reject('invalid_block_meta');

  // Reject explicit null or non-array citations rather than silently coercing to [].
  // In course_grounded mode ONLY, general blocks (e.g. invented practice exercises or analogies)
  // do not claim course provenance, so unverified citation entries are dropped rather than
  // discarding the entire general block. Source, derived, and general_no_evidence remain strictly fail-closed.
  const rawCitations = obj.citations === undefined ? [] : obj.citations;
  const dropUnverifiedForGeneral =
    groundingMode === 'course_grounded' && provenance === 'general';
  const citeResult = verifyCitationsDetailed(rawCitations, spanMap, { dropUnverifiedForGeneral });
  if (!citeResult.ok) return reject(citeResult.reason);
  const citations = citeResult.citations;

  if (groundingMode === 'general_no_evidence') {
    if (provenance !== 'general' || citations.length > 0 || (derivedFrom && derivedFrom.length > 0)) {
      return reject('general_mode_forbidden');
    }
  }

  if (provenance === 'source' && citations.length === 0) {
    return reject('missing_source_cite');
  }
  // P1-01: Every derived claim must be explicitly grounded independently of rejectedBlockCount:
  // requires canonical spans AND either its own verified citations OR explicit derivedFrom referencing
  // earlier validated grounded block IDs (acyclic, never referencing rejected or ungrounded general blocks).
  if (provenance === 'derived') {
    if (spanMap.size === 0) return reject('derived_unsupported');
    const hasOwnCitations = citations.length > 0;
    const hasValidSupportingBlocks =
      Array.isArray(derivedFrom) &&
      derivedFrom.length > 0 &&
      derivedFrom.every((refId) => groundedPriorBlockIds.has(refId));
    if (!hasOwnCitations && !hasValidSupportingBlocks) {
      return reject('derived_unsupported');
    }
    if (Array.isArray(derivedFrom) && derivedFrom.some((refId) => !groundedPriorBlockIds.has(refId))) {
      return reject('derived_unsupported');
    }
  }
  // Only the server may render account receipts from live, verified snapshots.
  if (provenance === 'account_receipt' || 'snapshotSha256' in obj) {
    return reject('invalid_provenance');
  }

  const meta = {
    ...(blockId ? { id: blockId } : {}),
    ...(derivedFrom && derivedFrom.length > 0 ? { derivedFrom } : {}),
  };

  switch (obj.type) {
    case 'text_block': {
      if (!isSafeBoundedText(obj.text, MAX_TEXT_CHARS)) {
        return reject(
          typeof obj.text === 'string' && (hasUnsafeHtmlOrUri(obj.text) || UNSAFE_KATEX_RE.test(obj.text))
            ? 'unsafe_content'
            : 'invalid_block_fields',
        );
      }
      return {
        ...meta,
        type: 'text_block',
        provenance: provenance as ClaimProvenance,
        text: obj.text,
        citations,
      };
    }
    case 'formula_block': {
      if (!isSafeLatex(obj.latex)) return reject('invalid_block_fields');
      if (obj.units !== undefined && obj.units !== null && !isSafeLatex(obj.units)) {
        return reject('invalid_block_fields');
      }
      // Never trust model-authored verified:true; server always forces verified:false until deterministic AST verification.
      return {
        ...meta,
        type: 'formula_block',
        provenance: provenance as Exclude<ClaimProvenance, 'account_receipt'>,
        latex: obj.latex,
        ...(typeof obj.units === 'string' ? { units: obj.units } : {}),
        verified: false,
        citations,
      };
    }
    case 'steps_block': {
      if (!Array.isArray(obj.steps) || obj.steps.length < 1 || obj.steps.length > MAX_STEPS) {
        return reject('invalid_block_fields');
      }
      const cleanSteps: string[] = [];
      for (const step of obj.steps) {
        if (!isSafeBoundedText(step, MAX_STEP_CHARS)) {
          return reject(
            typeof step === 'string' && (hasUnsafeHtmlOrUri(step) || UNSAFE_KATEX_RE.test(step))
              ? 'unsafe_content'
              : 'invalid_block_fields',
          );
        }
        cleanSteps.push(step);
      }
      return {
        ...meta,
        type: 'steps_block',
        provenance: provenance as Exclude<ClaimProvenance, 'account_receipt'>,
        steps: cleanSteps,
        verified: false,
        citations,
      };
    }
    case 'callout_block': {
      if (typeof obj.variant !== 'string' || !ALLOWED_CALLOUT_VARIANTS.has(obj.variant)) {
        return reject('invalid_block_fields');
      }
      if (!isSafeBoundedText(obj.title, MAX_TITLE_CHARS) || !isSafeBoundedText(obj.text, MAX_TEXT_CHARS)) {
        return reject('invalid_block_fields');
      }
      return {
        ...meta,
        type: 'callout_block',
        provenance: provenance as ClaimProvenance,
        variant: obj.variant as CalloutVariant,
        title: obj.title,
        text: obj.text,
        citations,
      };
    }
    case 'table_block': {
      const tbl = validateTableBlock(
        obj,
        meta,
        provenance as Exclude<ClaimProvenance, 'account_receipt'>,
        citations,
      );
      return tbl ?? reject('invalid_block_fields');
    }
    case 'variation_table_block': {
      const vt = validateVariationTableBlock(
        obj,
        meta,
        provenance as Exclude<ClaimProvenance, 'account_receipt'>,
        citations,
      );
      return vt ?? reject('invalid_block_fields');
    }
    case 'plot_block': {
      const pl = validatePlotBlock(
        obj,
        meta,
        provenance as Exclude<ClaimProvenance, 'account_receipt'>,
        citations,
      );
      return pl ?? reject('invalid_block_fields');
    }
    default:
      return reject('invalid_block_fields');
  }
}

export function validateTutorDraft(
  draft: unknown,
  context: ValidateTutorDraftContext,
): ValidatedTutorProjection {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw new TutorOutputError('tutor draft must be a JSON object');
  }
  if (!context || !Array.isArray(context.canonicalSpans)) {
    throw new TutorOutputError('canonicalSpans context required');
  }

  const spanMap = new Map<string, CanonicalEvidenceSpan>();
  for (const span of context.canonicalSpans) {
    try {
      validateSpan(span);
    } catch {
      throw new TutorOutputError('malformed canonical span in validation context');
    }
    if (spanMap.has(span.id)) {
      throw new TutorOutputError(`duplicate canonical span id: ${span.id}`);
    }
    spanMap.set(span.id, span);
  }

  const groundingMode = context.groundingMode ?? 'course_grounded';
  if (groundingMode === 'general_no_evidence' && spanMap.size > 0) {
    throw new TutorOutputError('general_no_evidence mode cannot include canonical spans');
  }

  const obj = draft as Record<string, unknown>;
  const outcome = obj.outcome;

  if (outcome === 'no_evidence' || outcome === 'insufficient_evidence') {
    const reason =
      typeof obj.reason === 'string' && isSafeBoundedText(obj.reason, MAX_ABSTAIN_REASON_CHARS)
        ? obj.reason
        : outcome;
    return {
      status: outcome,
      blocks: [],
      rejectedBlockCount: 0,
      reason,
    };
  }

  if (outcome !== 'answer' || !Array.isArray(obj.blocks) || obj.blocks.length === 0 || obj.blocks.length > MAX_BLOCKS) {
    return {
      status: 'validation_failed',
      blocks: [],
      rejectedBlockCount: Array.isArray(obj.blocks) ? obj.blocks.length : 1,
      reason: 'invalid_draft_envelope',
    };
  }

  const validBlocks: ValidatedTutorBlock[] = [];
  const seenBlockIds = new Set<string>();
  const groundedPriorBlockIds = new Set<string>();
  let rejectedBlockCount = 0;
  let firstRejectReason: BlockRejectReason | null = null;
  for (const rawBlock of obj.blocks) {
    const validated = validateBlock(
      rawBlock,
      spanMap,
      seenBlockIds,
      groundedPriorBlockIds,
      groundingMode,
      (reason) => {
        if (firstRejectReason === null) firstRejectReason = reason;
      },
    );
    if (validated) {
      validBlocks.push(validated);
      if (validated.id) {
        seenBlockIds.add(validated.id);
        // Only source/derived blocks (which are guaranteed grounded upon passing validateBlock) may support downstream derivations.
        if (validated.provenance === 'source' || validated.provenance === 'derived') {
          groundedPriorBlockIds.add(validated.id);
        }
      }
    } else {
      rejectedBlockCount += 1;
    }
  }

  if (validBlocks.length === 0) {
    return {
      status: 'validation_failed',
      blocks: [],
      rejectedBlockCount,
      reason: firstRejectReason ? `all_blocks_rejected:${firstRejectReason}` : 'all_blocks_rejected',
    };
  }

  return {
    status: rejectedBlockCount > 0 ? 'partial' : 'completed',
    blocks: validBlocks,
    rejectedBlockCount,
  };
}

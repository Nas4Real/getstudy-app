import { createHash } from 'node:crypto';
import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';
import type {
  CalloutVariant,
  ClaimProvenance,
  ValidatedCalloutBlock,
  ValidatedFormulaBlock,
  ValidatedStepsBlock,
  ValidatedTextBlock,
  ValidatedTutorBlock,
  VerifiedCitation,
} from './tutor-types.ts';

export type {
  CalloutVariant,
  ClaimProvenance,
  ValidatedCalloutBlock,
  ValidatedFormulaBlock,
  ValidatedStepsBlock,
  ValidatedTextBlock,
  ValidatedTutorBlock,
  VerifiedCitation,
};

export interface ValidateTutorDraftContext {
  readonly canonicalSpans: readonly CanonicalEvidenceSpan[];
}

export interface ValidatedTutorProjection {
  readonly status: 'completed' | 'partial' | 'no_evidence' | 'insufficient_evidence' | 'validation_failed';
  readonly blocks: readonly ValidatedTutorBlock[];
  readonly rejectedBlockCount: number;
  readonly reason?: string;
}

export class TutorOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TutorOutputError';
  }
}

const ALLOWED_PROVENANCE = new Set<string>(['source', 'general', 'derived', 'account_receipt']);
const ALLOWED_CALLOUT_VARIANTS = new Set<string>(['tip', 'warning', 'note']);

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

function findCanonicalQuoteSlice(
  canonicalQuote: string,
  candidateQuote: string,
): { readonly offset: number; readonly matchedQuote: string } | null {
  const exactOffset = canonicalQuote.indexOf(candidateQuote);
  if (exactOffset >= 0) {
    return { offset: exactOffset, matchedQuote: candidateQuote };
  }

  // Fallback for harmless PDF line-break/whitespace collapse while mapping back to exact canonical offsets.
  const normChars: string[] = [];
  const normToOrig: number[] = [];
  let inSpace = false;
  for (let i = 0; i < canonicalQuote.length; i += 1) {
    const ch = canonicalQuote[i]!;
    if (/[\s\u00A0]/.test(ch)) {
      if (normChars.length > 0 && !inSpace) {
        normChars.push(' ');
        normToOrig.push(i);
        inSpace = true;
      }
    } else {
      normChars.push(ch);
      normToOrig.push(i);
      inSpace = false;
    }
  }
  while (normChars.length > 0 && normChars[normChars.length - 1] === ' ') {
    normChars.pop();
    normToOrig.pop();
  }
  const normalizedCanonical = normChars.join('');
  const normalizedCandidate = candidateQuote.trim().replace(/[\s\u00A0]+/g, ' ');
  if (!normalizedCandidate) return null;

  const normIdx = normalizedCanonical.indexOf(normalizedCandidate);
  if (normIdx < 0) return null;
  const origStart = normToOrig[normIdx]!;
  const lastNormIdx = normIdx + normalizedCandidate.length - 1;
  const origEndExclusive = (normToOrig[lastNormIdx] ?? origStart) + 1;
  const matchedQuote = canonicalQuote.slice(origStart, origEndExclusive);
  if (!matchedQuote) return null;
  return { offset: origStart, matchedQuote };
}

function verifyCitations(
  rawCitations: unknown,
  spanMap: Map<string, CanonicalEvidenceSpan>,
): VerifiedCitation[] | null {
  if (!Array.isArray(rawCitations) || rawCitations.length > MAX_CITATIONS_PER_BLOCK) {
    return null;
  }
  const verified: VerifiedCitation[] = [];
  for (const entry of rawCitations) {
    if (!entry || typeof entry !== 'object') return null;
    const spanId = (entry as { spanId?: unknown }).spanId;
    const quote = (entry as { quote?: unknown }).quote;
    if (typeof spanId !== 'string' || typeof quote !== 'string') return null;
    if (!isSafeBoundedText(quote, MAX_TEXT_CHARS)) return null;

    const canonical = spanMap.get(spanId);
    if (!canonical) return null;
    if (!isSubstantiveQuote(quote, canonical.quote)) return null;
    const matched = findCanonicalQuoteSlice(canonical.quote, quote);
    if (!matched) return null;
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
  return verified;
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
): ValidatedTutorBlock | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const provenance = obj.provenance;
  if (typeof provenance !== 'string' || !ALLOWED_PROVENANCE.has(provenance)) return null;

  const blockId = parseOptionalBlockId(obj.id, seenBlockIds);
  if (blockId === null) return null;

  const derivedFrom = parseOptionalDerivedFrom(obj.derivedFrom);
  if (derivedFrom === null) return null;

  // Reject explicit null or non-array citations rather than silently coercing to [].
  const rawCitations = obj.citations === undefined ? [] : obj.citations;
  const citations = verifyCitations(rawCitations, spanMap);
  if (citations === null) return null;

  if (provenance === 'source' && citations.length === 0) {
    return null;
  }
  // P1-01: Every derived claim must be explicitly grounded independently of rejectedBlockCount:
  // requires canonical spans AND either its own verified citations OR explicit derivedFrom referencing
  // earlier validated grounded block IDs (acyclic, never referencing rejected or ungrounded general blocks).
  if (provenance === 'derived') {
    if (spanMap.size === 0) return null;
    const hasOwnCitations = citations.length > 0;
    const hasValidSupportingBlocks =
      Array.isArray(derivedFrom) &&
      derivedFrom.length > 0 &&
      derivedFrom.every((refId) => groundedPriorBlockIds.has(refId));
    if (!hasOwnCitations && !hasValidSupportingBlocks) {
      return null;
    }
    if (Array.isArray(derivedFrom) && derivedFrom.some((refId) => !groundedPriorBlockIds.has(refId))) {
      return null;
    }
  }
  // Only the server may render account receipts from live, verified snapshots.
  if (provenance === 'account_receipt' || 'snapshotSha256' in obj) return null;

  const meta = {
    ...(blockId ? { id: blockId } : {}),
    ...(derivedFrom && derivedFrom.length > 0 ? { derivedFrom } : {}),
  };

  switch (obj.type) {
    case 'text_block': {
      if (!isSafeBoundedText(obj.text, MAX_TEXT_CHARS)) return null;
      return {
        ...meta,
        type: 'text_block',
        provenance: provenance as ClaimProvenance,
        text: obj.text,
        citations,
      };
    }
    case 'formula_block': {
      if (!isSafeLatex(obj.latex)) return null;
      if (obj.units !== undefined && obj.units !== null && !isSafeLatex(obj.units)) return null;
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
        return null;
      }
      const cleanSteps: string[] = [];
      for (const step of obj.steps) {
        if (!isSafeBoundedText(step, MAX_STEP_CHARS)) return null;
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
      if (typeof obj.variant !== 'string' || !ALLOWED_CALLOUT_VARIANTS.has(obj.variant)) return null;
      if (!isSafeBoundedText(obj.title, MAX_TITLE_CHARS) || !isSafeBoundedText(obj.text, MAX_TEXT_CHARS)) {
        return null;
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
    default:
      return null;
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
  for (const rawBlock of obj.blocks) {
    const validated = validateBlock(rawBlock, spanMap, seenBlockIds, groundedPriorBlockIds);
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
      reason: 'all_blocks_rejected',
    };
  }

  return {
    status: rejectedBlockCount > 0 ? 'partial' : 'completed',
    blocks: validBlocks,
    rejectedBlockCount,
  };
}

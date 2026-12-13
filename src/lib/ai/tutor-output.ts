import { createHash } from 'node:crypto';
import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';

export type ClaimProvenance = 'source' | 'general' | 'derived' | 'account_receipt';
export type CalloutVariant = 'tip' | 'warning' | 'note';

export interface VerifiedCitation {
  readonly spanId: string;
  readonly documentId: string;
  readonly sourceVersion: string;
  readonly page: number;
  readonly quote: string;
  readonly start: number;
  readonly end: number;
  readonly sourceSha256: string;
  readonly quoteSha256: string;
  readonly parser: string;
}

export interface ValidatedTextBlock {
  readonly type: 'text_block';
  readonly provenance: ClaimProvenance;
  readonly text: string;
  readonly citations: readonly VerifiedCitation[];
  readonly snapshotSha256?: string;
}

export interface ValidatedFormulaBlock {
  readonly type: 'formula_block';
  readonly provenance: Exclude<ClaimProvenance, 'account_receipt'>;
  readonly latex: string;
  readonly units?: string;
  readonly verified: false;
  readonly citations: readonly VerifiedCitation[];
}

export interface ValidatedStepsBlock {
  readonly type: 'steps_block';
  readonly provenance: Exclude<ClaimProvenance, 'account_receipt'>;
  readonly steps: readonly string[];
  readonly verified: false;
  readonly citations: readonly VerifiedCitation[];
}

export interface ValidatedCalloutBlock {
  readonly type: 'callout_block';
  readonly provenance: ClaimProvenance;
  readonly variant: CalloutVariant;
  readonly title: string;
  readonly text: string;
  readonly citations: readonly VerifiedCitation[];
  readonly snapshotSha256?: string;
}

export type ValidatedTutorBlock =
  | ValidatedTextBlock
  | ValidatedFormulaBlock
  | ValidatedStepsBlock
  | ValidatedCalloutBlock;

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

const MAX_BLOCKS = 24;
const MAX_TEXT_CHARS = 4000;
const MAX_LATEX_CHARS = 1000;
const MAX_TITLE_CHARS = 160;
const MAX_STEPS = 12;
const MAX_STEP_CHARS = 1000;
const MAX_CITATIONS_PER_BLOCK = 12;
const MIN_CITATION_QUOTE_CHARS = 4;

// Reject any raw HTML/XML tag, dangerous URI schemes/MIME types, entity-obfuscated JS URIs, and inline event handlers.
const UNSAFE_HTML_RE =
  /<\s*\/?\s*[a-z][a-z0-9:-]*(?:\s[^>]*)?>|\b(?:javascript|vbscript)\s*:|&#x?0*(?:106|6a|74|4a)\s*;|\bdata\s*:\s*(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|text\/javascript|application\/javascript)|\bon[a-z]+\s*=/i;

// Reject KaTeX HTML/link/file/macro-definition/expansion primitives across both formula blocks and math-bearing prose.
const UNSAFE_KATEX_RE =
  /\\(?:href|url|htmlClass|htmlStyle|htmlId|htmlData|htmlExtension|includegraphics|write|input|include|openout|def|gdef|edef|xdef|let|catcode|newcommand|renewcommand|providecommand|global|expandafter|csname)\b/i;

function isSafeBoundedText(value: unknown, maxLen: number): value is string {
  if (typeof value !== 'string') return false;
  if (value.includes('\0')) return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || value.length > maxLen) return false;
  if (UNSAFE_HTML_RE.test(value) || UNSAFE_KATEX_RE.test(value)) return false;
  return true;
}

function isSafeLatex(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.includes('\0')) return false;
  if (value.trim().length === 0 || value.length > MAX_LATEX_CHARS) return false;
  if (UNSAFE_HTML_RE.test(value) || UNSAFE_KATEX_RE.test(value)) return false;
  return true;
}

function isSubstantiveQuote(quote: string, canonicalQuote: string): boolean {
  const trimmed = quote.trim();
  if (trimmed.length === 0) return false;
  if (quote === canonicalQuote) return /[\p{L}\p{N}]/u.test(trimmed);
  if (trimmed.length < MIN_CITATION_QUOTE_CHARS) return false;
  // Require at least one alphanumeric character so punctuation-only substrings cannot qualify.
  return /[\p{L}\p{N}]/u.test(trimmed);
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
    const offset = canonical.quote.indexOf(quote);
    if (offset < 0 || offset !== canonical.quote.lastIndexOf(quote)) return null;
    const start = canonical.start + [...canonical.quote.slice(0,offset)].length;

    verified.push({
      spanId: canonical.id,
      documentId: canonical.documentId,
      sourceVersion: canonical.sourceVersion,
      page: canonical.page,
      start, end:start + [...quote].length,
      quoteSha256:createHash('sha256').update(quote).digest('hex'),
      sourceSha256:canonical.sourceSha256,
      parser:canonical.parser,
      quote,
    });
  }
  return verified;
}

function validateBlock(
  raw: unknown,
  spanMap: Map<string, CanonicalEvidenceSpan>,
): ValidatedTutorBlock | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const provenance = obj.provenance;
  if (typeof provenance !== 'string' || !ALLOWED_PROVENANCE.has(provenance)) return null;

  // Reject explicit null or non-array citations rather than silently coercing to [].
  const rawCitations = obj.citations === undefined ? [] : obj.citations;
  const citations = verifyCitations(rawCitations, spanMap);
  if (citations === null) return null;

  if (provenance === 'source' && citations.length === 0) {
    return null;
  }
  // Only the server may render account receipts from live, verified snapshots.
  if (provenance === 'account_receipt' || 'snapshotSha256' in obj) return null;

  switch (obj.type) {
    case 'text_block': {
      if (!isSafeBoundedText(obj.text, MAX_TEXT_CHARS)) return null;
      return {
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
      typeof obj.reason === 'string' && isSafeBoundedText(obj.reason, 400)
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
  let rejectedBlockCount = 0;
  for (const rawBlock of obj.blocks) {
    const validated = validateBlock(rawBlock, spanMap);
    if (validated) {
      validBlocks.push(validated);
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

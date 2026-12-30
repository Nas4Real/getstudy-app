/**
 * GetStudy AI Core v5.1 (PR 1) — Bounded Server-Side Semantic Normalizer & v2->Block Adapter (Q4 / F02 / F03).
 *
 * Sits between strict single-envelope v2 JSON parsing and academic/security verification:
 * 1. Validates v2 envelope (`status`, `reason`, `sections[]`) with strict bounds.
 * 2. Resolves short micro-span IDs (`S1`..`S36`) against the turn's `ImmutableMicroSpanIndex`
 *    into cryptographic `VerifiedCitation`s — NEVER letting the model forge quotes or UUIDs.
 * 3. Parses Markdown inside `section.body` with a bounded non-backtracking parser:
 *    - Extracts inline/display LaTeX expressions (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`)
 *      so `academic-verifier.ts` verifies equations across ALL provenances (not just `formula_block`!).
 *    - Extracts GFM Markdown tables (`<= 8 cols × 24 rows`) into native `ValidatedTableBlock`s.
 *    - Blocks arbitrary HTML, SVG, unsafe URIs, unsafe KaTeX, external Markdown images (`![...](...)`),
 *      and unauthorized Markdown links (`[label](http...)` / `[label](javascript:...)`).
 * 4. Enforces **Zero Citation Laundering**:
 *    - Unsupported `"course"` sections (missing/invalid `cites`) are REJECTED (withheld),
 *      NEVER silently relabeled to `"general"`!
 *    - Model-declared `"general"`/`"practice"` sections remain subject to F02 server-enforced
 *      course-claim detection in `academic-verifier.ts`.
 */

import type { ImmutableMicroSpanIndex } from './micro-spans.ts';
import {
  TUTOR_V2_ALLOWED_SECTION_KINDS,
  TUTOR_V2_ALLOWED_STATUSES,
} from './gateway/structured-schema-v2.ts';
import { TUTOR_OUTPUT_LIMITS, isSafeBoundedTutorText, isSafeTutorTableCell } from './tutor-output.ts';
import type {
  ValidatedCalloutBlock,
  ValidatedTableBlock,
  ValidatedTextBlock,
  ValidatedTutorBlock,
  VerifiedCitation,
} from './tutor-types.ts';
import type { ValidatedTutorProjection } from './tutor-output.ts';

const ALLOWED_V2_STATUS = new Set<string>(TUTOR_V2_ALLOWED_STATUSES);
const ALLOWED_V2_KINDS = new Set<string>(TUTOR_V2_ALLOWED_SECTION_KINDS);

// Block external Markdown images (`![alt](url)`) and Markdown links (`[label](url)`) so models
// cannot trigger automatic external image loading or unauthorized link navigation (Q4).
const MARKDOWN_IMAGE_OR_LINK_RE = /!?\[[^\]\n]{0,200}\]\(\s*(?:https?:|\/\/|ftp:|mailto:|data:|javascript:|vbscript:|\/)[^)\n]*\)/i;

const TABLE_SEP_CELL_RE = /^:?-{3,}:?$/;

export interface ExtractedMarkdownTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly align: readonly ('left' | 'center' | 'right')[];
}

export interface NormalizedBodySegment {
  readonly kind: 'text' | 'table';
  readonly text?: string;
  readonly table?: ExtractedMarkdownTable;
}

/**
 * Extracts all inline (`$...$`, `\(...\)`) and display (`$$...$$`, `\[...\]`) LaTeX math
 * expressions from a Markdown/prose string in strictly linear O(N) time, skipping fenced
 * and inline code spans so C pointer expressions like `*p` or bash `$HOME` in code aren't
 * mistaken for math.
 */
export function extractLatexMathExpressions(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const results: string[] = [];
  const len = text.length;
  let i = 0;

  while (i < len && results.length < 32) {
    // Skip fenced code blocks
    if (text[i] === '`' && text.startsWith('```', i)) {
      const close = text.indexOf('```', i + 3);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    // Skip inline code spans
    if (text[i] === '`') {
      const close = text.indexOf('`', i + 1);
      if (close === -1) {
        i += 1;
        continue;
      }
      i = close + 1;
      continue;
    }
    // Skip escaped dollar
    if (text[i] === '\\' && text[i + 1] === '$') {
      i += 2;
      continue;
    }
    // Display math $$...$$
    if (text[i] === '$' && text[i + 1] === '$') {
      const close = text.indexOf('$$', i + 2);
      if (close !== -1) {
        const inner = text.slice(i + 2, close).trim();
        if (inner.length > 0 && inner.length <= TUTOR_OUTPUT_LIMITS.maxLatexChars) {
          results.push(inner);
        }
        i = close + 2;
        continue;
      }
    }
    // Display math \[...\]
    if (text[i] === '\\' && text[i + 1] === '[') {
      const close = text.indexOf('\\]', i + 2);
      if (close !== -1) {
        const inner = text.slice(i + 2, close).trim();
        if (inner.length > 0 && inner.length <= TUTOR_OUTPUT_LIMITS.maxLatexChars) {
          results.push(inner);
        }
        i = close + 2;
        continue;
      }
    }
    // Inline math \(...\)
    if (text[i] === '\\' && text[i + 1] === '(') {
      const close = text.indexOf('\\)', i + 2);
      if (close !== -1) {
        const inner = text.slice(i + 2, close).trim();
        if (inner.length > 0 && inner.length <= TUTOR_OUTPUT_LIMITS.maxLatexChars) {
          results.push(inner);
        }
        i = close + 2;
        continue;
      }
    }
    // Inline math $...$ (single line, non-empty, skipping currency prices like "$5 and $10" or "$5 et $U=R/I$")
    if (text[i] === '$') {
      let j = i + 1;
      while (j < len && text[j] !== '\n') {
        if (text[j] === '\\' && text[j + 1] === '$') {
          j += 2;
          continue;
        }
        if (text[j] === '$') break;
        j += 1;
      }
      if (j < len && text[j] === '$' && j > i + 1) {
        const inner = text.slice(i + 1, j).trim();
        const afterClose = text[j + 1];
        const looksLikeCurrency =
          inner.length === 0 ||
          /^\d+(?:[.,]\d+)?$/.test(inner) ||
          /^\d+(?:[.,]\d+)?\s+[A-Za-zÀ-ÿ]/u.test(inner) ||
          (afterClose !== undefined && /\d/.test(afterClose));
        if (!looksLikeCurrency && inner.length <= TUTOR_OUTPUT_LIMITS.maxLatexChars) {
          results.push(inner);
          i = j + 1;
          continue;
        }
      }
    }
    i += 1;
  }

  return results;
}

function splitGfmRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return null;
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = inner.split('|').map((c) => c.trim());
  if (cells.length < 2 || cells.length > TUTOR_OUTPUT_LIMITS.maxTableColumns) return null;
  return cells;
}

function parseGfmAlignRow(line: string, expectedCols: number): ('left' | 'center' | 'right')[] | null {
  const cells = splitGfmRow(line);
  if (!cells || cells.length !== expectedCols) return null;
  const align: ('left' | 'center' | 'right')[] = [];
  for (const c of cells) {
    if (!TABLE_SEP_CELL_RE.test(c)) return null;
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) align.push('center');
    else if (right) align.push('right');
    else align.push('left');
  }
  return align;
}

/**
 * Splits a Markdown section body into prose segments and extracted GFM tables (skipping code fences).
 */
export function splitBodyWithGfmTables(body: string): NormalizedBodySegment[] {
  const lines = body.split(/\r?\n/);
  const segments: NormalizedBodySegment[] = [];
  let textBuf: string[] = [];
  let inCodeFence = false;

  const flushText = () => {
    const joined = textBuf.join('\n').trim();
    textBuf = [];
    if (joined.length > 0) {
      segments.push({ kind: 'text', text: joined });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().startsWith('```')) {
      inCodeFence = !inCodeFence;
      textBuf.push(line);
      i += 1;
      continue;
    }

    if (!inCodeFence && i + 1 < lines.length) {
      const headers = splitGfmRow(line);
      if (headers) {
        const align = parseGfmAlignRow(lines[i + 1]!, headers.length);
        if (align) {
          const rows: string[][] = [];
          let j = i + 2;
          while (j < lines.length && rows.length < TUTOR_OUTPUT_LIMITS.maxTableRows) {
            const rowCells = splitGfmRow(lines[j]!);
            if (!rowCells || rowCells.length !== headers.length) break;
            rows.push(rowCells);
            j += 1;
          }
          if (rows.length > 0) {
            const allSafe =
              headers.every((h) => isSafeBoundedTutorText(h, TUTOR_OUTPUT_LIMITS.maxTableCellChars)) &&
              rows.every((r) => r.every((c) => isSafeTutorTableCell(c, TUTOR_OUTPUT_LIMITS.maxTableCellChars)));
            if (allSafe) {
              flushText();
              segments.push({ kind: 'table', table: { headers, rows, align } });
              i = j;
              continue;
            }
          }
        }
      }
    }

    textBuf.push(line);
    i += 1;
  }

  flushText();
  return segments;
}

function hasUnsafeMarkdownMediaOrLink(text: string): boolean {
  return MARKDOWN_IMAGE_OR_LINK_RE.test(text);
}

function hasUnbalancedCodeFence(text: string): boolean {
  let count = 0;
  let pos = 0;
  while ((pos = text.indexOf('```', pos)) !== -1) {
    count += 1;
    pos += 3;
  }
  return count % 2 !== 0;
}

// Strictly standalone `[S1]`..`[S36]` (or `[S1, S2]`) micro-span tags ONLY — NEVER `(S1)` (math/physics system labels),
// NEVER mid-token (`<scr[S1]ipt>`, `tab[S1]`, `\hr[S1]ef`), and NEVER touching French punctuation spacing elsewhere!
const STANDALONE_MICRO_SPAN_TAG_RE =
  /(?:[ \t]+|(?<![\p{L}\p{N}_\\<`]))(?:\[S(?:[1-9]|[12]\d|3[0-6])(?:\s*,\s*S(?:[1-9]|[12]\d|3[0-6]))*\])+(?![\p{L}\p{N}_>])/gu;

/**
 * Strips redundant standalone inline micro-span citation tags (`[S1]`, `[S2][S3]`, `[S1, S2]`)
 * from prose outside fenced/inline code spans AND outside LaTeX math spans (`$...$`, `$$...$$`,
 * `\(...\)`, `\[...\]`), preserving C array syntax (`S[1]`, `tab[S1]`), STEM labels (`(S1)`),
 * and standard French punctuation spacing (` : `, ` ! `, ` ? `).
 */
export function stripInlineMicroSpanTags(text: string): string {
  if (!text.includes('[S')) return text;
  let out = '';
  let i = 0;
  const len = text.length;
  let proseStart = 0;

  const flushProse = (end: number) => {
    if (end <= proseStart) return;
    const chunk = text.slice(proseStart, end);
    if (!chunk.includes('[S')) {
      out += chunk;
      return;
    }
    out += chunk.replace(STANDALONE_MICRO_SPAN_TAG_RE, '');
  };

  while (i < len) {
    // Skip fenced code blocks (```...```)
    if (text[i] === '`' && text.startsWith('```', i)) {
      flushProse(i);
      const close = text.indexOf('```', i + 3);
      if (close === -1) {
        out += text.slice(i);
        return out.trim();
      }
      out += text.slice(i, close + 3);
      i = close + 3;
      proseStart = i;
      continue;
    }
    // Skip single or multi-backtick inline code spans (`...`, ``...``)
    if (text[i] === '`') {
      flushProse(i);
      let tickCount = 1;
      while (i + tickCount < len && text[i + tickCount] === '`') tickCount += 1;
      const delim = '`'.repeat(tickCount);
      const close = text.indexOf(delim, i + tickCount);
      if (close === -1) {
        out += text.slice(i);
        return out.trim();
      }
      out += text.slice(i, close + tickCount);
      i = close + tickCount;
      proseStart = i;
      continue;
    }
    // Skip escaped dollar
    if (text[i] === '\\' && text[i + 1] === '$') {
      i += 2;
      continue;
    }
    // Skip display math $$...$$
    if (text[i] === '$' && text[i + 1] === '$') {
      const close = text.indexOf('$$', i + 2);
      if (close !== -1) {
        flushProse(i);
        out += text.slice(i, close + 2);
        i = close + 2;
        proseStart = i;
        continue;
      }
    }
    // Skip display math \[...\] and inline math \(...\)
    if (text[i] === '\\' && (text[i + 1] === '[' || text[i + 1] === '(')) {
      const endTok = text[i + 1] === '[' ? '\\]' : '\\)';
      const close = text.indexOf(endTok, i + 2);
      if (close !== -1) {
        flushProse(i);
        out += text.slice(i, close + 2);
        i = close + 2;
        proseStart = i;
        continue;
      }
    }
    // Skip inline math $...$
    if (text[i] === '$') {
      let j = i + 1;
      while (j < len && text[j] !== '\n') {
        if (text[j] === '\\' && text[j + 1] === '$') {
          j += 2;
          continue;
        }
        if (text[j] === '$') break;
        j += 1;
      }
      if (j < len && text[j] === '$' && j > i + 1) {
        flushProse(i);
        out += text.slice(i, j + 1);
        i = j + 1;
        proseStart = i;
        continue;
      }
    }
    i += 1;
  }
  flushProse(len);
  return out.trim();
}

function resolveMicroSpanCitations(
  rawCites: unknown,
  microSpanIndex: ImmutableMicroSpanIndex | null,
  options: { readonly allowDropUnknown: boolean },
): { readonly ok: true; readonly citations: VerifiedCitation[] } | { readonly ok: false; readonly reason: 'citation_span_unknown' } {
  if (!Array.isArray(rawCites) || rawCites.length > TUTOR_OUTPUT_LIMITS.maxCitationsPerBlock) {
    return { ok: false, reason: 'citation_span_unknown' };
  }
  const seen = new Set<string>();
  const citations: VerifiedCitation[] = [];

  for (const entry of rawCites) {
    if (typeof entry !== 'string') {
      if (options.allowDropUnknown) continue;
      return { ok: false, reason: 'citation_span_unknown' };
    }
    const id = entry.trim();
    if (seen.has(id)) continue;
    const ms = microSpanIndex?.resolve(id);
    if (!ms) {
      if (options.allowDropUnknown) continue;
      return { ok: false, reason: 'citation_span_unknown' };
    }
    seen.add(id);
    citations.push({
      spanId: ms.parentSpanId,
      microSpanId: ms.shortId,
      documentId: ms.documentId,
      sourceVersion: ms.sourceVersion,
      ...(ms.representationId ? { representationId: ms.representationId } : {}),
      ...(ms.representationDigest ? { representationDigest: ms.representationDigest } : {}),
      page: ms.page,
      start: ms.start,
      end: ms.end,
      quoteSha256: ms.quoteSha256,
      sourceSha256: ms.sourceSha256,
      parser: ms.parser,
      quote: ms.quote,
    });
  }

  return { ok: true, citations };
}

function extractCalloutTitleAndBody(body: string): { title: string; text: string } {
  const m = /^\*\*([^*\n]{2,80}?)\*\*\s*[:：-]?\s*([\s\S]+)$/.exec(body.trim());
  if (m && m[1] && m[2] && m[2].trim().length > 0) {
    return { title: m[1].trim(), text: m[2].trim() };
  }
  return { title: 'Note', text: body.trim() };
}

export interface NormalizeV2DraftContext {
  readonly microSpanIndex: ImmutableMicroSpanIndex | null;
  readonly groundingMode: 'course_grounded' | 'general_no_evidence';
  readonly truncated?: boolean;
}

/**
 * Validates and normalizes a parsed `getstudy_tutor_answer_v2` object into the canonical
 * `ValidatedTutorProjection` (`ValidatedTutorBlock[]`) consumed by `verifyAcademicAnswer()`
 * and `AiAssistantView.tsx`.
 *
 * Enforces Zero Citation Laundering:
 * - Any `kind: "course"` section missing valid micro-span `cites` is REJECTED (never relabeled `general`).
 * - In `general_no_evidence` mode, `kind: "course"` or non-empty `cites` are strictly REJECTED.
 * - Unsafe HTML/SVG/URI/KaTeX, external Markdown images, unauthorized links, and unbalanced code fences are REJECTED.
 */
export function normalizeAndValidateV2Draft(
  raw: unknown,
  context: NormalizeV2DraftContext,
): ValidatedTutorProjection {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'validation_failed', blocks: [], rejectedBlockCount: 1, reason: 'invalid_draft_envelope' };
  }
  const obj = raw as Record<string, unknown>;
  const status = obj.status;
  if (typeof status !== 'string' || !ALLOWED_V2_STATUS.has(status)) {
    return { status: 'validation_failed', blocks: [], rejectedBlockCount: 1, reason: 'invalid_draft_envelope' };
  }

  if (status === 'no_evidence' || status === 'insufficient_evidence') {
    const rawReason = obj.reason;
    const hasExtraSections =
      obj.sections !== undefined && (!Array.isArray(obj.sections) || obj.sections.length > 0);
    if (hasExtraSections) {
      // v6 PR 4 graceful abstention-mismatch recovery:
      // If the model explicitly signaled `insufficient_evidence` WITH a safe non-empty `reason`
      // string AND also attached extra sections (e.g. a redundant note), honor the abstention cleanly
      // with `blocks: []` (discarding all extra sections so zero unverified claims can smuggle through)
      // instead of throwing the whole turn into an "Excerpts only" format error wall.
      // `no_evidence` with blocks or empty/null/unsafe reason STILL fails closed (`abstain_must_not_emit_blocks`).
      if (
        status === 'insufficient_evidence' &&
        Array.isArray(obj.sections) &&
        typeof rawReason === 'string' &&
        rawReason.trim().length > 0 &&
        isSafeBoundedTutorText(rawReason, TUTOR_OUTPUT_LIMITS.maxAbstainReasonChars) &&
        !hasUnsafeMarkdownMediaOrLink(rawReason)
      ) {
        return {
          status: 'insufficient_evidence',
          blocks: [],
          rejectedBlockCount: obj.sections.length,
          reason: rawReason.trim(),
        };
      }
      return { status: 'validation_failed', blocks: [], rejectedBlockCount: 1, reason: 'abstain_must_not_emit_blocks' };
    }
    if (rawReason === null || rawReason === undefined || (typeof rawReason === 'string' && rawReason.trim().length === 0)) {
      return {
        status,
        blocks: [],
        rejectedBlockCount: 0,
        reason:
          context.groundingMode === 'general_no_evidence'
            ? 'There is not enough information in this question to provide a reliable answer.'
            : 'The attached course excerpts do not contain enough information to answer this question.',
      };
    }
    if (
      typeof rawReason !== 'string' ||
      !isSafeBoundedTutorText(rawReason, TUTOR_OUTPUT_LIMITS.maxAbstainReasonChars) ||
      hasUnsafeMarkdownMediaOrLink(rawReason)
    ) {
      return { status: 'validation_failed', blocks: [], rejectedBlockCount: 1, reason: 'invalid_abstain_reason' };
    }
    return { status, blocks: [], rejectedBlockCount: 0, reason: rawReason.trim() };
  }

  if (!Array.isArray(obj.sections) || obj.sections.length === 0 || obj.sections.length > TUTOR_OUTPUT_LIMITS.maxBlocks) {
    return { status: 'validation_failed', blocks: [], rejectedBlockCount: 1, reason: 'invalid_blocks_array' };
  }

  const validBlocks: ValidatedTutorBlock[] = [];
  let rejectedSectionCount = 0;
  let firstRejectReason: string | null = null;

  const noteReject = (reason: string) => {
    rejectedSectionCount += 1;
    if (firstRejectReason === null) firstRejectReason = reason;
  };

  for (const rawSection of obj.sections) {
    if (!rawSection || typeof rawSection !== 'object' || Array.isArray(rawSection)) {
      noteReject('invalid_block_fields');
      continue;
    }
    const sec = rawSection as Record<string, unknown>;
    const kind = sec.kind;
    const body = sec.body;
    const rawCites = sec.cites;

    if (typeof kind !== 'string' || !ALLOWED_V2_KINDS.has(kind)) {
      noteReject('invalid_provenance');
      continue;
    }
    if (
      typeof body !== 'string' ||
      !isSafeBoundedTutorText(body, TUTOR_OUTPUT_LIMITS.maxTextChars) ||
      hasUnsafeMarkdownMediaOrLink(body) ||
      hasUnbalancedCodeFence(body)
    ) {
      noteReject('unsafe_content');
      continue;
    }
    if (!Array.isArray(rawCites)) {
      noteReject('invalid_block_fields');
      continue;
    }

    // Strict general_no_evidence isolation
    if (context.groundingMode === 'general_no_evidence') {
      if (kind === 'course' || rawCites.length > 0) {
        noteReject('general_mode_forbidden');
        continue;
      }
    }

    // Resolve micro-span citations strictly:
    // - `course`: strictly fail-closed on unknown IDs AND requires >= 1 verified cite (NO relabeling to general!)
    // - `general` / `practice`: in course_grounded mode, drop any accidental unknown IDs (citations=[] on general/practice)
    // - `callout`: if cites provided in course_grounded mode, resolve strictly; else general callout
    const isCourseKind = kind === 'course';
    const isCalloutWithCites = kind === 'callout' && rawCites.length > 0 && context.groundingMode === 'course_grounded';

    let citations: VerifiedCitation[] = [];
    if (isCourseKind || isCalloutWithCites) {
      const citeRes = resolveMicroSpanCitations(rawCites, context.microSpanIndex, {
        allowDropUnknown: false,
      });
      if (!citeRes.ok) {
        noteReject(citeRes.reason);
        continue;
      }
      citations = citeRes.citations;
      if (isCourseKind && citations.length === 0) {
        noteReject('missing_source_cite');
        continue;
      }
    } else if (context.groundingMode === 'course_grounded' && rawCites.length > 0) {
      // `general` / `practice` do not claim course attribution; strip accidental cites cleanly
      citations = [];
    }

    const provenance: 'source' | 'general' =
      isCourseKind || (isCalloutWithCites && citations.length > 0) ? 'source' : 'general';
    const sectionRole =
      kind === 'practice' ? ('practice' as const) : kind === 'callout' ? ('callout' as const) : undefined;

    const cleanBody = stripInlineMicroSpanTags(body);
    if (!cleanBody) {
      noteReject('invalid_block_fields');
      continue;
    }
    // P0 Security invariant: ALWAYS re-validate post-strip `cleanBody` against every output security
    // gate so splitting a forbidden tag/URI/KaTeX/code-fence with `[S1]` can NEVER bypass validation!
    if (
      !isSafeBoundedTutorText(cleanBody, TUTOR_OUTPUT_LIMITS.maxTextChars) ||
      hasUnsafeMarkdownMediaOrLink(cleanBody) ||
      hasUnbalancedCodeFence(cleanBody)
    ) {
      noteReject('unsafe_content');
      continue;
    }

    if (kind === 'callout') {
      const { title, text } = extractCalloutTitleAndBody(cleanBody);
      if (
        !isSafeBoundedTutorText(title, TUTOR_OUTPUT_LIMITS.maxTitleChars) ||
        !isSafeBoundedTutorText(text, TUTOR_OUTPUT_LIMITS.maxTextChars) ||
        hasUnsafeMarkdownMediaOrLink(title) ||
        hasUnsafeMarkdownMediaOrLink(text)
      ) {
        noteReject('unsafe_content');
        continue;
      }
      const block: ValidatedCalloutBlock = {
        type: 'callout_block',
        provenance,
        variant: 'tip',
        title,
        text,
        citations,
        ...(sectionRole ? { sectionRole } : {}),
      };
      validBlocks.push(block);
      continue;
    }

    // Split Markdown body into prose + verified GFM tables
    const segments = splitBodyWithGfmTables(cleanBody);
    if (segments.length === 0) {
      noteReject('invalid_block_fields');
      continue;
    }

    for (const seg of segments) {
      if (validBlocks.length >= TUTOR_OUTPUT_LIMITS.maxBlocks) break;
      if (seg.kind === 'table' && seg.table) {
        const tableBlock: ValidatedTableBlock = {
          type: 'table_block',
          provenance,
          headers: seg.table.headers,
          rows: seg.table.rows,
          align: seg.table.align,
          citations,
          ...(sectionRole ? { sectionRole } : {}),
        };
        validBlocks.push(tableBlock);
      } else if (seg.kind === 'text' && seg.text) {
        const textBlock: ValidatedTextBlock = {
          type: 'text_block',
          provenance,
          text: seg.text,
          citations,
          ...(sectionRole ? { sectionRole } : {}),
        };
        validBlocks.push(textBlock);
      }
    }
  }

  if (validBlocks.length === 0) {
    return {
      status: 'validation_failed',
      blocks: [],
      rejectedBlockCount: rejectedSectionCount || 1,
      reason: firstRejectReason ? `all_blocks_rejected:${firstRejectReason}` : 'all_blocks_rejected',
    };
  }

  return {
    status: rejectedSectionCount > 0 || context.truncated ? 'partial' : 'completed',
    blocks: validBlocks,
    rejectedBlockCount: rejectedSectionCount,
    ...(context.truncated ? { truncated: true } : {}),
  };
}

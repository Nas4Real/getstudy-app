/**
 * GetStudy AI Core v5.1 (PR 1) — Deterministic Immutable Micro-Span Indexer (F01).
 *
 * Splits packed `CanonicalEvidenceSpan`s into turn-scoped short IDs (`S1`..`S36`) so models
 * never copy 42-char UUIDs or verbatim PDF quote substrings inside JSON.
 *
 * Invariants:
 * - F01 True Immutability: Internal Map lives inside a private closure and is NEVER exposed;
 *   every entry and prompt item is `Object.freeze()`d and bound to `manifestSha256`.
 * - Exact Codepoint Provenance: `sliceCodepoints(parent.quote, ms.start - parent.start, ms.end - parent.start) === ms.quote`
 *   and `sha256(ms.quote) === ms.quoteSha256`.
 * - Explicit Overflow Policy: Preserves indivisible code/formula blocks up to 1,200 chars,
 *   merges short adjacent segments within the same parent span when >36 raw segments exist,
 *   and records `evidenceCoverageIncomplete: true` + `omittedSpanCount` whenever capacity overflows.
 */

import { createHash } from 'node:crypto';
import { validateSpan, type CanonicalEvidenceSpan } from './packing.ts';

export const MAX_MICRO_SPANS = 36;
export const TARGET_MICRO_SPAN_CHARS = 600;
export const INDIVISIBLE_MICRO_SPAN_MAX_CHARS = 1200;
export const SHORT_MICRO_SPAN_ID_RE = /^S(?:[1-9]|[12]\d|3[0-6])$/;

export interface CanonicalMicroSpan {
  readonly shortId: string;
  readonly parentSpanId: string;
  readonly documentId: string;
  readonly sourceVersion: string;
  readonly sourceSha256: string;
  readonly parser: string;
  readonly representationId?: string;
  readonly representationDigest?: string;
  readonly page: number;
  readonly start: number;
  readonly end: number;
  readonly quote: string;
  readonly quoteSha256: string;
  readonly manifestSha256: string;
}

export interface MicroSpanPromptItem {
  readonly id: string;
  readonly page: number;
  readonly text: string;
}

export interface ImmutableMicroSpanIndex {
  readonly manifestSha256: string;
  readonly size: number;
  readonly totalChars: number;
  readonly evidenceCoverageIncomplete: boolean;
  readonly omittedSpanCount: number;
  resolve(shortId: string): CanonicalMicroSpan | undefined;
  listPromptItems(): readonly MicroSpanPromptItem[];
  listAll(): readonly CanonicalMicroSpan[];
}

export interface BuildMicroSpanIndexOptions {
  readonly maxSpans?: number;
  readonly targetSpanChars?: number;
  readonly maxIndivisibleChars?: number;
  readonly maxTotalChars?: number;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function computeManifestDigest(spans: readonly CanonicalEvidenceSpan[]): string {
  const canonical = spans.map((s) => ({
    id: s.id,
    documentId: s.documentId,
    sourceVersion: s.sourceVersion,
    sourceSha256: s.sourceSha256,
    page: s.page,
    start: s.start,
    end: s.end,
    quoteSha256: s.quoteSha256,
  }));
  return sha256Hex(JSON.stringify(canonical));
}

function codepointLength(text: string): number {
  return Array.from(text).length;
}

const ABBREVIATION_END_RE = /(?:^|[\s(])(?:p|pg|pp|fig|ex|ch|chap|art|vol|no|n°|dr|mr|mrs|etc|vs|eq|th|def|rem|cor|prop)\.$/i;

interface RawSlice {
  readonly utf16Start: number;
  readonly utf16End: number;
}

/**
 * Splits a single passage into natural sentence/line micro-slices while never splitting inside
 * `$...$`, `$$...$$`, fenced code blocks, parentheses, decimal numbers, or common abbreviations.
 */
function splitPassageIntoRawSlices(
  text: string,
  targetSpanChars: number,
  maxIndivisibleChars: number,
): RawSlice[] {
  const len = text.length;
  if (len === 0) return [];
  if (len <= targetSpanChars) {
    return [{ utf16Start: 0, utf16End: len }];
  }

  const slices: RawSlice[] = [];
  let segStart = 0;
  let inCodeFence = false;
  let inDoubleDollar = false;
  let inSingleDollar = false;
  let parenDepth = 0;

  const pushSlice = (endIdx: number) => {
    let s = segStart;
    let e = endIdx;
    while (s < e && /\s/.test(text[s]!)) s += 1;
    while (e > s && /\s/.test(text[e - 1]!)) e -= 1;
    if (e > s) {
      slices.push({ utf16Start: s, utf16End: e });
    }
    segStart = endIdx;
  };

  for (let i = 0; i < len; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1] ?? '';

    // Track fenced code blocks (```)
    if (ch === '`' && text.startsWith('```', i)) {
      inCodeFence = !inCodeFence;
      i += 2;
      continue;
    }
    if (inCodeFence) continue;

    // Track display math ($$) and inline math ($)
    if (ch === '\\' && next === '$') {
      i += 1;
      continue;
    }
    if (ch === '$' && next === '$') {
      inDoubleDollar = !inDoubleDollar;
      i += 1;
      continue;
    }
    if (ch === '$' && !inDoubleDollar) {
      inSingleDollar = !inSingleDollar;
      continue;
    }
    if (inDoubleDollar || inSingleDollar) continue;

    if (ch === '(' || ch === '[') {
      parenDepth += 1;
      continue;
    }
    if ((ch === ')' || ch === ']') && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth > 0) continue;

    const segLen = i + 1 - segStart;

    // Natural line break boundary (e.g. bullet list, heading, C code line)
    if (ch === '\n' && segLen >= 40) {
      pushSlice(i + 1);
      continue;
    }

    // Sentence-ending punctuation (. ! ? ؟ ؛)
    if (ch === '.' || ch === '!' || ch === '?' || ch === '؟' || ch === '؛') {
      // Never split decimal numbers (3.14) or identifiers (stdio.h)
      if (ch === '.' && i > 0 && i + 1 < len && /[0-9a-zA-Z_]/.test(text[i - 1]!) && /[0-9a-zA-Z_]/.test(next)) {
        continue;
      }
      // Require whitespace or end-of-text after punctuation
      if (i + 1 < len && !/\s/.test(next)) continue;
      // Avoid splitting after common abbreviations like "p. 1" or "Fig. 2"
      if (ch === '.' && ABBREVIATION_END_RE.test(text.slice(Math.max(segStart, i - 14), i + 1))) {
        continue;
      }
      if (segLen >= 35) {
        pushSlice(i + 1);
        continue;
      }
    }

    // Hard safety cap for very long unbroken spans without splitting inside code/math
    if (segLen >= maxIndivisibleChars && /\s/.test(ch)) {
      pushSlice(i + 1);
    }
  }

  if (segStart < len) {
    pushSlice(len);
  }
  return slices.length > 0 ? slices : [{ utf16Start: 0, utf16End: len }];
}

/**
 * Merges adjacent slices from the same parent span greedily up to `maxChars`
 * to compact overly fragmented lines while preserving exact contiguous offsets.
 */
function mergeAdjacentSlices(slices: readonly RawSlice[], text: string, maxChars: number): RawSlice[] {
  if (slices.length <= 1) return [...slices];
  const merged: RawSlice[] = [slices[0]!];
  for (let i = 1; i < slices.length; i += 1) {
    const prev = merged[merged.length - 1]!;
    const curr = slices[i]!;
    const combinedLen = curr.utf16End - prev.utf16Start;
    if (combinedLen <= maxChars && prev.utf16End <= curr.utf16Start) {
      merged[merged.length - 1] = { utf16Start: prev.utf16Start, utf16End: curr.utf16End };
    } else {
      merged.push(curr);
    }
  }
  return merged.filter((s) => text.slice(s.utf16Start, s.utf16End).trim().length > 0);
}

/**
 * Builds a truly immutable, turn-bound micro-span index from validated `CanonicalEvidenceSpan`s.
 */
export function buildMicroSpanIndex(
  packedSpans: readonly CanonicalEvidenceSpan[],
  options: BuildMicroSpanIndexOptions = {},
): ImmutableMicroSpanIndex {
  const maxSpans = Math.min(
    MAX_MICRO_SPANS,
    Math.max(1, Math.floor(options.maxSpans ?? MAX_MICRO_SPANS)),
  );
  const targetSpanChars = Math.max(80, Math.floor(options.targetSpanChars ?? TARGET_MICRO_SPAN_CHARS));
  const maxIndivisibleChars = Math.max(
    targetSpanChars,
    Math.floor(options.maxIndivisibleChars ?? INDIVISIBLE_MICRO_SPAN_MAX_CHARS),
  );
  const maxTotalChars =
    typeof options.maxTotalChars === 'number' && Number.isSafeInteger(options.maxTotalChars) && options.maxTotalChars > 0
      ? options.maxTotalChars
      : 12_000;

  for (const span of packedSpans) {
    validateSpan(span);
  }

  const manifestSha256 = computeManifestDigest(packedSpans);

  // Stage 1: Split each parent span into candidate slices
  type ParentSegmentGroup = {
    readonly parent: CanonicalEvidenceSpan;
    slices: RawSlice[];
  };
  const groups: ParentSegmentGroup[] = packedSpans.map((parent) => ({
    parent,
    slices: mergeAdjacentSlices(
      splitPassageIntoRawSlices(parent.quote, targetSpanChars, maxIndivisibleChars),
      parent.quote,
      Math.min(targetSpanChars, 320),
    ),
  }));

  // Stage 2: If total slice count exceeds maxSpans, merge adjacent slices inside the same parent
  // up to targetSpanChars, then up to maxIndivisibleChars, so zero evidence is needlessly dropped.
  const countAll = () => groups.reduce((acc, g) => acc + g.slices.length, 0);
  if (countAll() > maxSpans) {
    for (const g of groups) {
      g.slices = mergeAdjacentSlices(g.slices, g.parent.quote, targetSpanChars);
    }
  }
  if (countAll() > maxSpans) {
    for (const g of groups) {
      g.slices = mergeAdjacentSlices(g.slices, g.parent.quote, maxIndivisibleChars);
    }
  }

  // Stage 3: Build frozen canonical micro-spans inside a private Map closure (F01).
  const privateMap = new Map<string, CanonicalMicroSpan>();
  const promptItems: MicroSpanPromptItem[] = [];
  const allEntries: CanonicalMicroSpan[] = [];

  let totalChars = 0;
  let omittedSpanCount = 0;
  let overflowed = false;
  let nextIdx = 1;

  for (const group of groups) {
    const parent = group.parent;
    for (const slice of group.slices) {
      const quote = parent.quote.slice(slice.utf16Start, slice.utf16End);
      if (quote.trim().length === 0) continue;

      if (overflowed || nextIdx > maxSpans || (totalChars > 0 && totalChars + quote.length > maxTotalChars)) {
        overflowed = true;
        omittedSpanCount += 1;
        continue;
      }

      const relCpStart = codepointLength(parent.quote.slice(0, slice.utf16Start));
      const cpLen = codepointLength(quote);
      const start = parent.start + relCpStart;
      const end = start + cpLen;
      const shortId = `S${nextIdx}`;
      nextIdx += 1;

      const entry: CanonicalMicroSpan = Object.freeze({
        shortId,
        parentSpanId: parent.id,
        documentId: parent.documentId,
        sourceVersion: parent.sourceVersion,
        sourceSha256: parent.sourceSha256,
        parser: parent.parser,
        ...(parent.representationId ? { representationId: parent.representationId } : {}),
        ...(parent.representationDigest ? { representationDigest: parent.representationDigest } : {}),
        page: parent.page,
        start,
        end,
        quote,
        quoteSha256: sha256Hex(quote),
        manifestSha256,
      });

      privateMap.set(shortId, entry);
      allEntries.push(entry);
      promptItems.push(
        Object.freeze({
          id: shortId,
          page: parent.page,
          text: quote,
        }),
      );
      totalChars += quote.length;
    }
  }

  const frozenPromptItems = Object.freeze(promptItems);
  const frozenAllEntries = Object.freeze(allEntries);
  const evidenceCoverageIncomplete = omittedSpanCount > 0;

  return Object.freeze({
    manifestSha256,
    size: frozenAllEntries.length,
    totalChars,
    evidenceCoverageIncomplete,
    omittedSpanCount,
    resolve(shortId: string): CanonicalMicroSpan | undefined {
      if (typeof shortId !== 'string' || !SHORT_MICRO_SPAN_ID_RE.test(shortId)) {
        return undefined;
      }
      return privateMap.get(shortId);
    },
    listPromptItems(): readonly MicroSpanPromptItem[] {
      return frozenPromptItems;
    },
    listAll(): readonly CanonicalMicroSpan[] {
      return frozenAllEntries;
    },
  });
}

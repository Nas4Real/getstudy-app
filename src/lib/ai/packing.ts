import { createHash } from 'node:crypto';

export interface CanonicalEvidenceSpan {
  readonly id: string;
  readonly documentId: string;
  readonly sourceVersion: string;
  readonly sourceSha256: string;
  readonly parser: string;
  readonly representationId?: string;
  readonly representationDigest?: string;
  readonly page: number;
  readonly printedLabel?: string | null;
  readonly start: number;
  readonly end: number;
  readonly quote: string;
  readonly quoteSha256: string;
  readonly groupId?: string;
  readonly required?: boolean;
}

export interface AllowedEvidenceScope {
  readonly documentId: string;
  readonly sourceVersion: string;
}

export interface PackEvidenceOptions {
  readonly maxChars: number;
  /** Optional independent serialized JSON ceiling inside `<untrusted_evidence>` (P1-02). */
  readonly maxSerializedChars?: number;
  readonly maxSpans?: number;
  readonly allowedScope?: AllowedEvidenceScope;
  /**
   * 'quote_chars' (default): `maxChars` bounds sum of raw span.quote.length.
   * 'serialized_json_chars': `maxChars` bounds exact JSON-escaped serialized span cost.
   */
  readonly sizeMode?: 'quote_chars' | 'serialized_json_chars';
}

/**
 * Computes exact UTF-16 serialized cost of a canonical evidence span as emitted by compileTutorPrompt()
 * inside `<untrusted_evidence>` JSON (including JSON escaping, < / > unicode escapes, and array comma).
 */
export function measureSerializedEvidenceSpanChars(span: CanonicalEvidenceSpan): number {
  const json = JSON.stringify({
    spanId: span.id,
    documentId: span.documentId,
    sourceVersion: span.sourceVersion,
    page: span.page,
    quote: span.quote,
  })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');
  return json.length + 1;
}

export interface PackedEvidenceResult {
  readonly complete: boolean;
  readonly packed: CanonicalEvidenceSpan[];
  readonly missingRequiredGroups: string[];
  readonly replacedSpanMap: Readonly<Record<string, string>>;
  readonly dedupedCount: number;
  readonly usedChars: number;
  readonly budgetChars: number;
}

export class EvidenceContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvidenceContractError';
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isTrimmedNonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') && value.trim() === value;
}

function codepointLength(text: string): number {
  let count = 0;
  for (const _cp of text) count += 1;
  return count;
}

function validateAllowedScope(allowedScope: AllowedEvidenceScope | undefined): void {
  if (allowedScope === undefined) return;
  if (
    typeof allowedScope !== 'object' ||
    allowedScope === null ||
    !isTrimmedNonEmpty(allowedScope.documentId) ||
    !isTrimmedNonEmpty(allowedScope.sourceVersion)
  ) {
    throw new EvidenceContractError('allowedScope requires non-empty trimmed documentId and sourceVersion');
  }
}

export function validateSpan(span: CanonicalEvidenceSpan, allowedScope?: AllowedEvidenceScope): void {
  if (!span || typeof span !== 'object') {
    throw new EvidenceContractError('evidence span missing');
  }
  if (
    !isTrimmedNonEmpty(span.id) ||
    !isTrimmedNonEmpty(span.documentId) ||
    !isTrimmedNonEmpty(span.sourceVersion) ||
    !isTrimmedNonEmpty(span.parser)
  ) {
    throw new EvidenceContractError('evidence span provenance fields missing or blank');
  }
  if (typeof span.sourceSha256 !== 'string' || !SHA256_HEX_RE.test(span.sourceSha256)) {
    throw new EvidenceContractError(`invalid sourceSha256 on span ${span.id}`);
  }
  if (span.representationId !== undefined && !isTrimmedNonEmpty(span.representationId)) {
    throw new EvidenceContractError(`invalid representationId on span ${span.id}`);
  }
  if (
    span.representationDigest !== undefined &&
    (typeof span.representationDigest !== 'string' || !SHA256_HEX_RE.test(span.representationDigest))
  ) {
    throw new EvidenceContractError(`invalid representationDigest on span ${span.id}`);
  }
  if (!Number.isSafeInteger(span.page) || span.page < 1) {
    throw new EvidenceContractError(`invalid page number on span ${span.id}`);
  }
  if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end) || span.start < 0 || span.end <= span.start) {
    throw new EvidenceContractError(`invalid codepoint offsets on span ${span.id}`);
  }
  if (typeof span.quote !== 'string' || span.quote.includes('\0') || span.quote.trim().length === 0) {
    throw new EvidenceContractError(`empty quote on span ${span.id}`);
  }
  if (span.end - span.start !== codepointLength(span.quote)) {
    throw new EvidenceContractError(`offset span length mismatch on span ${span.id}`);
  }
  if (typeof span.quoteSha256 !== 'string' || !SHA256_HEX_RE.test(span.quoteSha256) || sha256Hex(span.quote) !== span.quoteSha256) {
    throw new EvidenceContractError(`quoteSha256 mismatch on span ${span.id}`);
  }
  if (allowedScope) {
    if (span.documentId !== allowedScope.documentId || span.sourceVersion !== allowedScope.sourceVersion) {
      throw new EvidenceContractError(`span ${span.id} outside authorized document/sourceVersion scope`);
    }
  }
}

function sliceCodepoints(text: string, start: number, end: number): string {
  const cps = Array.from(text);
  return cps.slice(start, end).join('');
}

function spanContains(outer: CanonicalEvidenceSpan, inner: CanonicalEvidenceSpan): boolean {
  if (
    outer.documentId !== inner.documentId ||
    outer.sourceVersion !== inner.sourceVersion ||
    outer.sourceSha256 !== inner.sourceSha256 ||
    outer.parser !== inner.parser ||
    (outer.representationId ?? '') !== (inner.representationId ?? '') ||
    outer.page !== inner.page ||
    outer.start > inner.start ||
    outer.end < inner.end
  ) {
    return false;
  }
  const relStart = inner.start - outer.start;
  const relEnd = inner.end - outer.start;
  return sliceCodepoints(outer.quote, relStart, relEnd) === inner.quote;
}

function isContainedIn(candidate: CanonicalEvidenceSpan, existing: readonly CanonicalEvidenceSpan[]): boolean {
  for (const kept of existing) {
    if (spanContains(kept, candidate)) return true;
  }
  return false;
}

function dedupSpanList(spans: readonly CanonicalEvidenceSpan[]): { kept: CanonicalEvidenceSpan[]; deduped: number } {
  const kept: CanonicalEvidenceSpan[] = [];
  let deduped = 0;
  for (const candidate of spans) {
    if (isContainedIn(candidate, kept)) {
      deduped += 1;
      continue;
    }
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      if (spanContains(candidate, kept[i])) {
        kept.splice(i, 1);
        deduped += 1;
      }
    }
    kept.push(candidate);
  }
  return { kept, deduped };
}

export function packEvidence(
  candidates: readonly CanonicalEvidenceSpan[],
  options: PackEvidenceOptions,
): PackedEvidenceResult {
  if (!options || !Number.isSafeInteger(options.maxChars) || options.maxChars < 1) {
    throw new EvidenceContractError('maxChars must be a positive integer');
  }
  const maxSpans = options.maxSpans ?? 12;
  if (!Number.isSafeInteger(maxSpans) || maxSpans < 1) {
    throw new EvidenceContractError('maxSpans must be a positive integer');
  }
  validateAllowedScope(options.allowedScope);

  // Validate every candidate's provenance and authorized scope before packing anything.
  for (const candidate of candidates) {
    validateSpan(candidate, options.allowedScope);
  }

  // Group required spans by groupId (defaulting to span.id if groupId omitted); preserve caller order for optional spans.
  const requiredGroups = new Map<string, CanonicalEvidenceSpan[]>();
  const optionalSpans: CanonicalEvidenceSpan[] = [];
  for (const span of candidates) {
    if (span.required) {
      const gid = span.groupId || span.id;
      const list = requiredGroups.get(gid) ?? [];
      list.push(span);
      requiredGroups.set(gid, list);
    } else {
      optionalSpans.push(span);
    }
  }

  const maxSerializedChars = options.maxSerializedChars;
  if (
    maxSerializedChars !== undefined &&
    (!Number.isSafeInteger(maxSerializedChars) || maxSerializedChars < 1)
  ) {
    throw new EvidenceContractError('maxSerializedChars must be a positive integer when provided');
  }
  const measureSpanCost =
    options.sizeMode === 'serialized_json_chars'
      ? measureSerializedEvidenceSpanChars
      : (span: CanonicalEvidenceSpan) => span.quote.length;

  // Deduplicate within each required group before ordering smallest-first so redundant spans don't skew group sizing.
  const preparedGroups = Array.from(requiredGroups.entries()).map(([groupId, rawSpans]) => {
    const { kept, deduped } = dedupSpanList(rawSpans);
    const size = kept.reduce((acc, s) => acc + measureSpanCost(s), 0);
    return { groupId, spans: kept, internalDeduped: deduped, size };
  });
  preparedGroups.sort((a, b) => a.size - b.size);

  const packed: CanonicalEvidenceSpan[] = [];
  let usedChars = 0;
  let usedSerializedChars = 0;
  let dedupedCount = 0;

  for (const group of preparedGroups) {
    const toAdd: CanonicalEvidenceSpan[] = [];
    let addedChars = 0;
    let addedSerializedChars = 0;
    let groupDeduped = group.internalDeduped;

    for (const span of group.spans) {
      if (isContainedIn(span, packed)) {
        groupDeduped += 1;
        continue;
      }
      toAdd.push(span);
      addedChars += measureSpanCost(span);
      addedSerializedChars += measureSerializedEvidenceSpanChars(span);
    }

    // Identify any already-packed inner spans superseded by wider spans in this required group.
    const evictedIndices = new Set<number>();
    let evictedChars = 0;
    let evictedSerializedChars = 0;
    for (let i = 0; i < packed.length; i += 1) {
      if (isContainedIn(packed[i], toAdd)) {
        evictedIndices.add(i);
        evictedChars += measureSpanCost(packed[i]);
        evictedSerializedChars += measureSerializedEvidenceSpanChars(packed[i]);
      }
    }

    const netChars = usedChars - evictedChars + addedChars;
    const netSerializedChars = usedSerializedChars - evictedSerializedChars + addedSerializedChars;
    const netSpanCount = packed.length - evictedIndices.size + toAdd.length;
    const fitsSerialized = maxSerializedChars === undefined || netSerializedChars <= maxSerializedChars;

    // Atomic required-group packing: never truncate quotes or partially pack an incomplete required group.
    if (netChars <= options.maxChars && fitsSerialized && netSpanCount <= maxSpans) {
      if (evictedIndices.size > 0) {
        const remaining = packed.filter((_, idx) => !evictedIndices.has(idx));
        packed.length = 0;
        packed.push(...remaining);
      }
      packed.push(...toAdd);
      usedChars = netChars;
      usedSerializedChars = netSerializedChars;
      dedupedCount += groupDeduped + evictedIndices.size;
    }
  }

  for (const span of optionalSpans) {
    if (isContainedIn(span, packed)) {
      dedupedCount += 1;
      continue;
    }
    const evictedIndices = new Set<number>();
    let evictedChars = 0;
    let evictedSerializedChars = 0;
    for (let i = 0; i < packed.length; i += 1) {
      if (spanContains(span, packed[i])) {
        evictedIndices.add(i);
        evictedChars += measureSpanCost(packed[i]);
        evictedSerializedChars += measureSerializedEvidenceSpanChars(packed[i]);
      }
    }
    const netChars = usedChars - evictedChars + measureSpanCost(span);
    const netSerializedChars = usedSerializedChars - evictedSerializedChars + measureSerializedEvidenceSpanChars(span);
    const netSpanCount = packed.length - evictedIndices.size + 1;
    const fitsSerialized = maxSerializedChars === undefined || netSerializedChars <= maxSerializedChars;
    if (netChars <= options.maxChars && fitsSerialized && netSpanCount <= maxSpans) {
      if (evictedIndices.size > 0) {
        const remaining = packed.filter((_, idx) => !evictedIndices.has(idx));
        packed.length = 0;
        packed.push(...remaining);
      }
      packed.push(span);
      usedChars = netChars;
      usedSerializedChars = netSerializedChars;
      dedupedCount += evictedIndices.size;
    }
  }

  // Recompute required-group coverage against final surviving packed spans
  // (e.g., an optional superset span may cover an initially skipped required group).
  const finalMissingRequiredGroups: string[] = [];
  for (const group of preparedGroups) {
    const allCovered = group.spans.every((s) => isContainedIn(s, packed));
    if (!allCovered) {
      finalMissingRequiredGroups.push(group.groupId);
    }
  }

  // Deterministic citation-remapping table for any candidate span superseded by a surviving span.
  const survivingIds = new Set(packed.map((s) => s.id));
  const replacedSpanMap: Record<string, string> = {};
  for (const candidate of candidates) {
    if (survivingIds.has(candidate.id) || Object.hasOwn(replacedSpanMap, candidate.id)) continue;
    const container = packed.find((kept) => spanContains(kept, candidate));
    if (container && container.id !== candidate.id) {
      replacedSpanMap[candidate.id] = container.id;
    }
  }

  return {
    complete: finalMissingRequiredGroups.length === 0,
    packed,
    missingRequiredGroups: finalMissingRequiredGroups,
    replacedSpanMap,
    dedupedCount,
    usedChars,
    budgetChars: options.maxChars,
  };
}

export interface ValidatedEvidenceBundle {
  readonly spans: readonly CanonicalEvidenceSpan[];
  readonly allowedScope: AllowedEvidenceScope | null;
  readonly spanIds: ReadonlySet<string>;
}

/**
 * Stage 3 (Slice 3B.1): Scope-bound deep-frozen evidence bundle guaranteeing unique span IDs
 * and immutable span fields between validation and downstream prompt compilation / verification.
 */
export function createValidatedEvidenceBundle(
  spans: readonly CanonicalEvidenceSpan[],
  allowedScope?: AllowedEvidenceScope,
): ValidatedEvidenceBundle {
  validateAllowedScope(allowedScope);
  if (!Array.isArray(spans)) {
    throw new EvidenceContractError('spans must be an array');
  }
  const frozenSpans: CanonicalEvidenceSpan[] = [];
  const seenIds = new Set<string>();
  for (const span of spans) {
    validateSpan(span, allowedScope);
    if (seenIds.has(span.id)) {
      throw new EvidenceContractError(`duplicate span id in ValidatedEvidenceBundle: ${span.id}`);
    }
    seenIds.add(span.id);
    frozenSpans.push(Object.freeze({ ...span }));
  }
  const frozenScope = allowedScope ? Object.freeze({ ...allowedScope }) : null;
  return Object.freeze({
    spans: Object.freeze(frozenSpans),
    allowedScope: frozenScope,
    spanIds: seenIds,
  });
}

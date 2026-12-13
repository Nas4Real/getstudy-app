import { createHash } from 'node:crypto';

export interface CanonicalEvidenceSpan {
  readonly id: string;
  readonly documentId: string;
  readonly sourceVersion: string;
  readonly sourceSha256: string;
  readonly parser: string;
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
  readonly maxSpans?: number;
  readonly allowedScope?: AllowedEvidenceScope;
}

export interface PackedEvidenceResult {
  readonly complete: boolean;
  readonly packed: CanonicalEvidenceSpan[];
  readonly missingRequiredGroups: string[];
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

function spanContains(outer: CanonicalEvidenceSpan, inner: CanonicalEvidenceSpan): boolean {
  return (
    outer.documentId === inner.documentId &&
    outer.sourceVersion === inner.sourceVersion &&
    outer.page === inner.page &&
    outer.start <= inner.start &&
    outer.end >= inner.end
  );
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

  // Deduplicate within each required group before ordering smallest-first so redundant spans don't skew group sizing.
  const preparedGroups = Array.from(requiredGroups.entries()).map(([groupId, rawSpans]) => {
    const { kept, deduped } = dedupSpanList(rawSpans);
    const size = kept.reduce((acc, s) => acc + s.quote.length, 0);
    return { groupId, spans: kept, internalDeduped: deduped, size };
  });
  preparedGroups.sort((a, b) => a.size - b.size);

  const packed: CanonicalEvidenceSpan[] = [];
  const missingRequiredGroups: string[] = [];
  let usedChars = 0;
  let dedupedCount = 0;

  for (const group of preparedGroups) {
    const toAdd: CanonicalEvidenceSpan[] = [];
    let addedChars = 0;
    let groupDeduped = group.internalDeduped;

    for (const span of group.spans) {
      if (isContainedIn(span, packed)) {
        groupDeduped += 1;
        continue;
      }
      toAdd.push(span);
      addedChars += span.quote.length;
    }

    // Identify any already-packed inner spans superseded by wider spans in this required group.
    const evictedIndices = new Set<number>();
    let evictedChars = 0;
    for (let i = 0; i < packed.length; i += 1) {
      if (isContainedIn(packed[i], toAdd)) {
        evictedIndices.add(i);
        evictedChars += packed[i].quote.length;
      }
    }

    const netChars = usedChars - evictedChars + addedChars;
    const netSpanCount = packed.length - evictedIndices.size + toAdd.length;

    // Atomic required-group packing: never truncate quotes or partially pack an incomplete required group.
    if (netChars <= options.maxChars && netSpanCount <= maxSpans) {
      if (evictedIndices.size > 0) {
        const remaining = packed.filter((_, idx) => !evictedIndices.has(idx));
        packed.length = 0;
        packed.push(...remaining);
      }
      packed.push(...toAdd);
      usedChars = netChars;
      dedupedCount += groupDeduped + evictedIndices.size;
    } else {
      missingRequiredGroups.push(group.groupId);
    }
  }

  for (const span of optionalSpans) {
    if (isContainedIn(span, packed)) {
      dedupedCount += 1;
      continue;
    }
    const evictedIndices = new Set<number>();
    let evictedChars = 0;
    for (let i = 0; i < packed.length; i += 1) {
      if (spanContains(span, packed[i])) {
        evictedIndices.add(i);
        evictedChars += packed[i].quote.length;
      }
    }
    const netChars = usedChars - evictedChars + span.quote.length;
    const netSpanCount = packed.length - evictedIndices.size + 1;
    if (netChars <= options.maxChars && netSpanCount <= maxSpans) {
      if (evictedIndices.size > 0) {
        const remaining = packed.filter((_, idx) => !evictedIndices.has(idx));
        packed.length = 0;
        packed.push(...remaining);
      }
      packed.push(span);
      usedChars = netChars;
      dedupedCount += evictedIndices.size;
    }
  }

  return {
    complete: missingRequiredGroups.length === 0,
    packed,
    missingRequiredGroups,
    dedupedCount,
    usedChars,
    budgetChars: options.maxChars,
  };
}

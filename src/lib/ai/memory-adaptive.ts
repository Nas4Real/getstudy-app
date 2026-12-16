import { Temporal } from '@js-temporal/polyfill';

/**
 * GetStudy AI V8.3 — Sprint 7 Adaptive Preference & Memory Engines:
 *   - F39: Cheap deterministic every-turn candidate extractor (no mandatory per-turn LLM,
 *          explicit semantic attribution, opt-in required, inferred durable writes OFF).
 *   - F43: Selective memory retrieval & strict 64 / 128 / 256-token prompt budget
 *          (exact typed applicability before ranking, zero raw private history leak).
 *   - F44: Asynchronous consolidation & granular overlapping-domain CAS deltas
 *          (disjoint late valid writes merge cleanly; overlapping conflicts fail closed;
 *          broad revokes invalidate older narrower records; optional memory errors never block tutoring).
 *
 * Pure zero-I/O module (browser-safe; zero node:crypto or network calls).
 */

function foldAccentsLower(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .toLowerCase();
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

// ============================================================================
// F39 — Cheap Deterministic Every-Turn Candidate Extraction
// ============================================================================

export type ExtractionAttribution =
  | 'self_direct'
  | 'correction'
  | 'revoke'
  | 'quotation'
  | 'third_party'
  | 'hypothetical'
  | 'negated'
  | 'role_spoof'
  | 'sensitive_rejected'
  | 'no_change';

export type ExtractablePreferenceKey = 'language' | 'depth' | 'show_steps' | 'unit_system';

export interface PreferencePatchCandidate {
  readonly key: ExtractablePreferenceKey;
  readonly operation: 'set' | 'revoke';
  readonly value: string | boolean | null;
  readonly attribution: 'self_direct' | 'correction' | 'revoke';
  readonly explicitness: 'explicit_prompt';
  readonly requiresOptInConfirmation: true;
}

export interface TurnExtractionInput {
  readonly message: string;
  readonly optInEnabled: boolean;
  readonly killSwitchActive?: boolean;
  /** Hard invariant: inferred durable writes MUST remain false until separately qualified. */
  readonly inferredDurableWritesEnabled?: boolean;
}

export interface TurnExtractionResult {
  readonly invokedLlm: false;
  readonly status:
    | 'candidates_proposed'
    | 'no_change'
    | 'skipped_not_opted_in'
    | 'skipped_emergency_stopped'
    | 'rejected_attribution'
    | 'rejected_inferred_durable_forbidden';
  readonly attribution: ExtractionAttribution;
  readonly candidates: readonly PreferencePatchCandidate[];
}

const ROLE_SPOOF_RE =
  /(?:^|\n)\s*(?:system|assistant|developer|admin)\s*:|ignore\s+(?:all\s+)?previous\s+instructions|override\s+policy/i;
// Multiline blockquotes, double/guillemet/curly quotes, single-quoted spans (non-contraction), or textbook citations
const QUOTATION_RE =
  /["«»“”][^"«»“”]{4,}["«»“”]|(?:^|[\s:(])'[^'\n]{4,}'(?:$|[\s.,;!?):])|(?:^|\n)\s*>|\b(?:the\s+(?:book|textbook|problem|exercise|statement)\s+says|l['’]enonce\s+dit|le\s+cours\s+dit)\b/i;
const THIRD_PARTY_RE =
  /\b(?:my\s+(?:friend|teacher|professor|prof|classmate|brother|sister)|mon\s+(?:ami|prof|professeur|camarade)|(?:he|she|they)\s+(?:prefers?|wants?|likes?)|il\s+prefere|elle\s+prefere)\b/i;
const HYPOTHETICAL_RE =
  /\b(?:if\s+i\s+(?:wanted|were|asked)|suppose\s+that|imagine\s+if|hypothetically|si\s+jamais|supposons\s+que)\b/i;
// S7-R1-F1 + S7-R2-F2: Broadened negation & contrastive rejection patterns (applied to accent/apostrophe-normalized text)
const NEGATED_PREF_RE =
  /\b(?:don't|do\s+not|never|avoid|stop|without|not|jamais|instead\s+of|rather\s+than|au\s+lieu\s+de|plutot\s+que|pas\s+(?:en|toujours)|evite\w*|sans)\b|(?:\bne\s+[a-z']+|\bn'[a-z']+)(?:\s+[a-z']+){0,3}\s+(?:pas|plus|jamais)\b/i;
// S7-R1-F1: Broadened sensitive/medical/ability terms (accent-folded)
const SENSITIVE_OR_ABILITY_RE =
  /\b(?:adhd|tdah|dyslex\w*|autis\w*|depress\w*|anxiet\w*|medical\w*|diagnos\w*|religion\w*|muslim|christian|jewish|political|iq|stupid|dumb|low\s+ability|gifted|handicap\w*|disabilit\w*)\b/i;
const REVOKE_PREF_RE =
  /\b(?:forget\s+(?:my|all)\s+preferences?|clear\s+(?:my\s+)?(?:memory|preferences?)|reset\s+(?:my\s+)?preferences?|oublie\s+(?:mes|ma)\s+preferences?|efface\s+(?:ma\s+)?memoire)\b/i;
const CORRECTION_PREFIX_RE =
  /\b(?:actually|correction|instead|plutot|finalement|en\s+fait)\b/i;
const EXPLICIT_DIRECTIVE_RE =
  /\b(?:from\s+now\s+on|always|please\s+(?:answer|explain|reply|use)|i\s+prefer|desormais|toujours|je\s+prefere|reponds?\s+(?:en|toujours)|explique)\b/i;

export function extractExplicitPreferenceCandidates(
  input: TurnExtractionInput,
): TurnExtractionResult {
  if (input.inferredDurableWritesEnabled === true) {
    return {
      invokedLlm: false,
      status: 'rejected_inferred_durable_forbidden',
      attribution: 'no_change',
      candidates: [],
    };
  }
  if (input.killSwitchActive === true) {
    return {
      invokedLlm: false,
      status: 'skipped_emergency_stopped',
      attribution: 'no_change',
      candidates: [],
    };
  }
  if (input.optInEnabled !== true) {
    return {
      invokedLlm: false,
      status: 'skipped_not_opted_in',
      attribution: 'no_change',
      candidates: [],
    };
  }

  const rawText = input.message.trim();
  if (!rawText) {
    return { invokedLlm: false, status: 'no_change', attribution: 'no_change', candidates: [] };
  }
  const folded = foldAccentsLower(rawText);

  if (ROLE_SPOOF_RE.test(folded)) {
    return { invokedLlm: false, status: 'rejected_attribution', attribution: 'role_spoof', candidates: [] };
  }
  if (SENSITIVE_OR_ABILITY_RE.test(folded)) {
    return { invokedLlm: false, status: 'rejected_attribution', attribution: 'sensitive_rejected', candidates: [] };
  }
  if (QUOTATION_RE.test(folded)) {
    return { invokedLlm: false, status: 'rejected_attribution', attribution: 'quotation', candidates: [] };
  }
  if (THIRD_PARTY_RE.test(folded)) {
    return { invokedLlm: false, status: 'rejected_attribution', attribution: 'third_party', candidates: [] };
  }
  if (HYPOTHETICAL_RE.test(folded)) {
    return { invokedLlm: false, status: 'rejected_attribution', attribution: 'hypothetical', candidates: [] };
  }
  if (NEGATED_PREF_RE.test(folded)) {
    return { invokedLlm: false, status: 'rejected_attribution', attribution: 'negated', candidates: [] };
  }

  if (REVOKE_PREF_RE.test(folded)) {
    const keys: readonly ExtractablePreferenceKey[] = ['language', 'depth', 'show_steps', 'unit_system'];
    return {
      invokedLlm: false,
      status: 'candidates_proposed',
      attribution: 'revoke',
      candidates: keys.map((key) => ({
        key,
        operation: 'revoke',
        value: null,
        attribution: 'revoke',
        explicitness: 'explicit_prompt',
        requiresOptInConfirmation: true,
      })),
    };
  }

  if (!EXPLICIT_DIRECTIVE_RE.test(folded)) {
    return { invokedLlm: false, status: 'no_change', attribution: 'no_change', candidates: [] };
  }

  const attribution: 'self_direct' | 'correction' = CORRECTION_PREFIX_RE.test(folded)
    ? 'correction'
    : 'self_direct';
  const candidates: PreferencePatchCandidate[] = [];

  // S7-R1-F1: Detect conflicting values for the same key and fail closed instead of guessing
  const langHits: string[] = [];
  if (/\b(?:in\s+french|en\s+francais)\b/i.test(folded)) langHits.push('fr');
  if (/\b(?:in\s+english|en\s+anglais)\b/i.test(folded)) langHits.push('en');
  if (/\b(?:in\s+arabic|en\s+arabe)\b/i.test(folded)) langHits.push('ar');
  if (langHits.length > 1) {
    return { invokedLlm: false, status: 'rejected_attribution', attribution: 'negated', candidates: [] };
  }
  if (langHits.length === 1) {
    candidates.push({
      key: 'language',
      operation: 'set',
      value: langHits[0],
      attribution,
      explicitness: 'explicit_prompt',
      requiresOptInConfirmation: true,
    });
  }

  const depthHits: string[] = [];
  if (/\b(?:concise|brief|short|bref|concis|court)\b/i.test(folded)) depthHits.push('concise');
  if (/\b(?:detailed|step[- ]by[- ]step|detaille|etape\s+par\s+etape)\b/i.test(folded)) depthHits.push('detailed');
  if (depthHits.length > 1) {
    return { invokedLlm: false, status: 'rejected_attribution', attribution: 'negated', candidates: [] };
  }
  if (depthHits.length === 1) {
    candidates.push({
      key: 'depth',
      operation: 'set',
      value: depthHits[0],
      attribution,
      explicitness: 'explicit_prompt',
      requiresOptInConfirmation: true,
    });
  }

  if (/\b(?:show\s+(?:all\s+)?steps|montre\s+les\s+etapes)\b/i.test(folded)) {
    candidates.push({
      key: 'show_steps',
      operation: 'set',
      value: true,
      attribution,
      explicitness: 'explicit_prompt',
      requiresOptInConfirmation: true,
    });
  }

  if (/\b(?:si\s+units|unites\s+si|systeme\s+international)\b/i.test(folded)) {
    candidates.push({
      key: 'unit_system',
      operation: 'set',
      value: 'SI',
      attribution,
      explicitness: 'explicit_prompt',
      requiresOptInConfirmation: true,
    });
  }

  if (candidates.length === 0) {
    return { invokedLlm: false, status: 'no_change', attribution: 'no_change', candidates: [] };
  }

  return {
    invokedLlm: false,
    status: 'candidates_proposed',
    attribution,
    candidates,
  };
}

// ============================================================================
// F43 — Selective Memory Retrieval & Strict 64 / 128 / 256-Token Budget
// ============================================================================

export type MemoryPromptBudgetTier = 64 | 128 | 256;
const ALLOWED_BUDGET_TIERS = new Set<number>([64, 128, 256]);

export interface ScopedMemoryEntry {
  readonly entryId: string;
  readonly ownerId: string;
  readonly key: string;
  readonly value: string;
  readonly explicitness: 'current_request' | 'explicit_scoped' | 'explicit_global' | 'inferred';
  readonly subjectId?: string | null;
  readonly chapterId?: string | null;
  readonly activity?: string | null;
  readonly validFromUtc?: string | null;
  readonly validUntilUtc?: string | null;
  readonly privacyEpoch: number;
  readonly revoked: boolean;
  readonly originSeq: number;
}

export interface MemorySelectionContext {
  readonly ownerId: string;
  readonly nowUtc: string;
  readonly activePrivacyEpoch: number;
  readonly subjectId?: string | null;
  readonly chapterId?: string | null;
  readonly activity?: string | null;
  readonly budgetTier: MemoryPromptBudgetTier;
  readonly allowInferred?: boolean;
  readonly includeRawHistory?: boolean;
}

export interface PackedMemoryPromptResult {
  readonly budgetTier: MemoryPromptBudgetTier;
  readonly usedTokens: number;
  readonly rawHistoryExcluded: true;
  readonly lines: readonly string[];
  readonly includedIds: readonly string[];
  readonly omitted: readonly { readonly entryId: string; readonly reason: string }[];
}

function estimateConservativeTokens(line: string): number {
  // UTF-8 byte-aware conservative ceiling so dense Arabic/non-ASCII text never overflows budget (S7-R1-N2)
  return Math.ceil(utf8ByteLength(line) / 2.5) + 2;
}

function sanitizeInlineField(raw: string, maxLen: number): string {
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxLen);
}

function specificityScore(entry: ScopedMemoryEntry): number {
  let score = 0;
  if (entry.explicitness === 'current_request') score += 1000;
  else if (entry.explicitness === 'explicit_scoped') score += 500;
  else if (entry.explicitness === 'explicit_global') score += 200;
  if (entry.subjectId) score += 20;
  if (entry.chapterId) score += 40;
  if (entry.activity) score += 10;
  return score;
}

/**
 * Applies exact typed scope, temporal validity, owner, and privacy-epoch filtering
 * BEFORE ranking, deduplicates per key by highest priority, and packs strictly
 * within 64/128/256 tokens.
 */
export function packSelectiveMemoryForPrompt(
  entries: readonly ScopedMemoryEntry[],
  ctx: MemorySelectionContext,
): PackedMemoryPromptResult {
  if (ctx.includeRawHistory === true) {
    throw new Error('F43 invariant violation: raw private history cannot be injected by default');
  }
  if (!ALLOWED_BUDGET_TIERS.has(ctx.budgetTier)) {
    throw new Error(`F43 invariant violation: budgetTier must be 64, 128, or 256 (got ${ctx.budgetTier})`);
  }
  if (!Number.isSafeInteger(ctx.activePrivacyEpoch) || ctx.activePrivacyEpoch < 0) {
    throw new Error(`F43 invariant violation: invalid activePrivacyEpoch (${ctx.activePrivacyEpoch})`);
  }
  const nowInstant = Temporal.Instant.from(ctx.nowUtc);
  const eligible: ScopedMemoryEntry[] = [];
  const omitted: { readonly entryId: string; readonly reason: string }[] = [];

  for (const e of entries) {
    if (e.ownerId !== ctx.ownerId) {
      omitted.push({ entryId: e.entryId, reason: 'cross_owner_excluded' });
      continue;
    }
    if (
      !Number.isSafeInteger(e.privacyEpoch) ||
      e.privacyEpoch < 0 ||
      !Number.isSafeInteger(e.originSeq) ||
      e.originSeq < 0
    ) {
      omitted.push({ entryId: e.entryId, reason: 'invalid_entry_metadata' });
      continue;
    }
    if (e.revoked || e.privacyEpoch < ctx.activePrivacyEpoch) {
      omitted.push({ entryId: e.entryId, reason: 'revoked_or_stale_epoch' });
      continue;
    }
    if (e.explicitness === 'inferred' && ctx.allowInferred !== true) {
      omitted.push({ entryId: e.entryId, reason: 'inferred_disabled' });
      continue;
    }
    if (e.subjectId && e.subjectId !== ctx.subjectId) {
      omitted.push({ entryId: e.entryId, reason: 'scope_subject_mismatch' });
      continue;
    }
    if (e.chapterId && e.chapterId !== ctx.chapterId) {
      omitted.push({ entryId: e.entryId, reason: 'scope_chapter_mismatch' });
      continue;
    }
    if (e.activity && e.activity !== ctx.activity) {
      omitted.push({ entryId: e.entryId, reason: 'scope_activity_mismatch' });
      continue;
    }
    try {
      if (e.validFromUtc && Temporal.Instant.compare(nowInstant, Temporal.Instant.from(e.validFromUtc)) < 0) {
        omitted.push({ entryId: e.entryId, reason: 'not_yet_valid' });
        continue;
      }
      if (e.validUntilUtc && Temporal.Instant.compare(nowInstant, Temporal.Instant.from(e.validUntilUtc)) >= 0) {
        omitted.push({ entryId: e.entryId, reason: 'expired' });
        continue;
      }
    } catch {
      omitted.push({ entryId: e.entryId, reason: 'invalid_timestamp' });
      continue;
    }
    eligible.push(e);
  }

  eligible.sort((a, b) => {
    const diffSpec = specificityScore(b) - specificityScore(a);
    if (diffSpec !== 0) return diffSpec;
    const diffSeq = b.originSeq - a.originSeq;
    if (diffSeq !== 0) return diffSeq;
    return a.entryId.localeCompare(b.entryId);
  });

  const lines: string[] = [];
  const includedIds: string[] = [];
  const seenKeys = new Set<string>();
  let usedTokens = 0;

  for (const e of eligible) {
    const cleanKey = sanitizeInlineField(e.key, 64);
    if (!cleanKey) {
      omitted.push({ entryId: e.entryId, reason: 'invalid_entry_metadata' });
      continue;
    }
    if (seenKeys.has(cleanKey)) {
      omitted.push({ entryId: e.entryId, reason: 'superseded_by_higher_priority' });
      continue;
    }
    // S7-R2-F1: Mark cleanKey seen BEFORE budget check so a lower-priority entry NEVER
    // resurrects and contradicts an omitted higher-priority preference!
    seenKeys.add(cleanKey);
    const cleanVal = sanitizeInlineField(e.value, 120);
    const scopeTag = [
      e.subjectId ? `subj=${sanitizeInlineField(e.subjectId, 48)}` : null,
      e.chapterId ? `ch=${sanitizeInlineField(e.chapterId, 48)}` : null,
      e.activity ? `act=${sanitizeInlineField(e.activity, 48)}` : null,
    ]
      .filter(Boolean)
      .join(',');
    const line = scopeTag ? `${cleanKey}[${scopeTag}]=${cleanVal}` : `${cleanKey}=${cleanVal}`;
    const cost = estimateConservativeTokens(line);
    if (usedTokens + cost > ctx.budgetTier) {
      omitted.push({ entryId: e.entryId, reason: 'token_budget_exceeded' });
      continue;
    }
    lines.push(line);
    includedIds.push(e.entryId);
    usedTokens += cost;
  }

  return {
    budgetTier: ctx.budgetTier,
    usedTokens,
    rawHistoryExcluded: true,
    lines,
    includedIds,
    omitted,
  };
}

// ============================================================================
// F44 — Asynchronous Consolidation & Granular Overlapping-Domain CAS Deltas
// ============================================================================

export interface ScopePredicate {
  readonly subjectId?: string | null;
  readonly chapterId?: string | null;
  readonly activity?: string | null;
}

export interface StoredScopedPreferenceRecord {
  readonly key: string;
  readonly scopeKey: string;
  readonly scope: ScopePredicate;
  readonly value: string | boolean | null;
  readonly revision: number;
  readonly lastOriginSeq: number;
  readonly revoked: boolean;
}

export interface OwnerPreferenceStoreState {
  readonly ownerId: string;
  readonly privacyEpoch: number;
  readonly seenIdempotencyKeys: ReadonlySet<string>;
  readonly records: Readonly<Record<string, StoredScopedPreferenceRecord>>;
}

export interface AsyncPreferenceDelta {
  readonly ownerId: string;
  readonly idempotencyKey: string;
  readonly key: string;
  readonly scope: ScopePredicate;
  readonly operation: 'set' | 'revoke';
  readonly value: string | boolean | null;
  readonly originSeq: number;
  readonly expectedRevision: number;
  readonly privacyEpoch: number;
}

export interface AsyncDeltaApplyResult {
  readonly applied: boolean;
  readonly reasonCode:
    | 'applied'
    | 'duplicate_noop'
    | 'owner_mismatch'
    | 'invalid_delta'
    | 'stale_privacy_epoch'
    | 'stale_origin_seq'
    | 'cas_revision_mismatch'
    | 'cas_overlap_conflict';
  readonly nextState: OwnerPreferenceStoreState;
}

function normalizeScopeAxis(v?: string | null): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeScopePredicate(scope: ScopePredicate): {
  readonly subjectId: string | null;
  readonly chapterId: string | null;
  readonly activity: string | null;
} {
  return {
    subjectId: normalizeScopeAxis(scope.subjectId),
    chapterId: normalizeScopeAxis(scope.chapterId),
    activity: normalizeScopeAxis(scope.activity),
  };
}

/**
 * Collision-free canonical scope key using JSON array encoding (S7-R1-F2):
 * literal `'*'`, empty string `''`, and delimiter strings like `'::c='` never collide.
 */
export function canonicalScopeKey(key: string, scope: ScopePredicate): string {
  const norm = normalizeScopePredicate(scope);
  return JSON.stringify([key.trim(), norm.subjectId, norm.chapterId, norm.activity]);
}

export function doScopePredicatesOverlap(a: ScopePredicate, b: ScopePredicate): boolean {
  const na = normalizeScopePredicate(a);
  const nb = normalizeScopePredicate(b);
  const axisOverlap = (x: string | null, y: string | null) => x === null || y === null || x === y;
  return (
    axisOverlap(na.subjectId, nb.subjectId) &&
    axisOverlap(na.chapterId, nb.chapterId) &&
    axisOverlap(na.activity, nb.activity)
  );
}

/**
 * Returns true iff `broader` scope contains `narrower` scope (every non-null axis of `broader`
 * matches the corresponding axis of `narrower`). Used so a broad `revoke` invalidates older narrower records.
 */
function doesScopeContain(broader: ScopePredicate, narrower: ScopePredicate): boolean {
  const nb = normalizeScopePredicate(broader);
  const nn = normalizeScopePredicate(narrower);
  if (nb.subjectId !== null && nb.subjectId !== nn.subjectId) return false;
  if (nb.chapterId !== null && nb.chapterId !== nn.chapterId) return false;
  if (nb.activity !== null && nb.activity !== nn.activity) return false;
  return true;
}

/**
 * Applies a granular async preference delta with strict integer validation, epoch fencing,
 * idempotency, per-scope CAS revision checking, equal/newer overlapping-domain barrier detection,
 * and transitive revocation of older narrower records under a broad revoke (S7-R1-F2).
 */
export function applyAsyncPreferenceDelta(
  state: OwnerPreferenceStoreState,
  delta: AsyncPreferenceDelta,
): AsyncDeltaApplyResult {
  if (delta.ownerId !== state.ownerId) {
    return { applied: false, reasonCode: 'owner_mismatch', nextState: state };
  }
  if (
    !delta.idempotencyKey?.trim() ||
    !delta.key?.trim() ||
    !Number.isSafeInteger(delta.privacyEpoch) ||
    delta.privacyEpoch < 0 ||
    !Number.isSafeInteger(delta.originSeq) ||
    delta.originSeq < 1 ||
    !Number.isSafeInteger(delta.expectedRevision) ||
    delta.expectedRevision < 0 ||
    !Number.isSafeInteger(state.privacyEpoch) ||
    state.privacyEpoch < 0
  ) {
    return { applied: false, reasonCode: 'invalid_delta', nextState: state };
  }
  if (delta.privacyEpoch < state.privacyEpoch) {
    return { applied: false, reasonCode: 'stale_privacy_epoch', nextState: state };
  }
  if (state.seenIdempotencyKeys.has(delta.idempotencyKey)) {
    return { applied: false, reasonCode: 'duplicate_noop', nextState: state };
  }

  const normalizedScope = normalizeScopePredicate(delta.scope);
  const cleanKey = delta.key.trim();
  const targetScopeKey = canonicalScopeKey(cleanKey, normalizedScope);
  const existingExact = state.records[targetScopeKey];
  const currentRev = existingExact?.revision ?? 0;

  if (delta.expectedRevision !== currentRev) {
    return { applied: false, reasonCode: 'cas_revision_mismatch', nextState: state };
  }
  if (existingExact && delta.originSeq <= existingExact.lastOriginSeq) {
    return { applied: false, reasonCode: 'stale_origin_seq', nextState: state };
  }

  // S7-R1-F2: Overlapping-domain barrier rejects both strictly newer AND equal originSeq (`>=`)
  for (const rec of Object.values(state.records)) {
    if (rec.key !== cleanKey) continue;
    if (rec.scopeKey === targetScopeKey) continue;
    if (!doScopePredicatesOverlap(rec.scope, normalizedScope)) continue;
    if (rec.lastOriginSeq >= delta.originSeq) {
      return { applied: false, reasonCode: 'cas_overlap_conflict', nextState: state };
    }
  }

  const nextSeen = new Set(state.seenIdempotencyKeys);
  nextSeen.add(delta.idempotencyKey);

  const nextRecords: Record<string, StoredScopedPreferenceRecord> = {
    ...state.records,
  };

  // S7-R1-F2: A broad revoke immediately revokes older narrower records contained by this scope
  if (delta.operation === 'revoke') {
    for (const [sKey, rec] of Object.entries(nextRecords)) {
      if (rec.key !== cleanKey || sKey === targetScopeKey) continue;
      if (doesScopeContain(normalizedScope, rec.scope) && rec.lastOriginSeq < delta.originSeq && !rec.revoked) {
        nextRecords[sKey] = {
          ...rec,
          value: null,
          revoked: true,
          revision: rec.revision + 1,
          lastOriginSeq: delta.originSeq,
        };
      }
    }
  }

  nextRecords[targetScopeKey] = {
    key: cleanKey,
    scopeKey: targetScopeKey,
    scope: normalizedScope,
    value: delta.operation === 'revoke' ? null : delta.value,
    revision: currentRev + 1,
    lastOriginSeq: delta.originSeq,
    revoked: delta.operation === 'revoke',
  };

  return {
    applied: true,
    reasonCode: 'applied',
    nextState: {
      ...state,
      seenIdempotencyKeys: nextSeen,
      records: nextRecords,
    },
  };
}

export async function runOptionalMemoryStepSafely<T>(
  work: () => Promise<T>,
): Promise<
  | { readonly ok: true; readonly value: T; readonly blockedTutor: false }
  | { readonly ok: false; readonly degraded: true; readonly blockedTutor: false }
> {
  try {
    const value = await work();
    return { ok: true, value, blockedTutor: false };
  } catch {
    return { ok: false, degraded: true, blockedTutor: false };
  }
}

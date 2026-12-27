/**
 * GetStudy AI V8.3 — Canonical Scoped & Temporal Preferences + Per-Key Partial-Order Resolver
 * (Sprint 5 T5.4 — F38, F40, F41, §07.1, §07.2, §14.2 50-case memory replay).
 *
 * Pure zero-I/O deep module implementing:
 *   1. Canonical server-authorized scope predicates (`subjectId`, `chapterId`, `documentVersion`,
 *      `exercise`, `sessionId`, `activity`, `audience`, `learningMode`, plus legacy aliases).
 *      `UNKNOWN` / absent required context = ineligible (NEVER wildcard!).
 *   2. End-exclusive `[validFrom, validUntil)` temporal intervals + DST-safe local calendar day
 *      bounds via `@js-temporal/polyfill` (exact 23h/24h/25h DST transitions).
 *   3. Per-key partial-order resolver:
 *        mandatory policy > current allowed explicit directive > eligible explicit records
 *        > (optional inferred, OFF by default) > defaults.
 *      Equal predicates resolve first by latest authoritative `seq` (source order, NEVER array
 *      iteration order — 100% permutation invariant!). Incomparable overlapping scopes suppress
 *      the key and emit `conflict_requires_clarification` (never arbitrary latest-wins).
 *   4. `F38` "why used" inspector provenance trace + prompt-safe minimal active-key projection.
 */

import { Temporal } from '@js-temporal/polyfill';

export const CANONICAL_SCOPE_KEYS = [
  'subject',
  'subjectId',
  'chapter',
  'chapterId',
  'documentVersion',
  'exercise',
  'session',
  'sessionId',
  'activity',
  'audience',
  'learningMode',
] as const;

export type ScopePredicateMap = Readonly<Record<string, string>>;

export interface ScopedPreferenceRecord {
  readonly id?: string;
  readonly owner: string;
  readonly key: string;
  readonly value: string;
  readonly status: 'active' | 'revoked' | 'expired' | 'superseded';
  readonly allowed?: boolean;
  readonly explicit: boolean;
  readonly seq: number;
  readonly scope: ScopePredicateMap;
  /** Inclusive start bound (epoch ms or synthetic monotonic integer). */
  readonly start: number;
  /** Exclusive end bound (`start <= now < end`). */
  readonly end: number;
  readonly sourceLabel?: string;
}

export interface ResolvePreferenceInput {
  readonly owner: string;
  readonly key: string;
  readonly now: number;
  readonly context: Readonly<Record<string, string | null | undefined>>;
  readonly records: readonly ScopedPreferenceRecord[];
  readonly requiredPolicyValue?: string | null;
  readonly currentExplicitDirective?: string | null;
  readonly memoryEnabled?: boolean;
  readonly suppressed?: boolean;
  /** V8.3 §07.1 invariant: inferred durable writes/application default OFF unless explicitly enabled. */
  readonly allowInferredRecords?: boolean;
  readonly defaultValue?: string | null;
}

export type PreferenceResolutionReason =
  | 'mandatory_policy'
  | 'current_explicit_directive'
  | 'memory_disabled'
  | 'key_suppressed'
  | 'no_eligible_records'
  | 'resolved_explicit'
  | 'resolved_inferred'
  | 'conflict_incomparable_scopes'
  | 'fallback_default';

export interface PreferenceResolutionResult {
  readonly key: string;
  readonly value: string | null;
  readonly reason: PreferenceResolutionReason;
  readonly requiresClarification: boolean;
  readonly winningRecords: readonly ScopedPreferenceRecord[];
  readonly competingValues: readonly string[];
  /** Human-readable "why used" explanation for the F38 student memory inspector. */
  readonly whyUsed: string;
}

/**
 * Strict partial-order specificity relation (`a` is strictly more specific than `b`):
 *   - `a.scope` satisfies every equality predicate in `b.scope` (superset of predicates)
 *   - `a`'s half-open temporal interval `[a.start, a.end)` is contained inside `[b.start, b.end)`
 *   - And at least one of scope or interval is strictly tighter (`a != b`).
 */
export function isMoreSpecificRecord(
  a: Pick<ScopedPreferenceRecord, 'scope' | 'start' | 'end'>,
  b: Pick<ScopedPreferenceRecord, 'scope' | 'start' | 'end'>,
): boolean {
  const bEntries = Object.entries(b.scope);
  for (const [k, v] of bEntries) {
    if (!Object.prototype.hasOwnProperty.call(a.scope, k) || a.scope[k] !== v) {
      return false;
    }
  }
  if (a.start < b.start || a.end > b.end) {
    return false;
  }
  const sameScope = Object.keys(a.scope).length === bEntries.length;
  const sameInterval = a.start === b.start && a.end === b.end;
  return !sameScope || !sameInterval;
}

function predicateSignature(r: Pick<ScopedPreferenceRecord, 'scope' | 'start' | 'end'>): string {
  const sortedScope = Object.keys(r.scope)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${JSON.stringify(r.scope[k])}`)
    .join(',');
  return `{${sortedScope}}|${r.start}|${r.end}`;
}

/**
 * Evaluates whether a record's canonical scope predicates match the current server-authorized context.
 * `UNKNOWN`, `null`, `undefined`, or missing context keys NEVER match a required scope predicate.
 */
export function matchesAuthorizedContext(
  scope: ScopePredicateMap,
  context: Readonly<Record<string, string | null | undefined>>,
): boolean {
  for (const [k, requiredVal] of Object.entries(scope)) {
    if (!Object.prototype.hasOwnProperty.call(context, k)) return false;
    const actual = context[k];
    if (actual === null || actual === undefined || actual === '' || actual === 'UNKNOWN') {
      return false;
    }
    if (actual !== requiredVal) return false;
  }
  return true;
}

/**
 * Resolves the effective value for a single preference key using the V8.3 partial-order contract:
 *   1. Mandatory policy (`requiredPolicyValue`) always wins.
 *   2. Current turn's allowed explicit directive (`currentExplicitDirective`) overrides stored records.
 *   3. Disabled or suppressed memory returns null (or explicit defaultValue if requested).
 *   4. Filter by owner, active status, matching key, `allowed !== false`, exact context match,
 *      and end-exclusive interval `start <= now < end`.
 *   5. Explicit preference records strictly beat inferred records; if `allowInferredRecords` is false
 *      (production default!), inferred records are excluded unless explicitly opted in.
 *   6. Group by identical `(scope, start, end)` predicate signature and take highest authoritative `seq`.
 *   7. Take maximal elements under `isMoreSpecificRecord`. If all maximal elements agree on a single
 *      value, return it; if incomparable scopes disagree, suppress the key (`value: null`,
 *      `requiresClarification: true`). Order-independent across all permutations of `records`.
 */
export function resolveScopedPreference(input: ResolvePreferenceInput): PreferenceResolutionResult {
  if (typeof input.requiredPolicyValue === 'string') {
    return {
      key: input.key,
      value: input.requiredPolicyValue,
      reason: 'mandatory_policy',
      requiresClarification: false,
      winningRecords: [],
      competingValues: [],
      whyUsed: `Mandatory policy enforced ${input.key}=${input.requiredPolicyValue}`,
    };
  }
  if (typeof input.currentExplicitDirective === 'string') {
    return {
      key: input.key,
      value: input.currentExplicitDirective,
      reason: 'current_explicit_directive',
      requiresClarification: false,
      winningRecords: [],
      competingValues: [],
      whyUsed: `Current message directive set ${input.key}=${input.currentExplicitDirective}`,
    };
  }
  if (input.memoryEnabled === false) {
    return {
      key: input.key,
      value: input.defaultValue ?? null,
      reason: 'memory_disabled',
      requiresClarification: false,
      winningRecords: [],
      competingValues: [],
      whyUsed: 'Personalization memory is disabled for this account',
    };
  }
  if (input.suppressed === true) {
    return {
      key: input.key,
      value: input.defaultValue ?? null,
      reason: 'key_suppressed',
      requiresClarification: false,
      winningRecords: [],
      competingValues: [],
      whyUsed: `Preference key ${input.key} is suppressed for this turn`,
    };
  }

  const allowInferred = input.allowInferredRecords === true;
  let eligible = input.records.filter(
    (r) =>
      r.owner === input.owner &&
      r.status === 'active' &&
      r.key === input.key &&
      r.allowed !== false &&
      (r.explicit || allowInferred) &&
      matchesAuthorizedContext(r.scope, input.context) &&
      r.start <= input.now &&
      input.now < r.end,
  );

  if (eligible.length === 0) {
    return {
      key: input.key,
      value: input.defaultValue ?? null,
      reason: input.defaultValue !== undefined && input.defaultValue !== null ? 'fallback_default' : 'no_eligible_records',
      requiresClarification: false,
      winningRecords: [],
      competingValues: [],
      whyUsed: 'No active scoped preference matched current context and time window',
    };
  }

  // Explicit settings strictly dominate inferred observations (even if inferred has higher seq).
  const hasExplicit = eligible.some((r) => r.explicit);
  if (hasExplicit) {
    eligible = eligible.filter((r) => r.explicit);
  }

  // Equal predicates resolved first by latest authoritative `seq` (source order, not array order).
  const grouped = new Map<string, ScopedPreferenceRecord[]>();
  for (const r of eligible) {
    const sig = predicateSignature(r);
    const bucket = grouped.get(sig);
    if (bucket) bucket.push(r);
    else grouped.set(sig, [r]);
  }

  const winners: ScopedPreferenceRecord[] = [];
  for (const group of grouped.values()) {
    let newestSeq = -Infinity;
    for (const r of group) {
      if (r.seq > newestSeq) newestSeq = r.seq;
    }
    for (const r of group) {
      if (r.seq === newestSeq) winners.push(r);
    }
  }

  // Maximal elements under strict specificity partial order (incomparable scopes are preserved).
  const maximal = winners.filter(
    (r) => !winners.some((other) => other !== r && isMoreSpecificRecord(other, r)),
  );

  const uniqueValues = [...new Set(maximal.map((r) => r.value))].sort();
  if (uniqueValues.length === 1) {
    const val = uniqueValues[0];
    const scopeDesc = Object.keys(maximal[0].scope).length
      ? Object.entries(maximal[0].scope)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${v}`)
          .join(', ')
      : 'global';
    return {
      key: input.key,
      value: val,
      reason: hasExplicit ? 'resolved_explicit' : 'resolved_inferred',
      requiresClarification: false,
      winningRecords: maximal,
      competingValues: uniqueValues,
      whyUsed: `Applied ${hasExplicit ? 'explicit' : 'inferred'} preference (${scopeDesc})`,
    };
  }

  // Incomparable overlapping scopes (e.g. chapter-only vs today-only) -> suppress key & request clarification!
  return {
    key: input.key,
    value: null,
    reason: 'conflict_incomparable_scopes',
    requiresClarification: true,
    winningRecords: maximal,
    competingValues: uniqueValues,
    whyUsed: `Suppressed ${input.key}: incomparable active preferences (${uniqueValues.join(' vs ')})`,
  };
}

/**
 * Computes exact DST-safe local calendar day boundaries `[validFromMs, validUntilMs)` from an
 * original UTC message timestamp and confirmed IANA timezone using `@js-temporal/polyfill`.
 * Handles 23h spring-forward, 24h ordinary, and 25h fall-back local days without UTC +24h bugs.
 */
export function computeLocalCalendarDayBounds(
  originIsoUtc: string,
  timeZone: string,
  durationDays = 1,
): { readonly startIsoUtc: string; readonly endIsoUtc: string; readonly startMs: number; readonly endMs: number; readonly durationHours: number } {
  if (!Number.isSafeInteger(durationDays) || durationDays < 1 || durationDays > 365) {
    throw new Error('invalid_duration_days');
  }
  const instant = Temporal.Instant.from(originIsoUtc);
  const zoned = instant.toZonedDateTimeISO(timeZone);
  const startOfDay = zoned.startOfDay();
  const endOfWindow = startOfDay.add({ days: durationDays }).startOfDay();
  const startMs = startOfDay.epochMilliseconds;
  const endMs = endOfWindow.epochMilliseconds;
  return {
    startIsoUtc: startOfDay.toInstant().toString(),
    endIsoUtc: endOfWindow.toInstant().toString(),
    startMs,
    endMs,
    durationHours: (endMs - startMs) / 3_600_000,
  };
}

/**
 * Projects ONLY active resolved preference keys for prompt injection (F38: never dumps the full
 * raw profile into model prompts) alongside a transparent "why used" inspector trace.
 */
export function resolveActivePreferencesForTurn(params: {
  readonly owner: string;
  readonly keys: readonly string[];
  readonly now: number;
  readonly context: Readonly<Record<string, string | null | undefined>>;
  readonly records: readonly ScopedPreferenceRecord[];
  readonly requiredPolicy?: Readonly<Record<string, string>>;
  readonly currentDirectives?: Readonly<Record<string, string>>;
  readonly memoryEnabled?: boolean;
  readonly allowInferredRecords?: boolean;
}): {
  readonly applied: Readonly<Record<string, string>>;
  readonly clarificationsNeeded: readonly string[];
  readonly inspector: readonly PreferenceResolutionResult[];
  readonly inferredDurableWritesEnabled: false;
} {
  const applied: Record<string, string> = Object.create(null);
  const clarificationsNeeded: string[] = [];
  const inspector: PreferenceResolutionResult[] = [];

  for (const key of params.keys) {
    const reqVal =
      params.requiredPolicy && Object.hasOwn(params.requiredPolicy, key) && typeof params.requiredPolicy[key] === 'string'
        ? params.requiredPolicy[key]
        : null;
    const dirVal =
      params.currentDirectives &&
      Object.hasOwn(params.currentDirectives, key) &&
      typeof params.currentDirectives[key] === 'string'
        ? params.currentDirectives[key]
        : null;
    const res = resolveScopedPreference({
      owner: params.owner,
      key,
      now: params.now,
      context: params.context,
      records: params.records,
      requiredPolicyValue: reqVal,
      currentExplicitDirective: dirVal,
      memoryEnabled: params.memoryEnabled,
      allowInferredRecords: params.allowInferredRecords ?? false,
    });
    inspector.push(res);
    if (res.value !== null) {
      applied[key] = res.value;
    }
    if (res.requiresClarification) {
      clarificationsNeeded.push(key);
    }
  }

  return {
    applied,
    clarificationsNeeded,
    inspector,
    inferredDurableWritesEnabled: false,
  };
}

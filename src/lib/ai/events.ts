import type { Json } from '@backend/database.types';

type ObjectValue = { [name: string]: Json | undefined };
const isObject = (value: Json | undefined): value is ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Full V8.3 §09.2 durable run lifecycle states (`completed` preserved alongside `complete`
 * for backwards compatibility with existing Postgres `course_ai.runs` records).
 */
export const V83_NON_TERMINAL_RUN_STATES = [
  'accepted',
  'queued',
  'running',
  'checking',
] as const;

export const V83_TERMINAL_RUN_STATES = [
  'completed',
  'complete',
  'partial',
  'clarify',
  'unsupported',
  'failed',
  'cancelled',
] as const;

export const V83_RUN_STATES = [
  ...V83_NON_TERMINAL_RUN_STATES,
  ...V83_TERMINAL_RUN_STATES,
] as const;

export type V83RunState = (typeof V83_RUN_STATES)[number];

const NON_TERMINAL_SET = new Set<string>(V83_NON_TERMINAL_RUN_STATES);
const TERMINAL_SET = new Set<string>(V83_TERMINAL_RUN_STATES);
const VALID_STATE_SET = new Set<string>(V83_RUN_STATES);

/** Bounded lifecycle event history cap (replaces legacy 4-event ceiling while preventing unbounded payloads). */
export const MAX_RUN_EVENTS = 64;

const ALLOWED_TRANSITIONS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  accepted: new Set(['queued', 'running', 'cancelled', 'failed']),
  queued: new Set(['running', 'cancelled', 'failed']),
  running: new Set(['running', 'checking', 'completed', 'complete', 'partial', 'clarify', 'unsupported', 'failed', 'cancelled']),
  checking: new Set(['running', 'completed', 'complete', 'partial', 'clarify', 'unsupported', 'failed', 'cancelled']),
});

const headers = { 'Cache-Control': 'private, no-store, no-transform' };
const encoder = new TextEncoder();
const CURSOR_RE = /^(0|[1-9][0-9]{0,8})$/;

export function isTerminalRunState(state: string): boolean {
  return TERMINAL_SET.has(state);
}

export function isNonTerminalRunState(state: string): boolean {
  return NON_TERMINAL_SET.has(state);
}

export function validateRunStateTransition(from: V83RunState, to: V83RunState): {
  readonly ok: boolean;
  readonly reason: string;
} {
  if (!VALID_STATE_SET.has(from) || !VALID_STATE_SET.has(to)) {
    return { ok: false, reason: 'invalid_run_state' };
  }
  if (TERMINAL_SET.has(from)) {
    return { ok: false, reason: 'terminal_state_immutable' };
  }
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed || !allowed.has(to)) {
    return { ok: false, reason: `disallowed_transition:${from}->${to}` };
  }
  return { ok: true, reason: 'ok' };
}

export interface LeaseFencedCommitInput {
  readonly currentState: V83RunState;
  readonly nextState: V83RunState;
  readonly activeLeaseToken: number;
  readonly workerLeaseToken: number;
  readonly leaseExpired: boolean;
  readonly sessionLive: boolean;
  readonly sourceCurrent: boolean;
  readonly privacyEpochCurrent: boolean;
}

/**
 * Lease-fenced worker commit guard (T5.1 / F54, F55):
 * Rejects stale lease tokens, expired leases, terminal runs, revoked sessions/sources,
 * and privacy epoch mismatches before committing any event or publication.
 */
export function assertLeaseFencedCommit(input: LeaseFencedCommitInput): {
  readonly allowed: boolean;
  readonly reason: string;
} {
  const transition = validateRunStateTransition(input.currentState, input.nextState);
  if (!transition.ok) return { allowed: false, reason: transition.reason };
  if (!Number.isSafeInteger(input.activeLeaseToken) || !Number.isSafeInteger(input.workerLeaseToken)) {
    return { allowed: false, reason: 'invalid_lease_token' };
  }
  if (input.workerLeaseToken !== input.activeLeaseToken) {
    return { allowed: false, reason: 'stale_lease_token' };
  }
  if (input.leaseExpired) {
    return { allowed: false, reason: 'lease_expired' };
  }
  if (!input.sessionLive) {
    return { allowed: false, reason: 'session_revoked' };
  }
  if (!input.sourceCurrent) {
    return { allowed: false, reason: 'source_retired' };
  }
  if (!input.privacyEpochCurrent) {
    return { allowed: false, reason: 'privacy_epoch_revoked' };
  }
  return { allowed: true, reason: 'ok' };
}

export interface SafeCancelInput {
  readonly currentState: V83RunState;
  readonly queuedStageIds: readonly string[];
  readonly settledAttemptIds: readonly string[];
  readonly uncertainAttemptIds: readonly string[];
}

export interface SafeCancelResult {
  readonly nextState: V83RunState;
  readonly cancelledQueuedStageIds: readonly string[];
  readonly preservedSettledAttemptIds: readonly string[];
  readonly retainedUncertainAttemptIds: readonly string[];
  readonly alreadyTerminal: boolean;
}

/**
 * Safe run cancellation (T5.1 / F57):
 * Stops queued/unstarted stages while strictly preserving settled financial receipts
 * and retaining uncertain in-flight attempts for reconciliation (never mutating terminal runs).
 */
export function evaluateSafeRunCancellation(input: SafeCancelInput): SafeCancelResult {
  if (TERMINAL_SET.has(input.currentState)) {
    return {
      nextState: input.currentState,
      cancelledQueuedStageIds: [],
      preservedSettledAttemptIds: [...input.settledAttemptIds],
      retainedUncertainAttemptIds: [...input.uncertainAttemptIds],
      alreadyTerminal: true,
    };
  }
  return {
    nextState: 'cancelled',
    cancelledQueuedStageIds: [...input.queuedStageIds],
    preservedSettledAttemptIds: [...input.settledAttemptIds],
    retainedUncertainAttemptIds: [...input.uncertainAttemptIds],
    alreadyTerminal: false,
  };
}

/**
 * Extracts and validates the SSE event cursor from either `Last-Event-ID` header or `?after=<seq>` query.
 * - Accepts canonical non-negative integers up to 9 digits (`0..999999999`).
 * - If BOTH `Last-Event-ID` and `?after` are provided and disagree, fails closed returning `null`.
 * - Rejects unknown query parameters on the SSE endpoint.
 */
export function eventCursor(request: Request): number | null {
  const headerRaw = request.headers.get('last-event-id');
  let queryRaw: string | null = null;
  try {
    const url = new URL(request.url);
    const params = [...url.searchParams.entries()];
    if (params.length > 0) {
      if (params.length !== 1 || params[0][0] !== 'after') return null;
      queryRaw = params[0][1];
    }
  } catch {
    return null;
  }

  if (headerRaw !== null && !CURSOR_RE.test(headerRaw)) return null;
  if (queryRaw !== null && !CURSOR_RE.test(queryRaw)) return null;
  if (headerRaw !== null && queryRaw !== null && headerRaw !== queryRaw) return null;

  const chosen = headerRaw ?? queryRaw ?? '0';
  return CURSOR_RE.test(chosen) ? Number(chosen) : null;
}

export interface SseReconnectDecisionInput {
  readonly actor: string;
  readonly owner: string;
  readonly live: boolean;
  readonly authEpoch: number;
  readonly runEpoch: number;
  readonly sourceCurrent: boolean;
  readonly cursor: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly jobExists: boolean;
  readonly eventRevision: number;
  readonly answerRevision: number;
  readonly eventChecked: boolean;
  readonly eventType: 'progress' | 'answer' | 'snapshot' | 'terminal';
  readonly terminal: boolean;
}

export type SseReconnectDecision =
  | 'deny'
  | 'cursor_conflict'
  | 'snapshot'
  | 'suppress_answer'
  | 'wait'
  | 'end'
  | 'replay';

/**
 * Authoritative V8.3 §09.2 / §14.2 (`J01–J15`) durable reconnect & checked-publication guard:
 * - Authenticates live owner, matching auth/privacy epoch, and live source before cursor checks.
 * - Rejects out-of-range/negative cursors with `cursor_conflict`.
 * - Falls back to authorized current `snapshot` when cursor precedes retained `firstSeq - 1`.
 * - Never streams unchecked or stale-revision `answer` payloads (`suppress_answer`), while still
 *   allowing non-answer `progress` acknowledgements.
 * - Reconnect NEVER starts new inference dispatch.
 */
export function evaluateSseReconnectDecision(c: SseReconnectDecisionInput): SseReconnectDecision {
  if (
    !c.jobExists ||
    !c.actor ||
    c.actor !== c.owner ||
    !c.live ||
    c.authEpoch !== c.runEpoch ||
    !c.sourceCurrent
  ) {
    return 'deny';
  }
  if (!Number.isSafeInteger(c.cursor) || c.cursor > c.lastSeq || c.cursor < 0) {
    return 'cursor_conflict';
  }
  if (c.cursor < c.firstSeq - 1) {
    return 'snapshot';
  }
  if (c.eventType === 'answer' && (!c.eventChecked || c.eventRevision !== c.answerRevision)) {
    return 'suppress_answer';
  }
  if (c.cursor === c.lastSeq) {
    return c.terminal ? 'end' : 'wait';
  }
  return 'replay';
}

interface ParsedBatch {
  readonly text: string;
  readonly terminal: boolean;
  readonly firstSeq: number;
  readonly head: number;
  readonly snapshotFallback: boolean;
}

// Only lifecycle records and independently checked final projections are streamed.
// No raw unchecked model deltas or worker payloads ever cross this stream.
function batch(snapshot: Json, runId: string, cursor: number): ParsedBatch | null {
  if (!isObject(snapshot) || snapshot.runId !== runId || !Array.isArray(snapshot.events)) return null;
  const events = snapshot.events;
  if (!events.length || events.length > MAX_RUN_EVENTS) return null;

  const firstEvent = events[0];
  if (!isObject(firstEvent) || typeof firstEvent.seq !== 'number' || !Number.isSafeInteger(firstEvent.seq) || firstEvent.seq < 1) {
    return null;
  }
  const firstSeq = firstEvent.seq;
  const lastSeq = firstSeq + events.length - 1;

  let terminal = false;
  for (const [index, event] of events.entries()) {
    const expectedSeq = firstSeq + index;
    if (
      !isObject(event) ||
      event.seq !== expectedSeq ||
      typeof event.state !== 'string' ||
      !VALID_STATE_SET.has(event.state) ||
      terminal
    ) {
      return null;
    }
    terminal = TERMINAL_SET.has(event.state);
    if (index + 1 === events.length && event.state !== snapshot.state) return null;
  }

  // Cursor older than compacted event window -> emit authorized current snapshot + latest cursor!
  if (cursor >= 0 && cursor < firstSeq - 1) {
    const lastEvent = events[events.length - 1] as ObjectValue;
    const isCompletedLike = lastEvent.state === 'completed' || lastEvent.state === 'complete';
    const snapshotPayload = {
      runId,
      seq: lastSeq,
      state: snapshot.state,
      at: lastEvent.at,
      eventId: lastEvent.eventId,
      payloadSha256: lastEvent.payloadSha256,
      resumedFromCompaction: true,
      ...(terminal && { outcome: snapshot.outcome }),
      ...(isCompletedLike && { citations: snapshot.citations }),
    };
    return {
      text: `id: ${lastSeq}\nevent: snapshot\ndata: ${JSON.stringify(snapshotPayload)}\n\n`,
      terminal,
      firstSeq,
      head: lastSeq,
      snapshotFallback: true,
    };
  }

  let text = '';
  for (const event of events) {
    const ev = event as ObjectValue;
    const seq = ev.seq as number;
    const state = ev.state as string;
    if (seq <= cursor) continue;
    const evTerminal = TERMINAL_SET.has(state);
    const isCompletedLike = state === 'completed' || state === 'complete';
    const payload = {
      runId,
      seq,
      state,
      at: ev.at,
      eventId: ev.eventId,
      payloadSha256: ev.payloadSha256,
      ...(evTerminal && { outcome: snapshot.outcome }),
      ...(isCompletedLike && { citations: snapshot.citations }),
    };
    text += `id: ${seq}\nevent: run\ndata: ${JSON.stringify(payload)}\n\n`;
  }
  return { text, terminal, firstSeq, head: lastSeq, snapshotFallback: false };
}

function pause(signal: AbortSignal, delayMs: number) {
  return new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, delayMs);
    function done() {
      signal.removeEventListener('abort', done);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export interface RunStreamOptions {
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly heartbeatEveryPolls?: number;
}

export function runStream(
  runId: string,
  cursor: number,
  first: Json,
  lifetime: AbortSignal,
  refresh: (signal: AbortSignal) => Promise<Json>,
  options: RunStreamOptions = {},
) {
  const initial = batch(first, runId, cursor);
  if (!initial) return Response.json({ error: 'temporarily_unavailable' }, { status: 503, headers });
  if (cursor < 0 || cursor > initial.head) return Response.json({ error: 'conflict' }, { status: 409, headers });
  if (initial.terminal && cursor === initial.head) return new Response(null, { status: 204, headers });

  const pollIntervalMs =
    typeof options.pollIntervalMs === 'number' && options.pollIntervalMs >= 10 && options.pollIntervalMs <= 5000
      ? options.pollIntervalMs
      : 600;
  const maxPolls =
    typeof options.maxPolls === 'number' && Number.isSafeInteger(options.maxPolls) && options.maxPolls >= 1 && options.maxPolls <= 60
      ? options.maxPolls
      : 28;
  const heartbeatEveryPolls =
    typeof options.heartbeatEveryPolls === 'number' && Number.isSafeInteger(options.heartbeatEveryPolls) && options.heartbeatEveryPolls >= 1
      ? options.heartbeatEveryPolls
      : 5;

  const reader = new AbortController();
  const signal = AbortSignal.any([lifetime, reader.signal]);
  let position = initial.head;
  let remaining = maxPolls;
  let quietPolls = 0;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (initial.text) controller.enqueue(encoder.encode(initial.text));
      if (initial.terminal) controller.close();
    },
    async pull(controller) {
      try {
        // No open database connection between bounded authoritative reads.
        while (!signal.aborted && remaining-- > 0) {
          await pause(signal, pollIntervalMs);
          if (signal.aborted) break;
          const snapshot = await refresh(signal);
          if (signal.aborted) break;
          if (snapshot === null) break; // Revoked session/source mid-stream -> stop immediately.
          const update = batch(snapshot, runId, position);
          if (!update || update.head < position) break;
          if (!update.text) {
            quietPolls += 1;
            if (quietPolls % heartbeatEveryPolls === 0) {
              controller.enqueue(encoder.encode(': heartbeat\n\n'));
              return;
            }
            continue;
          }
          quietPolls = 0;
          position = update.head;
          controller.enqueue(encoder.encode(update.text));
          if (update.terminal) controller.close();
          return;
        }
      } catch {
        // Do not disclose why the previously authorized run became unavailable.
      }
      if (!reader.signal.aborted) {
        controller.enqueue(encoder.encode('event: unavailable\ndata: {}\n\n'));
        controller.close();
      }
    },
    cancel() {
      reader.abort();
    },
  });
  return new Response(body, {
    headers: {
      ...headers,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

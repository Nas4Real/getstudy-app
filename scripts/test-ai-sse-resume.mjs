import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateSseReconnectDecision,
  eventCursor,
  runStream,
} from '../src/lib/ai/events.ts';
import {
  KATEX_SAFE_OPTIONS,
  MAX_MATH_INPUT_CHARS,
  detectTextDirection,
  validateSafeLatexInput,
} from '../src/lib/security/math-render-safety.ts';

test('T5.2 (J01-J15): all 15 V8.3 durable reconnect, cursor, revocation & checked-publication cases pass', () => {
  const base = {
    actor: 'a',
    owner: 'a',
    live: true,
    authEpoch: 7,
    runEpoch: 7,
    sourceCurrent: true,
    cursor: 2,
    firstSeq: 1,
    lastSeq: 6,
    jobExists: true,
    eventRevision: 3,
    answerRevision: 3,
    eventChecked: true,
    eventType: 'answer',
    terminal: false,
  };

  const cases = [
    ['J01', {}, 'replay'],
    ['J02', { cursor: 0 }, 'replay'],
    ['J03', { actor: 'b' }, 'deny'],
    ['J04', { live: false }, 'deny'],
    ['J05', { authEpoch: 8 }, 'deny'],
    ['J06', { sourceCurrent: false }, 'deny'],
    ['J07', { jobExists: false }, 'deny'],
    ['J08', { cursor: 7 }, 'cursor_conflict'],
    ['J09', { cursor: -1 }, 'cursor_conflict'],
    ['J10', { cursor: 0, firstSeq: 4 }, 'snapshot'],
    ['J11', { eventRevision: 2 }, 'suppress_answer'],
    ['J12', { eventChecked: false }, 'suppress_answer'],
    ['J13', { eventType: 'progress', eventChecked: false }, 'replay'],
    ['J14', { cursor: 6 }, 'wait'],
    ['J15', { cursor: 6, terminal: true }, 'end'],
  ];

  for (const [id, patch, expected] of cases) {
    const actual = evaluateSseReconnectDecision({ ...base, ...patch });
    assert.equal(actual, expected, `${id} failed: expected ${expected}, got ${actual}`);
  }
});

test('T5.2: eventCursor supports Last-Event-ID and ?after=seq, rejects mismatches, invalid cursors & unknown query params', () => {
  assert.equal(eventCursor(new Request('http://127.0.0.1:3100/api/assistant/runs/1/events')), 0);
  assert.equal(
    eventCursor(new Request('http://127.0.0.1:3100/api/assistant/runs/1/events', { headers: { 'last-event-id': '4' } })),
    4,
  );
  assert.equal(eventCursor(new Request('http://127.0.0.1:3100/api/assistant/runs/1/events?after=6')), 6);
  assert.equal(
    eventCursor(
      new Request('http://127.0.0.1:3100/api/assistant/runs/1/events?after=6', { headers: { 'last-event-id': '6' } }),
    ),
    6,
  );
  // Conflicting Last-Event-ID and ?after fail closed
  assert.equal(
    eventCursor(
      new Request('http://127.0.0.1:3100/api/assistant/runs/1/events?after=6', { headers: { 'last-event-id': '5' } }),
    ),
    null,
  );
  assert.equal(eventCursor(new Request('http://127.0.0.1:3100/api/assistant/runs/1/events?after=-1')), null);
  assert.equal(eventCursor(new Request('http://127.0.0.1:3100/api/assistant/runs/1/events?after=01')), null);
  assert.equal(eventCursor(new Request('http://127.0.0.1:3100/api/assistant/runs/1/events?foo=1')), null);
});

test('T5.2: runStream supports >4 V8.3 states, compacted snapshot fallback, heartbeat keepalive & mid-stream revocation with 0 new dispatches', async () => {
  const runId = '77777777-7777-4777-8777-777777777777';
  const makeEvent = (seq, state) => ({
    seq,
    state,
    at: '2026-12-16T12:00:00Z',
    eventId: `ev-${seq}`,
    payloadSha256: 'a'.repeat(64),
  });

  // 1. Multi-stage 6-event V8.3 run (> legacy 4-event cap!) replays cleanly from cursor=2
  const sixEventSnapshot = {
    runId,
    state: 'complete',
    outcome: 'excerpts',
    citations: [{ quote: 'Theorem 2' }],
    events: [
      makeEvent(1, 'accepted'),
      makeEvent(2, 'queued'),
      makeEvent(3, 'running'),
      makeEvent(4, 'checking'),
      makeEvent(5, 'running'),
      makeEvent(6, 'complete'),
    ],
  };
  let dispatches = 0;
  const resReplay = runStream(
    runId,
    2,
    sixEventSnapshot,
    new AbortController().signal,
    async () => {
      dispatches += 1;
      return sixEventSnapshot;
    },
  );
  assert.equal(resReplay.status, 200);
  assert.equal(resReplay.headers.get('cache-control'), 'private, no-store, no-transform');
  const replayText = await resReplay.text();
  assert.match(replayText, /id: 3\nevent: run/);
  assert.match(replayText, /id: 6\nevent: run/);
  assert.doesNotMatch(replayText, /id: 2\n/);
  assert.equal(dispatches, 0, 'terminal replay must execute 0 extra polls or dispatches');

  // 2. Cursor older than compacted event window (firstSeq=4, cursor=0) emits authorized snapshot + new cursor
  const compactedSnapshot = {
    runId,
    state: 'complete',
    outcome: 'excerpts',
    citations: [{ quote: 'Compacted quote' }],
    events: [makeEvent(4, 'checking'), makeEvent(5, 'complete')],
  };
  const resCompact = runStream(runId, 0, compactedSnapshot, new AbortController().signal, async () => compactedSnapshot);
  assert.equal(resCompact.status, 200);
  const compactText = await resCompact.text();
  assert.match(compactText, /id: 5\nevent: snapshot/);
  assert.match(compactText, /"resumedFromCompaction":true/);

  // 3. Cursor > head returns 409 conflict; cursor === head on terminal returns 204
  const resConflict = runStream(runId, 9, sixEventSnapshot, new AbortController().signal, async () => sixEventSnapshot);
  assert.equal(resConflict.status, 409);
  const resCaughtUp = runStream(runId, 6, sixEventSnapshot, new AbortController().signal, async () => sixEventSnapshot);
  assert.equal(resCaughtUp.status, 204);

  // 4. Quiet poll emits `: heartbeat\n\n`, then mid-stream revocation (`null`) terminates cleanly with `event: unavailable`
  const liveSnapshot = {
    runId,
    state: 'checking',
    outcome: null,
    citations: [],
    events: [makeEvent(1, 'accepted'), makeEvent(2, 'checking')],
  };
  let pollCount = 0;
  const resHeartbeatRevoke = runStream(
    runId,
    2,
    liveSnapshot,
    new AbortController().signal,
    async () => {
      pollCount += 1;
      if (pollCount <= 2) return liveSnapshot;
      return null; // session/source revoked mid-stream!
    },
    { pollIntervalMs: 15, maxPolls: 10, heartbeatEveryPolls: 2 },
  );
  assert.equal(resHeartbeatRevoke.status, 200);
  const streamText = await resHeartbeatRevoke.text();
  assert.match(streamText, /: heartbeat\n\n/);
  assert.match(streamText, /event: unavailable\ndata: \{\}\n\n/);
});

test('T5.2 (F58): KaTeX math safety rejects XSS, javascript: links, macro bombs, oversized/malformed inputs & supports RTL bidi', () => {
  assert.equal(KATEX_SAFE_OPTIONS.trust, false);
  assert.equal(KATEX_SAFE_OPTIONS.maxExpand, 100);
  assert.equal(KATEX_SAFE_OPTIONS.maxSize, 10);

  // Safe scientific LaTeX passes (including S5-R1-F3 regression: words ending in on...= like const =, second =, long =, exponent =)
  assert.equal(validateSafeLatexInput('\\int_0^{\\infty} e^{-x^2} \\, dx = \\frac{\\sqrt{\\pi}}{2}').safe, true);
  assert.equal(validateSafeLatexInput('\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}').safe, true);
  assert.equal(validateSafeLatexInput('E = const = 5').safe, true);
  assert.equal(validateSafeLatexInput('\\text{second = 1}, \\text{long = 5}, \\text{exponent = 2}').safe, true);

  // Malicious / pathological inputs fail closed
  const badInputs = [
    ['\\href{javascript:alert(1)}{click}', 'unsafe_protocol_forbidden'],
    ['\\url{javascript:alert(1)}', 'unsafe_protocol_forbidden'],
    ['<script>alert(1)</script>', 'raw_html_forbidden'],
    ['<img src=x onerror=alert(1)>', 'raw_html_forbidden'],
    ['\\htmlData{x=1}{y}', 'forbidden_latex_command'],
    ['\\def\\a{\\a\\a}\\a', 'forbidden_latex_command'],
    ['\\newcommand{\\bomb}{\\bomb\\bomb}', 'forbidden_latex_command'],
    ['\\write18{id}', 'forbidden_latex_command'],
    ['\\frac{1}{2', 'unbalanced_opening_brace'],
    ['\\frac{1}{2}}', 'unbalanced_closing_brace'],
    ['{'.repeat(30) + 'x' + '}'.repeat(30), 'brace_nesting_exceeded'],
    ['x'.repeat(MAX_MATH_INPUT_CHARS + 1), 'math_input_too_long'],
    ['x\0y', 'nul_byte_forbidden'],
  ];
  for (const [expr, expectedReason] of badInputs) {
    const res = validateSafeLatexInput(expr);
    assert.equal(res.safe, false, `Expected unsafe math to be rejected: ${expr.slice(0, 40)}`);
    assert.equal(res.reason, expectedReason, `Reason mismatch for ${expr.slice(0, 40)}`);
  }

  // RTL Arabic detection vs Latin/French auto direction
  assert.equal(detectTextDirection('احسب النهاية $\\lim_{x \\to 0} \\frac{\\sin x}{x}$'), 'rtl');
  assert.equal(detectTextDirection('Calculez $\\int_0^1 x^2 dx$'), 'auto');
});

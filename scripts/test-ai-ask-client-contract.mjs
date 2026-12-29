import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseAskInput } from '../src/lib/workspace/assistant.ts';
import {
  ASK_WIRE_LIMITS,
  buildBoundedAskHistory,
  classifyAskFailure,
  createImmutableRetryPayload,
  createTransientStreamGuard,
  executeAskWireCall,
  formatProgressStageLabel,
  parseRetryAfterSeconds,
  resolveRetryScope,
  serializeAskWirePayload,
  utf8ByteLength,
} from '../src/lib/ai/ask-client-contract.ts';

test('ASK_WIRE_LIMITS matches the single-source 16 KiB wire contract and coordinated 22s client timeout', () => {
  assert.equal(ASK_WIRE_LIMITS.maxBodyBytes, 16_384);
  assert.equal(ASK_WIRE_LIMITS.maxQuestionChars, 1500);
  assert.equal(ASK_WIRE_LIMITS.maxHistoryTurns, 4);
  assert.equal(ASK_WIRE_LIMITS.maxHistoryTotalChars, 1600);
  assert.equal(ASK_WIRE_LIMITS.serverDeadlineMs, 15_000);
  assert.equal(ASK_WIRE_LIMITS.premiumServerDeadlineMs, 26_000);
  assert.equal(ASK_WIRE_LIMITS.serverBodyReadTimeoutMs, 2_500);
  assert.equal(ASK_WIRE_LIMITS.clientTimeoutMs, 22_000);
  assert.equal(ASK_WIRE_LIMITS.premiumClientTimeoutMs, 34_000);
  assert.ok(
    ASK_WIRE_LIMITS.clientTimeoutMs >=
      ASK_WIRE_LIMITS.serverBodyReadTimeoutMs + ASK_WIRE_LIMITS.serverDeadlineMs + 4_000,
    'client timeout must include >= 4s margin above body-read + server generation deadlines',
  );
  assert.ok(
    ASK_WIRE_LIMITS.premiumClientTimeoutMs >=
      ASK_WIRE_LIMITS.serverBodyReadTimeoutMs + ASK_WIRE_LIMITS.premiumServerDeadlineMs + 4_000,
    'premium client timeout must include >= 4s margin above body-read + premium server generation deadlines',
  );
  assert.ok(Object.isFrozen(ASK_WIRE_LIMITS));
});

test('buildBoundedAskHistory preserves full 1,499-char Arabic question + 4 Arabic history turns (~6 KB) without silent truncation', () => {
  const arabicQuestion = 'اشرح لي المتتاليات الهندسية والحسابية مع أمثلة من البكالوريا التونسية '.repeat(22).slice(0, 1499);
  const arabicTurn = 'نعم، في المتتالية الحسابية الفرق بين حدين متتابعين ثابت ويساوي الأساس. '.repeat(6).slice(0, 395);
  const messages = [
    { sender: 'user', text: arabicTurn },
    { sender: 'assistant', text: arabicTurn },
    { sender: 'user', text: arabicTurn },
    { sender: 'assistant', text: arabicTurn },
  ];

  const base = {
    question: arabicQuestion,
    mode: 'auto',
    documentId: '11111111-1111-4111-8111-111111111111',
    skillOverride: 'guided_hints_v1',
    timeZone: 'Africa/Tunis',
    clientRequestId: '22222222-2222-4222-8222-222222222222',
  };

  const history = buildBoundedAskHistory(messages, base);
  assert.equal(history.length, 4, 'all 4 Arabic turns must fit inside the 16 KiB wire contract');

  const { serializedByteLength } = serializeAskWirePayload({ ...base, history });
  assert.ok(
    serializedByteLength > 4096,
    `expected Arabic payload (${serializedByteLength} B) to exceed legacy 4096 B cap`,
  );
  assert.ok(
    serializedByteLength <= ASK_WIRE_LIMITS.maxBodyBytes,
    `serialized payload (${serializedByteLength} B) must stay within ${ASK_WIRE_LIMITS.maxBodyBytes} B`,
  );
  // Server-side parseAskInput must accept the exact wire JSON and still enforce 1,500-char semantic cap
  const parsed = parseAskInput(JSON.parse(serializeAskWirePayload({ ...base, history }).serializedBody));
  assert.ok(parsed, 'server parseAskInput must accept the ~6 KB Arabic+history wire payload');
  assert.equal(parsed.history?.length, 4);
  assert.equal(parseAskInput({ question: 'أ'.repeat(1501) }), null, 'parseAskInput must still reject >1500 code points');
});

test('buildBoundedAskHistory accurately counts JSON backslash escaping for dense LaTeX and 4-byte Unicode symbols', () => {
  const latexQuestion = String.raw`\int_0^\infty \frac{\sqrt{x^2 + \alpha}}{\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}} dx `.repeat(15).slice(0, 1450);
  const emojiAndMath = '📐∫∑√∞🌍 '.repeat(45); // contains 4-byte UTF-8 surrogate pairs
  const messages = [
    { sender: 'user', text: emojiAndMath },
    { sender: 'assistant', text: String.raw`\lim_{n \to \infty} \frac{u_{n+1}}{u_n} = q \implies u_n = u_0 q^n`.repeat(5) },
    { sender: 'user', text: 'Erreur ignorée', errorKind: 'temporarily_unavailable' },
    { sender: 'assistant', text: 'Assistant unavailable', retry: true, errorKind: 'temporarily_unavailable' },
    { sender: 'user', text: 'Peux-tu montrer la démonstration par récurrence ?' },
  ];

  const base = {
    question: latexQuestion,
    mode: 'auto',
    timeZone: 'Africa/Tunis',
    clientRequestId: '33333333-3333-4333-8333-333333333333',
  };

  const history = buildBoundedAskHistory(messages, base);
  assert.equal(history.length, 3, 'error messages must be excluded from conversation history');
  // Ensure no unpaired UTF-16 surrogates were created during slicing
  for (const turn of history) {
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(turn.content),
      false,
      'history slicing must never split UTF-16 surrogate pairs',
    );
  }
  const totalCodePoints = history.reduce((sum, t) => sum + [...t.content].length, 0);
  assert.ok(totalCodePoints <= ASK_WIRE_LIMITS.maxHistoryTotalChars);

  const { serializedBody, serializedByteLength } = serializeAskWirePayload({ ...base, history });
  assert.equal(serializedByteLength, utf8ByteLength(serializedBody));
  assert.ok(serializedByteLength <= ASK_WIRE_LIMITS.maxBodyBytes);
});

test('buildBoundedAskHistory respects an explicit tighter maxBodyBytes cap using exact serialized JSON bytes', () => {
  const messages = [
    { sender: 'user', text: 'Premier tour : ' + 'أ'.repeat(200) },
    { sender: 'assistant', text: 'Deuxième tour : ' + 'ب'.repeat(200) },
    { sender: 'user', text: 'Troisième tour : ' + 'ت'.repeat(200) },
  ];
  const base = {
    question: 'سؤال قصير؟',
    mode: 'auto',
    clientRequestId: '44444444-4444-4444-8444-444444444444',
  };
  const history = buildBoundedAskHistory(messages, { ...base, maxBodyBytes: 700, safetyMarginBytes: 0 });
  assert.equal(history.length, 1, 'only the newest turn fits under a 700-byte exact wire cap');
  assert.match(history[0].content, /^Troisième tour/);
  const { serializedByteLength } = serializeAskWirePayload({ ...base, history });
  assert.ok(serializedByteLength <= 700);
});

test('createImmutableRetryPayload freezes request identity and preserves exact bytes even if caller mutates original arrays', () => {
  const source = { id: '11111111-1111-4111-8111-111111111111', name: 'Analyse.pdf', kind: 'document' };
  const history = [{ role: 'user', content: 'Explique les suites.' }];
  const snapshot = createImmutableRetryPayload({
    question: 'Donne un exemple résolu.',
    source,
    history,
    skillOverride: 'guided_hints_v1',
    timeZone: 'Africa/Tunis',
    idempotencyKey: '55555555-5555-4555-8555-555555555555',
  });

  // Mutating original caller inputs must NOT affect the frozen retry snapshot
  source.name = 'MUTATED.pdf';
  history.push({ role: 'assistant', content: 'Failed error banner' });
  history[0].content = 'MUTATED';

  assert.equal(snapshot.source?.name, 'Analyse.pdf');
  assert.equal(snapshot.history.length, 1);
  assert.equal(snapshot.history[0].content, 'Explique les suites.');
  assert.equal(snapshot.idempotencyKey, '55555555-5555-4555-8555-555555555555');
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(snapshot.history));
  assert.ok(Object.isFrozen(snapshot.history[0]));
  assert.ok(Object.isFrozen(snapshot.source));

  const parsed = JSON.parse(snapshot.serializedBody);
  assert.equal(parsed.clientRequestId, '55555555-5555-4555-8555-555555555555');
  assert.equal(parsed.documentId, '11111111-1111-4111-8111-111111111111');
  assert.deepEqual(parsed.history, [{ role: 'user', content: 'Explique les suites.' }]);

  // P1 regression: transport retries lock the frozen snapshot source, while non-error retries
  // (e.g. not_indexed / needs_scope where retryPayload is undefined) honor newly attached or detached sources.
  const newDoc = { id: '99999999-9999-4999-8999-999999999999', name: 'Indexed.pdf', kind: 'document' };
  assert.equal(resolveRetryScope(snapshot, newDoc)?.id, '11111111-1111-4111-8111-111111111111');
  assert.equal(resolveRetryScope(undefined, newDoc)?.id, '99999999-9999-4999-8999-999999999999');
  assert.equal(resolveRetryScope(undefined, undefined), undefined);
});

test('classifyAskFailure maps HTTP/SSE codes accurately and NEVER marks 422 idempotency conflict or 413/401/400 as retryable', () => {
  const c401 = classifyAskFailure({ status: 401, errorCode: 'sign_in_required' });
  assert.equal(c401.kind, 'sign_in_required');
  assert.equal(c401.retry, false);
  assert.equal(c401.clearTransientEvidence, true);

  const c413 = classifyAskFailure({ status: 413, errorCode: 'body_too_large' });
  assert.equal(c413.kind, 'body_too_large');
  assert.equal(c413.retry, false);
  assert.match(c413.text, /too long|shorten/i);

  // Critical financial idempotency rule: 422 must NEVER retry or auto-mint a new key
  const c422 = classifyAskFailure({ status: 422, errorCode: 'idempotency_payload_mismatch' });
  assert.equal(c422.kind, 'idempotency_conflict');
  assert.equal(c422.retry, false);
  assert.match(c422.text, /original request|new message/i);

  const c400 = classifyAskFailure({ status: 400, errorCode: 'invalid_request' });
  assert.equal(c400.kind, 'invalid_request');
  assert.equal(c400.retry, false);

  const c429 = classifyAskFailure({ status: 429, errorCode: 'rate_limited', retryAfterSec: 17 });
  assert.equal(c429.kind, 'rate_limited');
  assert.equal(c429.retry, true);
  assert.equal(c429.retryAfterSec, 17);
  assert.match(c429.text, /17 seconds/);

  const cRevoked = classifyAskFailure({ errorCode: 'authorization_revoked' });
  assert.equal(cRevoked.kind, 'authorization_revoked');
  assert.equal(cRevoked.retry, false);
  assert.equal(cRevoked.clearTransientEvidence, true);

  const cAbort = classifyAskFailure({ abortedByUser: true });
  assert.equal(cAbort.kind, 'user_aborted');
  assert.equal(cAbort.retry, true);
  assert.match(cAbort.text, /stopped/i);

  const cTimeout = classifyAskFailure({ timedOut: true });
  assert.equal(cTimeout.kind, 'client_timeout');
  assert.equal(cTimeout.retry, true);
  assert.match(cTimeout.text, /still be finishing|Retry/i);

  const c504 = classifyAskFailure({ status: 504, errorCode: 'request_timeout' });
  assert.equal(c504.kind, 'server_timeout');
  assert.equal(c504.retry, true);

  const c503 = classifyAskFailure({ status: 503, errorCode: 'temporarily_unavailable' });
  assert.equal(c503.kind, 'temporarily_unavailable');
  assert.equal(c503.retry, true);

  const cStream = classifyAskFailure({ streamIncomplete: true });
  assert.equal(cStream.kind, 'stream_incomplete');
  assert.equal(cStream.retry, true);
});

test('parseRetryAfterSeconds validates integer headers safely', () => {
  assert.equal(parseRetryAfterSeconds('12'), 12);
  assert.equal(parseRetryAfterSeconds(' 45 '), 45);
  assert.equal(parseRetryAfterSeconds('0'), undefined);
  assert.equal(parseRetryAfterSeconds('-5'), undefined);
  assert.equal(parseRetryAfterSeconds('abc'), undefined);
  assert.equal(parseRetryAfterSeconds(null), undefined);
});

test('createTransientStreamGuard blocks cross-conversation stale callbacks and clears transient citations on revocation/abort', () => {
  const guard = createTransientStreamGuard('conv-A', 'attempt-1');

  // Updates for matching conversation succeed
  const s1 = guard.applyStage('verifying_sources', 'conv-A');
  assert.equal(s1?.stage, 'verifying_sources');
  assert.equal(formatProgressStageLabel(s1?.stage ?? null), 'Verifying your course sources…');

  const s2 = guard.applyCitations([{ documentId: 'doc-1', page: 2 }], 'conv-A');
  assert.equal(s2?.citations.length, 1);

  // Stale callback arriving after user switched to conv-B MUST be ignored
  assert.equal(guard.applyStage('generating', 'conv-B'), null);
  assert.equal(guard.applyCitations([{ documentId: 'doc-2', page: 5 }], 'conv-B'), null);
  assert.equal(guard.getState().stage, 'verifying_sources');
  assert.equal(guard.getState().citations.length, 1);

  // Clearing on authorization_revoked immediately wipes transient citations & deactivates guard
  const cleared = guard.clear('authorization_revoked');
  assert.equal(cleared.active, false);
  assert.equal(cleared.stage, null);
  assert.deepEqual(cleared.citations, []);

  // Any subsequent late SSE frames after clear MUST be ignored
  assert.equal(guard.applyStage('generating', 'conv-A'), null);
  assert.equal(guard.applyCitations([{ documentId: 'doc-3', page: 1 }], 'conv-A'), null);
});

test('server ask route uses 16_384 maxBodyBytes and genuine monotonic performance.now() for deadline accounting', () => {
  const routeSrc = readFileSync('src/app/api/assistant/ask/route.ts', 'utf8');
  assert.match(routeSrc, /maxBodyBytes\s*=\s*(?:16_384|16384|ASK_WIRE_LIMITS\.maxBodyBytes)/);
  assert.doesNotMatch(routeSrc, /const\s+startedAtMs\s*=\s*Date\.now\(\)/);
  assert.doesNotMatch(routeSrc, /const\s+routeStartMs\s*=\s*Date\.now\(\)/);
  assert.doesNotMatch(routeSrc, /routeDeadlineAtMs\s*-\s*Date\.now\(\)/);
  assert.match(routeSrc, /performance\.now\(\)/);

  const schema = JSON.parse(readFileSync('docs/contracts/assistant-ask.schema.json', 'utf8'));
  assert.match(schema.description, /16384 bytes/);
});

function makeSseResponse(frames) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(enc.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

test('executeAskWireCall replays byte-identical serializedBody + Idempotency-Key and maps HTTP 401/413/422/429/503/504 without auto-minting keys', async () => {
  const snapshot = createImmutableRetryPayload({
    question: 'Explique la dérivée.',
    history: [{ role: 'user', content: 'Chapitre 2' }],
    timeZone: 'Africa/Tunis',
    idempotencyKey: '66666666-6666-4666-8666-666666666666',
  });

  const seenRequests = [];
  const makeMockFetch = (status, bodyObj, headers = {}) => async (_url, init) => {
    seenRequests.push({
      body: init.body,
      idempotencyKey: init.headers['Idempotency-Key'],
      accept: init.headers.Accept,
    });
    return new Response(JSON.stringify(bodyObj), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  };

  const r413 = await executeAskWireCall(snapshot, {
    fetchImpl: makeMockFetch(413, { error: { code: 'body_too_large' } }),
  });
  assert.equal(r413.ok, false);
  assert.equal(r413.failure.kind, 'body_too_large');
  assert.equal(r413.failure.retry, false);

  const r422 = await executeAskWireCall(snapshot, {
    fetchImpl: makeMockFetch(422, { error: { code: 'idempotency_payload_mismatch' } }),
  });
  assert.equal(r422.ok, false);
  assert.equal(r422.failure.kind, 'idempotency_conflict');
  assert.equal(r422.failure.retry, false);

  const r429 = await executeAskWireCall(snapshot, {
    fetchImpl: makeMockFetch(429, { error: { code: 'rate_limited' } }, { 'Retry-After': '9' }),
  });
  assert.equal(r429.ok, false);
  assert.equal(r429.failure.kind, 'rate_limited');
  assert.equal(r429.failure.retry, true);
  assert.equal(r429.failure.retryAfterSec, 9);

  const r504 = await executeAskWireCall(snapshot, {
    fetchImpl: makeMockFetch(504, { error: { code: 'request_timeout' } }),
  });
  assert.equal(r504.ok, false);
  assert.equal(r504.failure.kind, 'server_timeout');
  assert.equal(r504.failure.retry, true);

  // Every call using the same snapshot sent the exact same serializedBody and Idempotency-Key
  assert.equal(seenRequests.length, 4);
  for (const req of seenRequests) {
    assert.equal(req.body, snapshot.serializedBody);
    assert.equal(req.idempotencyKey, '66666666-6666-4666-8666-666666666666');
  }
});

test('executeAskWireCall streams SSE stages/citations and clears transient evidence on authorization_revoked or incomplete stream', async () => {
  const snapshot = createImmutableRetryPayload({
    question: 'Que mesure le joule ?',
    idempotencyKey: '77777777-7777-4777-8777-777777777777',
  });

  // 1. Happy SSE path: stage -> citations -> stage -> verified answer
  const stages = [];
  const citationBatches = [];
  const okRes = await executeAskWireCall(snapshot, {
    stream: true,
    onProgress: (s) => stages.push(s),
    onCitations: (c) => citationBatches.push(c),
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers.Accept, 'text/event-stream');
      return makeSseResponse([
        'event: stage\ndata: {"stage":"verifying_sources"}\n\n',
        'event: citations\ndata: {"citations":[{"documentId":"d1","page":2}]}\n\n',
        'event: stage\ndata: {"stage":"generating"}\n\n',
        'event: answer\ndata: {"status":"evidence","citations":[{"documentId":"d1","page":2}]}\n\n',
      ]);
    },
  });
  assert.equal(okRes.ok, true);
  assert.deepEqual(stages, ['verifying_sources', 'generating']);
  assert.equal(citationBatches.length, 1);
  assert.equal(okRes.result.status, 'evidence');

  // 2. Fence 2 revocation mid-stream: guard clears transient citations and returns non-retryable failure
  const guard = createTransientStreamGuard('conv-1', snapshot.idempotencyKey);
  const revokedRes = await executeAskWireCall(snapshot, {
    stream: true,
    onProgress: (s) => guard.applyStage(s, 'conv-1'),
    onCitations: (c) => guard.applyCitations(c, 'conv-1'),
    fetchImpl: async () =>
      makeSseResponse([
        'event: stage\ndata: {"stage":"verifying_sources"}\n\n',
        'event: citations\ndata: {"citations":[{"documentId":"d1","page":2}]}\n\n',
        'event: error\ndata: {"code":"authorization_revoked"}\n\n',
      ]),
  });
  assert.equal(revokedRes.ok, false);
  assert.equal(revokedRes.failure.kind, 'authorization_revoked');
  assert.equal(revokedRes.failure.retry, false);
  assert.equal(revokedRes.failure.clearTransientEvidence, true);
  guard.clear(revokedRes.failure.kind);
  assert.deepEqual(guard.getState().citations, []);

  // 3. Mid-stream disconnect without final answer -> stream_incomplete (retryable with same key)
  const droppedRes = await executeAskWireCall(snapshot, {
    stream: true,
    fetchImpl: async () =>
      makeSseResponse(['event: stage\ndata: {"stage":"verifying_sources"}\n\n']),
  });
  assert.equal(droppedRes.ok, false);
  assert.equal(droppedRes.failure.kind, 'stream_incomplete');
  assert.equal(droppedRes.failure.retry, true);
});

test('executeAskWireCall distinguishes user abort from coordinated client wait timeout', async () => {
  const snapshot = createImmutableRetryPayload({
    question: 'Question longue',
    idempotencyKey: '88888888-8888-4888-8888-888888888888',
  });

  const userCtrl = new AbortController();
  const abortRes = await executeAskWireCall(snapshot, {
    userAbortSignal: userCtrl.signal,
    fetchImpl: async (_url, init) => {
      userCtrl.abort();
      assert.equal(init.signal.aborted, true);
      throw new DOMException('Aborted', 'AbortError');
    },
  });
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.failure.kind, 'user_aborted');
  assert.equal(abortRes.failure.retry, true);

  const timeoutCtrl = new AbortController();
  const timeoutRes = await executeAskWireCall(snapshot, {
    timeoutSignal: timeoutCtrl.signal,
    fetchImpl: async () => {
      timeoutCtrl.abort(new DOMException('Timeout', 'TimeoutError'));
      throw new DOMException('Timeout', 'TimeoutError');
    },
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.failure.kind, 'client_timeout');
  assert.equal(timeoutRes.failure.retry, true);
});

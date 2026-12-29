import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_BREAKER_COOLDOWN_MS,
  DEFAULT_INTERACTIVE_REMOTE_TIMEOUT_MS,
  EXPECTED_EMBEDDING_SPACE,
  getEmbeddingCircuitBreakerState,
  getLocalAssistantEmbeddingDetailed,
  resetEmbeddingCircuitBreakerForTests,
  resolveEmbeddingBreakerCooldownMs,
  resolveInteractiveEmbeddingTimeoutMs,
  warmRemoteEmbeddingService,
} from '../src/lib/ai/local-embeddings.ts';
import { E5_SMALL_SPACE } from '../src/lib/ai/retrieval.ts';
import { runHybridEvalFromFeatures, scoreRetrievalRun } from './ai-l2-eval.mjs';

const REMOTE_ORIGIN = 'https://getstudy-embeddings.vercel.app';
const REMOTE_ENV = Object.freeze({
  GETSTUDY_REMOTE_EMBEDDINGS_URL: REMOTE_ORIGIN,
  GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: 'pr2b-remote-embeddings-token-0123456789abcdef',
  GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'getstudy-embeddings.vercel.app',
});

function unitVec(seed) {
  const arr = new Array(E5_SMALL_SPACE.dims).fill(0);
  arr[seed % E5_SMALL_SPACE.dims] = 1;
  return arr;
}

function okEmbeddingResponse(seed = 3) {
  return new Response(
    JSON.stringify({
      model: E5_SMALL_SPACE.model,
      revision: E5_SMALL_SPACE.revision,
      space: EXPECTED_EMBEDDING_SPACE,
      embedding: unitVec(seed),
      truncated: false,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

test('PR 2B timeout and breaker cooldown env resolvers default to 800ms / 60s and clamp bounds safely', () => {
  assert.equal(DEFAULT_INTERACTIVE_REMOTE_TIMEOUT_MS, 800);
  assert.equal(DEFAULT_BREAKER_COOLDOWN_MS, 60_000);
  assert.equal(resolveInteractiveEmbeddingTimeoutMs({}), 800);
  assert.equal(resolveInteractiveEmbeddingTimeoutMs({ GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS: '2500' }), 2500);
  assert.equal(resolveInteractiveEmbeddingTimeoutMs({ GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS: '50' }), 200);
  assert.equal(resolveInteractiveEmbeddingTimeoutMs({ GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS: '99999' }), 2500);
  assert.equal(resolveInteractiveEmbeddingTimeoutMs({ GETSTUDY_EMBEDDINGS_INTERACTIVE_TIMEOUT_MS: 'not-a-num' }), 800);

  assert.equal(resolveEmbeddingBreakerCooldownMs({}), 60_000);
  assert.equal(resolveEmbeddingBreakerCooldownMs({ GETSTUDY_EMBEDDINGS_BREAKER_COOLDOWN_MS: '1000' }), 5_000);
  assert.equal(resolveEmbeddingBreakerCooldownMs({ GETSTUDY_EMBEDDINGS_BREAKER_COOLDOWN_MS: '999999' }), 300_000);
});

test('PR 2B 60s circuit breaker transitions closed -> open on timeout -> half_open single probe -> closed / re-open', async () => {
  resetEmbeddingCircuitBreakerForTests();
  let fakeNow = 1_000_000;
  let networkCalls = 0;

  // 1. Timeout opens the breaker immediately
  const timeoutRes = await getLocalAssistantEmbeddingDetailed('Les pointeurs en C', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    timeoutMs: 800,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      networkCalls += 1;
      const err = new Error('timed out');
      err.name = 'TimeoutError';
      throw err;
    },
  });
  assert.equal(timeoutRes.fallbackReason, 'timeout');
  assert.equal(networkCalls, 1);
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'open');

  // 2. While open (< 60s), subsequent calls short-circuit immediately with 0 network calls
  fakeNow += 10_000;
  const fastSkip = await getLocalAssistantEmbeddingDetailed('Adresse mémoire', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    timeoutMs: 800,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      networkCalls += 1;
      return okEmbeddingResponse();
    },
  });
  assert.equal(fastSkip.fallbackReason, 'circuit_open');
  assert.equal(fastSkip.vector, undefined);
  assert.equal(networkCalls, 1, 'open breaker must make zero network calls');

  // 3. After 60s cooldown, half_open allows strictly ONE probe while concurrent callers fast-path
  fakeNow += 55_000;
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'half_open');

  let releaseProbe;
  const probeGate = new Promise((resolve) => {
    releaseProbe = resolve;
  });
  const probe1Promise = getLocalAssistantEmbeddingDetailed('Probe 1', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    timeoutMs: 800,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      networkCalls += 1;
      await probeGate;
      return okEmbeddingResponse(5);
    },
  });
  // Concurrent caller while half_open probe is in flight MUST fast-path with circuit_open (zero thundering herd)
  const concurrentCaller = await getLocalAssistantEmbeddingDetailed('Probe 2', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    timeoutMs: 800,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      networkCalls += 1;
      return okEmbeddingResponse(6);
    },
  });
  assert.equal(concurrentCaller.fallbackReason, 'circuit_open');
  assert.equal(networkCalls, 2);

  releaseProbe();
  const probe1 = await probe1Promise;
  assert.equal(probe1.fallbackReason, 'none');
  assert.ok(probe1.vector);
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'closed');

  // 4. Failed half-open probe re-opens for another 60s; caller abort releases half_open cleanly without wedging
  // Trip via 2 consecutive 503s
  for (let i = 0; i < 2; i += 1) {
    const r = await getLocalAssistantEmbeddingDetailed('503 test', AbortSignal.timeout(5000), {
      env: REMOTE_ENV,
      nowMs: () => fakeNow,
      fetchImpl: async () => new Response('busy', { status: 503 }),
    });
    assert.equal(r.fallbackReason, 'http_error');
  }
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'open');

  // Advance past cooldown and abort the half-open probe -> must NOT stay stuck with probeInFlight=true
  fakeNow += 61_000;
  const abortCtrl = new AbortController();
  const abortedProbe = await getLocalAssistantEmbeddingDetailed('Abort probe', abortCtrl.signal, {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      abortCtrl.abort();
      throw new DOMException('Aborted', 'AbortError');
    },
  });
  assert.equal(abortedProbe.fallbackReason, 'aborted');
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).probeInFlight, false);

  // Next half-open probe fails -> re-opens breaker
  const failedProbe = await getLocalAssistantEmbeddingDetailed('Fail probe', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => new Response('err', { status: 502 }),
  });
  assert.equal(failedProbe.fallbackReason, 'http_error');
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'open');
  resetEmbeddingCircuitBreakerForTests();
});

test('PR 2B warmRemoteEmbeddingService validates HTTPS allowlist, sends zero PII to /healthz, and resets open breaker on 200 OK', async () => {
  resetEmbeddingCircuitBreakerForTests();
  let fakeNow = 2_000_000;

  // Unconfigured or non-allowlisted host fails closed without calling fetch
  let fetchCalled = false;
  const unconf = await warmRemoteEmbeddingService({
    env: {
      GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://evil.example.com',
      GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: REMOTE_ENV.GETSTUDY_REMOTE_EMBEDDINGS_TOKEN,
      GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'getstudy-embeddings.vercel.app',
    },
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response('ok');
    },
  });
  assert.equal(unconf.ok, false);
  assert.equal(unconf.outcome, 'unconfigured');
  assert.equal(fetchCalled, false);

  // Trip breaker via timeout first
  await getLocalAssistantEmbeddingDetailed('Cold query', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      throw err;
    },
  });
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'open');

  // Background warm /healthz succeeds -> advances open breaker to half_open (single probe) at most once per cycle!
  let capturedUrl = '';
  let capturedMethod = '';
  let warmBodyCanceled = false;
  const warmRes = await warmRemoteEmbeddingService({
    env: REMOTE_ENV,
    oidcToken: 'eyJhbGciOiJSUzI1NiJ9.eyJlbnYiOiJwcm9kdWN0aW9uIn0.sig_0123456789',
    fetchImpl: async (url, init) => {
      capturedUrl = String(url);
      capturedMethod = init.method;
      return {
        ok: true,
        status: 200,
        body: {
          cancel: async () => {
            warmBodyCanceled = true;
          },
        },
      };
    },
  });
  assert.equal(warmRes.ok, true);
  assert.equal(warmRes.outcome, 'warmed');
  assert.equal(warmBodyCanceled, true, 'warmRemoteEmbeddingService must cancel response body');
  assert.equal(capturedUrl, `${REMOTE_ORIGIN}/healthz`);
  assert.equal(capturedMethod, 'GET');
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'half_open');

  // If /embed is still degraded (times out on the single half_open probe), a second /healthz 200 MUST NOT
  // reset the 60s open breaker again (prevents timeout loop when /healthz is fast but /embed is slow)!
  const degradedProbe = await getLocalAssistantEmbeddingDetailed('Degraded embed', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      const err = new Error('timeout');
      err.name = 'TimeoutError';
      throw err;
    },
  });
  assert.equal(degradedProbe.fallbackReason, 'timeout');
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'open');

  const secondWarm = await warmRemoteEmbeddingService({
    env: REMOTE_ENV,
    fetchImpl: async () => new Response('{"ok":true}', { status: 200 }),
  });
  assert.equal(secondWarm.ok, true);
  assert.equal(
    getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state,
    'open',
    'second /healthz 200 during same degraded cycle must NOT defeat the 60s breaker',
  );

  // Confirm wake-pdf-indexer piggybacks warmRemoteEmbeddingService with 0 new Vercel schedules
  const wakeRouteSrc = readFileSync('src/app/api/ops/wake-pdf-indexer/route.ts', 'utf8');
  assert.match(wakeRouteSrc, /warmRemoteEmbeddingService/);
  const vercelCfg = JSON.parse(readFileSync('vercel.json', 'utf8'));
  assert.equal(Object.keys(vercelCfg.schedules).length, 3, 'PR 2B must add 0 new Vercel schedules');
  resetEmbeddingCircuitBreakerForTests();
});

test('PR 2B review regressions: probe ownership, sync throw cleanup, warm coalescing, failed warm isolation, body cancel on error, & LRU origin cap', async () => {
  resetEmbeddingCircuitBreakerForTests();
  let fakeNow = 3_000_000;

  // 1. Concurrent warmRemoteEmbeddingService calls coalesce to 1 fetch
  let warmFetches = 0;
  let releaseWarm;
  const warmGate = new Promise((r) => {
    releaseWarm = r;
  });
  const w1 = warmRemoteEmbeddingService({
    env: REMOTE_ENV,
    fetchImpl: async () => {
      warmFetches += 1;
      await warmGate;
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  const w2 = warmRemoteEmbeddingService({
    env: REMOTE_ENV,
    fetchImpl: async () => {
      warmFetches += 1;
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  releaseWarm();
  const [wr1, wr2] = await Promise.all([w1, w2]);
  assert.equal(warmFetches, 1, 'concurrent warm pings must coalesce per origin');
  assert.equal(wr1.outcome, 'warmed');
  assert.equal(wr2.outcome, 'warmed');

  // 2. Non-2xx error cancels response body; failed warm leaves closed breaker untouched
  let errBodyCanceled = false;
  const errRes = await getLocalAssistantEmbeddingDetailed('Body cancel check', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      body: {
        cancel: async () => {
          errBodyCanceled = true;
        },
      },
    }),
  });
  assert.equal(errRes.fallbackReason, 'http_error');
  assert.equal(errBodyCanceled, true, 'non-ok response body must be canceled');
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).consecutiveFailures, 1);

  const failedWarm = await warmRemoteEmbeddingService({
    env: REMOTE_ENV,
    fetchImpl: async () => new Response('down', { status: 503 }),
  });
  assert.equal(failedWarm.ok, false);
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'closed');
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).consecutiveFailures, 1);

  // 3. Synchronous throw inside half_open probe never wedges probeInFlight=true
  await getLocalAssistantEmbeddingDetailed('Trip timeout', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      const e = new Error('timeout');
      e.name = 'TimeoutError';
      throw e;
    },
  });
  fakeNow += 61_000;
  const syncThrowRes = await getLocalAssistantEmbeddingDetailed('Sync throw', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: () => {
      throw new Error('sync boom');
    },
  });
  assert.equal(syncThrowRes.fallbackReason, 'unavailable');
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).probeInFlight, false);

  // 4. Stale non-probe caller failure does NOT clear an active half_open probe's lock
  resetEmbeddingCircuitBreakerForTests();
  let releaseSlowClosed;
  const slowClosedGate = new Promise((r) => {
    releaseSlowClosed = r;
  });
  const staleClosedPromise = getLocalAssistantEmbeddingDetailed('Slow closed', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      await slowClosedGate;
      throw new Error('late network error');
    },
  });
  // Trip breaker -> advance past cooldown -> start active half_open probe
  await getLocalAssistantEmbeddingDetailed('Trip', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      const e = new Error('timeout');
      e.name = 'TimeoutError';
      throw e;
    },
  });
  fakeNow += 61_000;
  let releaseActiveProbe;
  const activeProbeGate = new Promise((r) => {
    releaseActiveProbe = r;
  });
  const activeProbePromise = getLocalAssistantEmbeddingDetailed('Active probe', AbortSignal.timeout(5000), {
    env: REMOTE_ENV,
    nowMs: () => fakeNow,
    fetchImpl: async () => {
      await activeProbeGate;
      return okEmbeddingResponse(2);
    },
  });
  // Let stale closed caller fail while active half_open probe is still in flight
  releaseSlowClosed();
  await staleClosedPromise;
  assert.equal(
    getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).probeInFlight,
    true,
    'stale non-probe failure must NOT clear active half_open probeInFlight lock',
  );
  releaseActiveProbe();
  const activeProbeRes = await activeProbePromise;
  assert.equal(activeProbeRes.fallbackReason, 'none');
  assert.equal(getEmbeddingCircuitBreakerState(REMOTE_ORIGIN, fakeNow).state, 'closed');

  // 5. >8 origins trigger LRU eviction (first origin evicted after 9th distinct origin)
  resetEmbeddingCircuitBreakerForTests();
  for (let i = 0; i < 9; i += 1) {
    const host = `emb-${i}.example.com`;
    await getLocalAssistantEmbeddingDetailed('cap', AbortSignal.timeout(5000), {
      env: {
        GETSTUDY_REMOTE_EMBEDDINGS_URL: `https://${host}`,
        GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: REMOTE_ENV.GETSTUDY_REMOTE_EMBEDDINGS_TOKEN,
        GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: host,
      },
      nowMs: () => fakeNow,
      fetchImpl: async () => {
        const e = new Error('timeout');
        e.name = 'TimeoutError';
        throw e;
      },
    });
  }
  assert.equal(
    getEmbeddingCircuitBreakerState('https://emb-0.example.com', fakeNow).state,
    'closed',
    'oldest origin evicted beyond MAX_BREAKER_ORIGINS=8',
  );
  assert.equal(getEmbeddingCircuitBreakerState('https://emb-8.example.com', fakeNow).state, 'open');
  resetEmbeddingCircuitBreakerForTests();
});

test('PR 2B retrieval-quality benchmark measures lexical-only vs warm hybrid recall trade-off explicitly', () => {
  const corpus = {
    schemaVersion: 'getstudy-l2-dev-corpus-v1',
    provenance: 'synthetic_dev_only_not_release_certification',
    split: 'dev_synthetic',
    locked_holdout: false,
    courses: [
      {
        id: 'c-ptr',
        title: 'Chapitre 5 Les pointeurs',
        pages: [
          { page: 1, label: 'Pointeurs', text: 'Un pointeur stocke une adresse mémoire. int *p = &x;' },
          { page: 2, label: 'Déréférencement', text: "L'opérateur * permet d'accéder à la valeur pointée." },
        ],
      },
      {
        id: 'elec',
        title: 'Électricité',
        pages: [
          { page: 1, label: 'Formule 1.2', text: "Formule 1.2 : U = R * I (loi d'Ohm)." },
        ],
      },
    ],
    queries: [
      {
        id: 'q-exact',
        courseId: 'c-ptr',
        category: 'french_lexical',
        question: 'pointeur adresse mémoire',
        expectedOutcome: 'excerpts',
        expectedPages: [1],
      },
      {
        id: 'q-paraphrase',
        courseId: 'c-ptr',
        category: 'natural_phrasing',
        question: 'comment lire le contenu derrière une référence en C',
        expectedOutcome: 'excerpts',
        expectedPages: [2],
      },
      {
        id: 'q-formula',
        courseId: 'elec',
        category: 'formula_unit',
        question: "loi d'Ohm U = R * I",
        expectedOutcome: 'excerpts',
        expectedPages: [1],
      },
    ],
  };

  // Lexical-only (what circuit_open fast-paths to during a 6s cold start):
  // Exact keyword queries hit 100%, while pure cross-word paraphrase misses lexical FTS.
  const lexicalResults = [
    { id: 'q-exact', outcome: 'excerpts', pages: [1] },
    { id: 'q-paraphrase', outcome: 'no_evidence', pages: [] },
    { id: 'q-formula', outcome: 'excerpts', pages: [1] },
  ];
  const lexicalResultsById = new Map(lexicalResults.map((r) => [r.id, r]));
  const lexicalReport = scoreRetrievalRun(corpus, lexicalResults, 6);

  // Warm hybrid (when container is warm at ~260ms < 800ms budget):
  // Dense E5 recovers the paraphrased query cleanly via rankAndFilterHybridPassages.
  const featureRows = [
    {
      id: 'q-exact',
      isIdentifier: false,
      candidates: [
        { page: 1, lo: 0, text: corpus.courses[0].pages[0].text, lexicalScore: 0.9 },
        { page: 2, lo: 0, text: corpus.courses[0].pages[1].text, lexicalScore: 0.0 },
      ],
    },
    {
      id: 'q-paraphrase',
      isIdentifier: false,
      candidates: [
        { page: 1, lo: 0, text: corpus.courses[0].pages[0].text, lexicalScore: 0.0 },
        { page: 2, lo: 0, text: corpus.courses[0].pages[1].text, lexicalScore: 0.0 },
      ],
    },
    {
      id: 'q-formula',
      isIdentifier: false,
      candidates: [
        { page: 1, lo: 0, text: corpus.courses[1].pages[0].text, lexicalScore: 0.95 },
      ],
    },
  ];
  const embeddingResult = {
    available: true,
    model: E5_SMALL_SPACE.model,
    revision: E5_SMALL_SPACE.revision,
    latencyMs: 260,
    passages: [unitVec(1), unitVec(2), unitVec(3)],
    queries: [unitVec(1), unitVec(2), unitVec(3)],
  };
  const hybridEval = runHybridEvalFromFeatures(corpus, lexicalResultsById, featureRows, embeddingResult);
  assert.equal(hybridEval.status, 'tested');
  assert.ok(hybridEval.report);

  // Quantify exact recall difference explicitly (no hidden degradation):
  assert.ok(
    lexicalReport.summary.macroRecallAt6 >= 0.7 && lexicalReport.summary.macroRecallAt6 < 1,
    `expected lexical macroRecallAt6 ~0.75, got ${lexicalReport.summary.macroRecallAt6}`,
  );
  assert.equal(hybridEval.report.summary.macroRecallAt6, 1, 'warm hybrid recovers 100% recall including paraphrase');
  assert.ok(
    hybridEval.report.summary.macroRecallAt6 > lexicalReport.summary.macroRecallAt6,
    'benchmark quantifies positive hybrid lift when warm vs lexical-only fallback',
  );
});

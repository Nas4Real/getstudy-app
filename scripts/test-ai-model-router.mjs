import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { executeRoutedTutorTurn } from '../src/lib/ai/model-router.ts';
import {
  createCourseAiLedgerPort,
  loadActiveRoutingState,
  parseActiveRoutingState,
  parseNonNegBigInt,
} from '../src/lib/ai/runtime-ledger.ts';

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const NOW = new Date('2026-12-15T12:00:00Z');
const PERIOD = '2026-12';

function makeEndpoint(overrides = {}) {
  return {
    endpointId: 'openrouter-gemini-2-5-flash',
    provider: 'Google',
    modelRevision: 'google/gemini-2.5-flash-preview-05-20',
    modality: 'text',
    capabilityClass: 'routine_tutor',
    region: 'eu-west',
    retentionPolicy: 'zero_data_retention',
    zdrEnforced: true,
    allowDataCollection: false,
    privateDataApproved: true,
    inputNanoUsdPerToken: 150,
    outputNanoUsdPerToken: 600,
    maxRpm: 60,
    maxTpm: 80000,
    maxConcurrency: 6,
    approvalStatus: 'approved',
    expiresAt: '2027-03-01T00:00:00Z',
    ...overrides,
  };
}

function makeBackupEndpoint(overrides = {}) {
  return makeEndpoint({
    endpointId: 'openrouter-gpt-4-1-mini',
    provider: 'OpenAI',
    modelRevision: 'openai/gpt-4.1-mini-2025-04-14',
    inputNanoUsdPerToken: 400,
    outputNanoUsdPerToken: 1600,
    ...overrides,
  });
}

function makePublishedConfig(primaryId, backupId = null) {
  return {
    schemaVersion: 'ai-studio-config-v1',
    routing: {
      routineTutorEndpointId: primaryId,
      routineTutorBackupEndpointId: backupId,
    },
    retrieval: {
      embeddingSpaceId: 'e5-small-v1',
      denseFallbackEnabled: true,
      rrfK: 60,
      maxEvidenceSpans: 6,
    },
    prompts: {
      courseExplainerVersion: '1.0.0',
    },
    skills: {
      enabledBuiltins: ['course_explainer_v1'],
    },
    cachePolicy: {
      privateResponseCacheEnabled: false,
      retrievalEpochCacheEnabled: true,
    },
    deferredCapabilities: {
      accountWritesEnabled: false,
      deepRouteEnabled: false,
      visualRouteEnabled: false,
      voiceEnabled: false,
      memoryEnabled: false,
    },
  };
}

function makeRoutingState(overrides = {}) {
  const primary =
    overrides.primaryEndpoint !== undefined ? overrides.primaryEndpoint : makeEndpoint();
  const backup =
    overrides.backupEndpoint !== undefined ? overrides.backupEndpoint : makeBackupEndpoint();
  const configJson =
    overrides.configJson !== undefined
      ? overrides.configJson
      : makePublishedConfig(primary?.endpointId ?? null, backup?.endpointId ?? null);

  return {
    environment: 'local',
    generation: 2,
    activeRevisionId: '33333333-3333-4333-8333-333333333333',
    configSha256: 'b'.repeat(64),
    configJson,
    reviewCurrent: true,
    configValid: true,
    emergencyControls: {
      globalAiDisabled: false,
      externalInferenceDisabled: false,
      ingestionDisabled: false,
    },
    primaryEndpoint: primary,
    backupEndpoint: backup,
    budget: {
      periodKey: PERIOD,
      policyConfigured: true,
      accountPaused: false,
      remainingBudgetMicroUsd: 50_000n,
    },
    ...overrides,
  };
}

function makeSpan() {
  const quote = "La loi d'Ohm relie tension, résistance et courant : U = R * I.";
  return {
    id: 'span-ohm-1',
    documentId: '11111111-1111-4111-8111-111111111111',
    sourceVersion: '22222222-2222-4222-8222-222222222222',
    sourceSha256: 'a'.repeat(64),
    parser: 'pdfium',
    page: 3,
    start: 0,
    end: [...quote].length,
    quote,
    quoteSha256: sha(quote),
  };
}

function makeValidTutorJson(span) {
  return JSON.stringify({
    outcome: 'answer',
    blocks: [
      {
        type: 'text_block',
        provenance: 'source',
        text: "D'après votre cours, la loi d'Ohm s'écrit U = R * I.",
        citations: [{ spanId: span.id, quote: 'U = R * I.' }],
      },
      {
        type: 'formula_block',
        provenance: 'source',
        latex: 'U = R \\cdot I',
        verified: true,
        citations: [{ spanId: span.id, quote: 'U = R * I.' }],
      },
    ],
  });
}

function makeInMemoryLedger() {
  let seq = 0;
  const reserves = [];
  const claims = [];
  const settles = [];
  return {
    reserves,
    claims,
    settles,
    port: {
      async reserve(input) {
        seq += 1;
        reserves.push(input);
        return { attemptId: `att-${seq}`, reservedMicroUsd: 500n };
      },
      async claim(attemptId, userId) {
        claims.push({ attemptId, userId });
        return { attemptId, state: 'sending' };
      },
      async settle(input) {
        settles.push(input);
        const backupAuthorized =
          input.outcome === 'failed_unbilled' &&
          [404, 502, 503].includes(input.httpStatus) &&
          input.retryAfterSec === null;
        return {
          attemptId: input.attemptId,
          state: input.outcome === 'uncertain' ? 'uncertain_quarantined' : input.outcome,
          settledMicroUsd: input.outcome === 'settled' ? 350n : 0n,
          backupAuthorized,
        };
      },
    },
  };
}

async function withMockOpenRouter(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let parsed = null;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
    await handler(req, res, parsed, requests.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  try {
    return await fn(origin, requests);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function baseActor(key = 'turn-1') {
  return {
    userId: '11111111-1111-4111-8111-111111111111',
    runId: '44444444-4444-4444-8444-444444444444',
    periodKey: PERIOD,
    baseIdempotencyKey: key,
  };
}

test('executeRoutedTutorTurn makes zero remote calls on kill-switches, local-only config, missing key, or direct/deferred routes', async () => {
  const span = makeSpan();
  const cases = [
    ['external_inference_disabled', { routingState: makeRoutingState({ emergencyControls: { globalAiDisabled: false, externalInferenceDisabled: true, ingestionDisabled: false } }) }],
    ['global_ai_disabled', { routingState: makeRoutingState({ emergencyControls: { globalAiDisabled: true, externalInferenceDisabled: false, ingestionDisabled: false } }) }],
    ['local_retrieval_only', { routingState: makeRoutingState({ primaryEndpoint: null, backupEndpoint: null, configJson: makePublishedConfig(null, null) }) }],
    ['openrouter_unconfigured', { openRouterApiKey: null }],
    ['direct_route_no_generation', { route: 'direct' }],
    ['route_deferred', { route: 'deep' }],
    ['account_ai_paused', { routingState: makeRoutingState({ budget: { periodKey: PERIOD, policyConfigured: true, accountPaused: true, remainingBudgetMicroUsd: 0n } }) }],
  ];

  for (const [expectedReason, overrides] of cases) {
    const ledger = makeInMemoryLedger();
    const res = await executeRoutedTutorTurn({
      question: "Explique la loi d'Ohm",
      route: 'standard',
      routingState: makeRoutingState(),
      openRouterOrigin: 'http://127.0.0.1:49999',
      openRouterApiKey: 'sk-test-local-mock',
      allowLoopbackMock: true,
      ledger: ledger.port,
      actor: baseActor(`zero-call-${expectedReason}`),
      canonicalSpans: [span],
      now: () => NOW,
      ...overrides,
    });
    assert.equal(res.mode, 'fallback_excerpts_only', `case ${expectedReason}`);
    assert.equal(res.reason, expectedReason, `case ${expectedReason}`);
    assert.equal(res.usedBackup, false);
    assert.equal(res.fallbackSpans.length, 1);
    assert.equal(res.attempts.length, 0);
    assert.equal(ledger.reserves.length, 0);
  }
});

test('executeRoutedTutorTurn succeeds on primary model without invoking backup', async () => {
  const span = makeSpan();
  const ledger = makeInMemoryLedger();

  await withMockOpenRouter(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'gen-primary-1',
          usage: { prompt_tokens: 420, completion_tokens: 95, cost: '0.000120' },
          choices: [{ finish_reason: 'stop', message: { content: makeValidTutorJson(span) } }],
        }),
      );
    },
    async (origin, requests) => {
      const result = await executeRoutedTutorTurn({
        question: "Explique la loi d'Ohm",
        route: 'standard',
        routingState: makeRoutingState(),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-test-primary-only',
        allowLoopbackMock: true,
        ledger: ledger.port,
        actor: baseActor('turn-primary-ok'),
        canonicalSpans: [span],
        now: () => NOW,
      });

      assert.equal(result.mode, 'generated');
      assert.equal(result.status, 'completed');
      assert.equal(result.usedBackup, false);
      assert.equal(result.endpointId, 'openrouter-gemini-2-5-flash');
      assert.equal(result.generationId, 'gen-primary-1');
      assert.equal(result.projection.blocks[1].verified, false);
      assert.equal(result.verification.passed, true);
      assert.equal(result.verification.groundedBlockCount, 2);
      assert.equal(result.attempts.length, 1);
      assert.equal(requests.length, 1);
      assert.deepEqual(requests[0].body.provider.order, ['Google']);
      assert.equal(requests[0].body.model, 'google/gemini-2.5-flash-preview-05-20');
      assert.equal(ledger.reserves.length, 1);
      assert.equal(ledger.reserves[0].idempotencyKey, 'turn-primary-ok:primary');
      assert.equal(ledger.settles[0].outcome, 'settled');

      // Also verify packInput end-to-end packing + scope enforcement
      const packedRes = await executeRoutedTutorTurn({
        question: "Explique la loi d'Ohm",
        route: 'standard',
        routingState: makeRoutingState(),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-test-primary-only',
        allowLoopbackMock: true,
        ledger: ledger.port,
        actor: baseActor('turn-packed-ok'),
        packInput: {
          candidates: [span],
          allowedScope: { documentId: span.documentId, sourceVersion: span.sourceVersion },
          maxChars: 4000,
        },
        now: () => NOW,
      });
      assert.equal(packedRes.mode, 'generated');
      assert.equal(packedRes.canonicalSpans.length, 1);
    },
  );
});

test('executeRoutedTutorTurn fails over once to designated backup on primary 503 without Retry-After', async () => {
  const span = makeSpan();
  const ledger = makeInMemoryLedger();

  await withMockOpenRouter(
    (_req, res, body, callIndex) => {
      if (callIndex === 1) {
        assert.deepEqual(body.provider.order, ['Google']);
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream unavailable' } }));
        return;
      }
      assert.deepEqual(body.provider.order, ['OpenAI']);
      assert.equal(body.model, 'openai/gpt-4.1-mini-2025-04-14');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'gen-backup-1',
          usage: { prompt_tokens: 420, completion_tokens: 110, cost: '0.000344' },
          choices: [{ finish_reason: 'stop', message: { content: makeValidTutorJson(span) } }],
        }),
      );
    },
    async (origin, requests) => {
      const result = await executeRoutedTutorTurn({
        question: "Explique la loi d'Ohm",
        route: 'standard',
        routingState: makeRoutingState(),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-test-failover',
        allowLoopbackMock: true,
        ledger: ledger.port,
        actor: baseActor('turn-failover-503'),
        canonicalSpans: [span],
        now: () => NOW,
      });

      assert.equal(result.mode, 'generated');
      assert.equal(result.status, 'completed');
      assert.equal(result.usedBackup, true);
      assert.equal(result.endpointId, 'openrouter-gpt-4-1-mini');
      assert.equal(result.generationId, 'gen-backup-1');
      assert.equal(result.attempts.length, 2);
      assert.equal(result.attempts[0].role, 'primary');
      assert.equal(result.attempts[0].status, 'provider_failed');
      assert.equal(result.attempts[1].role, 'backup');
      assert.equal(result.attempts[1].status, 'completed');
      assert.equal(requests.length, 2);
      assert.equal(ledger.reserves[0].idempotencyKey, 'turn-failover-503:primary');
      assert.equal(ledger.reserves[1].idempotencyKey, 'turn-failover-503:backup');
    },
  );
});

test('executeRoutedTutorTurn NEVER invokes backup on 429, Retry-After, forged citation, or backup policy downgrade, and caps backup at 1', async () => {
  const span = makeSpan();

  // A. Primary 429 -> 0 backup calls
  {
    const ledger = makeInMemoryLedger();
    await withMockOpenRouter(
      (_req, res) => {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '15' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      },
      async (origin, requests) => {
        const res = await executeRoutedTutorTurn({
          question: "Explique la loi d'Ohm",
          route: 'standard',
          routingState: makeRoutingState(),
          openRouterOrigin: origin,
          openRouterApiKey: 'sk-test-429',
          allowLoopbackMock: true,
          ledger: ledger.port,
          actor: baseActor('turn-429'),
          canonicalSpans: [span],
          now: () => NOW,
        });
        assert.equal(res.mode, 'fallback_excerpts_only');
        assert.equal(res.reason, 'primary_rate_limited');
        assert.equal(res.usedBackup, false);
        assert.equal(requests.length, 1);
      },
    );
  }

  // B. Primary 503 WITH Retry-After -> 0 backup calls
  {
    const ledger = makeInMemoryLedger();
    await withMockOpenRouter(
      (_req, res) => {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' });
        res.end(JSON.stringify({ error: { message: 'busy' } }));
      },
      async (origin, requests) => {
        const res = await executeRoutedTutorTurn({
          question: "Explique la loi d'Ohm",
          route: 'standard',
          routingState: makeRoutingState(),
          openRouterOrigin: origin,
          openRouterApiKey: 'sk-test-ra',
          allowLoopbackMock: true,
          ledger: ledger.port,
          actor: baseActor('turn-503-ra'),
          canonicalSpans: [span],
          now: () => NOW,
        });
        assert.equal(res.mode, 'fallback_excerpts_only');
        assert.equal(res.usedBackup, false);
        assert.equal(requests.length, 1);
      },
    );
  }

  // C. Primary billed HTTP 200 with forged citation -> settles billed tokens, 0 backup calls, degrades to excerpts
  {
    const ledger = makeInMemoryLedger();
    await withMockOpenRouter(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'gen-forged-1',
            usage: { prompt_tokens: 400, completion_tokens: 80 },
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    outcome: 'answer',
                    blocks: [
                      {
                        type: 'text_block',
                        provenance: 'source',
                        text: 'Fake claim',
                        citations: [{ spanId: 'span-forged', quote: 'invented quote' }],
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        );
      },
      async (origin, requests) => {
        const res = await executeRoutedTutorTurn({
          question: "Explique la loi d'Ohm",
          route: 'standard',
          routingState: makeRoutingState(),
          openRouterOrigin: origin,
          openRouterApiKey: 'sk-test-forged',
          allowLoopbackMock: true,
          ledger: ledger.port,
          actor: baseActor('turn-forged'),
          canonicalSpans: [span],
          now: () => NOW,
        });
        assert.equal(res.mode, 'fallback_excerpts_only');
        assert.equal(res.usedBackup, false);
        assert.equal(requests.length, 1);
        assert.equal(ledger.settles[0].outcome, 'settled');
      },
    );
  }

  // D. Primary 502 + Backup 503 -> strictly max 1 backup (2 calls total), degrades to excerpts
  {
    const ledger = makeInMemoryLedger();
    await withMockOpenRouter(
      (_req, res, _body, callIndex) => {
        res.writeHead(callIndex === 1 ? 502 : 503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'down' } }));
      },
      async (origin, requests) => {
        const res = await executeRoutedTutorTurn({
          question: "Explique la loi d'Ohm",
          route: 'standard',
          routingState: makeRoutingState(),
          openRouterOrigin: origin,
          openRouterApiKey: 'sk-test-double-fail',
          allowLoopbackMock: true,
          ledger: ledger.port,
          actor: baseActor('turn-double-fail'),
          canonicalSpans: [span],
          now: () => NOW,
        });
        assert.equal(res.mode, 'fallback_excerpts_only');
        assert.equal(res.reason, 'backup_http_503');
        assert.equal(res.usedBackup, true);
        assert.equal(res.attempts.length, 2);
        assert.equal(requests.length, 2);
      },
    );
  }

  // E. Primary 503 + Backup region mismatch -> 0 backup calls (`backup_policy_or_class_mismatch`)
  {
    const ledger = makeInMemoryLedger();
    await withMockOpenRouter(
      (_req, res) => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'down' } }));
      },
      async (origin, requests) => {
        const res = await executeRoutedTutorTurn({
          question: "Explique la loi d'Ohm",
          route: 'standard',
          routingState: makeRoutingState({
            backupEndpoint: makeBackupEndpoint({ region: 'us-east' }),
          }),
          openRouterOrigin: origin,
          openRouterApiKey: 'sk-test-region',
          allowLoopbackMock: true,
          ledger: ledger.port,
          actor: baseActor('turn-region-mismatch'),
          canonicalSpans: [span],
          now: () => NOW,
        });
        assert.equal(res.mode, 'fallback_excerpts_only');
        assert.equal(res.reason, 'backup_policy_or_class_mismatch');
        assert.equal(res.usedBackup, false);
        assert.equal(requests.length, 1);
      },
    );
  }
});

test('runtime-ledger parsers and createCourseAiLedgerPort preserve BigInt precision and fail closed on RPC errors', async () => {
  assert.equal(parseNonNegBigInt('9007199254740993'), 9007199254740993n);
  assert.equal(parseNonNegBigInt(-1), null);
  assert.equal(parseNonNegBigInt('12.5'), null);

  const rawState = {
    environment: 'local',
    generation: 3,
    activeRevisionId: '33333333-3333-4333-8333-333333333333',
    configSha256: 'c'.repeat(64),
    configJson: makePublishedConfig('openrouter-gemini-2-5-flash', 'openrouter-gpt-4-1-mini'),
    reviewCurrent: true,
    configValid: true,
    emergencyControls: {
      globalAiDisabled: false,
      externalInferenceDisabled: false,
      ingestionDisabled: false,
    },
    primaryEndpoint: makeEndpoint(),
    backupEndpoint: makeBackupEndpoint(),
    budget: {
      periodKey: PERIOD,
      policyConfigured: true,
      accountPaused: false,
      remainingBudgetMicroUsd: '25000',
    },
  };
  const parsed = parseActiveRoutingState(rawState);
  assert.ok(parsed);
  assert.equal(parsed.budget.remainingBudgetMicroUsd, 25000n);
  assert.equal(parseActiveRoutingState({ error: 'invalid_request' }), null);

  const calls = [];
  const fakeClient = {
    async rpc(fn, args) {
      calls.push({ fn, args });
      if (fn === 'get_active_routing_state') return { data: rawState, error: null };
      if (fn === 'reserve_attempt') return { data: { attemptId: 'att-db-1', reservedMicroUsd: '450' }, error: null };
      if (fn === 'claim_dispatch') return { data: { attemptId: 'att-db-1', state: 'sending' }, error: null };
      if (fn === 'settle_attempt') return { data: { attemptId: 'att-db-1', state: 'failed_unbilled', settledMicroUsd: '0', backupAuthorized: true }, error: null };
      return { data: null, error: { message: 'boom' } };
    },
  };

  const loaded = await loadActiveRoutingState(fakeClient, { environment: 'local', userId: 'u1', periodKey: PERIOD });
  assert.ok(loaded);
  assert.equal(loaded.primaryEndpoint?.endpointId, 'openrouter-gemini-2-5-flash');

  const ledger = createCourseAiLedgerPort(fakeClient);
  const r = await ledger.reserve({
    userId: 'u1',
    runId: 'r1',
    jobId: null,
    endpointId: 'openrouter-gemini-2-5-flash',
    capability: 'tutor',
    quotaGroup: 'student_pool',
    periodKey: PERIOD,
    payloadSha256: 'a'.repeat(64),
    idempotencyKey: 'k1:primary',
    estInputTokens: 500,
    estOutputTokens: 200,
  });
  assert.equal(r.attemptId, 'att-db-1');
  assert.equal(r.reservedMicroUsd, 450n);

  const c = await ledger.claim('att-db-1', 'u1');
  assert.equal(c.state, 'sending');

  const s = await ledger.settle({
    attemptId: 'att-db-1',
    receiptId: null,
    inputTokens: 0,
    outputTokens: 0,
    outcome: 'failed_unbilled',
    httpStatus: 503,
    retryAfterSec: null,
  });
  assert.equal(s.backupAuthorized, true);
  assert.equal(s.settledMicroUsd, 0n);

  // Failing RPC client degrades cleanly to error objects
  const broken = createCourseAiLedgerPort({
    async rpc() {
      throw new Error('network down');
    },
  });
  assert.deepEqual(await broken.claim('att-1', 'u1'), { error: 'ledger_unavailable' });
  assert.equal(await loadActiveRoutingState({ async rpc() { return { data: null, error: { message: 'err' } }; } }), null);

  // Malformed / empty RPC payloads fail closed with invalid_ledger_response (v2 P2)
  const malformed = createCourseAiLedgerPort({
    async rpc(fn) {
      if (fn === 'settle_attempt') return { data: {}, error: null };
      if (fn === 'reserve_attempt') return { data: { attemptId: 'att-1', reservedMicroUsd: 'not-a-number' }, error: null };
      return { data: {}, error: null };
    },
  });
  assert.deepEqual(
    await malformed.settle({
      attemptId: 'att-1',
      receiptId: 'rcpt-1',
      inputTokens: 10,
      outputTokens: 5,
      outcome: 'settled',
      httpStatus: 200,
      retryAfterSec: null,
    }),
    { error: 'invalid_ledger_response' },
  );
  assert.deepEqual(
    await malformed.reserve({
      userId: 'u1',
      runId: 'r1',
      jobId: null,
      endpointId: 'ep-1',
      capability: 'tutor',
      quotaGroup: 'student_pool',
      periodKey: PERIOD,
      payloadSha256: 'a'.repeat(64),
      idempotencyKey: 'k-bad',
      estInputTokens: 100,
      estOutputTokens: 50,
    }),
    { error: 'invalid_ledger_response' },
  );
});

test('executeRoutedTutorTurn never throws on forbidden slugs, bad API keys/temperature/NaN metrics, or incomplete required evidence', async () => {
  const span = makeSpan();
  const ledger = makeInMemoryLedger();

  // Forbidden primary :free slug degrades cleanly
  const rFreePrimary = await executeRoutedTutorTurn({
    question: "Explique la loi d'Ohm",
    route: 'standard',
    routingState: makeRoutingState({
      primaryEndpoint: makeEndpoint({ modelRevision: 'google/gemini-2.5-flash:free' }),
    }),
    openRouterOrigin: 'http://127.0.0.1:49999',
    openRouterApiKey: 'sk-valid-key',
    allowLoopbackMock: true,
    ledger: ledger.port,
    actor: baseActor('v2-free-primary'),
    canonicalSpans: [span],
    now: () => NOW,
  });
  assert.equal(rFreePrimary.mode, 'fallback_excerpts_only');
  assert.equal(rFreePrimary.reason, 'forbidden_model_revision');
  assert.equal(ledger.reserves.length, 0);

  // Bad API key with newline degrades cleanly
  const rBadKey = await executeRoutedTutorTurn({
    question: "Explique la loi d'Ohm",
    route: 'standard',
    routingState: makeRoutingState(),
    openRouterOrigin: 'http://127.0.0.1:49999',
    openRouterApiKey: 'sk-bad-key\n',
    allowLoopbackMock: true,
    ledger: ledger.port,
    actor: baseActor('v2-bad-key'),
    canonicalSpans: [span],
    now: () => NOW,
  });
  assert.equal(rBadKey.mode, 'fallback_excerpts_only');
  assert.equal(rBadKey.reason, 'invalid_openrouter_api_key');

  // Non-finite elapsedSeconds degrades cleanly
  const rNanElapsed = await executeRoutedTutorTurn({
    question: "Explique la loi d'Ohm",
    route: 'standard',
    routingState: makeRoutingState(),
    openRouterOrigin: 'http://127.0.0.1:49999',
    openRouterApiKey: 'sk-valid-key',
    allowLoopbackMock: true,
    ledger: ledger.port,
    actor: baseActor('v2-nan-elapsed'),
    canonicalSpans: [span],
    elapsedSecondsBeforeGeneration: Number.NaN,
    now: () => NOW,
  });
  assert.equal(rNanElapsed.mode, 'fallback_excerpts_only');
  assert.equal(rNanElapsed.reason, 'invalid_route_usage_metrics');

  // Invalid temperature (> 0.3) caught at gateway dispatch without uncaught throw
  const rBadTemp = await executeRoutedTutorTurn({
    question: "Explique la loi d'Ohm",
    route: 'standard',
    routingState: makeRoutingState(),
    openRouterOrigin: 'http://127.0.0.1:49999',
    openRouterApiKey: 'sk-valid-key',
    allowLoopbackMock: true,
    ledger: ledger.port,
    actor: baseActor('v2-bad-temp'),
    canonicalSpans: [span],
    temperature: 0.9,
    now: () => NOW,
  });
  assert.equal(rBadTemp.mode, 'fallback_excerpts_only');
  assert.equal(rBadTemp.reason, 'primary_gateway_validation_failed');

  // Incomplete required evidence group fails closed before remote dispatch
  const q1 = "La loi d'Ohm relie tension, résistance et courant : U = R * I.";
  const q2 = "La puissance dissipée par effet Joule vaut P = R * I^2 dans un conducteur ohmique.";
  const req1 = { ...span, id: 'span-req-1', groupId: 'g1', required: true };
  const req2 = {
    ...span,
    id: 'span-req-2',
    page: 4,
    start: 0,
    end: [...q2].length,
    quote: q2,
    quoteSha256: sha(q2),
    groupId: 'g2',
    required: true,
  };
  const rIncomplete = await executeRoutedTutorTurn({
    question: "Explique la loi d'Ohm et Joule",
    route: 'standard',
    routingState: makeRoutingState(),
    openRouterOrigin: 'http://127.0.0.1:49999',
    openRouterApiKey: 'sk-valid-key',
    allowLoopbackMock: true,
    ledger: ledger.port,
    actor: baseActor('v2-req-incomplete'),
    packInput: {
      candidates: [req1, req2],
      allowedScope: { documentId: span.documentId, sourceVersion: span.sourceVersion },
      maxChars: q1.length + 5,
    },
    now: () => NOW,
  });
  assert.equal(rIncomplete.mode, 'fallback_excerpts_only');
  assert.equal(rIncomplete.reason, 'required_evidence_incomplete');
  assert.equal(ledger.reserves.length, 0);

  // Forbidden backup :free slug after primary 503 degrades cleanly with primary attempt preserved
  await withMockOpenRouter(
    (_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'down' } }));
    },
    async (origin, requests) => {
      const rFreeBackup = await executeRoutedTutorTurn({
        question: "Explique la loi d'Ohm",
        route: 'standard',
        routingState: makeRoutingState({
          backupEndpoint: makeBackupEndpoint({ modelRevision: 'openai/gpt-4.1-mini:free' }),
        }),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-valid-key',
        allowLoopbackMock: true,
        ledger: ledger.port,
        actor: baseActor('v2-free-backup'),
        canonicalSpans: [span],
        now: () => NOW,
      });
      assert.equal(rFreeBackup.mode, 'fallback_excerpts_only');
      assert.equal(rFreeBackup.reason, 'backup_forbidden_model_revision');
      assert.equal(rFreeBackup.usedBackup, false);
      assert.equal(rFreeBackup.attempts.length, 1);
      assert.equal(requests.length, 1);
    },
  );
});

test('executeRoutedTutorTurn degrades to fallback_excerpts_only without backup when billed answer fails academic verification', async () => {
  const span = makeSpan();
  const ledger = makeInMemoryLedger();

  await withMockOpenRouter(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'gen-inverted-1',
          usage: { prompt_tokens: 400, completion_tokens: 90, cost: '0.000114' },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  outcome: 'answer',
                  blocks: [
                    {
                      type: 'formula_block',
                      provenance: 'source',
                      latex: 'U = \\frac{R}{I}',
                      citations: [{ spanId: span.id, quote: 'U = R * I.' }],
                    },
                  ],
                }),
              },
            },
          ],
        }),
      );
    },
    async (origin, requests) => {
      const res = await executeRoutedTutorTurn({
        question: "Quelle est la formule de la loi d'Ohm ?",
        route: 'standard',
        routingState: makeRoutingState(),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-test-academic-fail',
        allowLoopbackMock: true,
        ledger: ledger.port,
        actor: baseActor('turn-academic-contradiction'),
        canonicalSpans: [span],
        now: () => NOW,
      });
      assert.equal(res.mode, 'fallback_excerpts_only');
      assert.equal(res.reason, 'academic_verification_failed:formula_contradiction');
      assert.equal(res.usedBackup, false);
      assert.equal(res.fallbackSpans.length, 1);
      assert.equal(res.verification?.passed, false);
      assert.equal(res.verification?.failureCode, 'formula_contradiction');
      assert.equal(requests.length, 1);
      assert.equal(ledger.settles[0].outcome, 'settled');
    },
  );
});

test('executeRoutedTutorTurn aborts backup failover when primary latency leaves insufficient envelope time (F5 / BUG-05)', async () => {
  const span = makeSpan();
  const ledger = makeInMemoryLedger();
  // Simulate primary call taking 13.8s out of 15s standard hard cap (leaving 1.2s < 1.5s minimum backup budget)
  let clockCalls = 0;
  const steppingNow = () => {
    clockCalls += 1;
    // First calls during primary dispatch are at t=0; post-primary backup evaluation is at t=+13.8s
    return clockCalls <= 2 ? NOW : new Date(NOW.getTime() + 13_800);
  };

  await withMockOpenRouter(
    (_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'primary unavailable' } }));
    },
    async (origin, requests) => {
      const res = await executeRoutedTutorTurn({
        question: "Explique la loi d'Ohm",
        route: 'standard',
        routingState: makeRoutingState(),
        openRouterOrigin: origin,
        openRouterApiKey: 'sk-test-backup-deadline',
        allowLoopbackMock: true,
        ledger: ledger.port,
        actor: baseActor('turn-backup-deadline'),
        canonicalSpans: [span],
        timeoutMs: 14_000,
        elapsedSecondsBeforeGeneration: 0,
        now: steppingNow,
      });
      assert.equal(res.mode, 'fallback_excerpts_only');
      assert.equal(res.reason, 'backup_route_deadline_exceeded');
      assert.equal(res.usedBackup, false);
      assert.equal(requests.length, 1);
      assert.equal(ledger.reserves.length, 1);
    },
  );
});

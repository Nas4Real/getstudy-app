import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import {
  buildStructuredLogEvent,
  sanitizeMetricName,
  sanitizeMetricTags,
  withApiTelemetry,
} from '../src/lib/observability.ts';
import { sanitizeSentryError } from '../src/lib/sentry.ts';
import { getLocalAssistantEmbeddingDetailed } from '../src/lib/ai/local-embeddings.ts';
import { runLiveRoutedTutorForAsk } from '../src/lib/ai/live-tutor.ts';

const CANARY = 'CANARY-PII-7c4e91b2-student@example.edu';

test('Fault #13 (H25): zero-PII structured log, metric tag, and Sentry scrubbers drop synthetic canary everywhere', () => {
  const logRecord = buildStructuredLogEvent({
    level: 'error',
    scope: `assistant.${CANARY}`,
    event: `ask_${CANARY}`,
    status: 500,
    durationMs: 42.125,
    outcome: 'error',
    errorCode: `err_${CANARY}`,
    correlationId: CANARY,
    entryPoint: 'http',
    lexicalFallbackReason: `reason_${CANARY}`,
    stages: {
      authMs: 4.5,
      [`bad_${CANARY}`]: 12,
      retrievalMs: 18.25,
    },
  });
  const logJson = JSON.stringify(logRecord);
  assert.equal(logJson.includes(CANARY), false, 'canary must never appear in structured log JSON');
  assert.equal(logRecord.scope, 'unknown');
  assert.equal(logRecord.event, 'event');
  assert.equal(logRecord.errorCode, 'error');
  assert.equal(logRecord.correlationId, undefined);
  assert.equal(logRecord.lexicalFallbackReason, 'unknown');
  assert.deepEqual(logRecord.stages, { authMs: 4.5, retrievalMs: 18.25 });

  assert.equal(sanitizeMetricName(`vercel.internal`), null);
  assert.equal(sanitizeMetricName(`ai.${CANARY}`), null);
  assert.equal(sanitizeMetricName('ai.ask.duration_ms'), 'ai.ask.duration_ms');

  const safeTags = sanitizeMetricTags({
    outcome: 'ok',
    route: '/api/assistant/ask',
    scope: 'assistant.ask',
    userId: '11111111-1111-4111-8111-111111111111',
    email: CANARY,
    requestId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    correlationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    question: CANARY,
    provider: CANARY,
    intent: '11111111-1111-4111-8111-111111111111',
    mode: 'generated',
  });
  const tagsJson = JSON.stringify(safeTags);
  assert.equal(tagsJson.includes(CANARY), false, 'canary must never appear in metric tags');
  assert.deepEqual(safeTags, {
    outcome: 'ok',
    route: '/api/assistant/ask',
    scope: 'assistant.ask',
    mode: 'generated',
  });

  const scrubbed = sanitizeSentryError({
    message: `Failed for ${CANARY}`,
    user: { id: 'u1', email: CANARY },
    request: { url: `https://getstudy.app/api/assistant/ask?q=${CANARY}`, data: { question: CANARY } },
    extra: { prompt: CANARY },
    breadcrumbs: [{ message: CANARY }],
    tags: {
      scope: 'assistant.ask',
      errorCode: 'dependency_timeout',
      routeTemplate: `/api/admin/users/${CANARY}`,
      correlationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      leak: CANARY,
    },
    contexts: {
      nextjs: { request_path: `/api/users/${CANARY}/profile` },
    },
    exception: {
      values: [
        {
          type: 'Error',
          value: `Postgres error near ${CANARY}`,
          stacktrace: {
            frames: [
              {
                filename: `app:///src/app/api/ask/route.ts?q=${CANARY}`,
                vars: { prompt: CANARY },
              },
            ],
          },
        },
      ],
    },
  });

  const sentryJson = JSON.stringify(scrubbed);
  assert.equal(sentryJson.includes(CANARY), false, 'canary must never appear in scrubbed Sentry event');
  assert.equal(scrubbed.tags?.scope, 'assistant.ask');
  assert.equal(scrubbed.tags?.errorCode, 'dependency_timeout');
  assert.equal(scrubbed.tags?.routeTemplate, '/api/admin/users/[redacted]');
  assert.equal(scrubbed.tags?.correlationId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
});

test('H13: withApiTelemetry suppresses X-Request-Id on 404 when configured and swallows telemetry hook errors', async () => {
  const prevQuiet = process.env.GETSTUDY_QUIET_LOGS;
  process.env.GETSTUDY_QUIET_LOGS = '1';
  try {
    let seenRecord = null;
    const deniedHandler = withApiTelemetry(
      'admin.users',
      'list_users',
      async () => Response.json({ error: 'not_found' }, { status: 404 }),
      {
        suppressRequestIdOnStatuses: [404],
        onRecord: (rec) => {
          seenRecord = rec;
          throw new Error(`telemetry sink down: ${CANARY}`);
        },
      },
    );
    const res404 = await deniedHandler(new Request('http://127.0.0.1:3100/api/admin/users'), {
      params: Promise.resolve({}),
    });
    assert.equal(res404.status, 404);
    assert.equal(res404.headers.get('x-request-id'), null, 'admin 404 must not emit X-Request-Id oracle');
    assert.deepEqual(await res404.json(), { error: 'not_found' });
    assert.ok(seenRecord && typeof seenRecord.correlationId === 'string');

    const okHandler = withApiTelemetry(
      'admin.users',
      'list_users',
      async () => Response.json({ ok: true }, { status: 200 }),
      {
        suppressRequestIdOnStatuses: [404],
        onRecord: () => {
          throw new Error('metrics failure must not fail 200');
        },
      },
    );
    const res200 = await okHandler(new Request('http://127.0.0.1:3100/api/admin/users'), {
      params: Promise.resolve({}),
    });
    assert.equal(res200.status, 200);
    assert.ok(res200.headers.get('x-request-id'), 'authorized 200 should still emit X-Request-Id');

    let capturedErr = null;
    let capturedMeta = null;
    const caught503Handler = withApiTelemetry(
      'assistant.memory',
      'list_memory',
      async (_req, telemetry) => {
        telemetry.captureError(new Error(`db_failure_${CANARY}`), 'assistant_memory_get_exception');
        return Response.json({ error: { code: 'temporarily_unavailable' } }, { status: 503 });
      },
      {
        onError: (err, meta) => {
          capturedErr = err;
          capturedMeta = meta;
          throw new Error('sentry sink failure must be swallowed');
        },
      },
    );
    const res503 = await caught503Handler(new Request('http://127.0.0.1:3100/api/assistant/memory'), {
      params: Promise.resolve({}),
    });
    assert.equal(res503.status, 503);
    assert.ok(capturedErr instanceof Error);
    assert.equal(capturedMeta?.scope, 'assistant.memory');
    assert.equal(capturedMeta?.errorCode, 'assistant_memory_get_exception');
  } finally {
    if (prevQuiet === undefined) delete process.env.GETSTUDY_QUIET_LOGS;
    else process.env.GETSTUDY_QUIET_LOGS = prevQuiet;
  }
});

test('Slice 1.1: getLocalAssistantEmbeddingDetailed classifies lexical fallback reasons accurately', async () => {
  const unconfigured = await getLocalAssistantEmbeddingDetailed(
    `Question about ${CANARY}`,
    new AbortController().signal,
    { env: {} },
  );
  assert.equal(unconfigured.vector, undefined);
  assert.equal(unconfigured.fallbackReason, 'unconfigured');
  assert.ok(unconfigured.durationMs >= 0);

  const httpErr = await getLocalAssistantEmbeddingDetailed(
    'What is Cauchy theorem?',
    new AbortController().signal,
    {
      env: {
        GETSTUDY_LOCAL_EMBEDDINGS_URL: 'http://127.0.0.1:8765',
        GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: 'a'.repeat(32),
      },
      fetchImpl: async () => new Response('busy', { status: 503 }),
    },
  );
  assert.equal(httpErr.vector, undefined);
  assert.equal(httpErr.fallbackReason, 'http_error');
});

test('Slice 1.1: observability.ts and studio-api.ts remain pure-Node without Sentry or Vercel SDK imports', () => {
  const obsSrc = readFileSync('src/lib/observability.ts', 'utf8');
  assert.doesNotMatch(obsSrc, /@sentry\/nextjs|@vercel\/functions|observability-server/);
  const studioSrc = readFileSync('src/lib/ai/studio-api.ts', 'utf8');
  assert.doesNotMatch(studioSrc, /@sentry\/nextjs|@vercel\/functions|observability-server/);
});

test('Slice 1.1: runLiveRoutedTutorForAsk emits authoritative ledger settledMicroUsd and outputTokens via callback even when OpenRouter omits usage.cost', async () => {
  const quote = 'Cauchy theorem states that every convergent sequence is Cauchy.';
  const docId = '22222222-2222-4222-8222-222222222222';
  const spanId = `${docId}:p1:n1`;
  const mockServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'gen-stage1-telemetry-1',
          model: 'google/gemini-2.5-flash',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  outcome: 'answer',
                  blocks: [
                    {
                      type: 'text_block',
                      provenance: 'source',
                      text: 'Every convergent sequence is Cauchy.',
                      citations: [{ spanId, quote }],
                    },
                  ],
                }),
              },
            },
          ],
          // Deliberately omit usage.cost so reportedMicroUsd is null and authoritative ledger settledMicroUsd must be used.
          usage: { prompt_tokens: 180, completion_tokens: 64 },
        }),
      );
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  const origin = `http://127.0.0.1:${addr.port}`;

  try {
    let capturedTelemetry = null;
    const result = await runLiveRoutedTutorForAsk({
      question: 'Explain Cauchy theorem',
      userId: '11111111-1111-4111-8111-111111111111',
      citations: [
        {
          documentId: docId,
          title: 'Analyse',
          page: 1,
          passageNumber: 1,
          excerpt: quote,
          mimeType: 'application/pdf',
          extractionMethod: 'embedded_text',
          sourceVersion: '33333333-3333-4333-8333-333333333333',
          sourceSha256: 'a'.repeat(64),
        },
      ],
      preferences: { language: 'en', depth: 'standard', courseFirst: true },
      runtimeConfig: {
        supabaseUrl: 'http://127.0.0.1:56421',
        serviceRoleKey: 'test-service-key',
        openRouterApiKey: 'sk-or-test-key',
        openRouterOrigin: origin,
        allowLoopbackMock: true,
        environment: 'local',
      },
      serviceRpcClient: {
        async rpc(fn) {
          if (fn === 'get_active_routing_state') {
            return {
              data: {
                environment: 'local',
                generation: 1,
                activeRevisionId: 'rev-1',
                configSha256: 'a'.repeat(64),
                reviewCurrent: true,
                configValid: true,
                configJson: {
                  schemaVersion: 'ai-studio-config-v1',
                  routing: {
                    routineTutorEndpointId: 'openrouter-gemini-2-5-flash',
                    routineTutorBackupEndpointId: null,
                  },
                  retrieval: {
                    embeddingSpaceId: 'e5-small-v1',
                    denseFallbackEnabled: false,
                    rrfK: 60,
                    maxEvidenceSpans: 6,
                  },
                  prompts: { courseExplainerVersion: '1.0.0' },
                  skills: { enabledBuiltins: ['course_explainer_v1'] },
                  cachePolicy: { privateResponseCacheEnabled: false, retrievalEpochCacheEnabled: true },
                  deferredCapabilities: {
                    accountWritesEnabled: false,
                    deepRouteEnabled: false,
                    visualRouteEnabled: false,
                    voiceEnabled: false,
                    memoryEnabled: false,
                  },
                },
                emergencyControls: {
                  globalAiDisabled: false,
                  externalInferenceDisabled: false,
                  ingestionDisabled: false,
                },
                primaryEndpoint: {
                  endpointId: 'openrouter-gemini-2-5-flash',
                  provider: 'Google',
                  modelRevision: 'google/gemini-2.5-flash',
                  modality: 'text',
                  capabilityClass: 'routine_tutor',
                  region: 'eu',
                  retentionPolicy: 'zero_data_retention',
                  zdrEnforced: true,
                  allowDataCollection: false,
                  privateDataApproved: true,
                  inputNanoUsdPerToken: 150,
                  outputNanoUsdPerToken: 600,
                  maxRpm: 60,
                  maxTpm: 120000,
                  maxConcurrency: 5,
                  approvalStatus: 'approved',
                  expiresAt: '2027-06-01T00:00:00Z',
                },
                backupEndpoint: null,
                budget: {
                  periodKey: '2026-12',
                  policyConfigured: true,
                  accountPaused: false,
                  remainingBudgetMicroUsd: '500000',
                },
              },
              error: null,
            };
          }
          if (fn === 'reserve_attempt') {
            return { data: { attemptId: 'att-stage1-1', reservedMicroUsd: '500', state: 'reserved' }, error: null };
          }
          if (fn === 'claim_dispatch') {
            return { data: { attemptId: 'att-stage1-1', state: 'sending' }, error: null };
          }
          if (fn === 'settle_attempt') {
            return { data: { attemptId: 'att-stage1-1', state: 'settled', settledMicroUsd: '420' }, error: null };
          }
          return { data: null, error: { message: `unexpected rpc ${fn}` } };
        },
      },
      onServerTelemetry: (t) => {
        capturedTelemetry = t;
      },
    });
    assert.equal(result.mode, 'generated', `expected generated mode, got ${JSON.stringify(result)}`);
    assert.ok(capturedTelemetry, 'onServerTelemetry callback must be invoked');
    assert.equal(capturedTelemetry.settledMicroUsd, 420, 'must report authoritative ledger settledMicroUsd even when OpenRouter omits usage.cost');
    assert.equal(capturedTelemetry.outputTokens, 64);
    assert.equal(capturedTelemetry.inputTokens, 180);
    assert.equal(capturedTelemetry.attemptCount, 1);
    assert.ok(capturedTelemetry.reserveMs >= 0 && capturedTelemetry.claimMs >= 0 && capturedTelemetry.providerGenMs >= 0 && capturedTelemetry.settleMs >= 0 && capturedTelemetry.verifyMs >= 0);
    assert.equal('settledMicroUsd' in result, false, 'public generation result must not expose settledMicroUsd');
    assert.equal('outputTokens' in result, false, 'public generation result must not expose outputTokens');
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
  }
});

const liveAppUrl = process.env.GETSTUDY_TEST_APP_URL;

test('H13 (live): unauthorized admin routes match genuinely nonexistent /api/admin/* route byte-for-byte with zero X-Request-Id oracle', { skip: !liveAppUrl }, async () => {
  const baselineRes = await fetch(`${liveAppUrl}/api/admin/__nonexistent_zero_oracle_probe__`, {
    redirect: 'manual',
  });
  const baselineBody = await baselineRes.text();
  assert.equal(baselineRes.status, 404);
  assert.equal(baselineRes.headers.get('x-request-id'), null);
  assert.match(baselineRes.headers.get('content-type') ?? '', /^application\/json/i);
  assert.match(baselineRes.headers.get('cache-control') ?? '', /no-store/i);
  assert.equal(baselineRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(baselineBody, '{"error":"not_found"}');

  const protectedPaths = [
    '/api/admin/users',
    '/api/admin/health',
    '/api/admin/workers',
    '/api/admin/analytics',
    '/api/admin/ai/overview',
  ];
  for (const p of protectedPaths) {
    const res = await fetch(`${liveAppUrl}${p}?q=${encodeURIComponent(CANARY)}`, {
      redirect: 'manual',
    });
    const body = await res.text();
    assert.equal(res.status, baselineRes.status, `${p} status mismatch vs nonexistent route`);
    assert.equal(res.headers.get('x-request-id'), null, `${p} leaked X-Request-Id on 404`);
    assert.equal(res.headers.get('content-type'), baselineRes.headers.get('content-type'), `${p} content-type mismatch`);
    assert.equal(res.headers.get('cache-control'), baselineRes.headers.get('cache-control'), `${p} cache-control mismatch`);
    assert.equal(res.headers.get('x-content-type-options'), baselineRes.headers.get('x-content-type-options'), `${p} nosniff mismatch`);
    assert.equal(body, baselineBody, `${p} body mismatch vs nonexistent route`);
    assert.equal(body.includes(CANARY), false, `${p} reflected canary in response`);
  }
});

test('Fault #13 (live): synthetic PII canary never reflects in unauthenticated /api/assistant/ask or /api/assistant/preferences responses', { skip: !liveAppUrl }, async () => {
  const askRes = await fetch(`${liveAppUrl}/api/assistant/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: `Private student text ${CANARY}` }),
  });
  const askBody = await askRes.text();
  assert.equal(askRes.status, 401);
  assert.equal(askBody.includes(CANARY), false);
  for (const [, v] of askRes.headers.entries()) {
    assert.equal(v.includes(CANARY), false);
  }

  const prefRes = await fetch(`${liveAppUrl}/api/assistant/preferences?q=${encodeURIComponent(CANARY)}`, {
    method: 'GET',
  });
  const prefBody = await prefRes.text();
  assert.equal(prefRes.status, 401);
  assert.equal(prefBody.includes(CANARY), false);
});

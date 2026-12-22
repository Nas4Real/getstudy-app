import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeAuditDetails } from '../src/lib/ai/studio.ts';
import {
  normalizeStudentMemoryRow,
  validateTutorMemoryInput,
} from '../src/lib/ai/personalization.ts';
import { parseRemoteEmbeddingConfig } from '../src/lib/ai/local-embeddings.ts';
import { withApiTelemetry } from '../src/lib/observability.ts';
import { apiJson, apiProblem } from '../src/lib/http/api-response.ts';

const ROOT = process.cwd();

test('sanitizeAuditDetails redacts PII and secret keys while keeping safe metrics', () => {
  const sanitized = sanitizeAuditDetails({
    email: 'student@getstudy.app',
    ip: '197.14.22.1',
    ipAddress: '197.14.22.1',
    fullName: 'Amine Ben Salem',
    adminNote: 'Private staff note',
    fingerprint: 'fp_1234567890abcdef',
    location: 'Tunis, TN',
    webhookUrl: 'https://hooks.slack.com/secret',
    period: '2026-12',
    capMicroUsd: 5000000,
    aiPaused: false,
  });

  assert.equal(sanitized.email, '[REDACTED]');
  assert.equal(sanitized.ip, '[REDACTED]');
  assert.equal(sanitized.ipAddress, '[REDACTED]');
  assert.equal(sanitized.fullName, '[REDACTED]');
  assert.equal(sanitized.adminNote, '[REDACTED]');
  assert.equal(sanitized.fingerprint, '[REDACTED]');
  assert.equal(sanitized.location, '[REDACTED]');
  assert.equal(sanitized.webhookUrl, '[REDACTED]');

  assert.equal(sanitized.period, '2026-12');
  assert.equal(sanitized.capMicroUsd, 5000000);
  assert.equal(sanitized.aiPaused, false);
});

test('personalization accepts auto language and depth while still rejecting invalid inputs', () => {
  const validated = validateTutorMemoryInput({
    language: 'auto',
    depth: 'auto',
    courseFirst: true,
    studyGoal: 'Prepare calculus finals',
    studyNotes: 'Show every step cleanly',
  });
  assert.equal(validated.language, 'auto');
  assert.equal(validated.depth, 'auto');

  const normalized = normalizeStudentMemoryRow({
    language: 'auto',
    depth: 'auto',
    courseFirst: true,
    studyGoal: '',
    studyNotes: '',
    updatedAt: null,
  });
  assert.equal(normalized.language, 'auto');
  assert.equal(normalized.depth, 'auto');
  assert.equal(normalized.hasCustomMemory, true);

  assert.throws(
    () =>
      validateTutorMemoryInput({
        language: 'de',
        depth: 'auto',
        courseFirst: true,
        studyGoal: '',
        studyNotes: '',
      }),
    /Language must be auto, fr, en, or ar/,
  );
});

test('Phase 1-4 SQL migrations enforce RLS, REVOKE ALL, service_role telemetry wrappers, and zero auth.sessions FK', () => {
  const p1 = fs.readFileSync(
    path.join(ROOT, 'supabase/migrations/20261221120000_admin_platform_collectors_p1.sql'),
    'utf8',
  );
  const p2 = fs.readFileSync(
    path.join(ROOT, 'supabase/migrations/20261221121000_admin_crm_telemetry_and_governance_p2_p3.sql'),
    'utf8',
  );

  // Phase 1 invariants
  assert.match(p1, /create schema if not exists admin_internal;/i);
  assert.match(p1, /revoke all on schema admin_internal from public, anon, authenticated, service_role;/i);
  assert.match(p1, /cannot_revoke_last_owner/i);
  assert.match(p1, /order by user_id\s+for update/i);
  assert.match(p1, /course_ai\.append_admin_audit\(/i);
  assert.match(p1, /revoke all on function public\.admin_list_users.*from public, anon, service_role/i);

  // Phase 2-4 invariants
  assert.match(p2, /create schema if not exists security_internal;/i);
  assert.match(p2, /force row level security;/i);
  assert.match(p2, /on delete cascade/i);
  assert.match(p2, /p_session_id uuid/i);
  assert.match(p2, /grant execute on function public\.record_session_telemetry.*to service_role/is);
  assert.match(p2, /grant execute on function public\.record_ai_run_stage_metric.*to service_role/is);
  assert.match(p2, /grant execute on function public\.record_ai_safety_event.*to service_role/is);
  assert.doesNotMatch(p2, /references\s+auth\.sessions\s*\(/i, 'Must not add hard FK to auth.sessions');
});

test('New admin API routes enforce ADM-01 404 zero-oracle via course_ai_admin_actor and private no-store headers', () => {
  const adminRoutes = [
    'src/app/api/admin/health/route.ts',
    'src/app/api/admin/users/route.ts',
    'src/app/api/admin/workers/route.ts',
    'src/app/api/admin/analytics/route.ts',
  ];

  for (const rel of adminRoutes) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(content, /'Cache-Control':\s*'private, no-store'/, `${rel} must set private, no-store`);
    assert.match(content, /course_ai_admin_actor/, `${rel} must verify lightweight admin actor`);
    assert.match(content, /verifySameOriginIfPresent/, `${rel} must enforce strict same-origin / fetch-metadata guard`);
    assert.match(content, /status:\s*404/, `${rel} must return 404 for non-admins`);
  }
});

test('parseRemoteEmbeddingConfig enforces https, exact host allowlist, and rejects all IP literals', () => {
  const token = 'a'.repeat(32);
  const valid = parseRemoteEmbeddingConfig({
    GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://embed.getstudy.app/custom',
    GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: token,
    GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'embed.getstudy.app, other.getstudy.app',
  });
  assert.ok(valid);
  assert.equal(valid.endpoint.toString(), 'https://embed.getstudy.app/embed');
  assert.equal(valid.mode, 'remote_https');

  const rejectedCases = [
    { GETSTUDY_REMOTE_EMBEDDINGS_URL: 'http://embed.getstudy.app', GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: token, GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'embed.getstudy.app' },
    { GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://169.254.169.254', GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: token, GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: '169.254.169.254' },
    { GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://[::ffff:169.254.169.254]', GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: token, GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: '[::ffff:169.254.169.254]' },
    { GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://evil.example.com', GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: token, GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'embed.getstudy.app' },
    { GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://user:pass@embed.getstudy.app', GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: token, GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'embed.getstudy.app' },
  ];
  for (const env of rejectedCases) {
    assert.equal(parseRemoteEmbeddingConfig(env), null);
  }
});

test('withApiTelemetry attaches validated X-Request-Id and supports Next 16 dynamic route context', async () => {
  const handler = withApiTelemetry(
    'test.api',
    'dynamic_action',
    async (_req, telemetry, ctx) => {
      const { proposalId } = await ctx.params;
      telemetry.setErrorCode('none');
      return Response.json({ proposalId }, { status: 200 });
    },
  );

  const req = new Request('http://127.0.0.1:3000/api/test', {
    headers: { 'x-request-id': '11111111-2222-4333-8444-555555555555' },
  });
  const res = await handler(req, { params: Promise.resolve({ proposalId: 'abc' }) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Request-Id'), '11111111-2222-4333-8444-555555555555');
  assert.deepEqual(await res.json(), { proposalId: 'abc' });

  // Invalid incoming x-request-id is replaced by a fresh UUID
  const badReq = new Request('http://127.0.0.1:3000/api/test', {
    headers: { 'x-request-id': 'not-a-valid-id!! spaces' },
  });
  const res2 = await handler(badReq, { params: Promise.resolve({ proposalId: 'xyz' }) });
  assert.match(res2.headers.get('X-Request-Id') ?? '', /^[a-f0-9-]{36}$/i);
});

test('apiProblem/apiJson enforce canonical error contract & docs/contracts JSON schemas parse cleanly', async () => {
  const errRes = apiProblem('rate_limited', 429, {
    message: 'Too many requests',
    requestId: '11111111-2222-4333-8444-555555555555',
    headers: { 'Retry-After': '10' },
  });
  assert.equal(errRes.status, 429);
  assert.equal(errRes.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(errRes.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(errRes.headers.get('X-Request-Id'), '11111111-2222-4333-8444-555555555555');
  assert.equal(errRes.headers.get('Retry-After'), '10');
  assert.deepEqual(await errRes.json(), {
    error: { code: 'rate_limited', message: 'Too many requests' },
  });

  const okRes = apiJson({ ok: true }, 201);
  assert.equal(okRes.status, 201);
  assert.equal(okRes.headers.get('Cache-Control'), 'private, no-store');
  assert.deepEqual(await okRes.json(), { ok: true });

  const schemaFiles = [
    'docs/contracts/pdf-indexer-worker.schema.json',
    'docs/contracts/crop-service.schema.json',
    'docs/contracts/embedding-service.schema.json',
    'docs/contracts/assistant-ask.schema.json',
  ];
  for (const rel of schemaFiles) {
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
    assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema', `${rel} must target draft 2020-12`);
    assert.equal(schema.additionalProperties, false, `${rel} must fail closed on unknown keys`);
    assert.ok(Array.isArray(schema.required) && schema.required.length > 0, `${rel} must declare required fields`);
  }
});

import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  ALLOWED_PDF_INDEXER_BROKER_RPCS,
  parsePdfIndexerClientConfig,
  triggerPdfIndexerWake,
  verifyIndexerBrokerRequest,
} from '../src/lib/ai/pdf-indexer-client.ts';
import { resolveAttachmentUiStatus } from '../src/lib/workspace/documentIndexStatus.ts';
import { evaluateStagingIsolation } from './check-staging-isolation.mjs';

const VALID_TOKEN = 'x'.repeat(32);

function makeSignedRs256Jwt(privateKey, payload, kid = 'k-a2-1') {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${headerB64}.${payloadB64}`, 'ascii');
  signer.end();
  const sigB64 = signer.sign(privateKey).toString('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

test('ALLOWED_PDF_INDEXER_BROKER_RPCS strictly allows only lease-fenced & health RPCs', () => {
  for (const allowed of [
    'is_pdf_ingestion_enabled',
    'claim_pdf_index_job_v4',
    'get_document_index_source_lease',
    'renew_pdf_index_lease',
    'finish_pdf_index_lease',
    'publish_pdf_evidence_lease_v2',
    'commit_staged_pdf_evidence_lease_v2',
    'get_pdf_index_health',
  ]) {
    assert.equal(ALLOWED_PDF_INDEXER_BROKER_RPCS.has(allowed), true, `expected ${allowed} to be allowed`);
  }

  for (const forbidden of [
    'get_document_index_source',
    'claim_pdf_index_job',
    'claim_pdf_index_job_v2',
    'replace_document_pdf_passages',
    'course_ai_sweep_stale_ledger_attempts',
    'course_ai_set_emergency_control',
    'check_ai_runtime_gate',
    'create_ai_action_proposal',
  ]) {
    assert.equal(ALLOWED_PDF_INDEXER_BROKER_RPCS.has(forbidden), false, `expected ${forbidden} to be blocked`);
  }
});

test('parsePdfIndexerClientConfig enforces HTTPS + allowlist and permits loopback for local dev', () => {
  const localCfg = parsePdfIndexerClientConfig({
    GETSTUDY_PDF_INDEXER_URL: 'http://127.0.0.1:8123',
    GETSTUDY_PDF_INDEXER_TOKEN: VALID_TOKEN,
  });
  assert.ok(localCfg);
  assert.equal(localCfg.isLoopback, true);
  assert.equal(localCfg.endpoint.toString(), 'http://127.0.0.1:8123/wake');

  // Remote without allowlist rejected
  assert.equal(
    parsePdfIndexerClientConfig({
      GETSTUDY_PDF_INDEXER_URL: 'https://getstudy-pdf-indexer.vercel.app',
      GETSTUDY_PDF_INDEXER_TOKEN: VALID_TOKEN,
    }),
    null,
  );

  // Remote HTTP rejected
  assert.equal(
    parsePdfIndexerClientConfig({
      GETSTUDY_PDF_INDEXER_URL: 'http://getstudy-pdf-indexer.vercel.app',
      GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS: 'getstudy-pdf-indexer.vercel.app',
      GETSTUDY_PDF_INDEXER_TOKEN: VALID_TOKEN,
    }),
    null,
  );

  // Remote HTTPS with exact allowlist accepted
  const remoteCfg = parsePdfIndexerClientConfig({
    GETSTUDY_PDF_INDEXER_URL: 'https://getstudy-pdf-indexer.vercel.app',
    GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS: 'getstudy-pdf-indexer.vercel.app',
    GETSTUDY_PDF_INDEXER_TOKEN: VALID_TOKEN,
  });
  assert.ok(remoteCfg);
  assert.equal(remoteCfg.isLoopback, false);
  assert.equal(remoteCfg.endpoint.toString(), 'https://getstudy-pdf-indexer.vercel.app/wake');
});

test('triggerPdfIndexerWake forwards OIDC only on remote HTTPS and never on loopback', async () => {
  const seenHeaders = [];
  const fakeFetch = async (_url, init) => {
    seenHeaders.push(init.headers);
    return new Response(JSON.stringify({ ok: true, processed: 2 }), { status: 200 });
  };
  const fakeJwt = 'aaaaaaaa.bbbbbbbb.cccccccc';

  const localRes = await triggerPdfIndexerWake({
    env: { GETSTUDY_PDF_INDEXER_URL: 'http://127.0.0.1:8123', GETSTUDY_PDF_INDEXER_TOKEN: VALID_TOKEN },
    fetchImpl: fakeFetch,
    oidcToken: fakeJwt,
  });
  assert.equal(localRes.ok, true);
  assert.equal(localRes.processed, 2);
  assert.equal(seenHeaders[0]['x-vercel-trusted-oidc-idp-token'], undefined);
  assert.equal(seenHeaders[0]['x-getstudy-caller-oidc-token'], undefined);

  const remoteRes = await triggerPdfIndexerWake({
    env: {
      GETSTUDY_PDF_INDEXER_URL: 'https://getstudy-pdf-indexer.vercel.app',
      GETSTUDY_PDF_INDEXER_ALLOWED_HOSTS: 'getstudy-pdf-indexer.vercel.app',
      GETSTUDY_PDF_INDEXER_TOKEN: VALID_TOKEN,
    },
    fetchImpl: fakeFetch,
    oidcToken: fakeJwt,
  });
  assert.equal(remoteRes.ok, true);
  assert.equal(seenHeaders[1]['x-vercel-trusted-oidc-idp-token'], fakeJwt);
  assert.equal(seenHeaders[1]['x-getstudy-caller-oidc-token'], fakeJwt);
});

test('verifyIndexerBrokerRequest enforces dual-factor Bearer + RS256 OIDC and blocks ambient header fallback', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const jwksPayload = JSON.stringify({
    keys: [{ kty: 'RSA', alg: 'RS256', use: 'sig', kid: 'k-a2-1', n: jwk.n, e: jwk.e }],
  });
  const nowSec = 1_800_000_000;
  const env = {
    GETSTUDY_INDEXER_BROKER_TOKEN: VALID_TOKEN,
    GETSTUDY_INDEXER_BROKER_OIDC_ISSUER: 'https://oidc.vercel.com/nas-9c1f',
    GETSTUDY_INDEXER_BROKER_OIDC_AUDIENCE: 'https://vercel.com/nas-9c1f',
    GETSTUDY_INDEXER_BROKER_OIDC_OWNER_ID: 'team_EMK7AHQzxkwI5qVtjdYhJuRg',
    GETSTUDY_INDEXER_BROKER_OIDC_PROJECT_IDS: 'prj_indexer_prod',
    GETSTUDY_INDEXER_BROKER_OIDC_ENVIRONMENT: 'production',
  };
  const fakeFetch = async () => new Response(jwksPayload, { status: 200 });

  const prodJwt = makeSignedRs256Jwt(privateKey, {
    iss: env.GETSTUDY_INDEXER_BROKER_OIDC_ISSUER,
    aud: env.GETSTUDY_INDEXER_BROKER_OIDC_AUDIENCE,
    owner_id: env.GETSTUDY_INDEXER_BROKER_OIDC_OWNER_ID,
    project_id: 'prj_indexer_prod',
    environment: 'production',
    iat: nowSec - 10,
    exp: nowSec + 300,
  });

  // 1. Valid Bearer + x-vercel-trusted-oidc-idp-token succeeds
  const okReq = new Request('https://example.com/api/ops/pdf-indexer-broker/rpc', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VALID_TOKEN}`,
      'x-vercel-trusted-oidc-idp-token': prodJwt,
    },
  });
  assert.equal((await verifyIndexerBrokerRequest(okReq, { env, fetchImpl: fakeFetch, nowSec })).ok, true);

  // 1b. Valid Bearer + x-getstudy-caller-oidc-token alone AND matching dual headers succeed
  const callerHdrReq = new Request('https://example.com/api/ops/pdf-indexer-broker/rpc', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VALID_TOKEN}`,
      'x-getstudy-caller-oidc-token': prodJwt,
    },
  });
  assert.equal((await verifyIndexerBrokerRequest(callerHdrReq, { env, fetchImpl: fakeFetch, nowSec })).ok, true);

  const matchingDualReq = new Request('https://example.com/api/ops/pdf-indexer-broker/rpc', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VALID_TOKEN}`,
      'x-vercel-trusted-oidc-idp-token': prodJwt,
      'x-getstudy-caller-oidc-token': prodJwt,
    },
  });
  assert.equal((await verifyIndexerBrokerRequest(matchingDualReq, { env, fetchImpl: fakeFetch, nowSec })).ok, true);

  // 1c. Mismatched dual OIDC headers (including empty/whitespace companion) & control-whitespace padding fail closed
  for (const badHeaders of [
    { 'x-vercel-trusted-oidc-idp-token': 'aaaaaaaaaa.bbbbbbbbbb.cccccccccc', 'x-getstudy-caller-oidc-token': prodJwt },
    { 'x-vercel-trusted-oidc-idp-token': prodJwt, 'x-getstudy-caller-oidc-token': '' },
    { 'x-vercel-trusted-oidc-idp-token': prodJwt, 'x-getstudy-caller-oidc-token': '   ' },
    { 'x-getstudy-caller-oidc-token': `\x0b${prodJwt}` },
    { 'x-getstudy-caller-oidc-token': `${prodJwt}\u00a0` },
  ]) {
    const badReq = new Request('https://example.com/api/ops/pdf-indexer-broker/rpc', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, ...badHeaders },
    });
    assert.equal((await verifyIndexerBrokerRequest(badReq, { env, fetchImpl: fakeFetch, nowSec })).ok, false);
  }

  // 2. Ambient x-vercel-oidc-token MUST NOT be accepted
  const ambientReq = new Request('https://example.com/api/ops/pdf-indexer-broker/rpc', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VALID_TOKEN}`,
      'x-vercel-oidc-token': prodJwt,
    },
  });
  assert.equal((await verifyIndexerBrokerRequest(ambientReq, { env, fetchImpl: fakeFetch, nowSec })).ok, false);

  // 3. Preview JWT MUST be rejected against production policy
  const previewJwt = makeSignedRs256Jwt(privateKey, {
    iss: env.GETSTUDY_INDEXER_BROKER_OIDC_ISSUER,
    aud: env.GETSTUDY_INDEXER_BROKER_OIDC_AUDIENCE,
    owner_id: env.GETSTUDY_INDEXER_BROKER_OIDC_OWNER_ID,
    project_id: 'prj_indexer_prod',
    environment: 'preview',
    iat: nowSec - 10,
    exp: nowSec + 300,
  });
  const previewReq = new Request('https://example.com/api/ops/pdf-indexer-broker/rpc', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VALID_TOKEN}`,
      'x-vercel-trusted-oidc-idp-token': previewJwt,
    },
  });
  assert.equal((await verifyIndexerBrokerRequest(previewReq, { env, fetchImpl: fakeFetch, nowSec })).ok, false);
});

test('resolveAttachmentUiStatus covers all 7 student attachment lifecycle states accurately', () => {
  const queued = resolveAttachmentUiStatus({ status: 'queued', attemptCount: 0, canRetry: false, retriesRemaining: 3 });
  assert.equal(queued.state, 'queued');
  assert.equal(queued.isTerminal, false);

  const indexing = resolveAttachmentUiStatus({ status: 'indexing', attemptCount: 1, canRetry: false, retriesRemaining: 3 });
  assert.equal(indexing.state, 'indexing');
  assert.equal(indexing.isTerminal, false);

  const ready = resolveAttachmentUiStatus({ status: 'ready', attemptCount: 1, canRetry: false, retriesRemaining: 3 });
  assert.equal(ready.state, 'ready');
  assert.equal(ready.isTerminal, true);

  const unavailable = resolveAttachmentUiStatus(null, { lookupError: true });
  assert.equal(unavailable.state, 'temporarily_unavailable');
  assert.equal(unavailable.isTerminal, false);

  const unsupported = resolveAttachmentUiStatus({ status: 'unsupported', attemptCount: 0, canRetry: false, retriesRemaining: 0 });
  assert.equal(unsupported.state, 'unsupported');
  assert.equal(unsupported.isTerminal, true);

  const failedRetryable = resolveAttachmentUiStatus({ status: 'failed', attemptCount: 3, canRetry: true, retriesRemaining: 2 });
  assert.equal(failedRetryable.state, 'failed');
  assert.equal(failedRetryable.canRetry, true);

  const removed = resolveAttachmentUiStatus(null, { checked: true });
  assert.equal(removed.state, 'removed');
  assert.equal(removed.isTerminal, true);
});

test('staging isolation guard blocks production broker URL and production broker OIDC env on Preview', () => {
  const res = evaluateStagingIsolation(
    {
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_SUPABASE_URL: 'https://stagingref0000000001.supabase.co',
      GETSTUDY_INDEXER_BROKER_URL: 'https://getstudy-app-xi.vercel.app',
      GETSTUDY_INDEXER_BROKER_OIDC_ENVIRONMENT: 'production',
    },
    { mode: 'vercel-build' },
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('GETSTUDY_INDEXER_BROKER_URL')));
  assert.ok(res.errors.some((e) => e.includes('GETSTUDY_INDEXER_BROKER_OIDC_ENVIRONMENT')));
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import {
  parseRemoteScientificSandboxConfig,
  runRemoteScientificSandbox,
  validateScientificSandboxRequest,
} from '../src/lib/ai/scientific-tools.ts';

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const VALID_TOKEN = 'sci-sandbox-prod-token-0123456789abcdef';

test('PR B1 Config: parseRemoteScientificSandboxConfig enforces HTTPS, exact host allowlist, token format, and blocks IP/internal hosts', () => {
  const validHttps = parseRemoteScientificSandboxConfig({
    GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-sci-sandbox.vercel.app',
    GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.vercel.app',
    GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN,
    VERCEL_ENV: 'production',
  });
  assert.ok(validHttps);
  assert.equal(validHttps.endpoint.toString(), 'https://getstudy-sci-sandbox.vercel.app/verify');
  assert.equal(validHttps.isLoopback, false);

  // Rejects missing allowlist, mismatched host, HTTP non-loopback, IP literal, userinfo, short token, and loopback in prod
  for (const badEnv of [
    { GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN },
    { GETSTUDY_SCI_SANDBOX_URL: 'https://evil.example.com', GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN },
    { GETSTUDY_SCI_SANDBOX_URL: 'http://getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN },
    { GETSTUDY_SCI_SANDBOX_URL: 'https://169.254.169.254', GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: '169.254.169.254', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN },
    { GETSTUDY_SCI_SANDBOX_URL: 'https://user:pass@getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN },
    { GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_TOKEN: 'short' },
    { GETSTUDY_SCI_SANDBOX_URL: 'http://127.0.0.1:8080', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN, VERCEL_ENV: 'production' },
    { GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-sci-sandbox.vercel.app:8443', GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN },
    { GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-sci-sandbox.vercel.app/admin', GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.vercel.app', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN },
    { GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-sci-sandbox.local.', GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.local.', GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN },
  ]) {
    assert.equal(parseRemoteScientificSandboxConfig(badEnv), null, `expected null for ${JSON.stringify(badEnv)}`);
  }

  // Loopback allowed in local dev/test
  const localOk = parseRemoteScientificSandboxConfig({
    GETSTUDY_SCI_SANDBOX_URL: 'http://127.0.0.1:8091',
    GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN,
    NODE_ENV: 'test',
  });
  assert.ok(localOk);
  assert.equal(localOk.isLoopback, true);
});

test('PR B1 Request Validation: validates optional problemDigest, answerRevisionDigest, and originalProblemRef', () => {
  assert.equal(
    validateScientificSandboxRequest({
      kind: 'domain_roots_check',
      problemDigest: sha256('prob'),
      answerRevisionDigest: sha256('rev'),
      originalProblemRef: 'bac:math:2026:ex1',
    }).ok,
    true,
  );
  assert.equal(
    validateScientificSandboxRequest({
      kind: 'domain_roots_check',
      problemDigest: 'bad-hex',
    }).ok,
    false,
  );
  assert.equal(
    validateScientificSandboxRequest({
      kind: 'domain_roots_check',
      originalProblemRef: 'spaces and injection; rm -rf',
    }).ok,
    false,
  );
});

test('PR B1 Remote Client: verifies contractBinding, rejects tampered/oversized receipts, handles 429/timeout fail-closed', async (t) => {
  const problemDigest = sha256('bac-math-prob');
  const answerRevisionDigest = sha256('bac-math-rev-1');
  let mode = 'valid';
  let capturedAuth = null;

  const server = http.createServer((req, res) => {
    capturedAuth = req.headers.authorization;
    if (mode === 'valid') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'passed',
          checkKind: 'domain_roots_check',
          residualSummary: 'verified',
          toolVersions: { sympy: '1.14.0' },
          domainAssumptions: {},
          contractBinding: {
            problemDigest,
            answerRevisionDigest,
            originalProblemRef: 'bac:ex1',
          },
          durationMs: 12,
          receiptDigest: sha256('receipt-valid'),
        }),
      );
      return;
    }
    if (mode === 'tampered_binding') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'passed',
          checkKind: 'domain_roots_check',
          residualSummary: 'verified',
          toolVersions: { sympy: '1.14.0' },
          domainAssumptions: {},
          contractBinding: {
            problemDigest,
            answerRevisionDigest: sha256('DIFFERENT-REVISION'),
            originalProblemRef: 'bac:ex1',
          },
          durationMs: 12,
          receiptDigest: sha256('receipt-tampered'),
        }),
      );
      return;
    }
    if (mode === 'oversized') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pad: 'A'.repeat(40_000) }));
      return;
    }
    if (mode === 'busy') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'sandbox_busy' }));
      return;
    }
    if (mode === 'server_timeout') {
      res.writeHead(504, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'timeout', checkKind: 'domain_roots_check', residualSummary: 'sandbox_timeout_5000ms', receiptDigest: null }));
      return;
    }
    if (mode === 'cross_kind') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'passed',
          checkKind: 'unit_dimensional_check',
          residualSummary: 'dimensions match',
          toolVersions: { sympy: '1.14.0' },
          domainAssumptions: {},
          contractBinding: {
            problemDigest,
            answerRevisionDigest,
            originalProblemRef: 'bac:ex1',
          },
          durationMs: 4,
          receiptDigest: sha256('receipt-wrong-kind'),
        }),
      );
      return;
    }
    if (mode === 'slow') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('{}');
        }
      }, 2000).unref();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const env = {
    GETSTUDY_SCI_SANDBOX_URL: `http://127.0.0.1:${port}`,
    GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN,
    NODE_ENV: 'test',
  };
  const baseReq = {
    kind: 'domain_roots_check',
    variable: 'x',
    lhs: '(x**2 - 4)/(x - 2)',
    rhs: '5',
    candidateRoots: ['3'],
    problemDigest,
    answerRevisionDigest,
    originalProblemRef: 'bac:ex1',
  };

  // 1. Valid receipt + matching contractBinding passes
  mode = 'valid';
  const ok = await runRemoteScientificSandbox(baseReq, { env });
  assert.equal(capturedAuth, `Bearer ${VALID_TOKEN}`);
  assert.equal(ok.status, 'passed');
  assert.equal(ok.contractBinding?.answerRevisionDigest, answerRevisionDigest);

  // 2. Tampered answerRevisionDigest fails closed to inconclusive (NEVER passes!)
  mode = 'tampered_binding';
  const tampered = await runRemoteScientificSandbox(baseReq, { env });
  assert.equal(tampered.status, 'inconclusive');
  assert.equal(tampered.residualSummary, 'sandbox_receipt_or_binding_invalid');

  // 3. Oversized (> 32 KiB) response fails closed
  mode = 'oversized';
  const big = await runRemoteScientificSandbox(baseReq, { env });
  assert.equal(big.status, 'inconclusive');
  assert.equal(big.residualSummary, 'sandbox_output_exceeded');

  // 4. Busy 429 fails closed to inconclusive
  mode = 'busy';
  const busy = await runRemoteScientificSandbox(baseReq, { env });
  assert.equal(busy.status, 'inconclusive');
  assert.equal(busy.residualSummary, 'remote_sci_sandbox_busy');

  // 4b. Server-side 504 timeout maps cleanly to status='timeout' (not tampered receipt)
  mode = 'server_timeout';
  const srvTimeout = await runRemoteScientificSandbox(baseReq, { env });
  assert.equal(srvTimeout.status, 'timeout');
  assert.equal(srvTimeout.residualSummary, 'remote_sci_sandbox_timeout');

  // 4c. Cross-kind "passed" receipt substitution is rejected fail-closed
  mode = 'cross_kind';
  const wrongKind = await runRemoteScientificSandbox(baseReq, { env });
  assert.equal(wrongKind.status, 'inconclusive');
  assert.equal(wrongKind.residualSummary, 'sandbox_receipt_or_binding_invalid');

  // 5. Slow server times out cleanly
  mode = 'slow';
  const timedOut = await runRemoteScientificSandbox(baseReq, { env, timeoutMs: 250 });
  assert.equal(timedOut.status, 'timeout');

  // 6. Non-loopback HTTPS forwards both Trusted Sources + caller OIDC headers via mock fetchImpl
  let seenOidc = null;
  let seenCallerOidc = null;
  const oidcJwt = 'aaaaaaaaaa.bbbbbbbbbb.cccccccccc';
  const viaMock = await runRemoteScientificSandbox(baseReq, {
    env: {
      GETSTUDY_SCI_SANDBOX_URL: 'https://getstudy-sci-sandbox.vercel.app',
      GETSTUDY_SCI_SANDBOX_ALLOWED_HOSTS: 'getstudy-sci-sandbox.vercel.app',
      GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN,
      VERCEL_ENV: 'production',
    },
    oidcToken: oidcJwt,
    fetchImpl: async (_url, init) => {
      seenOidc = init.headers['x-vercel-trusted-oidc-idp-token'];
      seenCallerOidc = init.headers['x-getstudy-caller-oidc-token'];
      return new Response(
        JSON.stringify({
          status: 'passed',
          checkKind: 'domain_roots_check',
          residualSummary: 'ok',
          toolVersions: { sympy: '1.14.0' },
          domainAssumptions: {},
          contractBinding: { problemDigest, answerRevisionDigest, originalProblemRef: 'bac:ex1' },
          durationMs: 5,
          receiptDigest: sha256('mock-ok'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  assert.equal(seenOidc, oidcJwt);
  assert.equal(seenCallerOidc, oidcJwt);
  assert.equal(viaMock.status, 'passed');

  // 7. Loopback HTTP must NEVER leak either OIDC header
  let seenLoopbackHeaders = null;
  await runRemoteScientificSandbox(baseReq, {
    env: {
      GETSTUDY_SCI_SANDBOX_URL: 'http://127.0.0.1:8124',
      GETSTUDY_SCI_SANDBOX_TOKEN: VALID_TOKEN,
    },
    oidcToken: oidcJwt,
    fetchImpl: async (_url, init) => {
      seenLoopbackHeaders = init.headers;
      return new Response(
        JSON.stringify({
          status: 'passed',
          checkKind: 'domain_roots_check',
          residualSummary: 'ok',
          toolVersions: { sympy: '1.14.0' },
          domainAssumptions: {},
          contractBinding: { problemDigest, answerRevisionDigest, originalProblemRef: 'bac:ex1' },
          durationMs: 5,
          receiptDigest: sha256('mock-loopback-ok'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  assert.equal(seenLoopbackHeaders['x-vercel-trusted-oidc-idp-token'], undefined);
  assert.equal(seenLoopbackHeaders['x-getstudy-caller-oidc-token'], undefined);
});

test('PR B1 Tunisian Bac STEM eval fixture covers FR + AR + all 5 check kinds + domain traps', () => {
  const fixture = JSON.parse(readFileSync('scripts/fixtures/tunisian-bac-stem-eval.json', 'utf8'));
  assert.equal(fixture.datasetVersion, 'tunisian-bac-stem-eval-v1');
  const kinds = new Set(fixture.cases.map((c) => c.request.kind));
  const langs = new Set(fixture.cases.map((c) => c.language));
  const traps = fixture.cases.filter((c) => c.domainTrap === true);
  assert.equal(kinds.size, 5, 'must cover all 5 scientific sandbox check kinds');
  assert.ok(langs.has('fr') && langs.has('ar'), 'must include French and Arabic Bac problems');
  assert.ok(traps.length >= 6, 'must include >= 6 domain-violation traps');
  for (const trap of traps) {
    assert.equal(trap.expectedStatus, 'failed', `domain trap ${trap.id} must expect failed`);
  }
});

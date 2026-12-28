import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXPECTED_EMBEDDING_SPACE,
  getLocalAssistantEmbeddingDetailed,
} from '../src/lib/ai/local-embeddings.ts';
import { E5_SMALL_SPACE } from '../src/lib/ai/retrieval.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_TOKEN = 'stage5-rollback-token-1234567890abcdef';

function unitVec(seed = 1) {
  const raw = Array.from({ length: 384 }, (_, i) => Math.sin(seed + i * 0.13));
  const norm = Math.sqrt(raw.reduce((acc, v) => acc + v * v, 0));
  return raw.map((v) => Number((v / norm).toFixed(7)));
}

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
    server.on('error', reject);
  });
}

test('Fault #12 (H16/H28): New web reader <-> Old PyTorch embedder (no space/truncated fields) succeeds and propagates deadline', async (t) => {
  let seenHeaders = null;
  const oldServer = await startMockServer((req, res) => {
    seenHeaders = req.headers;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const payload = JSON.stringify({
        model: E5_SMALL_SPACE.model,
        revision: E5_SMALL_SPACE.revision,
        embedding: unitVec(1),
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(payload);
    });
  });
  t.after(() => oldServer.close());

  const out = await getLocalAssistantEmbeddingDetailed('Théorème de Cauchy', AbortSignal.timeout(5000), {
    env: {
      GETSTUDY_LOCAL_EMBEDDINGS_URL: oldServer.url,
      GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: TEST_TOKEN,
    },
    timeoutMs: 420,
  });

  assert.equal(out.fallbackReason, 'none');
  assert.ok(out.vector);
  assert.equal(out.truncated, undefined);
  assert.equal(seenHeaders['authorization'], `Bearer ${TEST_TOKEN}`);
  assert.equal(seenHeaders['x-request-deadline-ms'], '420');
});

test('Fault #12 (H16/H28): New web reader <-> New ONNX embedder validates space/truncated and falls back safely on 503 busy or tampered space', async (t) => {
  let mode = 'ok_truncated';
  const newServer = await startMockServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (mode === 'busy') {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'busy' }));
        return;
      }
      if (mode === 'bad_space') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(
          JSON.stringify({
            model: E5_SMALL_SPACE.model,
            revision: E5_SMALL_SPACE.revision,
            space: 'other-model:v2:384',
            embedding: unitVec(2),
            truncated: false,
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          model: E5_SMALL_SPACE.model,
          revision: E5_SMALL_SPACE.revision,
          space: EXPECTED_EMBEDDING_SPACE,
          embedding: unitVec(2),
          truncated: true,
        }),
      );
    });
  });
  t.after(() => newServer.close());

  const env = {
    GETSTUDY_LOCAL_EMBEDDINGS_URL: newServer.url,
    GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: TEST_TOKEN,
  };

  // Happy path with truncated: true
  const ok = await getLocalAssistantEmbeddingDetailed('Long query', AbortSignal.timeout(5000), { env });
  assert.equal(ok.fallbackReason, 'none');
  assert.equal(ok.truncated, true);
  assert.equal(JSON.parse(ok.vector).length, 384);

  // Explicit 503 busy degrades cleanly to lexical fallback (H06/H19)
  mode = 'busy';
  const busy = await getLocalAssistantEmbeddingDetailed('Query during burst', AbortSignal.timeout(5000), { env });
  assert.equal(busy.vector, undefined);
  assert.equal(busy.fallbackReason, 'http_error');

  // Tampered embedding space fails closed
  mode = 'bad_space';
  const bad = await getLocalAssistantEmbeddingDetailed('Tampered space', AbortSignal.timeout(5000), { env });
  assert.equal(bad.vector, undefined);
  assert.equal(bad.fallbackReason, 'invalid_response');
});

test('Fault #12 (H28): Old legacy reader tolerates superset JSON from new ONNX embedder', () => {
  // Simulate pre-Stage-0 reader that checks only model, revision, and 384d embedding array.
  const newServerBody = JSON.stringify({
    model: E5_SMALL_SPACE.model,
    revision: E5_SMALL_SPACE.revision,
    space: EXPECTED_EMBEDDING_SPACE,
    embedding: unitVec(3),
    truncated: false,
  });
  const parsed = JSON.parse(newServerBody);
  assert.equal(parsed.model, E5_SMALL_SPACE.model);
  assert.equal(parsed.revision, E5_SMALL_SPACE.revision);
  assert.equal(Array.isArray(parsed.embedding), true);
  assert.equal(parsed.embedding.length, 384);
});

test('Slice 5.1 artifacts: hardened non-root ONNX Dockerfile (zero torch), pinned requirements, and rollback runbook exist', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'scripts/embeddings-onnx.Dockerfile'), 'utf8');
  assert.match(dockerfile, /USER 65532:65532/);
  assert.match(dockerfile, /embedding_server_v2\.py/);
  assert.match(dockerfile, /--backend", "onnx"/);
  assert.doesNotMatch(dockerfile, /torch/);

  const reqs = fs.readFileSync(path.join(ROOT, 'scripts/embeddings-onnx-requirements.txt'), 'utf8');
  assert.match(reqs, /^onnxruntime==/m);
  assert.match(reqs, /^tokenizers==/m);
  assert.doesNotMatch(reqs, /^torch/m);

  const runbook = fs.readFileSync(path.join(ROOT, 'docs/runbooks/embeddings-onnx-cutover-and-rollback.md'), 'utf8');
  assert.match(runbook, /Bidirectional Compatibility/);
  assert.match(runbook, /Rollback/);
  assert.match(runbook, /NO_GO/);
});

test('PR A1: getLocalAssistantEmbeddingDetailed forwards OIDC token ONLY to remote_https, reports source, and allows 2500ms cold-start cap', async () => {
  const token = 'a1-remote-embeddings-token-0123456789abcdef';
  const fakeOidcJwt = 'eyJhbGciOiJSUzI1NiJ9.eyJlbnZpcm9ubWVudCI6InByb2R1Y3Rpb24ifQ.sig_value_0123456789';
  let capturedRemoteHeaders = null;
  let capturedLocalHeaders = null;

  const remoteRes = await getLocalAssistantEmbeddingDetailed('Théorème des valeurs intermédiaires', AbortSignal.timeout(5000), {
    env: {
      GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://getstudy-embeddings.vercel.app',
      GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: token,
      GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'getstudy-embeddings.vercel.app',
    },
    oidcToken: fakeOidcJwt,
    timeoutMs: 2500,
    fetchImpl: async (_url, init) => {
      capturedRemoteHeaders = init.headers;
      return new Response(
        JSON.stringify({
          model: E5_SMALL_SPACE.model,
          revision: E5_SMALL_SPACE.revision,
          space: EXPECTED_EMBEDDING_SPACE,
          embedding: unitVec(7),
          truncated: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  assert.equal(remoteRes.fallbackReason, 'none');
  assert.equal(remoteRes.source, 'remote_https');
  assert.equal(capturedRemoteHeaders['x-vercel-trusted-oidc-idp-token'], fakeOidcJwt);
  assert.equal(capturedRemoteHeaders['x-getstudy-caller-oidc-token'], fakeOidcJwt);
  assert.equal(capturedRemoteHeaders['X-Request-Deadline-Ms'], '2500');

  // Loopback local mode must NEVER leak OIDC tokens over plaintext HTTP
  const localRes = await getLocalAssistantEmbeddingDetailed('Dérivée', AbortSignal.timeout(5000), {
    env: {
      GETSTUDY_LOCAL_EMBEDDINGS_URL: 'http://127.0.0.1:8091',
      GETSTUDY_LOCAL_EMBEDDINGS_TOKEN: token,
    },
    oidcToken: fakeOidcJwt,
    fetchImpl: async (_url, init) => {
      capturedLocalHeaders = init.headers;
      return new Response(
        JSON.stringify({
          model: E5_SMALL_SPACE.model,
          revision: E5_SMALL_SPACE.revision,
          space: EXPECTED_EMBEDDING_SPACE,
          embedding: unitVec(9),
          truncated: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  assert.equal(localRes.fallbackReason, 'none');
  assert.equal(localRes.source, 'local');
  assert.equal('x-vercel-trusted-oidc-idp-token' in capturedLocalHeaders, false);
  assert.equal('x-getstudy-caller-oidc-token' in capturedLocalHeaders, false);

  // Malformed OIDC token with whitespace/control chars is ignored (never sent in header)
  let capturedMalformedHeaders = null;
  await getLocalAssistantEmbeddingDetailed('Suites', AbortSignal.timeout(5000), {
    env: {
      GETSTUDY_REMOTE_EMBEDDINGS_URL: 'https://getstudy-embeddings.vercel.app',
      GETSTUDY_REMOTE_EMBEDDINGS_TOKEN: token,
      GETSTUDY_REMOTE_EMBEDDINGS_ALLOWED_HOSTS: 'getstudy-embeddings.vercel.app',
    },
    oidcToken: 'bad token\r\nInjected: yes',
    fetchImpl: async (_url, init) => {
      capturedMalformedHeaders = init.headers;
      return new Response(
        JSON.stringify({
          model: E5_SMALL_SPACE.model,
          revision: E5_SMALL_SPACE.revision,
          space: EXPECTED_EMBEDDING_SPACE,
          embedding: unitVec(11),
          truncated: false,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  assert.equal('x-vercel-trusted-oidc-idp-token' in capturedMalformedHeaders, false);
  assert.equal('x-getstudy-caller-oidc-token' in capturedMalformedHeaders, false);
});

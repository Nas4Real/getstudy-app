import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { assistantRuntime, generateAssistantAnswer, maxAssistantImageBytes, privateOrigin } from '../src/lib/workspace/assistantModel.ts';

const question = 'Quelle est la grandeur mesurée ?';
const passage = 'Le graphique indique la tension en volts.';
const answer = { status: 'answer', answer: 'La tension.', sources: [{ id: 1, quote: passage }] };

async function provider(t, payload) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks)) });
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: new URL(`http://127.0.0.1:${server.address().port}`), token: 'test-only', model: 'mock', requests };
}

test('the answer adapter resolves a verbatim quote from the bounded text payload', async (t) => {
  const runtime = await provider(t, answer);
  const result = await generateAssistantAnswer(runtime, question, { kind: 'text', passages: [passage] }, new AbortController().signal);
  assert.deepEqual(result, answer);
  assert.equal(runtime.requests.length, 1);
  assert.equal(runtime.requests[0].path, '/v1/chat/completions');
  assert.equal(runtime.requests[0].headers.authorization, 'Bearer test-only');
  assert.deepEqual(JSON.parse(runtime.requests[0].body.messages[1].content), { question, passages: [{ id: 1, text: passage }] });
});

test('the vision payload contains one image and resolves only its local ID', async (t) => {
  const runtime = await provider(t, { ...answer, sources: [{ id: 1, quote: 'unverified', page: 99 }] });
  const image = Buffer.from([1, 2, 3]);
  const result = await generateAssistantAnswer(runtime, question, { kind: 'visual', image }, new AbortController().signal);
  assert.deepEqual(result?.sources, [{ id: 1 }]);
  assert.equal(runtime.requests.length, 1);
  const content = runtime.requests[0].body.messages[1].content;
  assert.deepEqual(JSON.parse(content[0].text), { question, imageId: 1 });
  assert.equal(content[1].image_url.url, 'data:image/png;base64,AQID');
});

test('an invented quote or image ID falls back after a single request', async (t) => {
  const text = await provider(t, { ...answer, sources: [{ id: 1, quote: 'Le courant mesure la puissance.' }] });
  const image = await provider(t, { ...answer, sources: [{ id: 2 }] });
  assert.equal(await generateAssistantAnswer(text, question, { kind: 'text', passages: [passage] }, new AbortController().signal), undefined);
  assert.equal(await generateAssistantAnswer(image, question, { kind: 'visual', image: Buffer.from([1]) }, new AbortController().signal), undefined);
  assert.equal(text.requests.length, 1);
  assert.equal(image.requests.length, 1);
});

test('private transport URLs exclude plain HTTP beyond loopback and embedded credentials', () => {
  assert.equal(privateOrigin('http://example.test'), undefined);
  assert.equal(privateOrigin('https://token@example.test'), undefined);
  assert.equal(privateOrigin('https://example.test/private'), undefined);
  assert.equal(privateOrigin('http://127.0.0.1:8743')?.origin, 'http://127.0.0.1:8743');
});

test('an oversized image never reaches the model', async (t) => {
  const runtime = await provider(t, answer);
  const result = await generateAssistantAnswer(runtime, question, {
    kind: 'visual', image: Buffer.alloc(maxAssistantImageBytes + 1),
  }, new AbortController().signal);
  assert.equal(result, undefined);
  assert.equal(runtime.requests.length, 0);
});

const ernie = 'baidu/ernie-5.5-flash-preview:free';
const ultra = 'nvidia/nemotron-3-ultra-550b-a55b:free';
const vision = 'nvidia/nemotron-3.5-super-vl:free';
const textInput = { kind: 'text', passages: [passage] };

function openRouter(t, responses, overrides = {}) {
  const original = process.env;
  process.env = {
    ...original, GETSTUDY_ASSISTANT_GENERATION_ENABLED: '1',
    GETSTUDY_ASSISTANT_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'test-only',
    GETSTUDY_OPENROUTER_TEXT_MODELS: [ernie, ultra].join(','),
    GETSTUDY_OPENROUTER_VISION_MODELS: vision, GETSTUDY_OPENROUTER_LOCAL_STANDARD_ROUTING: '0', ...overrides,
  };
  t.after(() => { process.env = original; });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: url.href, body: JSON.parse(options.body), options });
    return responses.shift();
  });
  return { runtime: assistantRuntime(), requests };
}

function completion(payload) {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] });
}

test('OpenRouter tries the text fallback only after fresh authorization', async (t) => {
  const { runtime, requests } = openRouter(t, [completion({ ...answer, sources: [{ id: 9 }] }), completion(answer)]);
  const recheck = t.mock.fn(async () => true);
  assert.deepEqual(await generateAssistantAnswer(runtime, question, textInput, new AbortController().signal, recheck), answer);
  assert.deepEqual(requests.map(({ body }) => body.model), [ernie, ultra]);
  assert.equal(recheck.mock.callCount(), 1);
  assert.equal(requests[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.deepEqual(requests[0].body.provider, {
    allow_fallbacks: false, require_parameters: true, data_collection: 'deny', zdr: true,
  });
  assert.equal(requests[1].body.response_format, undefined);
});

test('the vision pool sends only a vision model and stops after it abstains', async (t) => {
  const abstention = { status: 'insufficient_evidence', answer: '', sources: [] };
  const { runtime, requests } = openRouter(t, [completion(abstention)]);
  const result = await generateAssistantAnswer(runtime, question, {
    kind: 'visual', image: Buffer.from([1, 2, 3]),
  }, new AbortController().signal, async () => true);
  assert.deepEqual(result, { status: 'insufficient_evidence' });
  assert.deepEqual(requests.map(({ body }) => body.model), [vision]);
});

test('rate limiting and stale sources do not spend another request', async (t) => {
  const { runtime, requests } = openRouter(t, [new Response(null, { status: 429 }), completion({ ...answer, sources: [{ id: 0 }] })]);
  const recheck = t.mock.fn(async () => false);
  for (let i = 0; i < 2; i++) {
    assert.equal(await generateAssistantAnswer(runtime, question, textInput, new AbortController().signal, recheck), undefined);
  }
  assert.equal(requests.length, 2);
  assert.equal(recheck.mock.callCount(), 1);
});

test('a valid primary answer stops without a second model', async (t) => {
  const { runtime, requests } = openRouter(t, [completion(answer)]);
  const recheck = t.mock.fn(async () => true);
  assert.deepEqual(await generateAssistantAnswer(runtime, question, textInput, new AbortController().signal, recheck), answer);
  assert.equal(requests.length, 1);
  assert.equal(recheck.mock.callCount(), 0);
});

test('an abstaining primary and unavailable backup keep the grounded abstention', async (t) => {
  const abstention = { status: 'insufficient_evidence', answer: '', sources: [] };
  const { runtime, requests } = openRouter(t, [completion(abstention), new Response(null, { status: 503 })]);
  assert.deepEqual(await generateAssistantAnswer(runtime, question, textInput, new AbortController().signal,
    async () => true), { status: 'insufficient_evidence' });
  assert.deepEqual(requests.map(({ body }) => body.model), [ernie, ultra]);
});

test('a provider Retry-After stops attempts on that Ask', async (t) => {
  const { runtime, requests } = openRouter(t, [new Response(null, { status: 503, headers: { 'Retry-After': '30' } })]);
  const recheck = t.mock.fn(async () => true);
  assert.equal(await generateAssistantAnswer(runtime, question, textInput, new AbortController().signal, recheck), undefined);
  assert.equal(requests.length, 1);
  assert.equal(recheck.mock.callCount(), 0);
});

test('an OpenRouter error envelope inside HTTP 200 honors quota stops', async (t) => {
  const { runtime, requests } = openRouter(t, [Response.json({ error: { code: 429 } })]);
  const recheck = t.mock.fn(async () => true);
  assert.equal(await generateAssistantAnswer(runtime, question, textInput, new AbortController().signal, recheck), undefined);
  assert.equal(requests.length, 1);
  assert.equal(recheck.mock.callCount(), 0);
});

test('a paid fallback invalidates the OpenRouter configuration', (t) => {
  const { runtime, requests } = openRouter(t, [], { GETSTUDY_OPENROUTER_TEXT_MODELS: ernie + ',vendor/paid' });
  assert.equal(runtime, undefined);
  assert.equal(requests.length, 0);
});

test('standard provider routing requires an explicit opt-in on a local stack', async (t) => {
  const { runtime, requests } = openRouter(t, [completion(answer)], {
    GETSTUDY_OPENROUTER_LOCAL_STANDARD_ROUTING: '1', NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55421',
  });
  assert.deepEqual(await generateAssistantAnswer(runtime, question, textInput, new AbortController().signal), answer);
  assert.deepEqual(requests[0].body.provider, { allow_fallbacks: false, require_parameters: true });
  assert.deepEqual(requests[0].body.reasoning, { enabled: false });
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://getstudy.example';
  assert.equal(assistantRuntime(), undefined);
});

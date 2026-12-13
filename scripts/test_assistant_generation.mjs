import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { evaluateAnswer } from './evaluate_assistant_generation.mjs';

const passages = [
  { page: 103, excerpt: "Un registre à n bits est composé de n bascules synchrones." },
  { page: 109, excerpt: 'Dans un registre, les bits peuvent être décalés.' },
];
const testCase = { question: 'Combien de bascules pour un registre à 8 bits ?', passages };
const complete = (payload) => ({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }],
});
const answer = {
  status: 'answer',
  answer: 'Il faut huit bascules.',
  sources: [{ id: 1, quote: 'Un registre à n bits est composé de n bascules synchrones.' }],
};

async function withServer(t, send) {
  const exchanges = [];
  const server = createServer(async (request, response) => {
    const buffers = [];
    for await (const buffer of request) buffers.push(buffer);
    exchanges.push({ headers: request.headers, path: request.url, body: JSON.parse(Buffer.concat(buffers)) });
    send(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: 'http://127.0.0.1:' + server.address().port, token: 'local-test', exchanges };
}

test('sends bounded evidence and resolves a verified quote to the original page', async (t) => {
  const runtime = await withServer(t, (_, response) => response.end(JSON.stringify(complete(answer))));
  const result = await evaluateAnswer(runtime, testCase);
  assert.equal(result.status, 'answer');
  assert.deepEqual(result.sources, [{ page: 103, excerpt: answer.sources[0].quote }]);
  assert.equal(runtime.exchanges.length, 1);
  const [exchange] = runtime.exchanges;
  assert.equal(exchange.path, '/v1/chat/completions');
  assert.equal(exchange.headers.authorization, 'Bearer local-test');
  assert.equal(exchange.body.chat_template_kwargs.enable_thinking, false);
  assert.equal(exchange.body.max_tokens, 256);
  assert.deepEqual(JSON.parse(exchange.body.messages[1].content), {
    question: testCase.question,
    passages: passages.map(({ excerpt }, index) => ({ id: index + 1, text: excerpt })),
  });
});

test('accepts an explicit abstention', async (t) => {
  const runtime = await withServer(t, (_, response) => response.end(JSON.stringify(complete({
    status: 'insufficient_evidence', answer: '', sources: [],
  }))));
  assert.equal((await evaluateAnswer(runtime, testCase)).status, 'insufficient_evidence');
});

test('reports the verified quote without the surrounding passage text', async (t) => {
  const quote = 'composé de n bascules synchrones';
  const runtime = await withServer(t, (_, response) => response.end(JSON.stringify(complete({
    ...answer, sources: [{ id: 1, quote }],
  }))));
  const result = await evaluateAnswer(runtime, testCase);
  assert.deepEqual(result.sources, [{ page: 103, excerpt: quote }]);
});

for (const [label, invalid] of [
  ['unknown citation', complete({ ...answer, sources: [{ ...answer.sources[0], id: 3 }] })],
  ['empty quote', complete({ ...answer, sources: [{ id: 1, quote: '' }] })],
  ['different negation', complete({ ...answer, sources: [{ id: 1, quote: 'Un registre à n bits ne contient aucune bascule.' }] })],
  ['truncated output', { choices: [{ ...complete(answer).choices[0], finish_reason: 'length' }] }],
]) {
  test('returns passages-only fallback for ' + label, async (t) => {
    const runtime = await withServer(t, (_, response) => response.end(JSON.stringify(invalid)));
    assert.equal((await evaluateAnswer(runtime, testCase)).reason, 'invalid_model_output');
  });
}

test('rejects an oversized model response', async (t) => {
  const runtime = await withServer(t, (_, response) => response.end(' '.repeat(20_000)));
  assert.equal((await evaluateAnswer(runtime, testCase)).reason, 'invalid_model_output');
});

test('falls back when generation times out', async (t) => {
  const runtime = await withServer(t, () => {});
  const result = await evaluateAnswer({ ...runtime, timeoutMs: 120 }, testCase);
  assert.equal(result.reason, 'runtime_unavailable');
});

test('does not send an already canceled request', async (t) => {
  const runtime = await withServer(t, () => assert.fail('canceled request reached runtime'));
  const result = await evaluateAnswer(runtime, testCase, AbortSignal.abort());
  assert.equal(result.reason, 'runtime_unavailable');
  assert.equal(runtime.exchanges.length, 0);
});

test('cancels an in-flight request when the caller disconnects', { timeout: 2000 }, async (t) => {
  const controller = new AbortController();
  const runtime = await withServer(t, () => controller.abort());
  const result = await evaluateAnswer(runtime, testCase, controller.signal);
  assert.equal(result.reason, 'runtime_unavailable');
  assert.equal(runtime.exchanges.length, 1);
});

test('rejects malformed fixture questions and ignores malformed passage rows', async () => {
  const runtime = { url: 'http://127.0.0.1:1', token: 'local-test' };
  assert.equal((await evaluateAnswer(runtime, { question: 123, passages })).reason, 'invalid_fixture');
  const result = await evaluateAnswer(runtime, { ...testCase, passages: [null, { page: 2, excerpt: 3 }] });
  assert.equal(result.status, 'insufficient_evidence');
});

test('uses at most six passages and preserves later passages for fallback', async (t) => {
  const morePassages = [...passages, ...Array.from({ length: 7 }, (_, index) => ({
    page: index + 1,
    excerpt: 'X'.repeat(1000),
  }))];
  const runtime = await withServer(t, (_, response) => response.end(JSON.stringify(complete(answer))));
  await evaluateAnswer(runtime, { ...testCase, passages: morePassages });
  const prompt = JSON.parse(runtime.exchanges[0].body.messages[1].content);
  assert.equal(prompt.passages.length, 6);
  assert.equal(prompt.passages[5].text.length, 720);
  assert.equal(morePassages[5].excerpt.length, 1000);
});

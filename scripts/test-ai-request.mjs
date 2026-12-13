import assert from "node:assert/strict";
import { test } from "node:test";
import { readRunRequest, RequestError, requireEmptyBody } from "../src/lib/ai/request.ts";

const valid = {
  clientRequestId: "aa45902b-c205-4666-bef8-dfcff0f17b33",
  message: '  Théorème 2 : "{x}" \\ [a,b] \n🌍  ',
  documentId: "bf9e7c50-e729-4905-a7ab-b036cc41b790",
  sourceVersion: "d4b01c83-e2cd-426f-a831-542a99ce09da",
};
const json = JSON.stringify(valid);

function request(body, headers = {}) {
  return new Request("http://localhost/api/assistant/runs", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
    duplex: "half",
  });
}

test("path-only commands reject streamed bytes even after an empty chunk", async () => {
  for (const body of [undefined, ""]) {
    const input = request(body);
    await requireEmptyBody(input, input.signal);
  }
  const input = request(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array());
      controller.enqueue(Uint8Array.of(0));
      controller.close();
    },
  }));
  await assert.rejects(requireEmptyBody(input, input.signal),
    error => error instanceof RequestError && error.status === 400);
});

function rejects(input, status) {
  return assert.rejects(readRunRequest(input), (error) =>
    error instanceof RequestError && error.status === status);
}

test("preserves exact text including split UTF-8, quotes and JSON punctuation", async () => {
  const bytes = Buffer.from(json.replace('"message"', '"m\\u0065ssage"'));
  const split = bytes.indexOf("🌍") + 1;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    },
  });
  const input = request(body, { "content-type": 'Application/JSON; charset="UTF-8"' });
  assert.deepEqual(await readRunRequest(input), valid);
});

test("rejects duplicate keys before JSON can silently replace a field", async () => {
  for (const key of ["message", "m\\u0065ssage", "documentId", "sourceVersion", "clientRequestId"]) {
    await rejects(request('{"' + key + '":"shadowed",' + json.slice(1)), 400);
  }
});

test("accepts exactly the four required string fields and no authority fields", async () => {
  for (const key of Object.keys(valid)) {
    await rejects(request(JSON.stringify({ ...valid, [key]: undefined })), 400);
    await rejects(request(JSON.stringify({ ...valid, [key]: [valid[key]] })), 400);
  }
  for (const body of [
    "", "null", "[]", json + "{}", json.slice(1), '{"actor":"admin",' + json.slice(1),
    '{"__proto__":{},' + json.slice(1), json.replace(JSON.stringify(valid.message), "1e999"),
    "[".repeat(8000) + json + "]".repeat(8000),
  ]) {
    await rejects(request(body), 400);
  }
});

test("all IDs must be canonical lowercase non-nil UUIDs", async () => {
  for (const key of ["clientRequestId", "documentId", "sourceVersion"]) {
    for (const value of [
      valid[key].toUpperCase(), valid[key] + " ", "wrong", "00000000-0000-0000-0000-000000000000",
      "11111111-2222-4333-0444-555555555555",
    ]) {
      await rejects(request(JSON.stringify({ ...valid, [key]: value })), 400);
    }
  }
});

test("rejects blank text, NUL, unpaired surrogates and invalid UTF-8", async () => {
  for (const message of ["", " \t\n", "a\0b", "\ud800", "x\udfffx"]) {
    await rejects(request(JSON.stringify({ ...valid, message })), 400);
  }
  const invalid = Buffer.from(json);
  invalid[invalid.indexOf("é")] = 0xff;
  await rejects(request(invalid), 400);
});

test("limits Unicode scalar values independently of UTF-16 length", async () => {
  const max = { ...valid, message: "🌍".repeat(4000) };
  assert.deepEqual(await readRunRequest(request(JSON.stringify(max))), max);
  await rejects(request(JSON.stringify({ ...max, message: max.message + "x" })), 413);
});

test("enforces actual bytes despite false Content-Length and cancels oversized streams", async () => {
  const bytes = Buffer.from(json + " ".repeat(32768 - Buffer.byteLength(json)));
  assert.deepEqual(await readRunRequest(request(bytes)), valid);
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.enqueue(Buffer.from(" "));
      controller.enqueue(Buffer.from(" "));
      controller.close();
    },
    cancel() { cancelled = true; },
  });
  await rejects(request(stream, { "content-length": "1" }), 413);
  assert.equal(cancelled, true);
});

test("rejects ambiguous formats, charsets and compression", async () => {
  for (const type of [
    "text/plain", "application/jsonp", "application/json; charset=utf-16",
    "application/json; charset=utf-8; charset=utf-16", "application/json, text/plain",
  ]) {
    await rejects(request(json, { "content-type": type }), 415);
  }
  await rejects(request(json, { "content-encoding": "gzip" }), 415);
});

test("an aborted body stops an incomplete stream", {timeout:2000}, async () => {
  const abort = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({cancel(){ cancelled=true; }});
  const pending = readRunRequest(request(body),abort.signal);
  abort.abort();
  await assert.rejects(pending,RequestError);
  assert.equal(cancelled,true);
});

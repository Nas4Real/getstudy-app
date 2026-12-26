import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runFailFastParallel } from '../src/lib/ai/fail-fast.ts';
import { createValidatedEvidenceBundle, EvidenceContractError } from '../src/lib/ai/packing.ts';
import { consumeOpenRouterSseStream } from '../src/lib/ai/gateway/stream.ts';

function chunkedByteStream(text, chunkSize) {
  const full = new TextEncoder().encode(text);
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= full.byteLength) {
        controller.close();
        return;
      }
      const slice = full.subarray(offset, Math.min(full.byteLength, offset + chunkSize));
      offset += slice.byteLength;
      controller.enqueue(slice);
    },
  });
}

test('H20: runFailFastParallel aborts slow sibling immediately on fatal rejection or Supabase error object', async () => {
  // 1. Fatal rejection aborts slow sibling immediately without waiting 2000ms
  let siblingAborted = false;
  const t0 = Date.now();
  const out1 = await runFailFastParallel({
    fastFail: {
      fatal: true,
      run: async () => {
        await new Promise((r) => setTimeout(r, 15));
        throw new Error('fatal_db_failure');
      },
    },
    slowSibling: {
      fatal: true,
      run: (sig) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve('too_late'), 2000);
          sig.addEventListener(
            'abort',
            () => {
              siblingAborted = true;
              clearTimeout(timer);
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
    },
  });
  const elapsed1 = Date.now() - t0;
  assert.equal(out1.abortedFatal, true);
  assert.equal(out1.fatalKey, 'fastFail');
  assert.equal(siblingAborted, true);
  assert.ok(elapsed1 < 400, `expected fail-fast abort < 400ms, took ${elapsed1}ms`);

  // 2. Normalized Supabase { data: null, error } object triggers immediate abort via isFatalResult
  let siblingAborted2 = false;
  const out2 = await runFailFastParallel({
    supabaseRpc: {
      fatal: true,
      isFatalResult: (v) => Boolean(v && typeof v === 'object' && v.error),
      run: async () => ({ data: null, error: { code: '55P03', message: 'lock_not_available' } }),
    },
    slowSibling: {
      fatal: true,
      run: (sig) =>
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve('late'), 2000);
          sig.addEventListener(
            'abort',
            () => {
              siblingAborted2 = true;
              clearTimeout(timer);
              resolve('cancelled');
            },
            { once: true },
          );
        }),
    },
  });
  assert.equal(out2.abortedFatal, true);
  assert.equal(out2.fatalKey, 'supabaseRpc');
  assert.equal(siblingAborted2, true);

  // 3. Non-fatal optional task failing does NOT abort required sibling
  const out3 = await runFailFastParallel({
    optionalMemory: {
      fatal: false,
      run: async () => {
        throw new Error('optional_unavailable');
      },
    },
    requiredRead: {
      fatal: true,
      run: async (sig) => {
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(sig.aborted, false);
        return 'ok_data';
      },
    },
  });
  assert.equal(out3.abortedFatal, false);
  assert.equal(out3.results.optionalMemory.ok, false);
  assert.equal(out3.results.requiredRead.ok, true);
  if (out3.results.requiredRead.ok) {
    assert.equal(out3.results.requiredRead.value, 'ok_data');
  }
});

test('Slice 3B.1: createValidatedEvidenceBundle deep-freezes spans, enforces allowedScope, and rejects duplicate IDs', () => {
  const quote = 'La loi d’Ohm : U = R * I.';
  const span = {
    id: 'doc-1:p1:n1',
    documentId: 'doc-1',
    sourceVersion: 'ver-1',
    sourceSha256: 'a'.repeat(64),
    parser: 'pdfium',
    page: 1,
    start: 0,
    end: [...quote].length,
    quote,
    quoteSha256: createHash('sha256').update(quote, 'utf8').digest('hex'),
  };

  const bundle = createValidatedEvidenceBundle([span], { documentId: 'doc-1', sourceVersion: 'ver-1' });
  assert.equal(Object.isFrozen(bundle), true);
  assert.equal(Object.isFrozen(bundle.spans), true);
  assert.equal(Object.isFrozen(bundle.spans[0]), true);
  assert.equal(bundle.spanIds.has('doc-1:p1:n1'), true);

  // Duplicate span ID rejected
  assert.throws(() => createValidatedEvidenceBundle([span, span]), EvidenceContractError);
  // Scope mismatch rejected
  assert.throws(
    () => createValidatedEvidenceBundle([span], { documentId: 'doc-1', sourceVersion: 'ver-other' }),
    EvidenceContractError,
  );
});

test('C06 & H08: consumeOpenRouterSseStream handles fragmented UTF-8, partial SSE frames, and trailing usage chunk', async () => {
  const ssePayload = [
    ': openrouter processing',
    '',
    'data: {"id":"gen-sse-1","model":"google/gemini-2.5-flash","choices":[{"delta":{"content":"L’équation : "},"finish_reason":null}]}',
    '',
    'data: {"id":"gen-sse-1","model":"google/gemini-2.5-flash","choices":[{"delta":{"content":"قانون أوم U = R·I"},"finish_reason":"stop"}]}',
    '',
    'data: {"id":"gen-sse-1","model":"google/gemini-2.5-flash","choices":[],"usage":{"prompt_tokens":320,"completion_tokens":45,"cost":"0.000215"}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');

  let firstTokenSeen = false;
  // 5-byte chunks intentionally split multi-byte Arabic/French UTF-8 codepoints AND SSE lines!
  const res = await consumeOpenRouterSseStream(chunkedByteStream(ssePayload, 5), {
    expectedModelRevision: 'google/gemini-2.5-flash',
    onFirstToken: () => {
      firstTokenSeen = true;
    },
  });

  assert.equal(res.kind, 'billed');
  assert.equal(firstTokenSeen, true);
  assert.equal(res.assembledContent, 'L’équation : قانون أوم U = R·I');
  assert.equal(res.finishReason, 'stop');
  assert.equal(res.contentCapExceeded, false);
  assert.equal(res.midStreamError, null);
  assert.equal(res.receipt.generationId, 'gen-sse-1');
  assert.equal(res.receipt.inputTokens, 320);
  assert.equal(res.receipt.outputTokens, 45);
  assert.equal(res.receipt.reportedMicroUsd, 215n);
  assert.equal(res.metrics.sawDoneSentinel, true);
  assert.ok(res.metrics.ttfProviderTokenMs !== null);
  assert.ok(res.metrics.ttUsageMs !== null);
});

test('H26: exceeding 64 KiB candidate content cap drops prose buffer while draining bounded stream to settle authoritative billing', async () => {
  const bigChunk = 'X'.repeat(400);
  const frames = [];
  // Emit 5 × 400 = 2000 bytes of prose against a 1024-byte content cap, followed by authoritative usage + [DONE]
  for (let i = 0; i < 5; i += 1) {
    frames.push(
      `data: {"id":"gen-overcap-1","model":"google/gemini-2.5-flash","choices":[{"delta":{"content":"${bigChunk}"},"finish_reason":null}]}\n\n`,
    );
  }
  frames.push(
    'data: {"id":"gen-overcap-1","model":"google/gemini-2.5-flash","choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
  );
  frames.push(
    'data: {"id":"gen-overcap-1","model":"google/gemini-2.5-flash","choices":[],"usage":{"prompt_tokens":500,"completion_tokens":1200,"cost":"0.00125"}}\n\n',
  );
  frames.push('data: [DONE]\n\n');

  const res = await consumeOpenRouterSseStream(chunkedByteStream(frames.join(''), 128), {
    expectedModelRevision: 'google/gemini-2.5-flash',
    maxAssembledContentBytes: 1024,
    maxWireBytes: 64 * 1024,
  });

  assert.equal(res.kind, 'billed', 'authoritative trailing usage MUST still settle after content cap rejection');
  assert.equal(res.contentCapExceeded, true);
  assert.equal(res.assembledContent, null, 'rejected oversized candidate prose must not be retained');
  assert.equal(res.receipt.generationId, 'gen-overcap-1');
  assert.equal(res.receipt.inputTokens, 500);
  assert.equal(res.receipt.outputTokens, 1200);
  assert.equal(res.receipt.reportedMicroUsd, 1250n);
});

test('C06: finish_reason=stop without usage, mid-stream error, and truncated streams never falsely settle as clean answers', async () => {
  // 1. finish_reason=stop + [DONE] WITHOUT usage -> uncertain (never settles without usage!)
  const noUsage = [
    'data: {"id":"gen-nousage","model":"google/gemini-2.5-flash","choices":[{"delta":{"content":"Hello"},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const r1 = await consumeOpenRouterSseStream(chunkedByteStream(noUsage, 64), {
    expectedModelRevision: 'google/gemini-2.5-flash',
  });
  assert.equal(r1.kind, 'uncertain');
  assert.equal(r1.reason, 'stream_missing_authoritative_usage');

  // 2. Truncated stream before [DONE] and before usage -> uncertain
  const truncated =
    'data: {"id":"gen-trunc","model":"google/gemini-2.5-flash","choices":[{"delta":{"content":"Part"},"finish_reason":null}]}\n\n';
  const r2 = await consumeOpenRouterSseStream(chunkedByteStream(truncated, 32), {
    expectedModelRevision: 'google/gemini-2.5-flash',
  });
  assert.equal(r2.kind, 'uncertain');
  assert.equal(r2.reason, 'stream_truncated_before_usage');

  // 3. Mid-stream error inside HTTP 200 SSE WITH trailing usage -> billed with null assembledContent & midStreamError
  const midErrBilled = [
    'data: {"id":"gen-miderr","model":"google/gemini-2.5-flash","choices":[{"delta":{"content":"Partial"},"finish_reason":null}]}',
    '',
    'data: {"id":"gen-miderr","error":{"code":502,"message":"upstream reset"}}',
    '',
    'data: {"id":"gen-miderr","model":"google/gemini-2.5-flash","choices":[],"usage":{"prompt_tokens":200,"completion_tokens":10,"cost":"0.0001"}}',
    '',
    'data: [DONE]',
    '',
  ].join('\n');
  const r3 = await consumeOpenRouterSseStream(chunkedByteStream(midErrBilled, 64), {
    expectedModelRevision: 'google/gemini-2.5-flash',
  });
  assert.equal(r3.kind, 'billed');
  assert.equal(r3.assembledContent, null);
  assert.equal(r3.midStreamError, 'provider_mid_stream_error');
  assert.equal(r3.receipt.inputTokens, 200);
});

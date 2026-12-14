import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pdfResponse } from '../src/lib/ai/pdf.ts';

const valid = {status:206,size:5,first:1,last:3,data:'AAEC'};

test('a broken RPC response cannot become a PDF or partial quote', () => {
  for (const invalid of [
    null, [], '', {status:200}, {...valid,size:0}, {...valid,size:6_000_000},
    {...valid,first:-1}, {...valid,last:5}, {...valid,first:0.5},
    {...valid,first:4}, {...valid,status:200}, {...valid,status:302},
    {...valid,data:'AAEC!'}, {...valid,data:'AA=='}, {...valid,data:null},
  ]) assert.equal(pdfResponse(invalid,false), undefined);
});

test('a partial read preserves each byte and forbids caching or embedding by other origins', async () => {
  const response = pdfResponse(valid,false);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()),Uint8Array.of(0,1,2));
  assert.equal(response.status,206);
  assert.equal(response.headers.get('content-range'),'bytes 1-3/5');
  assert.equal(response.headers.get('content-length'),'3');
  assert.equal(response.headers.get('cross-origin-resource-policy'),'same-origin');
  assert.equal(response.headers.get('cache-control'),'private, no-store, no-transform');
  assert.equal(response.headers.get('content-disposition'),'inline; filename="source.pdf"');
});

test('HEAD preserves Content-Length and Content-Range with null body, and GET body streams via Readable.fromWeb', async () => {
  const head = pdfResponse({ status: 200, size: 5, first: 0, last: 4, data: null }, true);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '5');
  assert.equal(head.body, null);

  const response = pdfResponse(valid, false);
  const sink = new PassThrough();
  const chunks = [];
  sink.on('data', (chunk) => chunks.push(chunk));
  await pipeline(Readable.fromWeb(response.body), sink);
  assert.deepEqual(new Uint8Array(Buffer.concat(chunks)), Uint8Array.of(0, 1, 2));
});

test('stream error classification distinguishes genuine client aborts from upstream bodyStream errors', async () => {
  async function runScenario(mode) {
    let resolveClassified;
    const classifiedPromise = new Promise((resolve) => { resolveClassified = resolve; });
    const server = http.createServer(async (_req, res) => {
      const closed = new AbortController();
      res.once('close', () => {
        if (!res.writableEnded) closed.abort();
      });
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      res.flushHeaders();
      let streamErrored = false;
      const webStream = new ReadableStream({
        async start(controller) {
          controller.enqueue(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
          if (mode === 'upstream_error') {
            await new Promise((r) => setTimeout(r, 15));
            controller.error(new Error('upstream failure'));
          }
        },
      });
      const bodyStream = Readable.fromWeb(webStream);
      bodyStream.once('error', () => {
        if (!closed.signal.aborted) streamErrored = true;
      });
      try {
        await pipeline(bodyStream, res);
        resolveClassified('ok');
      } catch {
        resolveClassified(closed.signal.aborted && !streamErrored ? 'client_abort' : 'stream_failed');
      }
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.once('data', () => {
          if (mode === 'client_abort') req.destroy();
        });
        res.on('error', () => undefined);
      });
      req.on('error', () => undefined);
      return await classifiedPromise;
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  assert.equal(await runScenario('client_abort'), 'client_abort');
  assert.equal(await runScenario('upstream_error'), 'stream_failed');
});

import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { createServerClient, parseCookieHeader, serializeCookieHeader } from '@supabase/ssr';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { Database } from '@backend/database.types';
import { handleEvidence } from '@/lib/ai/evidence';
import { getSupabaseServerCookieOptions } from '@/lib/auth/session-assurance';
import { logServerEvent } from '@/lib/observability';
import { supabaseConfig } from '@/lib/supabase/config';

// Next 16 strips Content-Length in App Router's sendResponse. The PDF reader
// needs byte-accurate HEAD and Range framing. Keep authorization in handleEvidence.
export const config = { api: { bodyParser: false } };

export default async function sourceFile(req: NextApiRequest, res: NextApiResponse) {
  const startedAt = performance.now();
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).end();
  }
  const { documentId, sourceVersion } = req.query;
  if (typeof documentId !== 'string' || typeof sourceVersion !== 'string') return res.status(404).end();
  const headers = new Headers();
  for (const key of ['host', 'origin', 'sec-fetch-site', 'range', 'if-range']) {
    const value = req.headers[key];
    if (typeof value === 'string') headers.set(key, value);
  }
  const closed = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) closed.abort();
  });
  const request = new Request('http://127.0.0.1/', {
    method: req.method,
    headers,
    signal: closed.signal,
  });

  let streamErrored = false;
  try {
    const response = await handleEvidence(
      request,
      { kind: 'file', id: documentId, version: sourceVersion },
      async (signal) => {
        const { url, key } = supabaseConfig();
        return createServerClient<Database>(url, key, {
          cookieOptions: getSupabaseServerCookieOptions(),
          global: {
            fetch: (input, init) =>
              fetch(input, {
                ...init,
                cache: 'no-store',
                signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
              }),
          },
          cookies: {
            getAll: () => parseCookieHeader(req.headers.cookie ?? ''),
            setAll(items, extra) {
              res.setHeader(
                'Set-Cookie',
                items.map(({ name, value, options }) => serializeCookieHeader(name, value, options)),
              );
              for (const [name, value] of Object.entries(extra)) res.setHeader(name, value);
            },
          },
        });
      },
    );
    if (closed.signal.aborted) {
      logServerEvent({
        level: 'info',
        scope: 'pdf.delivery',
        event: req.method === 'HEAD' ? 'head_source' : 'stream_source',
        status: response.status,
        durationMs: performance.now() - startedAt,
        outcome: 'aborted',
      });
      return;
    }
    res.status(response.status);
    response.headers.forEach((value, key) => res.setHeader(key, value));
    if (!response.body || req.method === 'HEAD') {
      res.end();
      logServerEvent({
        level: response.status >= 500 ? 'error' : 'info',
        scope: 'pdf.delivery',
        event: req.method === 'HEAD' ? 'head_source' : 'stream_source',
        status: response.status,
        durationMs: performance.now() - startedAt,
        outcome: response.status < 400 ? 'ok' : response.status >= 500 ? 'error' : 'denied',
      });
      return;
    }

    // Stream response chunks directly to the HTTP socket without buffering the full PDF in RAM.
    const bodyStream = Readable.fromWeb(
      response.body as unknown as NodeWebReadableStream<Uint8Array>,
    );
    bodyStream.once('error', () => {
      if (!closed.signal.aborted) streamErrored = true;
    });
    await pipeline(bodyStream, res);
    logServerEvent({
      level: response.status >= 500 ? 'error' : 'info',
      scope: 'pdf.delivery',
      event: 'stream_source',
      status: response.status,
      durationMs: performance.now() - startedAt,
      outcome: response.status < 400 ? 'ok' : response.status >= 500 ? 'error' : 'denied',
    });
  } catch {
    // Only treat as a client abort when the socket closed without an upstream bodyStream error.
    const aborted = closed.signal.aborted && !streamErrored;
    logServerEvent({
      level: aborted ? 'info' : 'error',
      scope: 'pdf.delivery',
      event: req.method === 'HEAD' ? 'head_source' : 'stream_source',
      status: aborted ? 499 : 503,
      durationMs: performance.now() - startedAt,
      outcome: aborted ? 'aborted' : 'error',
      errorCode: aborted ? 'client_closed' : 'stream_failed',
    });
    if (!res.destroyed) {
      if (!res.headersSent) {
        res.status(503).end();
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }
}

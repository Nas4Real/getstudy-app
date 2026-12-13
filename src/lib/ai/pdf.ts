import type { Json } from '@backend/database.types';

// The RPC first reauthorizes the exact storage generation, then slices the
// immutable bytes. No metadata or length is returned to an unauthorized caller.
export function pdfResponse(result: Json, head: boolean): Response | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return;
  const {status, size, first, last, data} = result;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > 5 * 1024 * 1024) return;

  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store, no-transform',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (status === 416) {
    headers.set('Content-Range', 'bytes */' + size);
    return new Response(null, {status, headers});
  }
  if (status !== 200 && status !== 206) return;
  if (typeof first !== 'number' || typeof last !== 'number' ||
      !Number.isSafeInteger(first) || !Number.isSafeInteger(last) ||
      first < 0 || last < first || last >= size) return;
  if (status === 200 && (first !== 0 || last !== size - 1)) return;

  const length = last - first + 1;
  headers.set('Content-Type', 'application/pdf');
  headers.set('Content-Disposition', 'inline; filename="source.pdf"');
  headers.set('Content-Length', String(length));
  if (status === 206) headers.set('Content-Range', 'bytes ' + first + '-' + last + '/' + size);
  if (head) return new Response(null, {status, headers});
  if (typeof data !== 'string') return;
  const encoded = data.replaceAll('\n', '');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== length || bytes.toString('base64') !== encoded) return;
  return new Response(bytes, {status, headers});
}

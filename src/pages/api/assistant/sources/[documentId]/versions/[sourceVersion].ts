import { createServerClient, parseCookieHeader, serializeCookieHeader } from '@supabase/ssr';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { Database } from '@backend/database.types';
import { handleEvidence } from '@/lib/ai/evidence';
import { supabaseConfig } from '@/lib/supabase/config';

// Next 16 strips Content-Length in App Router's sendResponse. The PDF reader
// needs byte-accurate HEAD and Range framing. Keep authorization in handleEvidence.
export const config = { api: { bodyParser: false } };

export default async function sourceFile(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return res.status(405).end();
  }
  const {documentId,sourceVersion} = req.query;
  if (typeof documentId !== 'string' || typeof sourceVersion !== 'string') return res.status(404).end();
  const headers = new Headers();
  for (const key of ['host','origin','sec-fetch-site','range','if-range']) {
    const value = req.headers[key];
    if (typeof value === 'string') headers.set(key,value);
  }
  const closed = new AbortController();
  res.once('close', () => closed.abort());
  const request = new Request('http://127.0.0.1/', {method:req.method,headers,signal:closed.signal});
  const response = await handleEvidence(request, {kind:'file', id:documentId, version:sourceVersion}, async signal => {
    const {url,key} = supabaseConfig();
    return createServerClient<Database>(url,key,{
      global:{fetch:(input,init) => fetch(input,{
        ...init, cache:'no-store', signal:init?.signal ? AbortSignal.any([signal,init.signal]) : signal,
      })},
      cookies:{
        getAll:() => parseCookieHeader(req.headers.cookie ?? ''),
        setAll(items, extra) {
          res.setHeader('Set-Cookie',items.map(({name,value,options}) => serializeCookieHeader(name,value,options)));
          for (const [name,value] of Object.entries(extra)) res.setHeader(name,value);
        },
      },
    });
  });
  if (closed.signal.aborted) return;
  res.status(response.status);
  response.headers.forEach((value,key) => res.setHeader(key,value));
  if (!response.body || req.method === 'HEAD') return res.end();
  res.end(Buffer.from(await response.arrayBuffer()));
}
